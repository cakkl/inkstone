import { LIMITS, mergeSettings } from '@shared/constants'
import { computeSummaryPolicy, type SummaryPolicy } from '@shared/summary-policy'
import type { AiSummaryNoteMode, Folder, FolderNoteSettings, NoteSummarySettings } from '@shared/types'
import { getAiSummarySettings } from '../lib/instance-settings'
import { notifySummaryChanged } from './sync-rows'

export type { SummaryPolicy }

export interface NoteSummaryFlags {
  /** `null` 表示「未设置」，按内容与自动生成推导。 */
  summaryEnabled: boolean | null
  /** 这篇是否允许 AI 摘要（`disabled` 表示不允许）。 */
  aiMode: AiSummaryNoteMode
  /** 单篇自动生成：`null` 表示跟随用户设置。 */
  autoGenerate: boolean | null
  /** 这篇是否允许任何 AI 处理；关掉后摘要与语义索引都停。 */
  aiEnabled: boolean
  /** 这篇是否允许进语义索引。 */
  aiSearchEnabled: boolean
}

export function parseNoteMode(value: unknown): AiSummaryNoteMode {
  return value === 'enabled' || value === 'disabled' ? value : 'inherit'
}

function parseFlag(value: unknown): boolean | null {
  if (value === 1 || value === true) return true
  if (value === 0 || value === false) return false
  return null
}

export async function loadNoteFlags(
  db: D1Database,
  userId: string,
  noteId: string,
): Promise<NoteSummaryFlags> {
  const row = await db
    .prepare(
      `SELECT summary_enabled, auto_mode, auto_generate, ai_enabled, ai_search_enabled
         FROM note_ai_settings WHERE note_id = ?1 AND user_id = ?2`,
    )
    .bind(noteId, userId)
    .first<{
      summary_enabled: number | null
      auto_mode: string
      auto_generate: number | null
      ai_enabled: number
      ai_search_enabled: number
    }>()
  return {
    summaryEnabled: parseFlag(row?.summary_enabled),
    aiMode: parseNoteMode(row?.auto_mode),
    autoGenerate: parseFlag(row?.auto_generate),
    // 没有行（或老数据）时默认允许。
    aiEnabled: row ? row.ai_enabled !== 0 : true,
    aiSearchEnabled: row ? row.ai_search_enabled !== 0 : true,
  }
}

export async function setNoteFlags(
  db: D1Database,
  userId: string,
  noteId: string,
  patch: Partial<NoteSummaryFlags>,
): Promise<void> {
  const current = await loadNoteFlags(db, userId, noteId)
  const next: NoteSummaryFlags = {
    summaryEnabled: patch.summaryEnabled === undefined ? current.summaryEnabled : patch.summaryEnabled,
    aiMode: patch.aiMode === undefined ? current.aiMode : patch.aiMode,
    autoGenerate: patch.autoGenerate === undefined ? current.autoGenerate : patch.autoGenerate,
    aiEnabled: patch.aiEnabled === undefined ? current.aiEnabled : patch.aiEnabled,
    aiSearchEnabled: patch.aiSearchEnabled === undefined ? current.aiSearchEnabled : patch.aiSearchEnabled,
  }
  const encode = (value: boolean | null) => (value === null ? null : value ? 1 : 0)
  await db
    .prepare(
      `INSERT INTO note_ai_settings
         (note_id, user_id, auto_mode, auto_generate, summary_enabled, ai_enabled, ai_search_enabled, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(note_id) DO UPDATE SET
         auto_mode = excluded.auto_mode,
         auto_generate = excluded.auto_generate,
         summary_enabled = excluded.summary_enabled,
         ai_enabled = excluded.ai_enabled,
         ai_search_enabled = excluded.ai_search_enabled,
         updated_at = excluded.updated_at
       WHERE note_ai_settings.user_id = excluded.user_id`,
    )
    .bind(
      noteId,
      userId,
      next.aiMode,
      encode(next.autoGenerate),
      encode(next.summaryEnabled),
      next.aiEnabled ? 1 : 0,
      next.aiSearchEnabled ? 1 : 0,
      Date.now(),
    )
    .run()
  await notifySummaryChanged(db, userId, noteId)
}

/** 直接写入笔记设置行（新建笔记专用：无需先读、也无需同步通知）。 */
export async function insertNoteFlags(
  db: D1Database,
  userId: string,
  noteId: string,
  flags: NoteSummaryFlags,
): Promise<void> {
  const encode = (value: boolean | null) => (value === null ? null : value ? 1 : 0)
  await db
    .prepare(
      `INSERT INTO note_ai_settings
         (note_id, user_id, auto_mode, auto_generate, summary_enabled, ai_enabled, ai_search_enabled, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(note_id) DO NOTHING`,
    )
    .bind(
      noteId,
      userId,
      flags.aiMode,
      encode(flags.autoGenerate),
      encode(flags.summaryEnabled),
      flags.aiEnabled ? 1 : 0,
      flags.aiSearchEnabled ? 1 : 0,
      Date.now(),
    )
    .run()
}

// ── 文件夹级默认设置 ─────────────────────────────────────────────
// 语义：列值为 NULL = 本文件夹不指定，新建笔记时不写入该字段（保持「跟随用户」）。

export async function loadFolderNoteFlags(
  db: D1Database,
  userId: string,
  folderId: string,
): Promise<FolderNoteSettings | null> {
  const row = await db
    .prepare(
      `SELECT summary_enabled, auto_mode, auto_generate, ai_enabled, ai_search_enabled
         FROM folder_note_settings WHERE folder_id = ?1 AND user_id = ?2`,
    )
    .bind(folderId, userId)
    .first<{
      summary_enabled: number | null
      auto_mode: string | null
      auto_generate: number | null
      ai_enabled: number | null
      ai_search_enabled: number | null
    }>()
  if (!row) return null
  return {
    summaryEnabled: parseFlag(row.summary_enabled),
    aiMode: row.auto_mode === 'enabled' || row.auto_mode === 'disabled' ? row.auto_mode : null,
    autoGenerate: parseFlag(row.auto_generate),
    aiEnabled: parseFlag(row.ai_enabled),
    aiSearchEnabled: parseFlag(row.ai_search_enabled),
  }
}

/**
 * 写入文件夹设置：`followParent: true` 删行；`false` 且自己没有值时，先用父级生效值播种。
 */
export async function updateFolderNoteSettings(
  db: D1Database,
  userId: string,
  folderId: string,
  input: { followParent?: boolean; patch?: Partial<FolderNoteSettings> },
): Promise<FolderNoteSettings | null> {
  if (input.followParent === true) {
    await db
      .prepare(`DELETE FROM folder_note_settings WHERE folder_id = ?1 AND user_id = ?2`)
      .bind(folderId, userId)
      .run()
    return null
  }
  const current = await loadFolderNoteFlags(db, userId, folderId)
  const base = current ?? (input.followParent === false
    ? await resolveParentNoteSettings(db, userId, folderId)
    : null)
  return setFolderNoteFlags(db, userId, folderId, { ...(base ?? {}), ...(input.patch ?? {}) }, { keepOnEmpty: true })
}

/** 取「父文件夹的生效值」，用于脱离跟随时播种。 */
async function resolveParentNoteSettings(
  db: D1Database,
  userId: string,
  folderId: string,
): Promise<FolderNoteSettings | null> {
  const row = await db
    .prepare(`SELECT parent_id FROM folders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`)
    .bind(folderId, userId)
    .first<{ parent_id: string | null }>()
  if (!row?.parent_id) return null
  return resolveFolderNoteSettings(db, userId, row.parent_id)
}

/** 全部为 NULL 视为「没有设置」：存进去只会白占一行，直接删除。 */
export function isFolderNoteSettingsEmpty(value: FolderNoteSettings): boolean {
  return value.summaryEnabled === null
    && value.aiMode === null
    && value.autoGenerate === null
    && value.aiEnabled === null
    && value.aiSearchEnabled === null
}

/** 部分更新：`undefined` = 不变，`null` = 清空该字段。全部清空后整行删除。 */
export async function setFolderNoteFlags(
  db: D1Database,
  userId: string,
  folderId: string,
  patch: Partial<FolderNoteSettings>,
  options: { keepOnEmpty?: boolean } = {},
): Promise<FolderNoteSettings | null> {
  const current = await loadFolderNoteFlags(db, userId, folderId) ?? {
    summaryEnabled: null,
    aiMode: null,
    autoGenerate: null,
    aiEnabled: null,
    aiSearchEnabled: null,
  }
  const next: FolderNoteSettings = {
    summaryEnabled: patch.summaryEnabled === undefined ? current.summaryEnabled : patch.summaryEnabled,
    aiMode: patch.aiMode === undefined ? current.aiMode : patch.aiMode,
    autoGenerate: patch.autoGenerate === undefined ? current.autoGenerate : patch.autoGenerate,
    aiEnabled: patch.aiEnabled === undefined ? current.aiEnabled : patch.aiEnabled,
    aiSearchEnabled: patch.aiSearchEnabled === undefined ? current.aiSearchEnabled : patch.aiSearchEnabled,
  }
  if (isFolderNoteSettingsEmpty(next) && !options.keepOnEmpty) {
    await db
      .prepare(`DELETE FROM folder_note_settings WHERE folder_id = ?1 AND user_id = ?2`)
      .bind(folderId, userId)
      .run()
    return null
  }
  const encode = (value: boolean | null) => (value === null ? null : value ? 1 : 0)
  await db
    .prepare(
      `INSERT INTO folder_note_settings
         (folder_id, user_id, summary_enabled, auto_mode, auto_generate, ai_enabled, ai_search_enabled, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(folder_id) DO UPDATE SET
         summary_enabled = excluded.summary_enabled,
         auto_mode = excluded.auto_mode,
         auto_generate = excluded.auto_generate,
         ai_enabled = excluded.ai_enabled,
         ai_search_enabled = excluded.ai_search_enabled,
         updated_at = excluded.updated_at
       WHERE folder_note_settings.user_id = excluded.user_id`,
    )
    .bind(
      folderId,
      userId,
      encode(next.summaryEnabled),
      next.aiMode,
      encode(next.autoGenerate),
      encode(next.aiEnabled),
      encode(next.aiSearchEnabled),
      Date.now(),
    )
    .run()
  return next
}

/**
 * 生效值：沿 parent 向上找第一个「有设置行」的文件夹。没有行 = 跟随父级（默认状态），
 * 所以不需要额外的 follow 标记。深度受 `folderDepthMax` 限制，天然有界。
 */
export async function resolveFolderNoteSettings(
  db: D1Database,
  userId: string,
  folderId: string,
): Promise<FolderNoteSettings | null> {
  const { results } = await db
    .prepare(
      `WITH RECURSIVE chain(id, parent_id, depth) AS (
         SELECT id, parent_id, 1 FROM folders
          WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL
         UNION ALL
         SELECT f.id, f.parent_id, c.depth + 1
           FROM folders f JOIN chain c ON f.id = c.parent_id
          WHERE f.user_id = ?2 AND f.deleted_at IS NULL AND c.depth < ?3
       )
       SELECT c.id, s.folder_id IS NOT NULL AS has_row,
              s.summary_enabled, s.auto_mode, s.auto_generate, s.ai_enabled, s.ai_search_enabled
         FROM chain c
         LEFT JOIN folder_note_settings s ON s.folder_id = c.id AND s.user_id = ?2
        ORDER BY c.depth ASC`,
    )
    .bind(folderId, userId, LIMITS.folderDepthMax + 1)
    .all<{
      id: string
      has_row: number
      summary_enabled: number | null
      auto_mode: string | null
      auto_generate: number | null
      ai_enabled: number | null
      ai_search_enabled: number | null
    }>()
  for (const row of results) {
    // 有行即权威（全空 = 不跟随且各项跟随用户默认），不再往上找。
    if (!row.has_row) continue
    return {
      summaryEnabled: parseFlag(row.summary_enabled),
      aiMode: row.auto_mode === 'enabled' || row.auto_mode === 'disabled' ? row.auto_mode : null,
      autoGenerate: parseFlag(row.auto_generate),
      aiEnabled: parseFlag(row.ai_enabled),
      aiSearchEnabled: parseFlag(row.ai_search_enabled),
    }
  }
  return null
}

/**
 * 给定文件夹树与各自设置，算出每个文件夹的生效值（纯函数，列表与同步共用）。
 */
export function computeEffectiveFolderSettings(
  folders: readonly { id: string; parentId: string | null }[],
  own: Map<string, FolderNoteSettings>,
): Map<string, FolderNoteSettings> {
  const parents = new Map(folders.map((folder) => [folder.id, folder.parentId]))
  const effective = new Map<string, FolderNoteSettings>()
  const resolving = new Set<string>()
  const resolve = (id: string): FolderNoteSettings | null => {
    if (effective.has(id)) return effective.get(id)!
    if (resolving.has(id)) return null
    const ownSettings = own.get(id)
    if (ownSettings) {
      effective.set(id, ownSettings)
      return ownSettings
    }
    const parentId = parents.get(id) ?? null
    if (!parentId) return null
    resolving.add(id)
    const inherited = resolve(parentId)
    resolving.delete(id)
    if (inherited) effective.set(id, inherited)
    return inherited
  }
  for (const folder of folders) resolve(folder.id)
  return effective
}

/** 批量读取某用户的文件夹默认设置；列表与同步接口共用，避免两处口径不同。 */
export async function loadAllFolderNoteSettings(
  db: D1Database,
  userId: string,
): Promise<Map<string, FolderNoteSettings>> {
  const { results } = await db
    .prepare(
      `SELECT folder_id, summary_enabled, auto_mode, auto_generate, ai_enabled, ai_search_enabled
         FROM folder_note_settings WHERE user_id = ?1`,
    )
    .bind(userId)
    .all<{
      folder_id: string
      summary_enabled: number | null
      auto_mode: string | null
      auto_generate: number | null
      ai_enabled: number | null
      ai_search_enabled: number | null
    }>()
  const map = new Map<string, FolderNoteSettings>()
  for (const row of results) {
    map.set(row.folder_id, {
      summaryEnabled: parseFlag(row.summary_enabled),
      aiMode: row.auto_mode === 'enabled' || row.auto_mode === 'disabled' ? row.auto_mode : null,
      autoGenerate: parseFlag(row.auto_generate),
      aiEnabled: parseFlag(row.ai_enabled),
      aiSearchEnabled: parseFlag(row.ai_search_enabled),
    })
  }
  return map
}

/** 挂上自身设置与生效值：`noteSettings` 缺席 = 跟随父文件夹。 */
export function attachFolderNoteSettings(
  folder: Folder,
  own: Map<string, FolderNoteSettings>,
  effective: Map<string, FolderNoteSettings>,
): Folder {
  const value = own.get(folder.id)
  if (value) folder.noteSettings = value
  const resolved = effective.get(folder.id)
  folder.noteSettingsEffective = resolved ?? null
  return folder
}

/** 文件夹默认值 → 笔记设置行；未指定的字段取笔记级默认（跟随 / 允许）。 */
export function noteFlagsFromFolderDefaults(folder: FolderNoteSettings): NoteSummaryFlags {
  return {
    summaryEnabled: folder.summaryEnabled,
    aiMode: folder.aiMode ?? 'inherit',
    autoGenerate: folder.autoGenerate,
    aiEnabled: folder.aiEnabled ?? true,
    aiSearchEnabled: folder.aiSearchEnabled ?? true,
  }
}

/**
 * 新建笔记时的设置来源：显式传入优先，其次文件夹默认，都没有时不写行（保持跟随）。
 */
export function resolveNewNoteFlags(
  folder: FolderNoteSettings | null,
  explicit: Partial<NoteSummarySettings> | undefined,
): NoteSummaryFlags | null {
  const provided = explicit !== undefined && Object.values(explicit).some((value) => value !== undefined)
  if (!folder && !provided) return null
  const base = folder ? noteFlagsFromFolderDefaults(folder) : null
  return {
    summaryEnabled: explicit?.summaryEnabled !== undefined ? explicit.summaryEnabled : base?.summaryEnabled ?? null,
    aiMode: explicit?.aiMode ?? base?.aiMode ?? 'inherit',
    autoGenerate: explicit?.autoGenerate !== undefined ? explicit.autoGenerate : base?.autoGenerate ?? null,
    aiEnabled: explicit?.aiEnabled !== undefined ? explicit.aiEnabled : base?.aiEnabled ?? true,
    aiSearchEnabled: explicit?.aiSearchEnabled !== undefined ? explicit.aiSearchEnabled : base?.aiSearchEnabled ?? true,
  }
}

/** D1 单个查询最多 99 个绑定参数，按 80 分块留余量。 */
const NOTE_SETTINGS_CHUNK = 80

/** 把文件夹默认值补到一批笔记里「从未设置过」的那些笔记；已有设置行的一律不动。 */
export async function applyFolderDefaultsToNotes(
  db: D1Database,
  userId: string,
  folder: FolderNoteSettings,
  noteIds: readonly string[],
): Promise<number> {
  if (noteIds.length === 0) return 0
  const flags = noteFlagsFromFolderDefaults(folder)
  const encode = (value: boolean | null) => (value === null ? null : value ? 1 : 0)
  const now = Date.now()
  let applied = 0
  for (let offset = 0; offset < noteIds.length; offset += NOTE_SETTINGS_CHUNK) {
    const chunk = noteIds.slice(offset, offset + NOTE_SETTINGS_CHUNK)
    // 先挑出没有设置行的：既避免白写，也拿到 id 好回推同步通知。
    const marks = chunk.map((_, index) => `?${index + 2}`).join(', ')
    const { results } = await db
      .prepare(
        `SELECT n.id FROM notes n
           LEFT JOIN note_ai_settings s ON s.note_id = n.id AND s.user_id = n.user_id
          WHERE n.user_id = ?1 AND n.deleted_at IS NULL
            AND s.note_id IS NULL AND n.id IN (${marks})`,
      )
      .bind(userId, ...chunk)
      .all<{ id: string }>()
    if (results.length === 0) continue
    await db.batch(
      results.map(({ id }) =>
        db
          .prepare(
            `INSERT INTO note_ai_settings
               (note_id, user_id, auto_mode, auto_generate, summary_enabled, ai_enabled, ai_search_enabled, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
          )
          .bind(
            id,
            userId,
            flags.aiMode,
            encode(flags.autoGenerate),
            encode(flags.summaryEnabled),
            flags.aiEnabled ? 1 : 0,
            flags.aiSearchEnabled ? 1 : 0,
            now,
          ),
      ),
    )
    for (let index = 0; index < results.length; index += NOTE_SETTINGS_CHUNK) {
      const page = results.slice(index, index + NOTE_SETTINGS_CHUNK)
      await db.batch(page.map(({ id }) => db.prepare(
        `INSERT INTO changes (user_id, entity, entity_id, op, at) VALUES (?1, 'summary', ?2, 'upsert', ?3)`,
      ).bind(userId, id, now)))
    }
    applied += results.length
  }
  return applied
}

/** 判定入口（路由/队列共用）：读取三层设置后交给 `@shared/summary-policy` 算。 */
export async function resolveSummaryPolicy(input: {
  db: D1Database
  userId: string
  noteId: string
  settingsRaw: string
  hasSummary: boolean
}): Promise<SummaryPolicy> {
  const instance = await getAiSummarySettings(input.db)
  let user = mergeSettings({}).aiSummary
  try {
    user = mergeSettings(JSON.parse(input.settingsRaw)).aiSummary
  } catch {
    // Malformed settings fall back to defaults instead of failing the request.
  }
  const flags = await loadNoteFlags(input.db, input.userId, input.noteId)
  return computeSummaryPolicy({
    instance,
    user: { enabled: user.enabled, autoGenerate: user.autoGenerate },
    note: flags,
    hasSummary: input.hasSummary,
  })
}
