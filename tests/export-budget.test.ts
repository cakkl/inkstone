import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import {
  buildJsonExport,
  exportOverflowMessage,
  snapshotExportOverflow,
} from '../src/worker/backup/snapshot'
import { ApiError } from '../src/worker/lib/errors'
import { LIMITS } from '../src/shared/constants'
import type { Env } from '../src/worker/env'

/**
 * 超过 `exportArchiveMaxBytes` 继续打包会被 exceededCpu 杀掉，且失败记录也写不进去，
 * 所以必须在打包前拒绝。
 */
describe('export budget guard', () => {
  it('lets a snapshot at the limit through', () => {
    expect(snapshotExportOverflow({ bytes: LIMITS.exportArchiveMaxBytes })).toBeNull()
  })

  it('flags a snapshot one byte over the limit', () => {
    const over = LIMITS.exportArchiveMaxBytes + 1
    expect(snapshotExportOverflow({ bytes: over })).toBe(over)
  })

  it('reports both the actual and allowed size in the message', () => {
    const message = exportOverflowMessage(2 * 1024 * 1024)
    expect(message).toContain('2 MB')
    expect(message).toContain('512 KB')
    // 用户需要知道这不是 bug，而是计划限制。
    expect(message).toContain('10 ms')
  })
})

function createJsonHarness(noteBytes: number): Env {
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
  sqlite.prepare(
    `INSERT INTO users (id, username, password_hash, login, name, avatar_url, role, settings, created_at, last_seen_at)
     VALUES ('u1', 'tester', 'x', 'tester', 'Tester', '', 'owner', '{}', 1, 1)`,
  ).run()
  sqlite.prepare(
    `INSERT INTO notes (id, user_id, title, title_key, content, excerpt, rev, word_count, char_count,
                        is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at)
     VALUES ('01j000000000000000000001', 'u1', 'T', 't', ?, '', 1, 1, 1, 0, 0, 0, 0, 'h', 1, 2)`,
  ).run('正'.repeat(noteBytes))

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

describe('buildJsonExport budget', () => {
  it('rejects a bundle past the worker serialization limit', async () => {
    vi.stubGlobal('crypto', webcrypto)
    // 单条笔记可到 1.9 MB 正文，远超 1 MiB 的导出预算。
    const env = createJsonHarness(700_000)
    const error = await buildJsonExport(env, 'u1').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ApiError)
    const apiError = error as ApiError
    expect(apiError.status).toBe(413)
    expect(apiError.code).toBe('payload_too_large')
    expect(apiError.details).toMatchObject({ hint: 'split', limitBytes: LIMITS.exportJsonMaxBytes })
  })

  it('still produces a bundle for a small account', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const env = createJsonHarness(1000)
    const bundle = await buildJsonExport(env, 'u1')
    expect(bundle.byteLength).toBeLessThanOrEqual(LIMITS.exportJsonMaxBytes)
    expect(new TextDecoder().decode(bundle)).toContain('"format":"inkstone-export"')
  })
})
