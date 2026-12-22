/** Produces restorable JSON, readable Markdown, and attachment files for every backup target. */
import {
  backupAttachmentPath,
  backupCompleteBody,
  backupCompletePath,
  backupManifestPath,
  isBackupTagName,
  parseMarkdownBackupManifest,
  type MarkdownBackupAttachmentEntry,
  type MarkdownBackupFolderEntry,
  type MarkdownBackupFolderSettingsEntry,
  type MarkdownBackupManifest,
  type MarkdownBackupNoteAiSettings,
  type MarkdownBackupNoteEntry,
  type MarkdownBackupNoteState,
  type MarkdownBackupSummaryEntry,
  type MarkdownBackupTagEntry,
  MARKDOWN_BACKUP_FORMAT,
  MARKDOWN_BACKUP_VERSION,
} from '@shared/backup-format'
import { APP_VERSION, LIMITS } from '@shared/constants'
import { extractAttachmentIds } from '@shared/markdown-utils'
import { organizerColorOrNull } from '@shared/organizer-colors'
import { truncateText } from '@shared/text-utils'
import type { ExportBundle, ExportPlan, ExportPlanEntry } from '@shared/types'
import { estimateZipSizeFromSizes } from '@shared/zip'
import {
  hasAttachmentStorage,
  isAttachmentObjectStorage,
  readAttachmentObjectStream,
} from '../attachments/backend'
import { attachmentObjectKey } from '../attachments/keys'
import { NOTE_COLUMNS_FULL, toFolder, toNote, toTag, type FolderRow, type NoteRow, type TagRow } from '../db/rows'
import type { Env } from '../env'
import { sha256Hex } from '../lib/encoding'
import { ApiError } from '../lib/errors'
import { safeAttachmentMime } from '../lib/image'

export type BackupFileKind = 'note' | 'attachment' | 'readme' | 'manifest' | 'complete'

/**
 * 浏览器组包时，大文件需要能单独下载。小文件（readme/manifest/complete）
 * 直接内联进清单，省掉往返。
 */
export type BackupFileSource =
  | { type: 'note'; id: string; rev: number; attachmentIds: string[] }
  | { type: 'attachment'; id: string }

export interface BackupFile {
  path: string
  byteLength: number
  sha256: string
  contentType: string
  kind: BackupFileKind
  open: () => Promise<ReadableStream<Uint8Array>>
  source?: BackupFileSource
}

export interface MaterializedBackupFile {
  path: string
  body: Uint8Array
  contentType: string
}

export interface Snapshot {
  payloadFiles: BackupFile[]
  manifestFile: BackupFile
  completeFile: BackupFile
  noteCount: number
  attachmentCount: number
  bytes: number
  stamp: string
  createdAt: Date
}

interface AttachmentSnapshotRow {
  id: string
  user_id: string
  filename: string
  mime: string
  size: number
  sha256: string
  storage: string
  created_at: number
}

const encoder = new TextEncoder()
const NOTE_PAGE_SIZE = 100
const ATTACHMENT_LOOKUP_BATCH = 200
const ATTACHMENT_REFERENCE_RE =
  /(?:https?:\/\/[^/\s<>"']+)?\/api\/files\/([0-9a-hjkmnp-tv-z]{26})(?=$|[\s>)\]"'?#])/g

export async function buildSnapshot(env: Env, userId: string): Promise<Snapshot> {
  const folderResult = await env.DB.prepare(
    `SELECT f.id, f.parent_id, f.name, f.icon, f.color, f.position, f.created_at, f.updated_at, f.deleted_at
       FROM folders f WHERE f.user_id = ?1 ORDER BY f.position ASC, f.id ASC`,
  ).bind(userId).all<FolderRow & { deleted_at: number | null }>()
  const folderRows = folderResult.results
  const folders = folderRows.map(toFolder)
  const folderPaths = buildFolderPaths(folders)
  const attachmentsById = new Map<string, AttachmentSnapshotRow>()

  const attachmentPathByHash = new Map<string, string>()
  const attachmentPathById = new Map<string, string>()
  const selectedAttachmentsByHash = new Map<string, AttachmentSnapshotRow>()

  const now = new Date()
  const stamp = formatStamp(now)
  const noteFiles: BackupFile[] = []
  const noteEntries: MarkdownBackupNoteEntry[] = []
  const usedPaths = new Set<string>()
  const notePages: PlannedNoteRef[][] = []
  const openNote = createVerifiedNoteReader(env, userId, attachmentPathById, notePages)
  let afterId = ''

  while (true) {
    const page = await env.DB.prepare(
      `SELECT ${NOTE_COLUMNS_FULL} FROM notes n
        WHERE n.user_id = ?1 AND n.id > ?2 ORDER BY n.id ASC LIMIT ?3`,
    ).bind(userId, afterId, NOTE_PAGE_SIZE).all<NoteRow>()
    if (!page.results.length) break

    const missingAttachmentIds = new Set<string>()
    for (const row of page.results) {
      for (const id of extractAttachmentIds(row.content)) {
        if (!attachmentsById.has(id)) missingAttachmentIds.add(id)
      }
    }
    await loadReferencedAttachments(env.DB, userId, missingAttachmentIds, attachmentsById)
    const pageAiSettings = await loadPageNoteAiSettings(
      env.DB,
      userId,
      page.results.map((row) => row.id),
    )

    const pageIndex = notePages.length
    const pageRefs: PlannedNoteRef[] = []

    for (const row of page.results) {
      const note = toNote(row)
      const noteAttachmentIds = new Set(extractAttachmentIds(note.content))
      for (const id of noteAttachmentIds) {
        const attachment = attachmentsById.get(id)
        if (!attachment) {
          throw new Error(`A referenced attachment is missing from the database: ${id}`)
        }
        validateAttachmentRow(attachment)
        if (!selectedAttachmentsByHash.has(attachment.sha256)) {
          selectedAttachmentsByHash.set(attachment.sha256, attachment)
          attachmentPathByHash.set(
            attachment.sha256,
            backupAttachmentPath(attachment.sha256, safeSegment(attachment.filename)),
          )
        }
        attachmentPathById.set(id, attachmentPathByHash.get(attachment.sha256)!)
      }

      const state: MarkdownBackupNoteState = note.deletedAt
        ? 'trash'
        : note.isArchived ? 'archived' : 'notes'
      const folderInfo = note.folderId ? folderPaths.get(note.folderId) : undefined
      const folder = folderInfo?.path ?? ''
      const base = `${safeSegment(note.title || 'Untitled note')}--${note.id.slice(-8)}`
      let path = `${state}/${folder ? `${folder}/` : ''}${base}.md`
      let suffix = 2
      while (usedPaths.has(path.toLowerCase())) {
        path = `${state}/${folder ? `${folder}/` : ''}${base}-${suffix++}.md`
      }
      usedPaths.add(path.toLowerCase())

      const rendered = renderNoteBody(note.content, path, attachmentPathById, noteAttachmentIds)
      const bytes = encoder.encode(rendered)
      const sha256 = await sha256Hex(bytes)
      const attachmentHashes = [...new Set(
        [...noteAttachmentIds].map((id) => attachmentsById.get(id)!.sha256),
      )].sort()
      const entry: MarkdownBackupNoteEntry = {
        id: note.id,
        path,
        title: note.title,
        folder: folderInfo?.names ?? [],
        attachmentHashes,
        state,
        archived: note.isArchived,
        bytes: bytes.byteLength,
        sha256,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
        deletedAt: note.deletedAt,
        isPinned: note.isPinned,
        isStarred: note.isStarred,
        position: note.position,
        ...(pageAiSettings.has(note.id) ? { aiSettings: pageAiSettings.get(note.id) } : {}),
      }
      noteEntries.push(entry)
      noteFiles.push({
        path,
        byteLength: bytes.byteLength,
        sha256,
        contentType: 'text/markdown; charset=utf-8',
        kind: 'note',
        source: { type: 'note', id: row.id, rev: row.rev, attachmentIds: [...noteAttachmentIds] },
        open: () => openNote(pageIndex, row.id),
      })
      pageRefs.push({
        id: row.id,
        rev: row.rev,
        path,
        sha256,
        attachmentIds: [...noteAttachmentIds],
      })
    }

    notePages.push(pageRefs)
    afterId = page.results.at(-1)!.id
    if (page.results.length < NOTE_PAGE_SIZE) break
  }

  const selectedAttachmentRows = [...selectedAttachmentsByHash.values()]
    .sort((a, b) => a.sha256.localeCompare(b.sha256))

  const attachmentEntries: MarkdownBackupAttachmentEntry[] = selectedAttachmentRows.map((row) => ({
    path: attachmentPathByHash.get(row.sha256)!,
    filename: row.filename,
    mime: row.mime,
    size: row.size,
    sha256: row.sha256,
    createdAt: row.created_at,
  }))
  const attachmentFiles: BackupFile[] = selectedAttachmentRows.map((row) => ({
    path: attachmentPathByHash.get(row.sha256)!,
    byteLength: row.size,
    sha256: row.sha256,
    contentType: row.mime,
    kind: 'attachment',
    source: { type: 'attachment', id: row.id },
    open: () => openVerifiedAttachment(env, row),
  }))

  const readmeFile = await staticFile(
    'README.txt',
    readme(stamp, noteEntries, attachmentEntries.length),
    'text/plain; charset=utf-8',
    'readme',
  )
  const summaryEntries = await loadBackupSummaries(env.DB, userId, new Set(noteEntries.map((entry) => entry.id)))
  const tagEntries = await loadBackupTags(env.DB, userId)
  const folderEntries = buildBackupFolderEntries(folderRows, folderPaths)
  const folderSettingsEntries = await loadBackupFolderSettings(
    env.DB,
    userId,
    folderPaths,
    new Set(folderRows.filter((folder) => folder.deleted_at === null).map((folder) => folder.id)),
  )
  const manifest: MarkdownBackupManifest = {
    format: MARKDOWN_BACKUP_FORMAT,
    version: MARKDOWN_BACKUP_VERSION,
    appVersion: APP_VERSION,
    createdAt: now.toISOString(),
    snapshot: stamp,
    notes: noteEntries,
    attachments: attachmentEntries,
    ...(summaryEntries.length ? { summaries: summaryEntries } : {}),
    // 只记颜色与手动标记：标签与笔记的关联由正文 `#tag` 派生，恢复时会自动重建。
    ...(tagEntries.length ? { tags: tagEntries } : {}),
    ...(folderEntries.length ? { folders: folderEntries } : {}),
    ...(folderSettingsEntries.length ? { folderSettings: folderSettingsEntries } : {}),
  }
  if (!parseMarkdownBackupManifest(manifest)) {
    throw new Error('The backup contains metadata that cannot be restored safely')
  }
  const manifestFile = await staticFileAsync(
    backupManifestPath(stamp),
    encoder.encode(JSON.stringify(manifest, null, 2)),
    'application/json; charset=utf-8',
    'manifest',
  )
  if (manifestFile.byteLength > LIMITS.importUploadMaxBytes) {
    throw new Error(`The backup manifest exceeds ${formatBytes(LIMITS.importUploadMaxBytes)}`)
  }
  const completeFile = await staticFile(
    backupCompletePath(stamp),
    backupCompleteBody(manifestFile.sha256),
    'text/plain; charset=utf-8',
    'complete',
  )
  const payloadFiles = [...noteFiles, ...attachmentFiles, readmeFile]
  const allFiles = [...payloadFiles, manifestFile, completeFile]

  return {
    payloadFiles,
    manifestFile,
    completeFile,
    noteCount: noteEntries.length,
    attachmentCount: attachmentEntries.length,
    bytes: allFiles.reduce((sum, file) => sum + file.byteLength, 0),
    stamp,
    createdAt: now,
  }
}

async function loadReferencedAttachments(
  db: D1Database,
  userId: string,
  ids: ReadonlySet<string>,
  target: Map<string, AttachmentSnapshotRow>,
): Promise<void> {
  const values = [...ids]
  for (let offset = 0; offset < values.length; offset += ATTACHMENT_LOOKUP_BATCH) {
    const chunk = values.slice(offset, offset + ATTACHMENT_LOOKUP_BATCH)
    const { results } = await db.prepare(
      `SELECT id, user_id, filename, mime, size, sha256, storage, created_at
         FROM attachments
        WHERE user_id = ?1 AND id IN (SELECT value FROM json_each(?2))`,
    ).bind(userId, JSON.stringify(chunk)).all<AttachmentSnapshotRow>()
    for (const row of results) target.set(row.id, row)
  }
}

export async function materializeSnapshot(snapshot: Snapshot): Promise<MaterializedBackupFile[]> {
  const files = [...snapshot.payloadFiles, snapshot.manifestFile, snapshot.completeFile]
  assertArchiveSizesCanBeRestored(files)
  const materialized: MaterializedBackupFile[] = []
  for (const file of files) {
    const body = await readBackupFile(file)
    if ((await sha256Hex(body)) !== file.sha256) {
      throw new Error(`Backup file changed while the archive was being created: ${file.path}`)
    }
    materialized.push({ path: file.path, body, contentType: file.contentType })
  }
  return materialized
}

async function readBackupFile(file: BackupFile): Promise<Uint8Array> {
  const reader = (await file.open()).getReader()
  const body = new Uint8Array(file.byteLength)
  let offset = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (offset + value.byteLength > body.byteLength) {
        throw new Error(`Backup source size changed: ${file.path}`)
      }
      body.set(value, offset)
      offset += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  if (offset !== body.byteLength) throw new Error(`Backup source size changed: ${file.path}`)
  return body
}

export async function buildJsonExport(env: Env, userId: string): Promise<Uint8Array> {
  const [folderRows, tagRows, userRows] = await env.DB.batch([
    env.DB.prepare(
      `SELECT f.id, f.parent_id, f.name, f.icon, f.color, f.position, f.created_at, f.updated_at
         FROM folders f WHERE f.user_id = ?1 AND f.deleted_at IS NULL ORDER BY f.position ASC`,
    ).bind(userId),
    env.DB.prepare(`SELECT t.id, t.name, t.color, t.created_at FROM tags t WHERE t.user_id = ?1`).bind(userId),
    env.DB.prepare(`SELECT login, name FROM users WHERE id = ?1`).bind(userId),
  ])
  const user = (userRows.results[0] as { login: string; name: string } | undefined) ?? null
  const metadata: Omit<ExportBundle, 'notes' | 'attachments'> = {
    format: 'inkstone-export',
    version: 1,
    exportedAt: Date.now(),
    user: { login: user?.login ?? 'unknown', name: user?.name ?? '' },
    folders: (folderRows as D1Result<FolderRow>).results.map(toFolder),
    tags: (tagRows as D1Result<TagRow>).results.map(toTag),
  }
  const chunks: Uint8Array[] = []
  let byteLength = 0
  const append = (value: string) => {
    const chunk = encoder.encode(value)
    byteLength += chunk.byteLength
    assertBundleByteLengthCanBeRestored(byteLength)
    chunks.push(chunk)
  }

  append(`${JSON.stringify(metadata).slice(0, -1)},"notes":[`)
  let afterId = ''
  let firstNote = true
  while (true) {
    const page = await env.DB.prepare(
      `SELECT ${NOTE_COLUMNS_FULL} FROM notes n
        WHERE n.user_id = ?1 AND n.id > ?2 ORDER BY n.id ASC LIMIT ?3`,
    ).bind(userId, afterId, NOTE_PAGE_SIZE).all<NoteRow>()
    if (!page.results.length) break

    for (const row of page.results) {
      append(`${firstNote ? '' : ','}${JSON.stringify(toNote(row))}`)
      firstNote = false
    }

    afterId = page.results.at(-1)!.id
    if (page.results.length < NOTE_PAGE_SIZE) break
  }
  append('],"attachments":[],"summaries":')
  const summaries = await env.DB.prepare(
    `SELECT note_id, summary_text, summary_origin, summary_language, model,
            summary_evolved, refine_count, source_hash, generated_at, updated_at
       FROM note_summaries WHERE user_id = ?1 ORDER BY note_id ASC`,
  ).bind(userId).all<{
    note_id: string
    summary_text: string
    summary_origin: string
    summary_language: string
    model: string | null
    summary_evolved: number
    refine_count: number
    source_hash: string
    generated_at: number | null
    updated_at: number
  }>()
  append(JSON.stringify(summaries.results.map((row) => ({
    noteId: row.note_id,
    text: row.summary_text,
    origin: row.summary_origin === 'user' ? 'user' : 'ai',
    language: row.summary_language || 'zh-CN',
    model: row.model,
    evolved: row.summary_evolved === 1,
    refineCount: row.refine_count,
    sourceHash: row.source_hash,
    generatedAt: row.generated_at ?? row.updated_at,
    updatedAt: row.updated_at,
  }))))
  append('}')

  const bytes = new Uint8Array(byteLength)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  assertBundleCanBeRestored(bytes)
  return bytes
}

export function assertArchiveCanBeRestored(files: readonly MaterializedBackupFile[]): void {
  assertArchiveSizesCanBeRestored(
    files.map((file) => ({ path: file.path, byteLength: file.body.byteLength })),
  )
}

function assertArchiveSizesCanBeRestored(
  files: readonly { path: string; byteLength: number }[],
): void {
  if (files.length > LIMITS.importArchiveEntriesMax) {
    throw ApiError.tooLarge(
      `The complete backup contains ${files.length} files, exceeding the restore limit of ${LIMITS.importArchiveEntriesMax}`,
    )
  }
  const expandedBytes = files.reduce((sum, file) => sum + file.byteLength, 0)
  if (!Number.isSafeInteger(expandedBytes) || expandedBytes > LIMITS.importArchiveExpandedMaxBytes) {
    throw ApiError.tooLarge(
      `Use folder restore when a backup exceeds ${formatBytes(LIMITS.importArchiveExpandedMaxBytes)}`,
    )
  }
  if (estimateZipSizeFromSizes(files) > LIMITS.importUploadMaxBytes) {
    throw ApiError.tooLarge(
      `Use folder restore when a backup exceeds ${formatBytes(LIMITS.importUploadMaxBytes)}`,
    )
  }
}

export function assertBundleCanBeRestored(bundle: Uint8Array): void {
  assertBundleByteLengthCanBeRestored(bundle.byteLength)
}

/** Worker 侧序列化 JSON 的上限。超限继续构造会被 `exceededCpu` 杀掉，用户拿不到响应。 */
function assertBundleByteLengthCanBeRestored(byteLength: number): void {
  if (byteLength > LIMITS.exportJsonMaxBytes) {
    throw new ApiError(
      413,
      'payload_too_large',
      `The JSON export is ${formatBytes(byteLength)}, over the ${formatBytes(LIMITS.exportJsonMaxBytes)} `
      + 'the Workers Free plan can build in one request (10 ms CPU). '
      + 'Use the folder backup after the browser-side archive is available.',
      { limitBytes: LIMITS.exportJsonMaxBytes, actualBytes: byteLength, hint: 'split' },
    )
  }
}

/**
 * ZIP 导出的打包前预检。必须在打包之前调：被打包限制杀掉时 isolate 直接终止，
 * `waitUntil` 里的失败记录不保证执行。比较解压后总量，本项目 ZIP 不压缩。
 */
export function snapshotExportOverflow(snapshot: Pick<Snapshot, 'bytes'>): number | null {
  return snapshot.bytes > LIMITS.exportArchiveMaxBytes ? snapshot.bytes : null
}

export function exportOverflowMessage(totalBytes: number): string {
  return `The backup is ${formatBytes(totalBytes)}, over the ${formatBytes(LIMITS.exportArchiveMaxBytes)} `
    + 'the Workers Free plan can pack in one request (10 ms CPU). '
    + 'Use the browser-side ZIP export for larger accounts.'
}

/** 清单条目类型由 `@shared/types` 定义，服务端与浏览器共用。 */
export type { ExportPlan, ExportPlanEntry } from '@shared/types'

/**
 * 只有这三类元数据内联进清单，笔记与附件一律走逐条下载。
 * 不用尺寸阈值：笔记动辄上百 KB，阈值高则清单膨胀、base64 又把 CPU 拉回 Worker。
 */
const INLINE_KINDS: ReadonlySet<BackupFileKind> = new Set(['readme', 'manifest', 'complete'])

/** 把快照转成浏览器组包用的清单：不含大文件字节，CRC32 因此完全由浏览器算。 */
export async function buildExportPlan(snapshot: Snapshot): Promise<ExportPlan> {
  const files = [...snapshot.payloadFiles, snapshot.manifestFile, snapshot.completeFile]
  const entries: ExportPlanEntry[] = []
  for (const file of files) {
    if (INLINE_KINDS.has(file.kind)) {
      entries.push({
        path: file.path,
        kind: file.kind,
        bytes: file.byteLength,
        sha256: file.sha256,
        inline: bytesToBase64(await readBackupFile(file)),
      })
      continue
    }
    if (file.source?.type === 'note') {
      entries.push({
        path: file.path,
        kind: file.kind,
        bytes: file.byteLength,
        sha256: file.sha256,
        url: `/api/export/note/${file.source.id}`,
        rev: file.source.rev,
      })
      continue
    }
    if (file.source?.type === 'attachment') {
      entries.push({
        path: file.path,
        kind: file.kind,
        bytes: file.byteLength,
        sha256: file.sha256,
        url: `/api/export/attachment/${file.source.id}`,
      })
      continue
    }
    throw new Error(`The backup entry cannot be streamed: ${file.path}`)
  }
  return {
    stamp: snapshot.stamp,
    noteCount: snapshot.noteCount,
    attachmentCount: snapshot.attachmentCount,
    bytes: snapshot.bytes,
    entries,
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(binary)
}

/**
 * 按计划批量重放笔记，返回 `路径 → 字节`。
 *
 * 一次 `json_each` 查询取回整批笔记，而不是每篇查一次——
 * 续跑的每一批都要塞进 50 个子请求里，逐篇查会直接超额度。
 * `rev` 对不上说明内容在这期间变了，必须失败：写上云的是过期内容比不传更糟。
 */
export async function renderPlannedNotes(
  env: Env,
  userId: string,
  planned: readonly { path: string; noteId?: string; noteRev?: number; attachmentIds?: string[] }[],
  attachmentPaths: ReadonlyMap<string, string>,
): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  const entries = planned.filter((file) => file.noteId)
  if (!entries.length) return out

  const { results } = await env.DB.prepare(
    `SELECT ${NOTE_COLUMNS_FULL} FROM notes n
      WHERE n.user_id = ?1 AND n.id IN (SELECT value FROM json_each(?2))`,
  ).bind(userId, JSON.stringify(entries.map((entry) => entry.noteId))).all<NoteRow>()
  const byId = new Map(results.map((row) => [row.id, row]))

  for (const entry of entries) {
    const row = byId.get(entry.noteId as string)
    if (!row) throw new Error(`A note disappeared during the backup: ${entry.path}`)
    if (entry.noteRev !== undefined && row.rev !== entry.noteRev) {
      throw new Error(`A note changed during the backup: ${entry.path}`)
    }
    out.set(entry.path, encoder.encode(
      renderNoteBody(row.content, entry.path, attachmentPaths, new Set(entry.attachmentIds ?? [])),
    ))
  }
  return out
}

/** 把计划里的附件条目转成「附件 id → 备份内路径」，供笔记渲染改写引用。 */
export function plannedAttachmentPaths(
  files: readonly { kind: BackupFileKind; path: string; attachmentId?: string }[],
): Map<string, string> {
  const out = new Map<string, string>()
  for (const file of files) {
    if (file.kind === 'attachment' && file.attachmentId) out.set(file.attachmentId, file.path)
  }
  return out
}

/**
 * 附件原始字节，供导出与云端备份使用。
 *
 * 只做 O(1) 元数据校验（size / storage 里的 sha256 / mime），**不做逐字节哈希**：
 * 线上 SHA-256 约 1.2 ms/MiB，25 MB 附件就是 30 ms，远超 Free 的 10 ms 预算。
 * 字节级校验留给还原方——清单里本来就带 sha256。
 */
export async function openAttachmentForBackup(
  env: Env,
  userId: string,
  attachmentId: string,
): Promise<{ body: ReadableStream<Uint8Array>; size: number; mime: string; sha256: string }> {
  const row = await env.DB.prepare(
    `SELECT id, user_id, filename, mime, size, sha256, storage FROM attachments
      WHERE id = ?1 AND user_id = ?2`,
  ).bind(attachmentId, userId).first<{
    id: string
    user_id: string
    filename: string
    mime: string
    size: number
    sha256: string
    storage: string
  }>()
  if (!row || !isAttachmentObjectStorage(row.storage)) {
    throw ApiError.notFound('Attachment not found')
  }
  const object = await readAttachmentObjectStream(
    env,
    row.storage,
    attachmentObjectKey({ user_id: row.user_id, id: row.id, mime: row.mime, filename: row.filename }),
  )
  if (!object) throw ApiError.notFound('Attachment data is missing')

  const mismatch = object.size !== null && object.size !== row.size
    || (object.metadata?.sha256 ? object.metadata.sha256 !== row.sha256 : false)
  if (mismatch) {
    await object.body.cancel().catch(() => {})
    throw new Error(`Attachment metadata does not match: ${row.filename}`)
  }
  return { body: object.body, size: row.size, mime: row.mime, sha256: row.sha256 }
}

/**
 * 单篇笔记的备份内容。`notePath` 只影响调用方自己这份导出的目录结构，
 * 但仍要拦住目录穿越与绝对路径。
 */
export async function openNoteForExport(
  env: Env,
  userId: string,
  noteId: string,
  notePath: string,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  if (!isSafeBackupPath(notePath)) throw ApiError.badRequest('The export path is invalid')

  const row = await env.DB.prepare(
    `SELECT ${NOTE_COLUMNS_FULL} FROM notes n WHERE n.user_id = ?1 AND n.id = ?2`,
  ).bind(userId, noteId).first<NoteRow>()
  if (!row) throw ApiError.notFound('Note not found')

  const referenced = [...new Set(extractAttachmentIds(row.content))]
  const attachmentPaths = await loadAttachmentExportPaths(env, userId, referenced)
  const note = toNote(row)
  const bytes = encoder.encode(
    renderNoteBody(note.content, notePath, attachmentPaths, new Set(referenced)),
  )
  return { bytes, contentType: 'text/markdown; charset=utf-8' }
}

/** 用 `json_each` 避开 D1 单语句 99 个绑定参数。 */
async function loadAttachmentExportPaths(
  env: Env,
  userId: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!ids.length) return out
  const { results } = await env.DB.prepare(
    `SELECT id, filename, sha256 FROM attachments
      WHERE user_id = ?1 AND id IN (SELECT value FROM json_each(?2))`,
  ).bind(userId, JSON.stringify(ids)).all<{ id: string; filename: string; sha256: string }>()
  for (const row of results) {
    out.set(row.id, backupAttachmentPath(row.sha256, safeSegment(row.filename)))
  }
  return out
}

/** 拒绝绝对路径、盘符与 `..`，避免清单被用来写到意外位置。 */
function isSafeBackupPath(path: string): boolean {
  if (!path || path.length > 1024) return false
  if (path.startsWith('/') || /^[a-zA-Z]:/.test(path)) return false
  return !path.split('/').some((segment) => segment === '..' || segment === '')
}

function renderNoteBody(
  content: string,
  notePath: string,
  attachmentPaths: ReadonlyMap<string, string>,
  referencedIds: ReadonlySet<string>,
): string {
  return content.replace(ATTACHMENT_REFERENCE_RE, (match, id: string) => {
    if (!referencedIds.has(id)) return match
    const attachmentPath = attachmentPaths.get(id)
    return attachmentPath ? relativeBackupUrl(notePath, attachmentPath) : match
  })
}

/** 流式阶段需要复核的笔记：构建期的路径、哈希与引用附件，用于发现并发修改。 */
interface PlannedNoteRef {
  id: string
  rev: number
  path: string
  sha256: string
  attachmentIds: string[]
}

/**
 * 按页批量取回并校验笔记内容。逐篇查询会让每篇笔记都消耗一次 D1 子请求，
 * Workers Free 单次调用只有 50 个，几十篇就会失败。
 * 只缓存当前页，流式读取按页顺序推进，内存峰值与构建阶段取一页时相当。
 */
function createVerifiedNoteReader(
  env: Env,
  userId: string,
  attachmentPaths: ReadonlyMap<string, string>,
  pages: PlannedNoteRef[][],
) {
  let cachedPage = -1
  let cached = new Map<string, Uint8Array>()
  return async (pageIndex: number, noteId: string): Promise<ReadableStream<Uint8Array>> => {
    if (pageIndex !== cachedPage) {
      cached = await readVerifiedNotePage(env, userId, attachmentPaths, pages[pageIndex] ?? [])
      cachedPage = pageIndex
    }
    const bytes = cached.get(noteId)
    if (!bytes) throw new Error(`A note changed while the backup was running: ${noteId}`)
    return streamBytes(bytes)
  }
}

async function readVerifiedNotePage(
  env: Env,
  userId: string,
  attachmentPaths: ReadonlyMap<string, string>,
  refs: readonly PlannedNoteRef[],
): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  if (!refs.length) return out
  // json_each 规避 D1 单语句 99 个绑定参数的上限（页大小为 100）。
  const { results } = await env.DB.prepare(
    `SELECT ${NOTE_COLUMNS_FULL} FROM notes n
      WHERE n.user_id = ?1 AND n.id IN (SELECT value FROM json_each(?2))`,
  ).bind(userId, JSON.stringify(refs.map((ref) => ref.id))).all<NoteRow>()
  const byId = new Map(results.map((row) => [row.id, row]))
  for (const ref of refs) {
    const row = byId.get(ref.id)
    if (!row || row.rev !== ref.rev) {
      throw new Error(`A note changed while the backup was running: ${ref.path}`)
    }
    const bytes = encoder.encode(
      renderNoteBody(row.content, ref.path, attachmentPaths, new Set(ref.attachmentIds)),
    )
    if ((await sha256Hex(bytes)) !== ref.sha256) {
      throw new Error(`A note changed while the backup was running: ${ref.path}`)
    }
    out.set(ref.id, bytes)
  }
  return out
}

async function openVerifiedAttachment(
  env: Env,
  row: AttachmentSnapshotRow,
): Promise<ReadableStream<Uint8Array>> {
  if (!isAttachmentObjectStorage(row.storage) || !hasAttachmentStorage(env, row.storage)) {
    throw new Error(`Attachment storage is unavailable: ${row.filename}`)
  }
  const object = await readAttachmentObjectStream(env, row.storage, attachmentObjectKey(row))
  if (!object) throw new Error(`Attachment data is missing: ${row.filename}`)
  if (object.size !== null && object.size !== row.size) {
    await object.body.cancel().catch(() => {})
    throw new Error(`Attachment checksum does not match: ${row.filename}`)
  }
  if (object.metadata?.sha256 && object.metadata.sha256 !== row.sha256) {
    await object.body.cancel().catch(() => {})
    throw new Error(`Attachment checksum metadata does not match: ${row.filename}`)
  }
  if (object.metadata?.mime && object.metadata.mime !== row.mime) {
    await object.body.cancel().catch(() => {})
    throw new Error(`Attachment type metadata does not match: ${row.filename}`)
  }
  return verifyAttachmentStream(object.body, row)
}

function verifyAttachmentStream(
  source: ReadableStream<Uint8Array>,
  row: AttachmentSnapshotRow,
): ReadableStream<Uint8Array> {
  const digest = new crypto.DigestStream('SHA-256')
  const digestWriter = digest.getWriter()
  const prefixLimit = 64 * 1024
  let prefix = new Uint8Array(0)
  let bytes = 0

  const fail = async (message: string): Promise<never> => {
    await digestWriter.abort(message).catch(() => {})
    throw new Error(message)
  }

  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      bytes += chunk.byteLength
      if (bytes > row.size) await fail(`Attachment size does not match: ${row.filename}`)
      if (prefix.byteLength < prefixLimit) {
        const take = Math.min(prefixLimit - prefix.byteLength, chunk.byteLength)
        const next = new Uint8Array(prefix.byteLength + take)
        next.set(prefix)
        next.set(chunk.subarray(0, take), prefix.byteLength)
        prefix = next
      }
      await digestWriter.write(chunk)
      controller.enqueue(chunk)
    },
    async flush() {
      if (bytes !== row.size) await fail(`Attachment size does not match: ${row.filename}`)
      if (safeAttachmentMime(prefix, row.mime) !== row.mime) {
        await fail(`Attachment type metadata does not match: ${row.filename}`)
      }
      await digestWriter.close()
      const actual = bytesToHex(new Uint8Array(await digest.digest))
      if (actual !== row.sha256) {
        throw new Error(`Attachment checksum does not match: ${row.filename}`)
      }
    },
  }))
}

function streamBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
}

function validateAttachmentRow(row: AttachmentSnapshotRow): void {
  if (!/^[0-9a-hjkmnp-tv-z]{26}$/.test(row.id)) throw new Error('Attachment metadata contains an invalid ID')
  if (!row.filename || row.filename.length > 180) throw new Error(`Invalid attachment filename: ${row.id}`)
  if (!Number.isSafeInteger(row.size) || row.size < 0 || row.size > LIMITS.attachmentMaxBytes) {
    throw new Error(`Invalid attachment size: ${row.filename}`)
  }
  if (!/^[0-9a-f]{64}$/.test(row.sha256)) throw new Error(`Invalid attachment checksum: ${row.filename}`)
  if (!isAttachmentObjectStorage(row.storage)) throw new Error(`Invalid attachment storage type: ${row.filename}`)
}

/** 摘要随笔记一起备份：只带上确实出现在本次快照里的笔记。 */
async function loadBackupSummaries(
  db: D1Database,
  userId: string,
  noteIds: ReadonlySet<string>,
): Promise<MarkdownBackupSummaryEntry[]> {
  const { results } = await db
    .prepare(
      `SELECT note_id, summary_text, summary_origin, summary_language, model,
              summary_evolved, refine_count, source_hash, generated_at, updated_at
         FROM note_summaries WHERE user_id = ?1`,
    )
    .bind(userId)
    .all<{
      note_id: string
      summary_text: string
      summary_origin: string
      summary_language: string
      model: string | null
      summary_evolved: number
      refine_count: number
      source_hash: string
      generated_at: number | null
      updated_at: number
    }>()

  const entries: MarkdownBackupSummaryEntry[] = []
  for (const row of results) {
    if (!noteIds.has(row.note_id)) continue
    if (!row.summary_text || row.summary_text.length > LIMITS.aiSummaryMaxChars) continue
    const generatedAt = row.generated_at ?? row.updated_at
    if (!Number.isSafeInteger(generatedAt) || generatedAt <= 0) continue
    entries.push({
      noteId: row.note_id,
      text: row.summary_text,
      origin: row.summary_origin === 'user' ? 'user' : 'ai',
      language: row.summary_language || 'zh-CN',
      model: row.model,
      evolved: row.summary_evolved === 1,
      refineCount: row.refine_count,
      sourceHash: row.source_hash,
      generatedAt,
      updatedAt: row.updated_at,
    })
  }
  return entries.sort((a, b) => a.noteId.localeCompare(b.noteId))
}

/**
 * 备份标签的展示属性。不存「哪篇笔记有哪些标签」：那层关联由正文 `#tag` 派生，
 * 恢复时 `buildNoteDerivedStatements` 会自动重建，丢失的只是颜色与手动标记。
 */
async function loadBackupTags(
  db: D1Database,
  userId: string,
): Promise<MarkdownBackupTagEntry[]> {
  const { results } = await db
    .prepare(
      `SELECT name, color, is_manual FROM tags
        WHERE user_id = ?1
        ORDER BY name COLLATE NOCASE ASC
        LIMIT ?2`,
    )
    .bind(userId, LIMITS.backupTagsMax)
    .all<{ name: string; color: string | null; is_manual: number }>()

  const entries: MarkdownBackupTagEntry[] = []
  const seen = new Set<string>()
  for (const row of results) {
    const name = row.name.trim()
    if (name.length > LIMITS.tagNameMaxLength || !isBackupTagName(name)) continue
    const key = name.toLocaleLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({
      name,
      color: row.color && /^#[0-9a-f]{6}$/i.test(row.color) ? row.color.toLowerCase() : null,
      isManual: row.is_manual === 1,
    })
  }
  return entries
}

/** 按页批量读单篇 AI 设置；没有设置行（用户未改过）的笔记不会进 map。 */
async function loadPageNoteAiSettings(
  db: D1Database,
  userId: string,
  noteIds: readonly string[],
): Promise<Map<string, MarkdownBackupNoteAiSettings>> {
  const out = new Map<string, MarkdownBackupNoteAiSettings>()
  if (!noteIds.length) return out
  const { results } = await db
    .prepare(
      `SELECT note_id, summary_enabled, auto_mode, auto_generate, ai_enabled, ai_search_enabled
         FROM note_ai_settings
        WHERE user_id = ?1 AND note_id IN (SELECT value FROM json_each(?2))`,
    )
    .bind(userId, JSON.stringify(noteIds))
    .all<{
      note_id: string
      summary_enabled: number | null
      auto_mode: string
      auto_generate: number | null
      ai_enabled: number
      ai_search_enabled: number
    }>()
  for (const row of results) {
    out.set(row.note_id, {
      summaryEnabled: toNullableFlag(row.summary_enabled),
      aiMode: row.auto_mode === 'enabled' || row.auto_mode === 'disabled' ? row.auto_mode : 'inherit',
      autoGenerate: toNullableFlag(row.auto_generate),
      aiEnabled: row.ai_enabled !== 0,
      aiSearchEnabled: row.ai_search_enabled !== 0,
    })
  }
  return out
}

function toNullableFlag(value: number | null): boolean | null {
  if (value === 1) return true
  if (value === 0) return false
  return null
}

/** 与文件夹创建接口一致：`truncateText(icon, 8)`。 */
const FOLDER_ICON_MAX_LENGTH = 8

function buildBackupFolderEntries(
  folderRows: readonly (FolderRow & { deleted_at: number | null })[],
  folderPaths: ReadonlyMap<string, BackupFolderPath>,
): MarkdownBackupFolderEntry[] {
  const entries: MarkdownBackupFolderEntry[] = []
  for (const folder of folderRows) {
    if (folder.deleted_at !== null) continue
    const info = folderPaths.get(folder.id)
    if (!info?.names.length) continue
    entries.push({
      path: info.names,
      icon: folder.icon ? truncateText(folder.icon, FOLDER_ICON_MAX_LENGTH) || null : null,
      color: organizerColorOrNull(folder.color),
      position: folder.position,
    })
  }
  return entries.sort((a, b) => a.path.join('/').localeCompare(b.path.join('/')))
}

/** 文件夹级 AI 默认设置；全 NULL 的行与已删文件夹的行都不进清单。 */
async function loadBackupFolderSettings(
  db: D1Database,
  userId: string,
  folderPaths: ReadonlyMap<string, BackupFolderPath>,
  activeFolderIds: ReadonlySet<string>,
): Promise<MarkdownBackupFolderSettingsEntry[]> {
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
  const entries: MarkdownBackupFolderSettingsEntry[] = []
  for (const row of results) {
    if (!activeFolderIds.has(row.folder_id)) continue
    const info = folderPaths.get(row.folder_id)
    if (!info?.names.length) continue
    const settings: Omit<MarkdownBackupFolderSettingsEntry, 'path'> = {
      summaryEnabled: toNullableFlag(row.summary_enabled),
      aiMode: row.auto_mode === 'enabled' || row.auto_mode === 'disabled' ? row.auto_mode : null,
      autoGenerate: toNullableFlag(row.auto_generate),
      aiEnabled: toNullableFlag(row.ai_enabled),
      aiSearchEnabled: toNullableFlag(row.ai_search_enabled),
    }
    if (
      settings.summaryEnabled === null &&
      settings.aiMode === null &&
      settings.autoGenerate === null &&
      settings.aiEnabled === null &&
      settings.aiSearchEnabled === null
    ) continue
    entries.push({ path: info.names, ...settings })
  }
  return entries.sort((a, b) => a.path.join('/').localeCompare(b.path.join('/')))
}

async function staticFile(
  path: string,
  text: string,
  contentType: string,
  kind: BackupFileKind,
): Promise<BackupFile> {
  const bytes = encoder.encode(text)
  return staticFileAsync(path, bytes, contentType, kind)
}

async function staticFileAsync(
  path: string,
  bytes: Uint8Array,
  contentType: string,
  kind: BackupFileKind,
): Promise<BackupFile> {
  const sha256 = await sha256Hex(bytes)
  return {
    path,
    byteLength: bytes.byteLength,
    sha256,
    contentType,
    kind,
    open: async () => streamBytes(bytes),
  }
}

interface BackupFolderPath {
  path: string
  names: string[]
}

function buildFolderPaths(folders: { id: string; parentId: string | null; name: string }[]) {
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const cache = new Map<string, BackupFolderPath>()
  const resolve = (id: string, visiting = new Set<string>()): BackupFolderPath => {
    if (cache.has(id)) return cache.get(id)!
    const folder = byId.get(id)
    if (!folder || visiting.has(id) || visiting.size >= LIMITS.folderDepthMax) {
      return { path: '', names: [] }
    }
    const next = new Set(visiting).add(id)
    const parent = folder.parentId
      ? resolve(folder.parentId, next)
      : { path: '', names: [] }
    const segment = safeSegment(folder.name)
    const value = {
      path: parent.path ? `${parent.path}/${segment}` : segment,
      names: [...parent.names, folder.name],
    }
    cache.set(id, value)
    return value
  }
  for (const folder of folders) resolve(folder.id)
  return cache
}

export function safeSegment(name: string): string {
  const normalized = name
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/[\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
  const cleaned = truncateText(normalized, 80).replace(/[\s.]+$/g, '')
  if (!cleaned) return 'Untitled'
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned)
    ? `_${cleaned}`
    : cleaned
}

function relativeBackupUrl(fromFile: string, toFile: string): string {
  const from = fromFile.split('/').slice(0, -1)
  const to = toFile.split('/')
  let common = 0
  while (common < from.length && common < to.length && from[common] === to[common]) common++
  const parts = [
    ...Array.from({ length: from.length - common }, () => '..'),
    ...to.slice(common),
  ]
  return parts.map((part) => part === '..' ? part : encodeURIComponent(part)).join('/')
}

export function formatStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const ms = String(date.getUTCMilliseconds()).padStart(3, '0')
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-${ms}`
}

function readme(
  stamp: string,
  notes: readonly MarkdownBackupNoteEntry[],
  attachments: number,
): string {
  const active = notes.filter((note) => note.state === 'notes').length
  const archived = notes.filter((note) => note.state === 'archived').length
  const trash = notes.filter((note) => note.state === 'trash').length
  return `Inkstone Markdown backup\n\nSnapshot (UTC): ${stamp}\nTotal notes: ${notes.length}\nActive: ${active}\nArchived: ${archived}\nTrash: ${trash}\nAttachments: ${attachments}\n\nnotes/ contains ordinary notes in their folder hierarchy.\narchived/ contains archived notes in their folder hierarchy.\ntrash/ contains trashed notes in their folder hierarchy.\nattachments/ contains referenced files in their original bytes; the checksum in each filename prevents collisions.\nmanifest.json records note state, timestamps, paths, and checksums.\n\nRestore this ZIP directly in Inkstone. For a backup larger than the browser upload limit, extract it and select the extracted folder instead.\nA backup is valid only when its COMPLETE file is present and matches manifest.json.\n`
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${Math.ceil(bytes / (1024 * 1024))} MB`
    : `${Math.ceil(bytes / 1024)} KB`
}
