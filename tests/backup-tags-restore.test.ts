// @vitest-environment node
import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initializeDatabase } from '../src/worker/db/schema'
import { restoreBackupTags } from '../src/worker/routes/transfer'
import { MARKDOWN_BACKUP_FORMAT, MARKDOWN_BACKUP_VERSION } from '../src/shared/backup-format'
import type { MarkdownBackupTagEntry } from '../src/shared/backup-format'
import type { Env } from '../src/worker/env'

/**
 * 备份恢复只补标签的展示属性（颜色、手动标记）。
 *
 * 标签与笔记的关联由正文 `#tag` 派生，恢复笔记时就已重建，所以这里只测元数据合并。
 */

const userId = 'user-1'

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

function manifest(tags: MarkdownBackupTagEntry[]) {
  return {
    format: MARKDOWN_BACKUP_FORMAT,
    version: MARKDOWN_BACKUP_VERSION,
    appVersion: '1.0.0',
    createdAt: '2026-12-13T00:00:00.000Z',
    snapshot: '20261213-000000-000',
    notes: [],
    attachments: [],
    tags,
  }
}

/** 直接插一行标签，模拟「笔记落库时由正文 #tag 派生」的既有行。 */
function seedTag(name: string, color: string | null, isManual: number) {
  sqlite
    .prepare('INSERT INTO tags (id, user_id, name, color, is_manual, created_at) VALUES (?, ?, ?, ?, ?, 1)')
    .run(`tag-${name}`, userId, name, color, isManual)
}

function readTag(name: string): { color: string | null; is_manual: number } | undefined {
  return sqlite
    .prepare('SELECT color, is_manual FROM tags WHERE user_id = ? AND name = ?')
    .get(userId, name) as { color: string | null; is_manual: number } | undefined
}

beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto)
  sqlite = new DatabaseSync(':memory:')
  db = makeDb(sqlite)
  await initializeDatabase({ DB: db, APP_NAME: 'Inkstone' } as unknown as Env)
  sqlite.exec(`INSERT INTO users (id, username, password_hash, login, name, avatar_url, role, settings, created_at, last_seen_at)
    VALUES ('${userId}', 'admin', 'x', 'admin', 'Admin', '', 'owner', '{}', 1, 1)`)
})

describe('restoreBackupTags', () => {
  it('把备份里的颜色补到已存在的同名标签上', async () => {
    seedTag('getting-started', null, 0)

    await restoreBackupTags(db, userId, manifest([
      { name: 'getting-started', color: '#3B82F6', isManual: true },
    ]))

    expect(readTag('getting-started')).toEqual({ color: '#3b82f6', is_manual: 1 })
  })

  it('已有颜色不被备份覆盖', async () => {
    seedTag('design', '#111111', 1)

    await restoreBackupTags(db, userId, manifest([
      { name: 'design', color: '#999999', isManual: true },
    ]))

    expect(readTag('design')?.color).toBe('#111111')
  })

  it('is_manual 只升不降：备份里的自动标记不降级已有的人工标签', async () => {
    seedTag('手动', null, 1)

    await restoreBackupTags(db, userId, manifest([
      { name: '手动', color: null, isManual: false },
    ]))

    expect(readTag('手动')?.is_manual).toBe(1)
  })

  it('备份里没有的标签才会新建，且按备份的 isManual 落库', async () => {
    await restoreBackupTags(db, userId, manifest([
      { name: '仅备份有', color: null, isManual: false },
    ]))

    expect(readTag('仅备份有')?.is_manual).toBe(0)
  })

  it('标签名大小写不同也算同一个，不重复插入', async () => {
    seedTag('Inkstone', null, 0)

    await restoreBackupTags(db, userId, manifest([
      { name: 'inkstone', color: '#3b82f6', isManual: false },
    ]))

    const { count } = sqlite
      .prepare('SELECT COUNT(*) AS count FROM tags WHERE user_id = ?')
      .get(userId) as { count: number }
    expect(count).toBe(1)
    expect(readTag('Inkstone')?.color).toBe('#3b82f6')
  })

  it('manifest 没有 tags 字段时什么都不做', async () => {
    seedTag('原有', '#111111', 1)

    await restoreBackupTags(db, userId, {
      format: MARKDOWN_BACKUP_FORMAT,
      version: MARKDOWN_BACKUP_VERSION,
      appVersion: '1.0.0',
      createdAt: '2026-12-13T00:00:00.000Z',
      snapshot: '20261213-000000-000',
      notes: [],
      attachments: [],
    })

    expect(readTag('原有')?.color).toBe('#111111')
  })
})
