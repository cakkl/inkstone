// @vitest-environment node
import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initializeDatabase } from '../src/worker/db/schema'
import { buildSnapshot } from '../src/worker/backup/snapshot'
import { transferRoutes } from '../src/worker/routes/transfer'
import { errorResponse } from '../src/worker/lib/errors'
import {
  MARKDOWN_BACKUP_FORMAT,
  MARKDOWN_BACKUP_VERSION,
  parseMarkdownBackupManifest,
  type MarkdownBackupManifest,
} from '../src/shared/backup-format'
import type { AppBindings, Env } from '../src/worker/env'

/** 编号 61：备份带置顶 / 星标、文件夹外观、AI 设置；旧备份不得覆盖本地值。 */

const sourceUser = 'user-src'
const targetUser = 'user-dst'
const noteId = '01j00000000000000000000001'
const noteId2 = '01j00000000000000000000002'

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

async function createDb(): Promise<{ sqlite: DatabaseSync; env: Env }> {
  const sqlite = new DatabaseSync(':memory:')
  const db = makeD1(sqlite)
  await initializeDatabase({ DB: db, APP_NAME: 'Inkstone' } as unknown as Env)
  return { sqlite, env: { DB: db, APP_NAME: 'Inkstone' } as unknown as Env }
}

function seedSource(sqlite: DatabaseSync): void {
  sqlite.exec(`INSERT INTO users (id, username, password_hash, login, name, avatar_url, role, settings, created_at, last_seen_at)
    VALUES ('${sourceUser}', 'src', 'x', 'src', 'Src', '', 'owner', '{}', 1, 1)`)
  sqlite.exec(`INSERT INTO folders (id, user_id, parent_id, name, icon, color, position, created_at, updated_at)
    VALUES ('01jfolder0000000000000001', '${sourceUser}', NULL, '项目', '📁', '#dc2626', 10, 1, 2)`)
  sqlite.exec(`INSERT INTO folders (id, user_id, parent_id, name, icon, color, position, created_at, updated_at)
    VALUES ('01jfolder0000000000000002', '${sourceUser}', '01jfolder0000000000000001', '子目录', NULL, '#059669', 5, 1, 2)`)
  sqlite.exec(`INSERT INTO notes (id, user_id, folder_id, title, title_key, content, excerpt, rev, word_count, char_count,
      is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at)
    VALUES ('${noteId}', '${sourceUser}', '01jfolder0000000000000001', '甲', '甲', '# 甲\\n正文', '', 1, 1, 1, 1, 1, 0, 42.5, 'h', 1, 2)`)
  sqlite.exec(`INSERT INTO notes (id, user_id, folder_id, title, title_key, content, excerpt, rev, word_count, char_count,
      is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at)
    VALUES ('${noteId2}', '${sourceUser}', NULL, '乙', '乙', '# 乙\\n正文', '', 1, 1, 1, 0, 0, 0, 3, 'h', 1, 2)`)
  sqlite.exec(`INSERT INTO note_ai_settings
      (note_id, user_id, auto_mode, auto_generate, summary_enabled, ai_enabled, ai_search_enabled, updated_at)
    VALUES ('${noteId}', '${sourceUser}', 'disabled', 1, 0, 0, 1, 5)`)
  sqlite.exec(`INSERT INTO folder_note_settings
      (folder_id, user_id, summary_enabled, auto_mode, auto_generate, ai_enabled, ai_search_enabled, updated_at)
    VALUES ('01jfolder0000000000000001', '${sourceUser}', 1, 'enabled', NULL, 0, NULL, 7)`)
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  const reader = stream.getReader()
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
  return out
}

async function snapshotManifest(env: Env): Promise<{
  manifest: MarkdownBackupManifest
  notes: { path: string; bytes: Uint8Array }[]
}> {
  const snapshot = await buildSnapshot(env, sourceUser)
  const manifest = JSON.parse(
    new TextDecoder().decode(await readAll(await snapshot.manifestFile.open())),
  ) as MarkdownBackupManifest
  const notes: { path: string; bytes: Uint8Array }[] = []
  for (const file of snapshot.payloadFiles) {
    if (file.kind !== 'note') continue
    notes.push({ path: file.path, bytes: await readAll(await file.open()) })
  }
  return { manifest, notes }
}

function importApp(userId: string): Hono<AppBindings> {
  const app = new Hono<AppBindings>()
  app.onError((err, c) => errorResponse(c, err))
  app.use('*', async (c, next) => {
    c.set('userId', userId)
    c.set('database', { ftsEnabled: false })
    c.set('user', {
      id: userId,
      username: 'dst',
      login: 'dst',
      name: 'Dst',
      avatarUrl: '',
      role: 'owner',
      createdAt: 1,
      settingsRaw: '{}',
    })
    await next()
  })
  app.route('/api', transferRoutes)
  return app
}

async function postImport(
  env: Env,
  userId: string,
  manifest: MarkdownBackupManifest,
  files: { path: string; bytes: Uint8Array }[],
): Promise<{ status: number; body: Record<string, unknown> }> {
  const form = new FormData()
  form.append('backupManifest', JSON.stringify(manifest))
  form.append('conflict', 'newer')
  form.append('backupPaths', JSON.stringify(files.map((file) => file.path)))
  for (const file of files) {
    form.append('file', new File([file.bytes as BlobPart], file.path.split('/').at(-1) ?? 'note.md'))
  }
  const response = await importApp(userId).request(
    'http://localhost/api/import',
    { method: 'POST', body: form },
    env,
    { waitUntil() {}, passThroughOnException() {} } as ExecutionContext,
  )
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
})

const hash = 'b'.repeat(64)
const baseNote = {
  id: noteId,
  path: `notes/测试--${noteId.slice(-8)}.md`,
  title: '测试',
  folder: [] as string[],
  attachmentHashes: [] as string[],
  state: 'notes' as const,
  archived: false,
  bytes: 10,
  sha256: hash,
  createdAt: 1,
  updatedAt: 2,
  deletedAt: null,
}

const baseManifest = {
  format: MARKDOWN_BACKUP_FORMAT,
  version: MARKDOWN_BACKUP_VERSION,
  appVersion: '1.0.0',
  createdAt: '2026-12-22T00:00:00.000Z',
  snapshot: '20261222-000000-000',
  notes: [baseNote],
  attachments: [],
}

describe('backup manifest recommended fields', () => {
  it('accepts an old manifest without the new fields', () => {
    const parsed = parseMarkdownBackupManifest({ ...baseManifest })
    expect(parsed).not.toBeNull()
    expect(parsed!.notes[0]!.isPinned).toBeUndefined()
    expect(parsed!.notes[0]!.aiSettings).toBeUndefined()
    expect(parsed!.folders).toBeUndefined()
    expect(parsed!.folderSettings).toBeUndefined()
  })

  it('keeps pinned / starred / position / aiSettings on notes', () => {
    const aiSettings = {
      summaryEnabled: false,
      aiMode: 'disabled',
      autoGenerate: true,
      aiEnabled: false,
      aiSearchEnabled: true,
    }
    const parsed = parseMarkdownBackupManifest({
      ...baseManifest,
      notes: [{ ...baseNote, isPinned: true, isStarred: true, position: 42.5, aiSettings }],
    })
    expect(parsed?.notes[0]).toMatchObject({
      isPinned: true,
      isStarred: true,
      position: 42.5,
      aiSettings,
    })
  })

  it('keeps folders and folderSettings', () => {
    const folders = [
      { path: ['项目'], icon: '📁', color: '#dc2626', position: 10 },
      { path: ['项目', '子目录'], icon: null, color: '#059669', position: 5 },
    ]
    const folderSettings = [{
      path: ['项目'],
      summaryEnabled: true,
      aiMode: 'enabled',
      autoGenerate: null,
      aiEnabled: false,
      aiSearchEnabled: null,
    }]
    const parsed = parseMarkdownBackupManifest({ ...baseManifest, folders, folderSettings })
    expect(parsed?.folders).toEqual(folders)
    expect(parsed?.folderSettings).toEqual(folderSettings)
  })

  it('rejects invalid optional note fields', () => {
    for (const patch of [
      { isPinned: 'yes' },
      { isStarred: 1 },
      { position: Number.NaN },
      { aiSettings: { summaryEnabled: false } },
      { aiSettings: { summaryEnabled: false, aiMode: 'auto', autoGenerate: null, aiEnabled: true, aiSearchEnabled: true } },
      { aiSettings: { summaryEnabled: false, aiMode: 'inherit', autoGenerate: null, aiEnabled: 'yes', aiSearchEnabled: true } },
    ]) {
      expect(parseMarkdownBackupManifest({ ...baseManifest, notes: [{ ...baseNote, ...patch }] })).toBeNull()
    }
  })

  it('rejects invalid folders and folderSettings', () => {
    const folder = { path: ['项目'], icon: null, color: null, position: 1 }
    for (const folders of [
      [folder, { ...folder, path: ['项目'] }],
      [{ ...folder, color: 'red' }],
      [{ ...folder, icon: '123456789' }],
      [{ ...folder, path: [] }],
      [{ ...folder, path: ['a/b'] }],
    ]) {
      expect(parseMarkdownBackupManifest({ ...baseManifest, folders })).toBeNull()
    }
    const setting = {
      path: ['项目'],
      summaryEnabled: null,
      aiMode: null,
      autoGenerate: null,
      aiEnabled: null,
      aiSearchEnabled: null,
    }
    for (const folderSettings of [
      [setting, { ...setting }],
      [{ ...setting, aiMode: 'inherit' }],
      [{ ...setting, aiEnabled: 'yes' }],
    ]) {
      expect(parseMarkdownBackupManifest({ ...baseManifest, folderSettings })).toBeNull()
    }
  })
})

describe('buildSnapshot records recommended fields', () => {
  it('includes note flags, AI settings, folders and folder settings', async () => {
    const { sqlite, env } = await createDb()
    seedSource(sqlite)
    const { manifest } = await snapshotManifest(env)

    const first = manifest.notes.find((note) => note.id === noteId)!
    const second = manifest.notes.find((note) => note.id === noteId2)!
    expect(first.isPinned).toBe(true)
    expect(first.isStarred).toBe(true)
    expect(first.position).toBe(42.5)
    expect(first.aiSettings).toEqual({
      summaryEnabled: false,
      aiMode: 'disabled',
      autoGenerate: true,
      aiEnabled: false,
      aiSearchEnabled: true,
    })
    // 没有设置行的笔记不写 aiSettings。
    expect(second.aiSettings).toBeUndefined()
    expect(second.isPinned).toBe(false)

    expect(manifest.folders).toEqual([
      { path: ['项目'], icon: '📁', color: '#dc2626', position: 10 },
      { path: ['项目', '子目录'], icon: null, color: '#059669', position: 5 },
    ])
    expect(manifest.folderSettings).toEqual([{
      path: ['项目'],
      summaryEnabled: true,
      aiMode: 'enabled',
      autoGenerate: null,
      aiEnabled: false,
      aiSearchEnabled: null,
    }])
  })

  it('omits folderSettings when only empty defaults exist and drops deleted folders', async () => {
    const { sqlite, env } = await createDb()
    seedSource(sqlite)
    await env.DB.prepare('DELETE FROM folder_note_settings').run()
    await env.DB.prepare(
      `UPDATE folders SET deleted_at = 1 WHERE id = '01jfolder0000000000000002'`,
    ).run()
    const { manifest } = await snapshotManifest(env)
    expect(manifest.folderSettings).toBeUndefined()
    expect(manifest.folders?.some((folder) => folder.path.join('/') === '项目/子目录')).toBe(false)
  })
})

describe('restore round-trip', () => {
  it('restores note flags, folder appearance, note and folder AI settings', async () => {
    const source = await createDb()
    seedSource(source.sqlite)
    const { manifest, notes } = await snapshotManifest(source.env)

    const target = await createDb()
    const response = await postImport(target.env, targetUser, manifest, notes)
    expect(response.status, JSON.stringify(response.body)).toBe(200)

    const restoredNote = target.sqlite
      .prepare('SELECT is_pinned, is_starred, position FROM notes WHERE id = ?')
      .get(noteId) as { is_pinned: number; is_starred: number; position: number }
    expect(restoredNote).toEqual({ is_pinned: 1, is_starred: 1, position: 42.5 })

    const folder = target.sqlite
      .prepare('SELECT id, parent_id, icon, color, position FROM folders WHERE user_id = ? AND name = ?')
      .get(targetUser, '项目') as { id: string; parent_id: string | null; icon: string | null; color: string | null; position: number }
    expect(folder).toEqual({ id: folder.id, parent_id: null, icon: '📁', color: '#dc2626', position: 10 })
    const child = target.sqlite
      .prepare('SELECT parent_id, color, position FROM folders WHERE user_id = ? AND name = ?')
      .get(targetUser, '子目录') as { parent_id: string; color: string; position: number }
    expect(child).toEqual({ parent_id: folder.id, color: '#059669', position: 5 })

    const noteSettings = target.sqlite
      .prepare('SELECT auto_mode, auto_generate, summary_enabled, ai_enabled, ai_search_enabled FROM note_ai_settings WHERE note_id = ?')
      .get(noteId)
    expect(noteSettings).toEqual({
      auto_mode: 'disabled',
      auto_generate: 1,
      summary_enabled: 0,
      ai_enabled: 0,
      ai_search_enabled: 1,
    })
    expect(target.sqlite
      .prepare('SELECT 1 AS present FROM note_ai_settings WHERE note_id = ?')
      .get(noteId2)).toBeUndefined()

    const folderSettings = target.sqlite
      .prepare('SELECT summary_enabled, auto_mode, auto_generate, ai_enabled, ai_search_enabled FROM folder_note_settings WHERE folder_id = ?')
      .get(folder.id)
    expect(folderSettings).toEqual({
      summary_enabled: 1,
      auto_mode: 'enabled',
      auto_generate: null,
      ai_enabled: 0,
      ai_search_enabled: null,
    })
  })

  it('does not overwrite local values when restoring an old manifest', async () => {
    const source = await createDb()
    seedSource(source.sqlite)
    const { manifest, notes } = await snapshotManifest(source.env)

    const target = await createDb()
    expect((await postImport(target.env, targetUser, manifest, notes)).status).toBe(200)

    // 改成本地另一套值：旧备份还原后必须保持这些值。
    target.sqlite.prepare('UPDATE notes SET is_pinned = 0, is_starred = 0, position = 99 WHERE id = ?').run(noteId)
    target.sqlite.prepare(
      `UPDATE note_ai_settings SET summary_enabled = 1, auto_mode = 'enabled', ai_enabled = 1, ai_search_enabled = 1
        WHERE note_id = ?`,
    ).run(noteId)
    target.sqlite.prepare(`UPDATE folders SET icon = NULL, color = NULL, position = 1 WHERE name = '项目'`).run()
    target.sqlite.prepare(`UPDATE folder_note_settings SET summary_enabled = 0, auto_mode = NULL`).run()

    const { isPinned: _a, isStarred: _b, position: _c, aiSettings: _d, ...oldNote } = manifest.notes.find(
      (note) => note.id === noteId,
    )!
    const oldManifest: MarkdownBackupManifest = {
      format: manifest.format,
      version: manifest.version,
      appVersion: manifest.appVersion,
      createdAt: manifest.createdAt,
      snapshot: manifest.snapshot,
      // 让旧备份的时间戳更新，确保走「更新」分支而不是直接跳过。
      notes: [{ ...oldNote, updatedAt: Date.now() + 10_000 }],
      attachments: [],
    }
    const result = await postImport(
      target.env,
      targetUser,
      oldManifest,
      notes.filter((note) => note.path === oldNote.path),
    )
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    expect(result.body.updatedNotes).toBe(1)

    const keptNote = target.sqlite
      .prepare('SELECT is_pinned, is_starred, position FROM notes WHERE id = ?')
      .get(noteId)
    expect(keptNote).toEqual({ is_pinned: 0, is_starred: 0, position: 99 })

    const keptSettings = target.sqlite
      .prepare('SELECT summary_enabled, auto_mode, ai_enabled, ai_search_enabled FROM note_ai_settings WHERE note_id = ?')
      .get(noteId)
    expect(keptSettings).toEqual({
      summary_enabled: 1,
      auto_mode: 'enabled',
      ai_enabled: 1,
      ai_search_enabled: 1,
    })

    const keptFolder = target.sqlite
      .prepare(`SELECT icon, color, position FROM folders WHERE user_id = ? AND name = '项目'`)
      .get(targetUser)
    expect(keptFolder).toEqual({ icon: null, color: null, position: 1 })

    const keptFolderSettings = target.sqlite
      .prepare('SELECT summary_enabled, auto_mode FROM folder_note_settings')
      .get()
    expect(keptFolderSettings).toEqual({ summary_enabled: 0, auto_mode: null })
  })
})
