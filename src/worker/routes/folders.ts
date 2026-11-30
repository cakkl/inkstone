import { Hono } from 'hono'
import { LIMITS } from '@shared/constants'
import { organizerColorOrNull } from '@shared/organizer-colors'
import { truncateText } from '@shared/text-utils'
import type { Folder, FolderNoteSettings } from '@shared/types'
import type { AppBindings } from '../env'
import { toFolder, type FolderRow } from '../db/rows'
import { FTS_QUEUE_CONFLICT_SQL } from '../db/writes'
import { ApiError } from '../lib/errors'
import { isValidId, newId } from '../lib/id'
import { broadcastCursor } from '../lib/notify'
import { JSON_BODY_LIMITS, readJson } from '../lib/request'
import { requireAuth } from '../middleware/auth'
import { aiDeleteNeededSql } from '../mcp/ai-search'
import {
  applyFolderDefaultsToNotes,
  attachFolderNoteSettings,
  computeEffectiveFolderSettings,
  loadAllFolderNoteSettings,
  resolveFolderNoteSettings,
  updateFolderNoteSettings,
} from '../summary/policy'

export const foldersRoutes = new Hono<AppBindings>()

foldersRoutes.use('*', requireAuth)

const FOLDER_SELECT = `f.id, f.parent_id, f.name, f.icon, f.color, f.position, f.created_at, f.updated_at`

foldersRoutes.get('/', async (c) => {
  const userId = c.get('userId')
  const [{ results }, own] = await Promise.all([
    c.env.DB.prepare(
      `SELECT ${FOLDER_SELECT} FROM folders f
        WHERE f.user_id = ?1 AND f.deleted_at IS NULL
        ORDER BY f.position ASC, f.created_at ASC, f.id ASC`,
    )
      .bind(userId)
      .all<FolderRow>(),
    loadAllFolderNoteSettings(c.env.DB, userId),
  ])
  const effective = computeEffectiveFolderSettings(
    results.map((row) => ({ id: row.id, parentId: row.parent_id })),
    own,
  )
  return c.json({
    folders: results.map((row) => attachFolderNoteSettings(toFolder(row), own, effective)),
  })
})

foldersRoutes.post('/', async (c) => {
  const userId = c.get('userId')
  const body = await readJson<{
    id?: string
    name?: string
    parentId?: string | null
    icon?: string | null
    color?: string | null
  }>(c, JSON_BODY_LIMITS.small)

  if (body.name !== undefined && typeof body.name !== 'string') {
    throw ApiError.badRequest('name must be a string')
  }
  if (body.parentId !== undefined && body.parentId !== null && typeof body.parentId !== 'string') {
    throw ApiError.badRequest('parentId must be a string or null')
  }
  if (body.icon !== undefined && body.icon !== null && typeof body.icon !== 'string') {
    throw ApiError.badRequest('icon must be a string or null')
  }
  if (body.color !== undefined && body.color !== null && !organizerColorOrNull(body.color)) {
    throw ApiError.badRequest('Folder color is not supported')
  }
  if (body.id !== undefined && !isValidId(body.id)) {
    throw ApiError.badRequest('id must be a valid folder id')
  }
  const id = body.id ?? newId()
  if (body.id) {
    const existing = await c.env.DB.prepare(
      `SELECT ${FOLDER_SELECT} FROM folders f WHERE f.id = ?1 AND f.user_id = ?2 AND f.deleted_at IS NULL`,
    ).bind(id, userId).first<FolderRow>()
    if (existing) return c.json(toFolder(existing))
    const collision = await c.env.DB.prepare(`SELECT user_id FROM folders WHERE id = ?1`)
      .bind(id)
      .first<{ user_id: string }>()
    if (collision) throw ApiError.conflict('This folder id is already in use')
  }
  const graph = await loadFolderGraph(c.env.DB, userId)
  const parentId = validateParent(graph, body.parentId ?? null)
  const requestedName = (body.name ?? '').trim()
  const name = requestedName || availableFolderName(graph, parentId, "New folder")
  if (name.length > LIMITS.folderNameMaxLength) throw ApiError.badRequest('Folder name is too long')
  if (parentId && folderDepth(graph, parentId) >= LIMITS.folderDepthMax) {
    throw ApiError.badRequest(`Folder depth cannot exceed ${LIMITS.folderDepthMax} levels`)
  }

  const now = Date.now()
  const insert = c.env.DB.prepare(
    `WITH RECURSIVE ancestors(id, parent_id, depth) AS (
       SELECT id, parent_id, 1 FROM folders
        WHERE id = ?3 AND user_id = ?2 AND deleted_at IS NULL
       UNION ALL
       SELECT f.id, f.parent_id, a.depth + 1
         FROM folders f JOIN ancestors a ON f.id = a.parent_id
        WHERE f.user_id = ?2 AND f.deleted_at IS NULL AND a.depth < ?9
     )
     INSERT OR IGNORE INTO folders (id, user_id, parent_id, name, icon, color, position, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6,
            COALESCE((SELECT MAX(position) FROM folders
                       WHERE user_id = ?2 AND parent_id IS ?3 AND deleted_at IS NULL), 0) + 1000,
            ?7, ?7
      WHERE (?3 IS NULL OR EXISTS (
               SELECT 1 FROM folders WHERE id = ?3 AND user_id = ?2 AND deleted_at IS NULL
             ))
        AND COALESCE((SELECT MAX(depth) FROM ancestors), 0) < ?8`,
  ).bind(
    id,
    userId,
    parentId,
    name,
    body.icon ? truncateText(body.icon, 8) || null : null,
    organizerColorOrNull(body.color),
    now,
    LIMITS.folderDepthMax,
    LIMITS.folderDepthMax + 1,
  )
  const change = c.env.DB.prepare(
    `INSERT INTO changes (user_id, entity, entity_id, op, at)
     SELECT ?1, 'folder', ?2, 'upsert', ?3
      WHERE EXISTS (SELECT 1 FROM folders WHERE id = ?2 AND user_id = ?1)`,
  ).bind(userId, id, now)
  const [created] = await c.env.DB.batch([insert, change])
  if (!created?.meta.changes) throw ApiError.conflict('The parent folder changed or a sibling already uses this name')
  await broadcastCursor(c)
  return c.json(await loadFolder(c.env.DB, userId, id), 201)
})

foldersRoutes.patch('/:id', async (c) => {
  const userId = c.get('userId')
  const id = c.req.param('id')
  const body = await readJson<{
    name?: string
    parentId?: string | null
    beforeId?: string | null
    icon?: string | null
    color?: string | null
    noteSettings?: {
      followParent?: boolean
      summaryEnabled?: boolean | null
      aiMode?: string | null
      autoGenerate?: boolean | null
      aiEnabled?: boolean | null
      aiSearchEnabled?: boolean | null
    }
  }>(c, JSON_BODY_LIMITS.small)

  const existing = await c.env.DB.prepare(
    `SELECT id, parent_id, updated_at FROM folders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`,
  )
    .bind(id, userId)
    .first<{ id: string; parent_id: string | null; updated_at: number }>()
  if (!existing) throw ApiError.notFound('Folder not found')

  // 笔记默认设置与文件夹属性互不依赖，先落它；失败时不需要回滚已改的文件夹。
  const settingsChanged = body.noteSettings !== undefined
  if (settingsChanged) {
    if (!body.noteSettings || typeof body.noteSettings !== 'object') {
      throw ApiError.badRequest('noteSettings must be an object')
    }
    const { followParent, ...rest } = body.noteSettings
    if (followParent !== undefined && typeof followParent !== 'boolean') {
      throw ApiError.badRequest('followParent must be a boolean')
    }
    await updateFolderNoteSettings(c.env.DB, userId, id, {
      ...(followParent !== undefined ? { followParent } : {}),
      patch: parseFolderNoteSettingsPatch(rest),
    })
  }

  const sets: string[] = []
  const binds: unknown[] = []

  if (body.name !== undefined && typeof body.name !== 'string') {
    throw ApiError.badRequest('name must be a string')
  }
  if (body.parentId !== undefined && body.parentId !== null && typeof body.parentId !== 'string') {
    throw ApiError.badRequest('parentId must be a string or null')
  }
  if (body.beforeId !== undefined && body.beforeId !== null && typeof body.beforeId !== 'string') {
    throw ApiError.badRequest('beforeId must be a string or null')
  }
  if (body.beforeId !== undefined && body.parentId === undefined) {
    throw ApiError.badRequest('parentId is required when reordering a folder')
  }
  if (body.beforeId === id) throw ApiError.badRequest('A folder cannot be placed before itself')
  if (body.icon !== undefined && body.icon !== null && typeof body.icon !== 'string') {
    throw ApiError.badRequest('icon must be a string or null')
  }
  if (typeof body.name === 'string') {
    const name = body.name.trim()
    if (!name) throw ApiError.badRequest('Folder name cannot be empty')
    if (name.length > LIMITS.folderNameMaxLength) throw ApiError.badRequest('Folder name is too long')
    binds.push(name)
    sets.push(`name = ?${binds.length}`)
  }
  if (body.icon !== undefined) {
    binds.push(body.icon ? truncateText(body.icon, 8) : null)
    sets.push(`icon = ?${binds.length}`)
  }
  if (body.color !== undefined) {
    if (body.color !== null && !organizerColorOrNull(body.color)) {
      throw ApiError.badRequest('Folder color is not supported')
    }
    binds.push(organizerColorOrNull(body.color))
    sets.push(`color = ?${binds.length}`)
  }
  const graph = await loadFolderGraph(c.env.DB, userId)
  let parentId = existing.parent_id
  if (body.parentId !== undefined) {
    parentId = validateParent(graph, body.parentId, id)
    const nextDepth = (parentId ? folderDepth(graph, parentId) : 0) + subtreeHeight(graph, id)
    if (nextDepth > LIMITS.folderDepthMax) {
      throw ApiError.badRequest(`Folder depth cannot exceed ${LIMITS.folderDepthMax} levels`)
    }
    if (parentId !== existing.parent_id) {
      binds.push(parentId)
      sets.push(`parent_id = ?${binds.length}`)
    }
  }
  const parentChanged = parentId !== existing.parent_id
  const shouldPlace = body.beforeId !== undefined || parentChanged
  if (shouldPlace) {
    const position = await resolveFolderPosition(
      c.env.DB,
      userId,
      id,
      existing.parent_id,
      parentId,
      body.beforeId ?? null,
    )
    if (position !== null) {
      binds.push(position)
      sets.push(`position = ?${binds.length}`)
    }
  }
  if (!sets.length) {
    // 只改了笔记默认设置：也要 bump updated_at，否则客户端会把在途的旧同步当成「新数据」。
    if (settingsChanged) {
      const now = Date.now()
      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE folders SET updated_at = MAX(updated_at + 1, ?3)
            WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`,
        ).bind(id, userId, now),
        c.env.DB.prepare(
          `INSERT INTO changes (user_id, entity, entity_id, op, at) VALUES (?1, 'folder', ?2, 'upsert', ?3)`,
        ).bind(userId, id, now),
      ])
      await broadcastCursor(c)
    }
    return c.json(await loadFolder(c.env.DB, userId, id))
  }

  const updatedAt = Math.max(Date.now(), existing.updated_at + 1)
  binds.push(updatedAt)
  sets.push(`updated_at = ?${binds.length}`)
  const shiftedSets = sets.map((set) => set.replace(/\?(\d+)/g, (_m, n: string) => `?${Number(n) + 3}`))
  const update = c.env.DB.prepare(
    `WITH RECURSIVE
       descendants(id, depth) AS (
         SELECT id, 1 FROM folders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL
         UNION ALL
         SELECT f.id, d.depth + 1 FROM folders f JOIN descendants d ON f.parent_id = d.id
          WHERE f.user_id = ?2 AND f.deleted_at IS NULL AND d.depth < ?${binds.length + 5}
       ),
       ancestors(id, parent_id, depth) AS (
         SELECT id, parent_id, 1 FROM folders WHERE id = ?3 AND user_id = ?2 AND deleted_at IS NULL
         UNION ALL
         SELECT f.id, f.parent_id, a.depth + 1 FROM folders f JOIN ancestors a ON f.id = a.parent_id
          WHERE f.user_id = ?2 AND f.deleted_at IS NULL AND a.depth < ?${binds.length + 5}
       )
     UPDATE OR IGNORE folders SET ${shiftedSets.join(', ')}
      WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL
        AND updated_at = ?${binds.length + 4}
        AND (?3 IS NULL OR EXISTS (
          SELECT 1 FROM folders WHERE id = ?3 AND user_id = ?2 AND deleted_at IS NULL
        ))
        AND NOT EXISTS (SELECT 1 FROM descendants WHERE id = ?3)
        AND COALESCE((SELECT MAX(depth) FROM ancestors), 0)
            + COALESCE((SELECT MAX(depth) FROM descendants), 1) <= ?${binds.length + 5}
        AND (?${binds.length + 6} IS NULL OR EXISTS (
          SELECT 1 FROM folders before_folder
           WHERE before_folder.id = ?${binds.length + 6}
             AND before_folder.user_id = ?2 AND before_folder.parent_id IS ?3
             AND before_folder.deleted_at IS NULL
        ))`,
  ).bind(
    id,
    userId,
    parentId,
    ...binds,
    existing.updated_at,
    LIMITS.folderDepthMax,
    body.beforeId ?? null,
  )
  const change = c.env.DB.prepare(
    `INSERT INTO changes (user_id, entity, entity_id, op, at)
     SELECT ?1, 'folder', ?2, 'upsert', ?3
      WHERE EXISTS (SELECT 1 FROM folders WHERE id = ?2 AND user_id = ?1 AND updated_at = ?3)`,
  ).bind(userId, id, updatedAt)
  const [updated] = await c.env.DB.batch([update, change])
  if (!updated?.meta.changes) throw ApiError.conflict('The folder changed elsewhere or a sibling already uses this name')
  await broadcastCursor(c)
  return c.json(await loadFolder(c.env.DB, userId, id))
})

foldersRoutes.delete('/:id', async (c) => {
  const userId = c.get('userId')
  const id = c.req.param('id')
  const strategy = parseFolderDeleteStrategy(c.req.query('strategy'))
  const { ftsEnabled } = c.get('database')
  const now = Date.now()

  const row = await c.env.DB.prepare(
    `SELECT id, parent_id, position, updated_at FROM folders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`,
  )
    .bind(id, userId)
    .first<{ id: string; parent_id: string | null; position: number; updated_at: number }>()
  if (!row) throw ApiError.notFound('Folder not found')

  if (strategy === 'move-up') {
    const promotionOrder = await folderPromotionOrder(c.env.DB, userId, row)
    const promotionJson = JSON.stringify(promotionOrder)
    const guard = `EXISTS (SELECT 1 FROM folders
      WHERE id = ?1 AND user_id = ?2 AND updated_at = ?3 AND deleted_at IS NULL)
      AND NOT EXISTS (
        SELECT 1 FROM folders child
        JOIN folders sibling
          ON sibling.user_id = child.user_id
         AND sibling.parent_id IS (
           SELECT parent_id FROM folders WHERE id = ?1 AND user_id = ?2
         )
         AND lower(sibling.name) = lower(child.name)
         AND sibling.deleted_at IS NULL
         AND sibling.id != ?1
         AND sibling.id != child.id
       WHERE child.parent_id = ?1 AND child.user_id = ?2 AND child.deleted_at IS NULL
      )`
    const statements = [
      c.env.DB.prepare(
        `INSERT INTO changes (user_id, entity, entity_id, op, at)
         SELECT ?2, 'folder', json_extract(item.value, '$.id'), 'upsert', ?4
           FROM json_each(?5) item WHERE ${guard}`,
      ).bind(id, userId, row.updated_at, now, promotionJson),
      c.env.DB.prepare(
        `INSERT INTO changes (user_id, entity, entity_id, op, at)
         SELECT ?2, 'note', id, 'upsert', ?4 FROM notes
          WHERE folder_id = ?1 AND user_id = ?2 AND ${guard}`,
      ).bind(id, userId, row.updated_at, now),
      c.env.DB.prepare(
        `INSERT INTO changes (user_id, entity, entity_id, op, at)
         SELECT ?2, 'folder', ?1, 'delete', ?4 WHERE ${guard}`,
      ).bind(id, userId, row.updated_at, now),
      c.env.DB.prepare(
        `UPDATE folders SET deleted_at = ?4
          WHERE id = ?1 AND user_id = ?2 AND updated_at = ?3
            AND deleted_at IS NULL AND ${guard}`,
      ).bind(id, userId, row.updated_at, now),
      c.env.DB.prepare(
        `UPDATE folders SET
           parent_id = CASE WHEN parent_id = ?1 THEN ?4 ELSE parent_id END,
           position = COALESCE((
             SELECT json_extract(item.value, '$.position') FROM json_each(?6) item
              WHERE json_extract(item.value, '$.id') = folders.id
           ), position),
           updated_at = MAX(updated_at + 1, ?5)
          WHERE id IN (SELECT json_extract(item.value, '$.id') FROM json_each(?6) item)
            AND user_id = ?2 AND deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM folders
              WHERE id = ?1 AND user_id = ?2 AND updated_at = ?3 AND deleted_at = ?5)`,
      ).bind(id, userId, row.updated_at, row.parent_id, now, promotionJson),
      c.env.DB.prepare(
        `UPDATE notes SET folder_id = ?4, updated_at = MAX(updated_at + 1, ?5), rev = rev + 1
          WHERE folder_id = ?1 AND user_id = ?2
            AND EXISTS (SELECT 1 FROM folders
              WHERE id = ?1 AND user_id = ?2 AND updated_at = ?3 AND deleted_at = ?5)`,
      ).bind(id, userId, row.updated_at, row.parent_id, now),
      c.env.DB.prepare(
        `DELETE FROM folders WHERE id = ?1 AND user_id = ?2 AND updated_at = ?3
          AND deleted_at = ?4`,
      ).bind(id, userId, row.updated_at, now),
    ]
    const results = await c.env.DB.batch(statements)
    if (!results.at(-1)?.meta.changes) throw ApiError.conflict('The folder changed elsewhere. Refresh and try again')
  } else {
    const tree = subtreeCteWithRevision()
    const noteIds = `SELECT n.id FROM notes n WHERE n.user_id = ?2 AND n.folder_id IN (SELECT id FROM subtree)`
    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `${tree} INSERT INTO changes (user_id, entity, entity_id, op, at)
         SELECT ?2, 'folder', id, 'delete', ?4 FROM subtree`,
      ).bind(id, userId, row.updated_at, now),
      c.env.DB.prepare(
        `${tree} INSERT INTO changes (user_id, entity, entity_id, op, at)
         SELECT ?2, 'note', id, 'upsert', ?4 FROM notes
          WHERE user_id = ?2 AND folder_id IN (SELECT id FROM subtree)`,
      ).bind(id, userId, row.updated_at, now),
      c.env.DB.prepare(
        `${tree} INSERT OR REPLACE INTO ai_index_queue (user_id, note_id, kind, created_at)
         SELECT ?2, id, 'delete', ?4 FROM notes
          WHERE user_id = ?2 AND folder_id IN (SELECT id FROM subtree)
            AND ${aiDeleteNeededSql('?2', 'notes.id')}`,
      ).bind(id, userId, row.updated_at, now),
      c.env.DB.prepare(`${tree} DELETE FROM links WHERE source_note_id IN (${noteIds})`)
        .bind(id, userId, row.updated_at),
      c.env.DB.prepare(
        `${tree} UPDATE links SET target_note_id = (
           SELECT candidate.id FROM notes candidate
            WHERE candidate.user_id = links.user_id AND candidate.deleted_at IS NULL
              AND candidate.title_key = links.target_key
              AND candidate.id NOT IN (${noteIds})
            ORDER BY candidate.created_at ASC, candidate.id ASC LIMIT 1
         ) WHERE user_id = ?2 AND target_note_id IN (${noteIds})`,
      ).bind(id, userId, row.updated_at),
    ]
    if (ftsEnabled) {
      statements.push(
        c.env.DB.prepare(`${tree}
          INSERT INTO fts_index_queue (user_id, note_id, kind, created_at)
          SELECT ?2, id, 'delete', ?4 FROM notes WHERE id IN (${noteIds})
          ${FTS_QUEUE_CONFLICT_SQL}`)
          .bind(id, userId, row.updated_at, now),
      )
    }
    statements.push(
      c.env.DB.prepare(
        `${tree} UPDATE notes SET folder_id = NULL, deleted_at = COALESCE(deleted_at, ?4),
          updated_at = MAX(updated_at + 1, ?4), rev = rev + 1
          WHERE user_id = ?2 AND folder_id IN (SELECT id FROM subtree)`,
      ).bind(id, userId, row.updated_at, now),
      c.env.DB.prepare(
        `${tree} DELETE FROM folders WHERE user_id = ?2 AND id IN (SELECT id FROM subtree)`,
      ).bind(id, userId, row.updated_at),
    )
    const results = await c.env.DB.batch(statements)
    if (!results.at(-1)?.meta.changes) throw ApiError.conflict('The folder changed elsewhere. Refresh and try again')
  }

  await broadcastCursor(c)
  // 文件夹已删（含子树），对应的默认设置行一并清掉。
  await c.env.DB.prepare(
    `DELETE FROM folder_note_settings
      WHERE user_id = ?1
        AND folder_id NOT IN (SELECT id FROM folders WHERE user_id = ?1)`,
  )
    .bind(userId)
    .run()
  return c.json({ ok: true })
})


/**
 * 把生效设置补到「从未设置过」的笔记上。
 * 范围 = 自身 + 沿跟随链可达的后代（遇到「有自己的设置」即中断）。
 */
foldersRoutes.post('/:id/apply-note-settings', async (c) => {
  const userId = c.get('userId')
  const id = c.req.param('id')
  const folder = await c.env.DB.prepare(
    `SELECT id FROM folders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`,
  )
    .bind(id, userId)
    .first<{ id: string }>()
  if (!folder) throw ApiError.notFound('Folder not found')

  const settings = await resolveFolderNoteSettings(c.env.DB, userId, id)
  if (!settings) return c.json({ applied: 0, candidates: 0 })

  const folderIds = await collectFollowingFolderIds(c.env.DB, userId, id)
  const marks = folderIds.map((_, index) => `?${index + 2}`).join(', ')
  const { results } = await c.env.DB.prepare(
    `SELECT id FROM notes
      WHERE user_id = ?1 AND deleted_at IS NULL AND folder_id IN (${marks})`,
  )
    .bind(userId, ...folderIds)
    .all<{ id: string }>()

  const applied = await applyFolderDefaultsToNotes(c.env.DB, userId, settings, results.map((row) => row.id))
  if (applied > 0) await broadcastCursor(c)
  return c.json({ applied, candidates: results.length, folders: folderIds.length })
})

/** 自身 + 一路跟随的后代；遇到「有自己设置」的文件夹就停，它下面由它自己负责。 */
async function collectFollowingFolderIds(
  db: D1Database,
  userId: string,
  folderId: string,
): Promise<string[]> {
  const { results } = await db.prepare(
    `WITH RECURSIVE tree(id, depth) AS (
       SELECT id, 1 FROM folders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL
       UNION ALL
       SELECT f.id, t.depth + 1 FROM folders f JOIN tree t ON f.parent_id = t.id
        WHERE f.user_id = ?2 AND f.deleted_at IS NULL AND t.depth < ?3
          AND NOT EXISTS (
            SELECT 1 FROM folder_note_settings s
             WHERE s.folder_id = f.id AND s.user_id = ?2)
     )
     SELECT id FROM tree`,
  )
    .bind(folderId, userId, LIMITS.folderDepthMax + 1)
    .all<{ id: string }>()
  return results.map((row) => row.id)
}
/** 校验 PATCH 传入的 noteSettings：`undefined` 保持、`null` 清除、非法类型直接报错。 */
function parseFolderNoteSettingsPatch(input: {
  summaryEnabled?: boolean | null
  aiMode?: string | null
  autoGenerate?: boolean | null
  aiEnabled?: boolean | null
  aiSearchEnabled?: boolean | null
}): Partial<FolderNoteSettings> {
  const patch: Partial<FolderNoteSettings> = {}
  const flagKeys = ['summaryEnabled', 'autoGenerate', 'aiEnabled', 'aiSearchEnabled'] as const
  for (const key of flagKeys) {
    const value = input[key]
    if (value === undefined) continue
    if (value !== null && typeof value !== 'boolean') {
      throw ApiError.badRequest(`${key} must be a boolean or null`)
    }
    patch[key] = value
  }
  if (input.aiMode !== undefined) {
    if (input.aiMode !== null && input.aiMode !== 'inherit' && input.aiMode !== 'enabled' && input.aiMode !== 'disabled') {
      throw ApiError.badRequest('aiMode must be inherit, enabled, disabled or null')
    }
    // 文件夹层没有「继承」的概念：inherit 等同于「不指定」。
    patch.aiMode = input.aiMode === 'inherit' ? null : input.aiMode
  }
  return patch
}

async function loadFolder(db: D1Database, userId: string, id: string): Promise<Folder> {
  const row = await db
    .prepare(`SELECT ${FOLDER_SELECT} FROM folders f WHERE f.id = ?1 AND f.user_id = ?2`)
    .bind(id, userId)
    .first<FolderRow>()
  if (!row) throw ApiError.notFound('Folder not found')
  const own = await loadAllFolderNoteSettings(db, userId)
  const { results } = await db
    .prepare(`SELECT id, parent_id FROM folders WHERE user_id = ?1 AND deleted_at IS NULL`)
    .bind(userId)
    .all<{ id: string; parent_id: string | null }>()
  const effective = computeEffectiveFolderSettings(
    results.map((item) => ({ id: item.id, parentId: item.parent_id })),
    own,
  )
  return attachFolderNoteSettings(toFolder(row), own, effective)
}

interface FolderGraph {
  parents: Map<string, string | null>
  children: Map<string, string[]>
  siblingNames: Map<string, Set<string>>
}

interface FolderOrderRow {
  id: string
  position: number
  created_at: number
}

interface FolderPromotionRow extends FolderOrderRow {
  parent_id: string | null
}

async function loadFolderGraph(db: D1Database, userId: string): Promise<FolderGraph> {
  const { results } = await db
    .prepare(`SELECT id, parent_id, name FROM folders WHERE user_id = ?1 AND deleted_at IS NULL`)
    .bind(userId)
    .all<{ id: string; parent_id: string | null; name: string }>()
  const parents = new Map<string, string | null>()
  const children = new Map<string, string[]>()
  const siblingNames = new Map<string, Set<string>>()
  for (const row of results) {
    parents.set(row.id, row.parent_id)
    const key = row.parent_id ?? ''
    const list = children.get(key) ?? []
    list.push(row.id)
    children.set(key, list)
    const names = siblingNames.get(key) ?? new Set<string>()
    names.add(row.name.toLocaleLowerCase())
    siblingNames.set(key, names)
  }
  return { parents, children, siblingNames }
}

function availableFolderName(graph: FolderGraph, parentId: string | null, base: string): string {
  const names = graph.siblingNames.get(parentId ?? '') ?? new Set<string>()
  if (!names.has(base.toLocaleLowerCase())) return base
  let suffix = 2
  while (names.has(`${base} ${suffix}`.toLocaleLowerCase())) suffix++
  return `${base} ${suffix}`
}

async function resolveFolderPosition(
  db: D1Database,
  userId: string,
  id: string,
  currentParentId: string | null,
  parentId: string | null,
  beforeId: string | null,
): Promise<number | null> {
  let rows = await loadSiblingOrder(db, userId, parentId)
  const currentOrder = rows.map((row) => row.id)
  let siblings = rows.filter((row) => row.id !== id)
  let index = beforeId === null ? siblings.length : siblings.findIndex((row) => row.id === beforeId)
  if (index < 0) throw ApiError.badRequest('The target folder is not in the destination')

  const desiredOrder = siblings.map((row) => row.id)
  desiredOrder.splice(index, 0, id)
  if (
    currentParentId === parentId &&
    currentOrder.length === desiredOrder.length &&
    currentOrder.every((folderId, orderIndex) => folderId === desiredOrder[orderIndex])
  ) {
    return null
  }

  let position = insertionPosition(siblings[index - 1]?.position, siblings[index]?.position)
  if (position !== null) return position

  await normalizeSiblingPositions(db, userId, siblings)
  rows = await loadSiblingOrder(db, userId, parentId)
  siblings = rows.filter((row) => row.id !== id)
  index = beforeId === null ? siblings.length : siblings.findIndex((row) => row.id === beforeId)
  if (index < 0) throw ApiError.conflict('The destination folder order changed. Try again')
  position = insertionPosition(siblings[index - 1]?.position, siblings[index]?.position)
  if (position === null) throw ApiError.conflict('The folder order changed. Try again')
  return position
}

async function loadSiblingOrder(
  db: D1Database,
  userId: string,
  parentId: string | null,
): Promise<FolderOrderRow[]> {
  const { results } = await db.prepare(
    `SELECT id, position, created_at FROM folders
      WHERE user_id = ?1 AND parent_id IS ?2 AND deleted_at IS NULL
      ORDER BY position ASC, created_at ASC, id ASC`,
  ).bind(userId, parentId).all<FolderOrderRow>()
  return results
}

function insertionPosition(previous: number | undefined, next: number | undefined): number | null {
  if (previous === undefined && next === undefined) return 1000
  if (previous === undefined) return next! - 1000
  if (next === undefined) return previous + 1000
  const position = previous + (next - previous) / 2
  return Number.isFinite(position) && position > previous && position < next ? position : null
}

async function normalizeSiblingPositions(
  db: D1Database,
  userId: string,
  siblings: FolderOrderRow[],
): Promise<void> {
  const MAX_BATCH_STATEMENTS = 80
  const now = Date.now()
  const statements: D1PreparedStatement[] = []
  for (let index = 0; index < siblings.length; index++) {
    const sibling = siblings[index]!
    const position = (index + 1) * 1000
    if (sibling.position === position) continue
    statements.push(
      db.prepare(
        `UPDATE folders SET position = ?3, updated_at = MAX(updated_at + 1, ?4)
          WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`,
      ).bind(sibling.id, userId, position, now),
      db.prepare(
        `INSERT INTO changes (user_id, entity, entity_id, op, at)
         SELECT ?2, 'folder', ?1, 'upsert', ?3
          WHERE EXISTS (SELECT 1 FROM folders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL)`,
      ).bind(sibling.id, userId, now),
    )
  }
  for (let start = 0; start < statements.length; start += MAX_BATCH_STATEMENTS) {
    await db.batch(statements.slice(start, start + MAX_BATCH_STATEMENTS))
  }
}

export async function folderPromotionOrder(
  db: D1Database,
  userId: string,
  folder: { id: string; parent_id: string | null; position: number },
): Promise<Array<{ id: string; position: number }>> {
  const { results } = await db.prepare(
    `SELECT id, parent_id, position, created_at FROM folders
      WHERE user_id = ?1 AND deleted_at IS NULL
        AND (parent_id IS ?2 OR parent_id = ?3)`,
  ).bind(userId, folder.parent_id, folder.id).all<FolderPromotionRow>()
  const compare = (left: FolderOrderRow, right: FolderOrderRow) =>
    left.position - right.position || left.created_at - right.created_at || left.id.localeCompare(right.id)
  const siblings = results.filter((row) => row.parent_id === folder.parent_id).sort(compare)
  const children = results.filter((row) => row.parent_id === folder.id).sort(compare)
  if (!children.length) return []

  const folderIndex = siblings.findIndex((row) => row.id === folder.id)
  if (folderIndex < 0) throw ApiError.conflict('The folder hierarchy changed. Refresh and try again')
  const previous = siblings[folderIndex - 1]?.position
  const next = siblings[folderIndex + 1]?.position
  const positions = positionsBetween(previous, next, children.length)
  if (positions) {
    return children.map((child, index) => ({ id: child.id, position: positions[index]! }))
  }

  const desired = [...siblings]
  desired.splice(folderIndex, 1, ...children)
  return desired.flatMap((row, index) => {
    const position = (index + 1) * 1000
    return row.parent_id === folder.id || row.position !== position ? [{ id: row.id, position }] : []
  })
}

function positionsBetween(
  previous: number | undefined,
  next: number | undefined,
  count: number,
): number[] | null {
  if (!count) return []
  if (previous === undefined && next === undefined) {
    return Array.from({ length: count }, (_, index) => (index + 1) * 1000)
  }
  if (previous === undefined) {
    return Array.from({ length: count }, (_, index) => next! - (count - index) * 1000)
  }
  if (next === undefined) {
    return Array.from({ length: count }, (_, index) => previous + (index + 1) * 1000)
  }
  const step = (next - previous) / (count + 1)
  if (!Number.isFinite(step) || step <= 0) return null
  const positions = Array.from({ length: count }, (_, index) => previous + step * (index + 1))
  return positions.every((position, index) =>
    Number.isFinite(position) &&
    position > (index === 0 ? previous : positions[index - 1]!) &&
    position < next,
  ) ? positions : null
}

function validateParent(
  graph: FolderGraph,
  parentId: string | null | undefined,
  selfId?: string,
): string | null {
  if (!parentId) return null
  if (!graph.parents.has(parentId)) throw ApiError.badRequest('The parent folder does not exist')

  const visited = new Set<string>()
  let cursor: string | null = parentId
  while (cursor) {
    if (cursor === selfId) throw ApiError.badRequest('A folder cannot be moved into its own descendant')
    if (visited.has(cursor)) throw ApiError.badRequest('The folder hierarchy contains a cycle')
    visited.add(cursor)
    cursor = graph.parents.get(cursor) ?? null
  }
  return parentId
}

function subtreeCteWithRevision(): string {
  return `WITH RECURSIVE subtree(id) AS (
    SELECT id FROM folders
     WHERE id = ?1 AND user_id = ?2 AND updated_at = ?3 AND deleted_at IS NULL
    UNION
    SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
     WHERE f.user_id = ?2 AND f.deleted_at IS NULL
  )`
}

export function parseFolderDeleteStrategy(value: unknown): 'move-up' | 'delete' {
  if (value === undefined || value === null || value === '') return 'move-up'
  if (value === 'move-up' || value === 'delete') return value
  throw ApiError.badRequest('strategy must be move-up or delete')
}

function folderDepth(graph: FolderGraph, id: string): number {
  let depth = 1
  let cursor = graph.parents.get(id) ?? null
  const guard = new Set<string>([id])
  while (cursor && !guard.has(cursor) && depth < 64) {
    guard.add(cursor)
    cursor = graph.parents.get(cursor) ?? null
    depth++
  }
  return depth
}

function subtreeHeight(graph: FolderGraph, rootId: string): number {
  let height = 1
  const visited = new Set<string>()
  const stack: Array<[string, number]> = [[rootId, 1]]
  while (stack.length) {
    const [id, depth] = stack.pop()!
    if (visited.has(id)) continue
    visited.add(id)
    height = Math.max(height, depth)
    for (const child of graph.children.get(id) ?? []) stack.push([child, depth + 1])
  }
  return height
}
