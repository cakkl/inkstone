import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { parseMarkdownBackupManifest } from '../src/shared/backup-format'
import { buildSnapshot } from '../src/worker/backup/snapshot'
import type { Env } from '../src/worker/env'

/**
 * 标签的展示属性必须进 Markdown 备份清单。关联（哪篇笔记有哪些标签）不用存：
 * 它由正文 `#tag` 派生、恢复时重建，丢失的只有颜色与手动标记。
 */

function harness(): Env {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA_STATEMENTS.join(';'))
  sqlite.exec(`CREATE TABLE IF NOT EXISTS note_summaries (
    note_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, summary_text TEXT NOT NULL,
    summary_origin TEXT NOT NULL, summary_language TEXT NOT NULL, source_hash TEXT NOT NULL,
    summary_status TEXT NOT NULL, model TEXT, prompt_version TEXT, generated_at INTEGER,
    updated_at INTEGER NOT NULL, summary_evolved INTEGER NOT NULL DEFAULT 0,
    refine_count INTEGER NOT NULL DEFAULT 0, last_fresh_at INTEGER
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
  sqlite.prepare(
    `INSERT INTO notes (id, user_id, title, title_key, content, excerpt, rev, word_count, char_count,
                        is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at)
     VALUES ('01j00000000000000000000001', 'u1', '测试', '测试', '# 测试\n\n#getting-started\n', '', 1, 1, 1, 0, 0, 0, 0, 'h', 1, 2)`,
  ).run()
  sqlite.prepare(
    `INSERT INTO tags (id, user_id, name, color, is_manual, created_at)
     VALUES ('0tj0000000000000000000000t', 'u1', 'getting-started', '#3b82f6', 1, 1)`,
  ).run()
  sqlite.prepare(
    `INSERT INTO tags (id, user_id, name, color, is_manual, created_at)
     VALUES ('01j000000000000000000000t2', 'u1', '入门', NULL, 0, 2)`,
  ).run()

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

async function readManifest(snapshot: Awaited<ReturnType<typeof buildSnapshot>>) {
  const chunks: Uint8Array[] = []
  const reader = (await snapshot.manifestFile.open()).getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('backup manifest records tags', () => {
  it('includes each tag with its color and manual flag', async () => {
    const snapshot = await buildSnapshot(harness(), 'u1')
    const manifest = parseMarkdownBackupManifest(await readManifest(snapshot))

    expect(manifest).not.toBeNull()
    expect(manifest!.tags).toEqual([
      { name: 'getting-started', color: '#3b82f6', isManual: true },
      { name: '入门', color: null, isManual: false },
    ])
  })

  it('omits the field entirely when the account has no tags', async () => {
    const env = harness()
    await env.DB.prepare(`DELETE FROM tags`).run()
    const snapshot = await buildSnapshot(env, 'u1')
    const raw = (await readManifest(snapshot)) as { tags?: unknown }

    expect(raw.tags).toBeUndefined()
  })

  it('drops tags whose stored color is malformed', async () => {
    const env = harness()
    // 用户可能在旧版本里存过非法颜色，备份要能自我修复而不是让清单校验失败。
    await env.DB.prepare(`UPDATE tags SET color = 'blue' WHERE name = 'getting-started'`).run()
    const snapshot = await buildSnapshot(env, 'u1')
    const manifest = parseMarkdownBackupManifest(await readManifest(snapshot))

    expect(manifest).not.toBeNull()
    expect(manifest!.tags?.find((tag) => tag.name === 'getting-started')?.color).toBeNull()
  })
})
