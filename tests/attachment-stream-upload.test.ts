import { describe, expect, it, vi } from 'vitest'
import { LIMITS } from '../src/shared/constants'
import * as storage from '../src/worker/attachments/storage'
import { ApiError } from '../src/worker/lib/errors'
import type { Env } from '../src/worker/env'

/**
 * 上传的 CPU 成本必须与文件大小解耦：线上全量 SHA-256 约 1.2 ms/MiB，
 * 25 MB 光算摘要就 30 ms，是 10 ms 预算的 3 倍。
 * 流式路径因此要求调用方给出摘要，由存储侧校验。
 */

// 1x1 PNG：既有合法签名又含 IHDR，用于验证只靠前缀就能读出尺寸。
const PNG_1X1 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x00, 0x00, 0x00, 0x00, 0x3a, 0x7e, 0x9b, 0x55,
])

const DIGEST = 'a'.repeat(64)

function hexToBuffer(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(32)
  for (let i = 0; i < 32; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2) || '00', 16)
  return bytes.buffer
}

function fakeEnv(options: { r2?: boolean; usedBytes?: number } = {}) {
  return {
    DB: {
      prepare() {
        return {
          bind() { return this },
          async first() { return { bytes: options.usedBytes ?? 0 } },
          async run() { return { meta: { changes: 1 } } },
        }
      },
      async batch() { return [] },
    },
    ...(options.r2 === false
      ? {}
      : {
          FILES: {
            put: vi.fn(async (_key: string, _body: unknown, putOptions: { sha256?: string }) => ({
              size: PNG_1X1.byteLength,
              checksums: { sha256: hexToBuffer(putOptions.sha256 ?? '') },
            })),
          },
        }),
  } as unknown as Env
}

function r2Put(env: Env) {
  return (env as unknown as { FILES: { put: ReturnType<typeof vi.fn> } }).FILES.put
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function input(overrides: Partial<Parameters<typeof storage.persistAttachmentStream>[1]> = {}) {
  return {
    id: 'a1',
    userId: 'u1',
    noteId: null,
    filename: 'x.png',
    reportedMime: 'image/png',
    size: PNG_1X1.byteLength,
    declaredSha256: DIGEST,
    createdAt: 1,
    openStream: async () => ({ head: PNG_1X1, stream: streamOf(PNG_1X1) }),
    ...overrides,
  }
}

describe('streamed attachment upload', () => {
  it('writes straight through storage and keeps the served sha256', async () => {
    const env = fakeEnv()
    const stored = await storage.persistAttachmentStream(env, input())

    expect(stored.mime).toBe('image/png')
    expect(stored.size).toBe(PNG_1X1.byteLength)
    // 尺寸来自前缀探测，不需要全量字节。
    expect([stored.width, stored.height]).toEqual([1, 1])
    expect(r2Put(env)).toHaveBeenCalledOnce()
    expect(r2Put(env).mock.calls[0]![2]).toMatchObject({ sha256: DIGEST })
  })

  it('rejects an upload that cannot declare its digest', async () => {
    await expect(
      storage.persistAttachmentStream(fakeEnv(), input({ declaredSha256: null })),
    ).rejects.toThrow(/must declare their SHA-256/)
  })

  it('rejects an oversized stream before reading the body', async () => {
    const openStream = vi.fn()
    const error = await storage
      .persistAttachmentStream(fakeEnv(), input({ size: LIMITS.attachmentMaxBytes + 1, openStream }))
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(413)
    expect(openStream).not.toHaveBeenCalled()
  })

  it('rejects before reading the body when the quota is exhausted', async () => {
    const openStream = vi.fn()
    const error = await storage
      .persistAttachmentStream(fakeEnv({ usedBytes: LIMITS.attachmentQuotaBytes }), input({ openStream }))
      .catch((caught: unknown) => caught)

    expect((error as ApiError).status).toBe(413)
    // 被拒的上传不能白读一遍请求体。
    expect(openStream).not.toHaveBeenCalled()
  })

  it('turns a checksum mismatch into a client error', async () => {
    const env = fakeEnv()
    r2Put(env).mockRejectedValueOnce(
      new Error('put: The SHA-256 checksum you specified did not match what we received.'),
    )
    const error = await storage.persistAttachmentStream(env, input()).catch((caught: unknown) => caught)

    expect((error as ApiError).status).toBe(400)
    expect((error as ApiError).message).toMatch(/does not match the uploaded bytes/)
  })

  it('surfaces storage as unavailable instead of buffering the body', async () => {
    const openStream = vi.fn()
    const error = await storage
      .persistAttachmentStream(fakeEnv({ r2: false }), input({ openStream }))
      .catch((caught: unknown) => caught)

    expect((error as ApiError).status).toBe(503)
    expect((error as ApiError).code).toBe('storage_unavailable')
    expect(openStream).not.toHaveBeenCalled()
  })
})
