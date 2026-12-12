import { webcrypto } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { buildSnapshot } from '../src/worker/backup/snapshot'
import { backupRunDir } from '../src/worker/backup/archive'
import { webdavDeliverFiles } from '../src/worker/backup/webdav'
import { restoreMarkdownBackupFolder } from '../src/client/lib/backup-import'
import type { Env } from '../src/worker/env'

/**
 * E1a 的两条硬要求：
 * 1. 备份产出「run 目录 + 散文件」，每个文件一次 PUT，`COMPLETE` 最后上传；
 * 2. 该目录能被现有的「选择备份文件夹」还原流程直接识别，不需要改导入代码。
 */

class FixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(readonly expectedLength: number) {
    super()
  }
}

function harness(notes: number): Env {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA_STATEMENTS.join(';'))
  sqlite.exec(`CREATE TABLE IF NOT EXISTS note_summaries (
    note_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, summary_text TEXT NOT NULL,
    summary_origin TEXT NOT NULL, summary_language TEXT NOT NULL, source_hash TEXT NOT NULL,
    summary_status TEXT NOT NULL, model TEXT, prompt_version TEXT, generated_at INTEGER,
    updated_at INTEGER NOT NULL, summary_evolved INTEGER NOT NULL DEFAULT 0,
    refine_count INTEGER NOT NULL DEFAULT 0, last_fresh_at INTEGER
  )`)
  const insert = sqlite.prepare(
    `INSERT INTO notes (id, user_id, title, title_key, content, excerpt, rev, word_count, char_count,
                        is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at)
     VALUES (?, 'u1', ?, ?, ?, '', 1, 1, 1, 0, 0, 0, 0, 'h', 1, 2)`,
  )
  for (let i = 0; i < notes; i++) {
    const id = `01j${String(i).padStart(23, '0')}`
    insert.run(id, `笔记 ${i}`, `笔记-${i}`, `# 笔记 ${i}\n\n正文 ${i}\n`)
  }
  const db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql)
      let values: unknown[] = []
      const args = () => [Object.fromEntries(values.map((value, index) => [String(index + 1), value]))]
      const prepared = {
        bind(...bound: unknown[]) { values = bound; return prepared },
        async first() { return statement.get(...args() as never[]) ?? null },
        async all() { return { results: statement.all(...args() as never[]) } },
        async run() { return { meta: { changes: Number(statement.run(...args() as never[]).changes) } } },
      }
      return prepared
    },
    async batch(list: { all: () => Promise<unknown> }[]) {
      return Promise.all(list.map((statement) => statement.all()))
    },
  } as unknown as D1Database
  return { DB: db } as unknown as Env
}

let dir: string

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('FixedLengthStream', FixedLengthStream)
  dir = mkdtempSync(join(tmpdir(), 'inkstone-run-'))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('per-file backup delivery', () => {
  it('uploads every file of the run in order, with COMPLETE last', async () => {
    const snapshot = await buildSnapshot(harness(3), 'u1')
    const put: Array<{ path: string; body: string; type: string }> = []
    const mkcol: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = decodeURIComponent(url.pathname)
      if (init?.method === 'MKCOL') {
        mkcol.push(path)
        return new Response(null, { status: 201 })
      }
      if (init?.method === 'PUT') {
        const body = new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer())
        put.push({ path, body: new TextDecoder().decode(body), type: String((init.headers as Record<string, string>)['Content-Type']) })
        return new Response(null, { status: 201 })
      }
      return new Response(null, { status: 405 })
    }))

    const runDir = backupRunDir(snapshot)
    const result = await webdavDeliverFiles(
      { url: 'https://dav.example.com/', username: 'u', prefix: '' } as never,
      { password: 'p' },
      snapshot,
      runDir,
    )

    expect(result.files).toBe(6) // 3 篇笔记 + README + manifest + COMPLETE
    expect(put.map((entry) => entry.path.slice(1))).toEqual([
      `backups/${snapshot.stamp}/notes/笔记 0--00000000.md`,
      `backups/${snapshot.stamp}/notes/笔记 1--00000001.md`,
      `backups/${snapshot.stamp}/notes/笔记 2--00000002.md`,
      `backups/${snapshot.stamp}/README.txt`,
      `backups/${snapshot.stamp}/manifest.json`,
      `backups/${snapshot.stamp}/COMPLETE`,
    ])
    expect(put.at(-1)!.path.endsWith('/COMPLETE')).toBe(true)
    expect(put.find((entry) => entry.path.endsWith('manifest.json'))!.type).toContain('application/json')
    // 目录逐级创建，且每个只建一次。
    expect(mkcol).toEqual([
      '/backups',
      `/backups/${snapshot.stamp}`,
      `/backups/${snapshot.stamp}/notes`,
    ])
    expect(put.find((entry) => entry.path.endsWith('.md'))!.body).toContain('笔记 0')
  })

  it('refuses a run that would exceed the per-invocation subrequest budget', async () => {
    const snapshot = await buildSnapshot(harness(60), 'u1')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 201 })))
    await expect(
      webdavDeliverFiles({ url: 'https://dav.example.com/', username: 'u', prefix: '' } as never, { password: 'p' }, snapshot, backupRunDir(snapshot)),
    ).rejects.toThrow(/Workers Free plan/)
  })
})

describe('the run directory restores with the existing folder flow', () => {
  it('is recognized by the manifest lookup without any import changes', async () => {
    const snapshot = await buildSnapshot(harness(3), 'u1')
    // 按 delivery 的实际布局落盘。
    for (const file of [...snapshot.payloadFiles, snapshot.manifestFile, snapshot.completeFile]) {
      const target = join(dir, 'backups', snapshot.stamp, file.path)
      mkdirSync(dirname(target), { recursive: true })
      const chunks: Uint8Array[] = []
      const reader = (await file.open()).getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
      }
      writeFileSync(target, Buffer.concat(chunks))
    }

    const files = [...snapshot.payloadFiles, snapshot.manifestFile, snapshot.completeFile].map((file) => {
      const rel = `backups/${snapshot.stamp}/${file.path}`
      const blob = new File([readFileSync(join(dir, rel))], file.path.split('/').at(-1)!)
      Object.defineProperty(blob, 'webkitRelativePath', { value: rel })
      return blob
    })

    const sent: Array<{ paths: string[] }> = []
    const result = await restoreMarkdownBackupFolder(files, async (batch, _manifest, paths) => {
      sent.push({ paths: [...paths] })
      return {
        createdNotes: batch.length,
        updatedNotes: 0,
        skippedNotes: 0,
        createdFolders: 0,
        createdAttachments: 0,
        skippedAttachments: 0,
        warnings: [],
      }
    })

    expect(sent.flatMap((entry) => entry.paths)).toHaveLength(3)
    expect(result.createdNotes).toBe(3)
    expect(result.warnings).toEqual([])
  })
})
