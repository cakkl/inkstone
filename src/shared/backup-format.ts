import { LIMITS } from './constants'
import { isOrganizerColor } from './organizer-colors'

export const MARKDOWN_BACKUP_FORMAT = 'inkstone-markdown-backup'
export const MARKDOWN_BACKUP_VERSION = 3 as const
export type MarkdownBackupVersion = 2 | typeof MARKDOWN_BACKUP_VERSION
export const BACKUP_MANIFEST_NAME = 'manifest.json'
export const BACKUP_COMPLETE_NAME = 'COMPLETE'

export type MarkdownBackupNoteState = 'notes' | 'archived' | 'trash'
export type MarkdownBackupNoteAiMode = 'inherit' | 'enabled' | 'disabled'
export type MarkdownBackupFolderAiMode = 'enabled' | 'disabled'

/** 单篇笔记的 AI 设置，与 `note_ai_settings` 一一对应（`null` = 未设置）。 */
export interface MarkdownBackupNoteAiSettings {
  summaryEnabled: boolean | null
  aiMode: MarkdownBackupNoteAiMode
  autoGenerate: boolean | null
  aiEnabled: boolean
  aiSearchEnabled: boolean
}

/** 文件夹展示属性；以路径为身份（`folders.id` 不跨账号）。 */
export interface MarkdownBackupFolderEntry {
  path: string[]
  icon: string | null
  color: string | null
  position: number
}

/** 文件夹级 AI 默认值（每列可空 = 本文件夹不指定）。 */
export interface MarkdownBackupFolderSettingsEntry {
  path: string[]
  summaryEnabled: boolean | null
  aiMode: MarkdownBackupFolderAiMode | null
  autoGenerate: boolean | null
  aiEnabled: boolean | null
  aiSearchEnabled: boolean | null
}

export interface MarkdownBackupNoteEntry {
  id: string
  path: string
  title: string
  folder: string[]
  attachmentHashes: string[]
  state: MarkdownBackupNoteState
  archived: boolean
  bytes: number
  sha256: string
  createdAt: number
  updatedAt: number
  deletedAt: number | null
  /** 以下字段均可选：旧备份没有它们，缺失时按「未提供」处理，不覆盖本地。 */
  isPinned?: boolean
  isStarred?: boolean
  position?: number
  aiSettings?: MarkdownBackupNoteAiSettings
}

export interface MarkdownBackupAttachmentEntry {
  path: string
  filename: string
  mime: string
  size: number
  sha256: string
  createdAt: number
}

export interface MarkdownBackupSummaryEntry {
  /** 所属笔记在备份里的源 id，恢复时据此映射到目标笔记。 */
  noteId: string
  text: string
  origin: 'user' | 'ai'
  language: string
  model: string | null
  /** 含用户演化出的口径，恢复后自动生成会继续补充而不是推翻。 */
  evolved: boolean
  refineCount: number
  sourceHash: string
  generatedAt: number
  updatedAt: number
}

/** 标签与笔记的关联由正文 `#tag` 派生，这里只需记「名字 → 颜色 / 是否手动」。 */
export interface MarkdownBackupTagEntry {
  name: string
  /** `#rrggbb`；未设置颜色时为 null。 */
  color: string | null
  /** 用户手动创建（而非从正文自动推断）的标签。 */
  isManual: boolean
}

export interface MarkdownBackupManifest {
  format: typeof MARKDOWN_BACKUP_FORMAT
  version: MarkdownBackupVersion
  appVersion: string
  createdAt: string
  snapshot: string
  notes: MarkdownBackupNoteEntry[]
  attachments: MarkdownBackupAttachmentEntry[]
  /** 可选：旧备份没有该字段，按空数组处理。 */
  summaries?: MarkdownBackupSummaryEntry[]
  /** 可选：旧备份没有该字段，按空数组处理。 */
  tags?: MarkdownBackupTagEntry[]
  /** 可选：文件夹的图标 / 颜色 / 排序。 */
  folders?: MarkdownBackupFolderEntry[]
  /** 可选：文件夹级 AI 默认设置。 */
  folderSettings?: MarkdownBackupFolderSettingsEntry[]
}

const HASH_RE = /^[0-9a-f]{64}$/
const NOTE_ID_RE = /^[0-9a-hjkmnp-tv-z]{26}$/
const STAMP_RE = /^\d{8}-\d{6}-\d{3}$/

export function backupSnapshotDir(stamp: string): string {
  if (!STAMP_RE.test(stamp)) throw new Error('Invalid backup snapshot name')
  return `snapshots/${stamp}`
}

export function backupManifestPath(
  stamp: string,
  version: MarkdownBackupVersion = MARKDOWN_BACKUP_VERSION,
): string {
  if (version === 2) return `${backupSnapshotDir(stamp)}/${BACKUP_MANIFEST_NAME}`
  if (!STAMP_RE.test(stamp)) throw new Error('Invalid backup snapshot name')
  return BACKUP_MANIFEST_NAME
}

export function backupCompletePath(
  stamp: string,
  version: MarkdownBackupVersion = MARKDOWN_BACKUP_VERSION,
): string {
  if (version === 2) return `${backupSnapshotDir(stamp)}/${BACKUP_COMPLETE_NAME}`
  if (!STAMP_RE.test(stamp)) throw new Error('Invalid backup snapshot name')
  return BACKUP_COMPLETE_NAME
}

export function backupAttachmentPath(sha256: string, filename: string): string {
  if (!HASH_RE.test(sha256)) throw new Error('Invalid attachment checksum')
  return `attachments/${sha256}--${filename}`
}

export function backupCompleteBody(
  manifestSha256: string,
  version: MarkdownBackupVersion = MARKDOWN_BACKUP_VERSION,
): string {
  if (!HASH_RE.test(manifestSha256)) throw new Error('Invalid manifest checksum')
  return `${MARKDOWN_BACKUP_FORMAT} v${version}\nmanifest-sha256 ${manifestSha256}\n`
}

export function completeManifestHash(value: string): string | null {
  const match = /^inkstone-markdown-backup v(?:2|3)\r?\nmanifest-sha256 ([0-9a-f]{64})\r?\n?$/.exec(value)
  return match?.[1] ?? null
}

export function parseMarkdownBackupManifest(value: unknown): MarkdownBackupManifest | null {
  if (!isRecord(value)) return null
  if (
    value.format !== MARKDOWN_BACKUP_FORMAT ||
    (value.version !== 2 && value.version !== MARKDOWN_BACKUP_VERSION)
  ) return null
  if (typeof value.appVersion !== 'string' || value.appVersion.length > 64) return null
  if (typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) return null
  if (typeof value.snapshot !== 'string' || !STAMP_RE.test(value.snapshot)) return null
  if (!Array.isArray(value.notes) || !Array.isArray(value.attachments)) return null

  const notes: MarkdownBackupNoteEntry[] = []
  const noteIds = new Set<string>()
  const paths = new Set<string>()
  for (const raw of value.notes) {
    if (!isRecord(raw)) return null
    if (typeof raw.id !== 'string' || !NOTE_ID_RE.test(raw.id) || noteIds.has(raw.id)) return null
    if (!isSafeBackupPath(raw.path) || paths.has(raw.path.toLowerCase())) return null
    if (raw.state !== 'notes' && raw.state !== 'archived' && raw.state !== 'trash') return null
    if (typeof raw.archived !== 'boolean') return null
    if (
      !Array.isArray(raw.folder) ||
      raw.folder.length > LIMITS.folderDepthMax ||
      raw.folder.some((name) => !isBackupFolderName(name))
    ) return null
    if (
      !Array.isArray(raw.attachmentHashes) ||
      raw.attachmentHashes.some((hash) => typeof hash !== 'string' || !HASH_RE.test(hash)) ||
      new Set(raw.attachmentHashes).size !== raw.attachmentHashes.length
    ) return null
    if (raw.state === 'archived' && !raw.archived) return null
    if (raw.state === 'notes' && raw.archived) return null
    const notePrefix = value.version === 2
      ? `${backupSnapshotDir(value.snapshot)}/${raw.state}/`
      : `${raw.state}/`
    if (!raw.path.startsWith(notePrefix)) return null
    if (typeof raw.title !== 'string' || raw.title.length > 512) return null
    if (
      !isSafeSize(raw.bytes) ||
      raw.bytes > LIMITS.importUploadMaxBytes ||
      typeof raw.sha256 !== 'string' ||
      !HASH_RE.test(raw.sha256)
    ) return null
    if (!isTimestamp(raw.createdAt) || !isTimestamp(raw.updatedAt)) return null
    if (raw.deletedAt !== null && !isTimestamp(raw.deletedAt)) return null
    if (raw.state === 'trash' && raw.deletedAt === null) return null
    if (raw.state !== 'trash' && raw.deletedAt !== null) return null
    if (raw.isPinned !== undefined && typeof raw.isPinned !== 'boolean') return null
    if (raw.isStarred !== undefined && typeof raw.isStarred !== 'boolean') return null
    if (raw.position !== undefined && (typeof raw.position !== 'number' || !Number.isFinite(raw.position))) {
      return null
    }
    let aiSettings: MarkdownBackupNoteAiSettings | undefined
    if (raw.aiSettings !== undefined) {
      if (!isRecord(raw.aiSettings)) return null
      const parsed = parseNoteAiSettings(raw.aiSettings)
      if (!parsed) return null
      aiSettings = parsed
    }

    noteIds.add(raw.id)
    paths.add(raw.path.toLowerCase())
    notes.push({
      id: raw.id,
      path: raw.path,
      title: raw.title,
      folder: raw.folder as string[],
      attachmentHashes: raw.attachmentHashes as string[],
      state: raw.state,
      archived: raw.archived,
      bytes: raw.bytes,
      sha256: raw.sha256,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      deletedAt: raw.deletedAt,
      ...(raw.isPinned === undefined ? {} : { isPinned: raw.isPinned }),
      ...(raw.isStarred === undefined ? {} : { isStarred: raw.isStarred }),
      ...(raw.position === undefined ? {} : { position: raw.position }),
      ...(aiSettings === undefined ? {} : { aiSettings }),
    })
  }

  const attachments: MarkdownBackupAttachmentEntry[] = []
  const hashes = new Set<string>()
  for (const raw of value.attachments) {
    if (!isRecord(raw)) return null
    if (typeof raw.sha256 !== 'string' || !HASH_RE.test(raw.sha256) || hashes.has(raw.sha256)) return null
    if (!isSafeBackupPath(raw.path) || paths.has(raw.path.toLowerCase())) return null
    const attachmentPrefix = `attachments/${raw.sha256}--`
    if (!raw.path.startsWith(attachmentPrefix) || raw.path.length === attachmentPrefix.length) return null
    if (typeof raw.filename !== 'string' || !raw.filename || raw.filename.length > 180) return null
    if (typeof raw.mime !== 'string' || !raw.mime || raw.mime.length > 255) return null
    if (
      !isSafeSize(raw.size) ||
      raw.size > LIMITS.attachmentMaxBytes ||
      !isTimestamp(raw.createdAt)
    ) return null

    hashes.add(raw.sha256)
    paths.add(raw.path.toLowerCase())
    attachments.push({
      path: raw.path,
      filename: raw.filename,
      mime: raw.mime,
      size: raw.size,
      sha256: raw.sha256,
      createdAt: raw.createdAt,
    })
  }
  if (notes.some((note) => note.attachmentHashes.some((hash) => !hashes.has(hash)))) return null

  const tags: MarkdownBackupTagEntry[] = []
  const tagNames = new Set<string>()
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags) || value.tags.length > LIMITS.backupTagsMax) return null
    for (const raw of value.tags) {
      if (!isRecord(raw)) return null
      const name = typeof raw.name === 'string' ? raw.name : null
      if (name === null || name.length > LIMITS.tagNameMaxLength || !isBackupTagName(name)) return null
      const key = name.toLocaleLowerCase()
      if (tagNames.has(key)) return null
      if (raw.color !== null && (typeof raw.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(raw.color))) return null
      if (typeof raw.isManual !== 'boolean') return null
      tagNames.add(key)
      tags.push({ name, color: raw.color, isManual: raw.isManual })
    }
  }

  const summaries: MarkdownBackupSummaryEntry[] = []
  const summarized = new Set<string>()
  if (value.summaries !== undefined) {
    if (!Array.isArray(value.summaries)) return null
    for (const raw of value.summaries) {
      if (!isRecord(raw)) return null
      if (typeof raw.noteId !== 'string' || !noteIds.has(raw.noteId) || summarized.has(raw.noteId)) return null
      if (typeof raw.text !== 'string' || !raw.text || raw.text.length > LIMITS.aiSummaryMaxChars) return null
      if (raw.origin !== 'user' && raw.origin !== 'ai') return null
      if (typeof raw.language !== 'string' || !raw.language || raw.language.length > 16) return null
      if (raw.model !== null && (typeof raw.model !== 'string' || raw.model.length > 64)) return null
      if (typeof raw.evolved !== 'boolean') return null
      if (!isSafeSize(raw.refineCount)) return null
      if (typeof raw.sourceHash !== 'string' || !HASH_RE.test(raw.sourceHash)) return null
      if (!isTimestamp(raw.generatedAt) || !isTimestamp(raw.updatedAt)) return null
      summarized.add(raw.noteId)
      summaries.push({
        noteId: raw.noteId,
        text: raw.text,
        origin: raw.origin,
        language: raw.language,
        model: raw.model,
        evolved: raw.evolved,
        refineCount: raw.refineCount,
        sourceHash: raw.sourceHash,
        generatedAt: raw.generatedAt,
        updatedAt: raw.updatedAt,
      })
    }
  }

  const folders: MarkdownBackupFolderEntry[] = []
  const folderKeys = new Set<string>()
  if (value.folders !== undefined) {
    if (!Array.isArray(value.folders) || value.folders.length > LIMITS.importArchiveEntriesMax) return null
    for (const raw of value.folders) {
      if (!isRecord(raw)) return null
      const path = parseBackupFolderPath(raw.path)
      if (!path) return null
      const key = path.join('/').toLowerCase()
      if (folderKeys.has(key)) return null
      folderKeys.add(key)
      if (raw.icon !== null && (typeof raw.icon !== 'string' || raw.icon.length > 8)) return null
      if (raw.color !== null && !isOrganizerColor(raw.color)) return null
      if (typeof raw.position !== 'number' || !Number.isFinite(raw.position)) return null
      folders.push({
        path,
        icon: raw.icon,
        color: raw.color,
        position: raw.position,
      })
    }
  }

  const folderSettings: MarkdownBackupFolderSettingsEntry[] = []
  const settingsKeys = new Set<string>()
  if (value.folderSettings !== undefined) {
    if (!Array.isArray(value.folderSettings) || value.folderSettings.length > LIMITS.importArchiveEntriesMax) {
      return null
    }
    for (const raw of value.folderSettings) {
      if (!isRecord(raw)) return null
      const path = parseBackupFolderPath(raw.path)
      if (!path) return null
      const key = path.join('/').toLowerCase()
      if (settingsKeys.has(key)) return null
      settingsKeys.add(key)
      if (
        !isNullableBoolean(raw.summaryEnabled) ||
        !isNullableBoolean(raw.autoGenerate) ||
        !isNullableBoolean(raw.aiEnabled) ||
        !isNullableBoolean(raw.aiSearchEnabled)
      ) return null
      if (raw.aiMode !== null && raw.aiMode !== 'enabled' && raw.aiMode !== 'disabled') return null
      folderSettings.push({
        path,
        summaryEnabled: raw.summaryEnabled,
        aiMode: raw.aiMode,
        autoGenerate: raw.autoGenerate,
        aiEnabled: raw.aiEnabled,
        aiSearchEnabled: raw.aiSearchEnabled,
      })
    }
  }

  return {
    format: MARKDOWN_BACKUP_FORMAT,
    version: value.version,
    appVersion: value.appVersion,
    createdAt: value.createdAt,
    snapshot: value.snapshot,
    notes,
    attachments,
    ...(value.summaries === undefined ? {} : { summaries }),
    ...(value.tags === undefined ? {} : { tags }),
    ...(value.folders === undefined ? {} : { folders }),
    ...(value.folderSettings === undefined ? {} : { folderSettings }),
  }
}

function parseNoteAiSettings(raw: Record<string, unknown>): MarkdownBackupNoteAiSettings | null {
  if (!isNullableBoolean(raw.summaryEnabled) || !isNullableBoolean(raw.autoGenerate)) return null
  if (raw.aiMode !== 'inherit' && raw.aiMode !== 'enabled' && raw.aiMode !== 'disabled') return null
  if (typeof raw.aiEnabled !== 'boolean' || typeof raw.aiSearchEnabled !== 'boolean') return null
  return {
    summaryEnabled: raw.summaryEnabled,
    aiMode: raw.aiMode,
    autoGenerate: raw.autoGenerate,
    aiEnabled: raw.aiEnabled,
    aiSearchEnabled: raw.aiSearchEnabled,
  }
}

function parseBackupFolderPath(value: unknown): string[] | null {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > LIMITS.folderDepthMax ||
    value.some((name) => !isBackupFolderName(name))
  ) return null
  return value as string[]
}

function isNullableBoolean(value: unknown): value is boolean | null {
  return value === null || typeof value === 'boolean'
}

export function isSafeBackupPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 2048 || value.includes('\\')) return false
  if (value.startsWith('/') || value.endsWith('/')) return false
  const parts = value.split('/')
  return parts.every(
    (part) => part && part !== '.' && part !== '..' && !/[\u0000-\u001f]/.test(part),
  )
}

function isSafeSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isBackupFolderName(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= LIMITS.folderNameMaxLength &&
    value.trim() === value &&
    !/[\u0000-\u001f/\\]/.test(value)
}

/** 标签名与正文里的 `#tag` 同构：非空、不含空白与 `#`、前后不留空。 */
export function isBackupTagName(value: string): boolean {
  return value.length > 0 && value.trim() === value && !/[\s#\u0000-\u001f]/.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
