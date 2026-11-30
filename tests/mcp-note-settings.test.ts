// @vitest-environment node
import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initializeDatabase } from '../src/worker/db/schema'
import { createMcpNote, updateMcpNoteSettings } from '../src/worker/mcp/writes'
import type { Env } from '../src/worker/env'

const userId = 'user-1'
/** update_note_settings 用例需要一篇带 rev 的笔记。 */
const noteId = 'c'.repeat(26)

let sqlite: DatabaseSync
let db: D1Database

function makeDb(target: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      let values: unknown[] = []
      const args = () => [Object.fromEntries(values.map((value, index) => [String(index + 1), value]))]
      const prepared = {
        bind(...bound: unknown[]) { values = bound; return prepared },
        async first() { return target.prepare(sql).get(...args() as never[]) ?? null },
        async all() { return { results: target.prepare(sql).all(...args() as never[]) } },
        async run() { return { meta: { changes: Number(target.prepare(sql).run(...args() as never[]).changes) } } },
      }
      return prepared
    },
    async batch(list: { run: () => Promise<unknown> }[]) {
      const results: unknown[] = []
      for (const statement of list) results.push(await statement.run())
      return results
    },
  } as unknown as D1Database
}

const context = () => ({
  env: { DB: db, APP_NAME: 'Inkstone' } as unknown as Env,
  userId,
  ftsEnabled: false,
  executionCtx: { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
})

function storedFlags(id: string) {
  return sqlite
    .prepare(`SELECT * FROM note_ai_settings WHERE note_id = ? AND user_id = ?`)
    .get(id, userId) as Record<string, number | null> | undefined
}

beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto)
  sqlite = new DatabaseSync(':memory:')
  db = makeDb(sqlite)
  await initializeDatabase({ DB: db, APP_NAME: 'Inkstone' } as unknown as Env)
  sqlite.exec(`INSERT INTO users (id, username, password_hash, login, name, avatar_url, role, settings, created_at, last_seen_at)
    VALUES ('${userId}', 'admin', 'x', 'admin', 'Admin', '', 'owner', '{}', 1, 1)`)
})

describe('create_note 带设置', () => {
  it('显式传入的 AI 开关会落到 note_ai_settings', async () => {
    const note = await createMcpNote(context(), {
      operationId: 'op-create-1',
      title: '来自 MCP',
      content: '正文',
      noteSettings: { aiEnabled: false },
    })
    expect(storedFlags(note.id)?.ai_enabled).toBe(0)
  })

  it('不传设置时不写设置行', async () => {
    const note = await createMcpNote(context(), {
      operationId: 'op-create-2',
      title: '来自 MCP',
      content: '正文',
    })
    expect(storedFlags(note.id)).toBeUndefined()
  })
})

describe('update_note_settings', () => {
  beforeEach(() => {
    sqlite.exec(`INSERT INTO notes (id, user_id, title, title_key, content, excerpt, rev, word_count, char_count,
        is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at)
      VALUES ('${noteId}', '${userId}', '标题', '标题', '正文', '', 3, 2, 2, 0, 0, 0, 0, 'h', 1, 2)`)
    sqlite.exec(`INSERT INTO note_summaries
        (note_id, user_id, summary_text, summary_origin, summary_language, source_hash, summary_status,
         model, prompt_version, generated_at, updated_at)
      VALUES ('${noteId}', '${userId}', 'AI 摘要', 'ai', 'zh-CN', 'h', 'current', 'm', 'v', 1, 1)`)
    sqlite.exec(`INSERT INTO ai_note_embeddings (user_id, note_id, model, vector, indexed_at)
      VALUES ('${userId}', '${noteId}', 'm', x'00', 1)`)
  })

  it('关闭 AI 会连摘要与向量一起清理', async () => {
    const result = await updateMcpNoteSettings(context(), {
      operationId: 'op-settings-1',
      noteId,
      expectedRev: 3,
      patch: { aiEnabled: false },
    })
    expect(result.settings.aiEnabled).toBe(false)
    const summary = sqlite.prepare(`SELECT 1 AS present FROM note_summaries WHERE note_id = ?`).get(noteId)
    const vector = sqlite.prepare(`SELECT 1 AS present FROM ai_note_embeddings WHERE note_id = ?`).get(noteId)
    expect(summary).toBeUndefined()
    expect(vector).toBeUndefined()
  })

  it('revision 不匹配时拒绝写入', async () => {
    await expect(updateMcpNoteSettings(context(), {
      operationId: 'op-settings-2',
      noteId,
      expectedRev: 1,
      patch: { aiEnabled: false },
    })).rejects.toThrow(/rev|modified/i)
    // 设置未受影响。
    expect(storedFlags(noteId)).toBeUndefined()
  })

  it('空 patch 直接报错', async () => {
    await expect(updateMcpNoteSettings(context(), {
      operationId: 'op-settings-3',
      noteId,
      expectedRev: 3,
      patch: {},
    })).rejects.toThrow(/No settings/i)
  })
})
