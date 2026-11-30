// @vitest-environment node
import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { initializeDatabase } from '../src/worker/db/schema'
import { notesRoutes } from '../src/worker/routes/notes'
import { foldersRoutes } from '../src/worker/routes/folders'
import { applyFolderDefaultsToNotes, setFolderNoteFlags } from '../src/worker/summary/policy'
import type { AppBindings, Env } from '../src/worker/env'

const userId = 'user-1'
const folderId = 'a'.repeat(26)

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
      // 与真实 D1 一致：按顺序返回每条语句的结果（notes 路由会读第一条的 meta.changes）。
      const results: unknown[] = []
      for (const statement of list) results.push(await statement.run())
      return results
    },
  } as unknown as D1Database
}

function buildApp() {
  const app = new Hono<AppBindings>()
  app.use('*', async (c, next) => {
    c.set('userId', userId)
    c.set('database', { ftsEnabled: false })
    c.set('user', { settingsRaw: '{}' } as AppBindings['Variables']['user'])
    await next()
  })
  app.route('/api/notes', notesRoutes)
  app.route('/api/folders', foldersRoutes)
  return app
}

function post(path: string, body?: unknown) {
  return buildApp().request(
    path,
    {
      method: 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
    },
    { DB: db, APP_NAME: 'Inkstone' } as AppBindings['Bindings'],
    { waitUntil() {}, passThroughOnException() {} } as ExecutionContext,
  )
}

function storedFlags(noteId: string) {
  return sqlite
    .prepare(`SELECT * FROM note_ai_settings WHERE note_id = ? AND user_id = ?`)
    .get(noteId, userId) as Record<string, number | null> | undefined
}

function storedFolderFlags(id: string) {
  return sqlite
    .prepare(`SELECT * FROM folder_note_settings WHERE folder_id = ? AND user_id = ?`)
    .get(id, userId) as Record<string, number | null> | undefined
}

beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto)
  sqlite = new DatabaseSync(':memory:')
  db = makeDb(sqlite)
  await initializeDatabase({ DB: db, APP_NAME: 'Inkstone' } as unknown as Env)
  sqlite.exec(`INSERT INTO users (id, username, password_hash, login, name, avatar_url, role, settings, created_at, last_seen_at)
    VALUES ('${userId}', 'admin', 'x', 'admin', 'Admin', '', 'owner', '{}', 1, 1)`)
  sqlite.exec(`INSERT INTO folders (id, user_id, parent_id, name, position, created_at, updated_at)
    VALUES ('${folderId}', '${userId}', NULL, '私密', 1000, 1, 1)`)
})

describe('跟随父文件夹', () => {
  const childId = 'd'.repeat(26)
  const grandChildId = 'e'.repeat(26)

  function addFolders() {
    sqlite.exec(`INSERT INTO folders (id, user_id, parent_id, name, position, created_at, updated_at)
      VALUES ('${childId}', '${userId}', '${folderId}', '子', 1000, 1, 1)`)
    sqlite.exec(`INSERT INTO folders (id, user_id, parent_id, name, position, created_at, updated_at)
      VALUES ('${grandChildId}', '${userId}', '${childId}', '孙', 1000, 1, 1)`)
  }

  it('没有自己的设置行时沿父级穿透取生效值', async () => {
    const { resolveFolderNoteSettings } = await import('../src/worker/summary/policy')
    addFolders()
    await setFolderNoteFlags(db, userId, folderId, { aiEnabled: false })
    expect(await resolveFolderNoteSettings(db, userId, grandChildId)).toMatchObject({ aiEnabled: false })
  })

  it('子级有自己的设置时不再向上找', async () => {
    const { resolveFolderNoteSettings } = await import('../src/worker/summary/policy')
    addFolders()
    await setFolderNoteFlags(db, userId, folderId, { aiEnabled: false })
    await setFolderNoteFlags(db, userId, childId, { aiEnabled: true })
    expect(await resolveFolderNoteSettings(db, userId, childId)).toMatchObject({ aiEnabled: true })
    // 孙级仍然跟随最近的那个有设置的祖先。
    expect(await resolveFolderNoteSettings(db, userId, grandChildId)).toMatchObject({ aiEnabled: true })
  })

  it('脱离跟随时用父级生效值播种', async () => {
    const { updateFolderNoteSettings } = await import('../src/worker/summary/policy')
    addFolders()
    await setFolderNoteFlags(db, userId, folderId, { aiEnabled: false, summaryEnabled: true })
    const seeded = await updateFolderNoteSettings(db, userId, childId, { followParent: false })
    expect(seeded).toMatchObject({ aiEnabled: false, summaryEnabled: true })
    expect(storedFolderFlags(childId)?.ai_enabled).toBe(0)
  })

  it('切回跟随时删掉自己的设置行', async () => {
    const { updateFolderNoteSettings } = await import('../src/worker/summary/policy')
    addFolders()
    await setFolderNoteFlags(db, userId, childId, { aiEnabled: false })
    expect(await updateFolderNoteSettings(db, userId, childId, { followParent: true })).toBeNull()
    expect(storedFolderFlags(childId)).toBeUndefined()
  })

  it('新建笔记使用生效值而不是直接父文件夹自身值', async () => {
    addFolders()
    await setFolderNoteFlags(db, userId, folderId, { aiEnabled: false })
    const response = await post('/api/notes', { title: '孙笔记', content: '正文', folderId: grandChildId })
    const note = await response.json() as { id: string }
    expect(storedFlags(note.id)?.ai_enabled).toBe(0)
  })

  it('不跟随但值全空时不再向上继承', async () => {
    const { resolveFolderNoteSettings, setFolderNoteFlags: setFlags } = await import('../src/worker/summary/policy')
    addFolders()
    await setFlags(db, userId, folderId, { aiEnabled: false })
    // 空 patch + keepOnEmpty：模拟「脱离跟随但什么都不指定」。
    await setFlags(db, userId, childId, {}, { keepOnEmpty: true })
    expect(await resolveFolderNoteSettings(db, userId, childId)).toEqual({
      summaryEnabled: null,
      aiMode: null,
      autoGenerate: null,
      aiEnabled: null,
      aiSearchEnabled: null,
    })
  })
})

describe('文件夹默认笔记设置', () => {
  it('新建笔记继承文件夹默认值', async () => {
    await setFolderNoteFlags(db, userId, folderId, { aiEnabled: false, aiSearchEnabled: false })
    const response = await post('/api/notes', { title: '新笔记', content: '正文', folderId })
    expect(response.status).toBe(201)
    const note = await response.json() as { id: string }
    const flags = storedFlags(note.id)
    expect(flags?.ai_enabled).toBe(0)
    expect(flags?.ai_search_enabled).toBe(0)
    // 未指定的字段保持笔记级默认。
    expect(flags?.auto_mode).toBe('inherit')
  })

  it('显式传入的设置优先于文件夹默认', async () => {
    await setFolderNoteFlags(db, userId, folderId, { aiEnabled: false })
    const response = await post('/api/notes', {
      title: '新笔记',
      content: '正文',
      folderId,
      noteSettings: { aiEnabled: true },
    })
    const note = await response.json() as { id: string }
    expect(storedFlags(note.id)?.ai_enabled).toBe(1)
  })

  it('文件夹没有默认值时不为笔记写设置行', async () => {
    const response = await post('/api/notes', { title: '新笔记', content: '正文', folderId })
    const note = await response.json() as { id: string }
    expect(storedFlags(note.id)).toBeUndefined()
  })

  it('应用到现有笔记只补没有设置行的那部分', async () => {
    const first = await post('/api/notes', { title: 'A', content: '正文', folderId })
    const second = await post('/api/notes', { title: 'B', content: '正文', folderId })
    const firstId = (await first.json() as { id: string }).id
    const secondId = (await second.json() as { id: string }).id
    // 第二篇已经有用户自己的设置，不能被覆盖。
    sqlite.exec(`INSERT INTO note_ai_settings
      (note_id, user_id, auto_mode, auto_generate, summary_enabled, ai_enabled, ai_search_enabled, updated_at)
      VALUES ('${secondId}', '${userId}', 'inherit', NULL, NULL, 1, 1, 1)`)

    const applied = await applyFolderDefaultsToNotes(
      db,
      userId,
      { summaryEnabled: null, aiMode: null, autoGenerate: null, aiEnabled: false, aiSearchEnabled: null },
      [firstId, secondId],
    )
    expect(applied).toBe(1)
    expect(storedFlags(firstId)?.ai_enabled).toBe(0)
    expect(storedFlags(secondId)?.ai_enabled).toBe(1)
  })

  it('全部字段清空后删除设置行', async () => {
    await setFolderNoteFlags(db, userId, folderId, { aiEnabled: false })
    const cleared = await setFolderNoteFlags(db, userId, folderId, { aiEnabled: null })
    expect(cleared).toBeNull()
    const row = sqlite
      .prepare(`SELECT 1 AS present FROM folder_note_settings WHERE folder_id = ?`)
      .get(folderId)
    expect(row).toBeUndefined()
  })

  it('列表与同步接口都能拿到设置（否则同步会把客户端设置冲掉）', async () => {
    const { attachFolderNoteSettings, computeEffectiveFolderSettings, loadAllFolderNoteSettings } = await import('../src/worker/summary/policy')
    await setFolderNoteFlags(db, userId, folderId, { aiEnabled: false, summaryEnabled: true })
    const own = await loadAllFolderNoteSettings(db, userId)
    expect(own.get(folderId)?.aiEnabled).toBe(false)
    const effective = computeEffectiveFolderSettings([{ id: folderId, parentId: null }], own)
    const attached = attachFolderNoteSettings(
      { id: folderId, parentId: null, name: '私密', icon: null, color: null, position: 1, createdAt: 1, updatedAt: 1 },
      own,
      effective,
    )
    expect(attached.noteSettings?.summaryEnabled).toBe(true)
    expect(attached.noteSettings?.aiEnabled).toBe(false)
    expect(attached.noteSettingsEffective?.aiEnabled).toBe(false)
  })
})
