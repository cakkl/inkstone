// @vitest-environment node
import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initializeDatabase } from '../src/worker/db/schema'
import { buildSnapshot } from '../src/worker/backup/snapshot'
import { backupReadmeText } from '../src/shared/backup-readme'
import { parseUserLocale } from '../src/worker/lib/user-locale'
import type { Env } from '../src/worker/env'
import type { AppLocale } from '../src/shared/types'

/** 编号 62：README 是纯文本人读说明（不参与校验），文案按用户语言输出。 */

function makeD1(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      let values: unknown[] = []
      const args = () => [Object.fromEntries(values.map((value, index) => [String(index + 1), value]))]
      const prepared = {
        bind(...bound: unknown[]) { values = bound; return prepared },
        async first() { return sqlite.prepare(sql).get(...args() as never[]) ?? null },
        async all() { return { results: sqlite.prepare(sql).all(...args() as never[]) } },
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args() as never[]).changes) } } },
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

async function createEnv(settings: string | null): Promise<{ sqlite: DatabaseSync; env: Env }> {
  const sqlite = new DatabaseSync(':memory:')
  const db = makeD1(sqlite)
  const env = { DB: db, APP_NAME: 'Inkstone' } as unknown as Env
  await initializeDatabase(env)
  if (settings !== null) {
    sqlite.exec(`INSERT INTO users (id, username, password_hash, login, name, avatar_url, role, settings, created_at, last_seen_at)
      VALUES ('u1', 'u1', 'x', 'u1', 'U1', '', 'owner', '${settings}', 1, 1)`)
  }
  // 1 篇活动 + 1 篇已归档 + 1 篇回收站
  sqlite.prepare(
    `INSERT INTO notes (id, user_id, title, title_key, content, excerpt, rev, word_count, char_count,
                        is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at, deleted_at)
     VALUES (?, 'u1', ?, ?, ?, '', 1, 1, 1, 0, 0, ?, 0, 'h', 1, 2, ?)`,
  ).run('01j00000000000000000000001', '活动', '活动', '正文', 0, null)
  sqlite.prepare(
    `INSERT INTO notes (id, user_id, title, title_key, content, excerpt, rev, word_count, char_count,
                        is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at, deleted_at)
     VALUES (?, 'u1', ?, ?, ?, '', 1, 1, 1, 0, 0, ?, 0, 'h', 1, 2, ?)`,
  ).run('01j00000000000000000000002', '已归档', '已归档', '正文', 1, null)
  sqlite.prepare(
    `INSERT INTO notes (id, user_id, title, title_key, content, excerpt, rev, word_count, char_count,
                        is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at, deleted_at)
     VALUES (?, 'u1', ?, ?, ?, '', 1, 1, 1, 0, 0, ?, 0, 'h', 1, 2, ?)`,
  ).run('01j00000000000000000000003', '回收站', '回收站', '正文', 0, 123)
  return { sqlite, env }
}

async function readReadme(env: Env, locale?: AppLocale): Promise<string> {
  const snapshot = await buildSnapshot(env, 'u1', locale)
  const file = snapshot.payloadFiles.find((entry) => entry.kind === 'readme')!
  const reader = (await file.open()).getReader()
  const chunks: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(out)
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
})

const counts = { stamp: '20261222-010203-004', notes: 3, active: 1, archived: 1, trash: 1, attachments: 2 }

describe('backup README copy', () => {
  it('mentions volumes, COMPLETE and the in-app restore entry in both languages', () => {
    const zh = backupReadmeText('zh-CN', counts)
    const en = backupReadmeText('en-US', counts)

    expect(zh).not.toBe(en)
    for (const text of [zh, en]) {
      expect(text).toContain('part-NNN.tar')
      expect(text).toContain('COMPLETE')
      expect(text).toContain('manifest-sha256')
      expect(text).toContain('manifest.json')
      expect(text).toContain(counts.stamp)
      expect(text).not.toMatch(/zip/i)
    }
    expect(zh).toContain('选择备份文件夹')
    expect(zh).toContain('设置 → 数据')
    expect(zh).toContain('笔记总数：3')
    expect(zh).toContain('活动：1')
    expect(zh).toContain('已归档：1')
    expect(zh).toContain('回收站：1')
    expect(zh).toContain('附件：2')
    expect(en).toContain('Select backup folder')
    expect(en).toContain('Total notes: 3')
    expect(en).toContain('Active: 1')
    expect(en).toContain('Archived: 1')
    expect(en).toContain('Trash: 1')
    expect(en).toContain('Attachments: 2')
  })

  it('never tells the user to extract or arrange files by hand', () => {
    const zh = backupReadmeText('zh-CN', counts)
    const en = backupReadmeText('en-US', counts)
    expect(zh).not.toMatch(/解压|放置|放置到/)
    expect(en).not.toMatch(/extract|unzip/i)
    // 纯文本：没有 Markdown 标题或列表语法
    for (const text of [zh, en]) {
      expect(text.split('\n').some((line) => /^#{1,6} /.test(line) || /^\*\*/.test(line))).toBe(false)
    }
  })
})

describe('parseUserLocale', () => {
  it('reads appearance.language and falls back to zh-CN', () => {
    expect(parseUserLocale('{"appearance":{"language":"en-US"}}')).toBe('en-US')
    expect(parseUserLocale('{"appearance":{"language":"zh-CN"}}')).toBe('zh-CN')
    expect(parseUserLocale('{"appearance":{"language":"fr-FR"}}')).toBe('zh-CN')
    expect(parseUserLocale('{}')).toBe('zh-CN')
    expect(parseUserLocale('not json')).toBe('zh-CN')
    expect(parseUserLocale(null)).toBe('zh-CN')
    expect(parseUserLocale(undefined)).toBe('zh-CN')
  })
})

describe('buildSnapshot README locale', () => {
  it('uses the explicit locale and the right counts', async () => {
    const { env } = await createEnv('{"appearance":{"language":"en-US"}}')
    const zh = await readReadme(env, 'zh-CN')
    expect(zh).toContain('Inkstone Markdown 备份')
    expect(zh).toContain('笔记总数：3')
    expect(zh).toContain('活动：1')
    expect(zh).toContain('已归档：1')
    expect(zh).toContain('回收站：1')
    expect(zh).toContain('附件：0')

    const en = await readReadme(env, 'en-US')
    expect(en).toContain('Inkstone Markdown backup')
    expect(en).toContain('Total notes: 3')
  })

  it('falls back to the stored user language when locale is omitted', async () => {
    const { env } = await createEnv('{"appearance":{"language":"en-US"}}')
    expect(await readReadme(env)).toContain('Inkstone Markdown backup')
  })

  it('falls back to zh-CN when the user row is missing', async () => {
    const { sqlite, env } = await createEnv('{}')
    sqlite.exec('DELETE FROM users')
    expect(await readReadme(env)).toContain('Inkstone Markdown 备份')
  })

  it('treats an invalid locale as absent', async () => {
    const { env } = await createEnv('{"appearance":{"language":"en-US"}}')
    const text = await readReadme(env, 'fr-FR' as AppLocale)
    expect(text).toContain('Inkstone Markdown backup')
  })
})
