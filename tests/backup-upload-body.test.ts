import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { S3Config } from '../src/shared/types'
import { s3PutBatch } from '../src/worker/backup/s3'
import { webdavPutBatch } from '../src/worker/backup/webdav'

/**
 * 真机回归：R2 对「没有 Content-Length 的 PUT」直接回 411。成因是把已知长度的
 * 字节包成 `ReadableStream` 再交给 fetch（运行时无法确定长度），所以必须直接传 `Uint8Array`。
 */

const captured = vi.hoisted(() => ({ s3: [] as { url: string; init: RequestInit }[] }))

vi.mock('aws4fetch', () => ({
  AwsClient: class {
    fetch(url: string, init: RequestInit) {
      captured.s3.push({ url, init })
      return Promise.resolve(new Response(null, { status: 200 }))
    }
  },
}))

const s3Config: S3Config = {
  endpoint: 'https://account.r2.cloudflarestorage.com',
  region: 'auto',
  bucket: 'backup-test',
  prefix: 'inkstone',
  pathStyle: true,
}
const s3Secret = { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' }

beforeEach(() => {
  captured.s3.length = 0
})

describe('S3 batch upload', () => {
  it('sends a known-length body so R2 does not reject the PUT with 411', async () => {
    const payload = new Uint8Array(32 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251

    await s3PutBatch(
      s3Config,
      s3Secret,
      '20261212-161149-867',
      'backups/20261212-161149-867',
      [{ path: 'attachments/sample.txt', bytes: payload, contentType: 'text/plain' }],
      AbortSignal.timeout(1000),
    )

    expect(captured.s3).toHaveLength(1)
    const request = captured.s3[0]!
    // 关键断言：body 必须是字节本身，不能是流。
    expect(request.init.body).toBeInstanceOf(Uint8Array)
    expect((request.init.body as Uint8Array).byteLength).toBe(payload.byteLength)
    expect(request.init.method).toBe('PUT')
    expect(request.url).toContain('attachments/sample.txt')
  })

  it('reports the uploaded byte count', async () => {
    const result = await s3PutBatch(
      s3Config,
      s3Secret,
      'stamp',
      'backups/stamp',
      [
        { path: 'notes/a.md', bytes: new Uint8Array(10), contentType: 'text/markdown; charset=utf-8' },
        { path: 'notes/b.md', bytes: new Uint8Array(20), contentType: 'text/markdown; charset=utf-8' },
      ],
      AbortSignal.timeout(1000),
    )
    expect(captured.s3).toHaveLength(2)
    expect(result).toEqual({ files: 2, bytes: 30 })
  })
})

describe('WebDAV batch upload', () => {
  it('sends a known-length body instead of a stream', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init })
      return Promise.resolve(new Response(null, { status: 200 }))
    })

    try {
      const payload = new TextEncoder().encode('# hello')
      await webdavPutBatch(
        { url: 'https://dav.example.org/root', username: 'tester', prefix: '' },
        { password: 'test-password' },
        'backups/stamp',
        [{ path: 'notes/a.md', bytes: payload, contentType: 'text/markdown; charset=utf-8' }],
        AbortSignal.timeout(1000),
      )

      const puts = calls.filter((call) => call.init.method === 'PUT')
      expect(puts).toHaveLength(1)
      // 断言「是字节视图、不是流」—— 跨 realm 时 instanceof 不可靠，用结构化判断。
      expect(ArrayBuffer.isView(puts[0]!.init.body)).toBe(true)
      expect(puts[0]!.init.body).not.toBeInstanceOf(ReadableStream)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  /**
   * 真机回归：第一批全是笔记、第二批才有附件时，`attachments/` 从未被创建，
   * 后续 PUT 直接 409 Conflict。目录必须按「当前批次用到的路径」每批都确保存在。
   */
  it('creates the parent folder of every batch, not just the first', async () => {
    const calls: { method: string; url: string }[] = []
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      calls.push({ method: String(init.method), url: String(url) })
      return Promise.resolve(new Response(null, { status: 200 }))
    })

    try {
      const encoder = new TextEncoder()
      // 模拟续跑的第二批：只有附件。
      await webdavPutBatch(
        { url: 'https://dav.example.org/root', username: 'tester', prefix: '' },
        { password: 'test-password' },
        'backups/stamp',
        [{ path: 'attachments/sample.txt', bytes: encoder.encode('hi'), contentType: 'text/plain' }],
        AbortSignal.timeout(1000),
      )

      const mkcols = calls.filter((call) => call.method === 'MKCOL').map((call) => call.url)
      expect(mkcols.some((url) => url.endsWith('/attachments'))).toBe(true)
      // MKCOL 必须在 PUT 之前发生。
      const putIndex = calls.findIndex((call) => call.method === 'PUT')
      const attachmentsIndex = calls.findIndex(
        (call) => call.method === 'MKCOL' && call.url.endsWith('/attachments'),
      )
      expect(attachmentsIndex).toBeLessThan(putIndex)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  /** 模拟真实 WebDAV：MKCOL 不建父目录，父目录缺失时回 409。 */
  function mockTree(initial: string[]) {
    const calls: { method: string; url: string }[] = []
    const dirs = new Set(initial)
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const method = String(init.method)
      calls.push({ method, url: String(url) })
      if (method === 'MKCOL') {
        const path = new URL(String(url)).pathname.replace(/^\/root\//, '')
        const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
        if (parent && !dirs.has(parent)) {
          return Promise.resolve(new Response(null, { status: 409 }))
        }
        dirs.add(path)
        return Promise.resolve(new Response(null, { status: 201 }))
      }
      return Promise.resolve(new Response(null, { status: 200 }))
    })
    return calls
  }

  it('creates only the deepest folder when its parent already exists', async () => {
    const calls = mockTree(['backups', 'backups/stamp'])
    try {
      await webdavPutBatch(
        { url: 'https://dav.example.org/root', username: 'tester', prefix: '' },
        { password: 'test-password' },
        'backups/stamp',
        [{ path: 'notes/a.md', bytes: new TextEncoder().encode('x'), contentType: 'text/plain' }],
        AbortSignal.timeout(1000),
      )
      const mkcols = calls.filter((call) => call.method === 'MKCOL').map((call) => call.url)
      expect(mkcols).toHaveLength(1)
      expect(mkcols[0]).toContain('/root/backups/stamp/notes')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('creates every missing level when the server reports a missing parent', async () => {
    const calls = mockTree([])
    try {
      await webdavPutBatch(
        { url: 'https://dav.example.org/root', username: 'tester', prefix: '' },
        { password: 'test-password' },
        'backups/stamp',
        [{ path: 'notes/a.md', bytes: new TextEncoder().encode('x'), contentType: 'text/plain' }],
        AbortSignal.timeout(1000),
      )
      const mkcols = calls.filter((call) => call.method === 'MKCOL').map((call) => call.url)
      // 第一次最深目录 409 → 再逐级补建 backups、backups/stamp、backups/stamp/notes
      expect(mkcols).toHaveLength(4)
      expect(mkcols.at(-1)).toContain('/root/backups/stamp/notes')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('skips folder creation when the run folder is known to exist', async () => {
    const calls = mockTree(['backups', 'backups/stamp', 'backups/stamp/notes'])
    try {
      await webdavPutBatch(
        { url: 'https://dav.example.org/root', username: 'tester', prefix: '' },
        { password: 'test-password' },
        'backups/stamp',
        [{ path: 'notes/a.md', bytes: new TextEncoder().encode('x'), contentType: 'text/plain' }],
        AbortSignal.timeout(1000),
        { skipMkdir: true },
      )
      expect(calls.filter((call) => call.method === 'MKCOL')).toHaveLength(0)
      expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  /** 服务端写在响应体里的原因（Koofr 的 423 是 `Locked`）必须带进报错。 */
  it('keeps the reason the server wrote in the response body', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(
      new Response('Locked\n  by another upload', { status: 423 }),
    ))
    try {
      await expect(webdavPutBatch(
        { url: 'https://dav.example.org/root', username: 'tester', prefix: '' },
        { password: 'test-password' },
        'backups/stamp',
        [{ path: 'part-002.tar', bytes: new Uint8Array(8), contentType: 'application/x-tar' }],
        AbortSignal.timeout(1000),
        { skipMkdir: true },
      )).rejects.toThrow('Upload backups/stamp/part-002.tar failed: HTTP 423 · Locked by another upload')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  /** 响应体为空时退回状态行文本。 */
  it('falls back to the status text when the response has no body', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(
      new Response(null, { status: 423, statusText: 'Locked' }),
    ))
    try {
      await expect(webdavPutBatch(
        { url: 'https://dav.example.org/root', username: 'tester', prefix: '' },
        { password: 'test-password' },
        'backups/stamp',
        [{ path: 'part-002.tar', bytes: new Uint8Array(8), contentType: 'application/x-tar' }],
        AbortSignal.timeout(1000),
        { skipMkdir: true },
      )).rejects.toThrow('Upload backups/stamp/part-002.tar failed: HTTP 423 · Locked')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
