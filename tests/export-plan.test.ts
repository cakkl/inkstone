import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { buildExportPlan, buildSnapshot, openNoteForExport } from '../src/worker/backup/snapshot'
import type { Env } from '../src/worker/env'
import { LIMITS } from '../src/shared/constants'

/** 清单只带元数据：只要大文件被内联，CRC32 就会回到 Worker 上。 */

function harness(notes: number, noteBytes: number): { env: Env } {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA_STATEMENTS.join(';'))
  sqlite.exec(`CREATE TABLE IF NOT EXISTS note_summaries (
    note_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    summary_text TEXT NOT NULL,
    summary_origin TEXT NOT NULL,
    summary_language TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    summary_status TEXT NOT NULL,
    model TEXT,
    prompt_version TEXT,
    generated_at INTEGER,
    updated_at INTEGER NOT NULL,
    summary_evolved INTEGER NOT NULL DEFAULT 0,
    refine_count INTEGER NOT NULL DEFAULT 0,
    last_fresh_at INTEGER
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS note_ai_settings (
    note_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, auto_mode TEXT NOT NULL DEFAULT 'inherit',
    updated_at INTEGER NOT NULL, summary_enabled INTEGER, auto_generate INTEGER,
    ai_enabled INTEGER NOT NULL DEFAULT 1, ai_search_enabled INTEGER NOT NULL DEFAULT 1
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS folder_note_settings (
    folder_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, summary_enabled INTEGER, auto_mode TEXT,
    auto_generate INTEGER, ai_enabled INTEGER, ai_search_enabled INTEGER, updated_at INTEGER NOT NULL
  )`)
  const insert = sqlite.prepare(
    `INSERT INTO notes (id, user_id, title, title_key, content, excerpt, rev, word_count, char_count,
                        is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at)
     VALUES (?, 'u1', ?, ?, ?, '', 1, 1, 1, 0, 0, 0, 0, 'h', 1, 2)`,
  )
  const body = '正'.repeat(noteBytes)
  for (let i = 0; i < notes; i++) {
    const id = `01j${String(i).padStart(23, '0')}`
    insert.run(id, `笔记 ${i}`, `笔记-${i}`, body)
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

  return { env: { DB: db } as unknown as Env }
}

describe('browser export plan', () => {
  it('inlines only small entries and points large ones at a url', async () => {
    vi.stubGlobal('crypto', webcrypto)
    // 每篇 6000 字 ≈ 18 KB，超过内联阈值就需要走 url。
    const { env } = harness(3, 6000)
    const plan = await buildExportPlan(await buildSnapshot(env, 'u1'))

    const notes = plan.entries.filter((entry) => entry.kind === 'note')
    expect(notes.length).toBe(3)
    for (const note of notes) {
      expect('url' in note).toBe(true)
      expect('inline' in note).toBe(false)
    }

    // readme / manifest / complete 都很小，应内联，省掉三次往返。
    const inline = plan.entries.filter((entry) => 'inline' in entry)
    expect(inline.map((entry) => entry.kind).sort()).toEqual(['complete', 'manifest', 'readme'])
  })

  it('keeps only metadata entries inline', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const { env } = harness(1, 100)
    const plan = await buildExportPlan(await buildSnapshot(env, 'u1'))
    for (const entry of plan.entries) {
      // 笔记与附件一律走逐条下载，否则 base64 会把 CPU 拉回 Worker。
      if (entry.kind === 'note' || entry.kind === 'attachment') {
        expect('inline' in entry).toBe(false)
      }
    }
  })

  it('rejects a path that would escape the archive', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const { env } = harness(1, 10)
    for (const path of ['../etc/passwd', '/abs/path.md', 'C:/windows.md']) {
      await expect(openNoteForExport(env, 'u1', '01j00000000000000000000000', path))
        .rejects.toThrow(/path is invalid/)
    }
  })

  it('still renders a note when the path is a normal archive path', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const { env } = harness(1, 10)
    const { bytes, contentType } = await openNoteForExport(
      env,
      'u1',
      '01j00000000000000000000000',
      'notes/笔记.md',
    )
    expect(contentType).toContain('text/markdown')
    // 备份里的 markdown 只含正文，标题等信息在 manifest 里。
    expect(new TextDecoder().decode(bytes)).toContain('正正正')
  })

  it('keeps the plan small no matter how large the snapshot is', async () => {
    vi.stubGlobal('crypto', webcrypto)
    // 清单不含笔记与附件的字节，所以快照再大清单也只是一份元数据。
    const { env } = harness(40, 40_000)
    const snapshot = await buildSnapshot(env, 'u1')
    expect(snapshot.bytes).toBeGreaterThan(LIMITS.exportArchiveMaxBytes)
    const plan = await buildExportPlan(snapshot)
    expect(plan.entries.length).toBeGreaterThan(0)
    // 内联的只有 readme / manifest / complete，三者加起来远小于快照总量。
    const inlined = plan.entries.reduce((sum, entry) => sum + ('inline' in entry ? entry.inline.length : 0), 0)
    expect(inlined).toBeLessThan(snapshot.bytes / 10)
  })
})
