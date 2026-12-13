import { LIMITS } from '@shared/constants'
import { truncateText } from '@shared/text-utils'
import type { Env } from '../env'
import { ApiError } from '../lib/errors'
import { sha256Hex } from '../lib/encoding'
import { acquireLease } from '../lib/lease'
import {
  hasReasonableImageDimensions,
  readImageSize,
  safeAttachmentMime,
} from '../lib/image'
import {
  deleteAttachmentObjects,
  putAttachmentObject,
  putAttachmentObjectStream,
  selectAttachmentStorage,
} from './backend'
import { drainAttachmentCleanup } from './cleanup'
import {
  attachmentCleanupTarget,
  attachmentObjectKey,
  type AttachmentObjectStorage,
} from './keys'

export interface PersistAttachmentInput {
  id: string
  userId: string
  noteId: string | null
  filename: string
  reportedMime: string
  bytes: Uint8Array
  createdAt: number
}

/** 流式变体：字节不经过 Worker 堆。 */
export interface PersistAttachmentStreamInput {
  id: string
  userId: string
  noteId: string | null
  filename: string
  reportedMime: string
  size: number
  /** 调用方声明的摘要；R2 会用它校验并回填实际值。 */
  declaredSha256: string | null
  createdAt: number
  /**
   * 真正开始读请求体的入口。**只在配额校通过后才调**：
   * 提前构造流会让写入方等一个永远不来的消费者（配额失败时）而永久挂住。
   */
  openStream: () => Promise<{ head: Uint8Array; stream: ReadableStream<Uint8Array> }>
}

export interface PersistedAttachment {
  id: string
  userId: string
  noteId: string | null
  filename: string
  mime: string
  size: number
  width: number | null
  height: number | null
  storage: AttachmentObjectStorage
  createdAt: number
}

/** 租约保证同账号上传串行，避免「先 SUM 再写」之间被并发插入撑爆配额。 */
async function withAttachmentQuota<T>(
  env: Env,
  userId: string,
  incomingBytes: number,
  task: () => Promise<T>,
): Promise<T> {
  const release = await acquireLease(
    env.DB,
    `attachment-quota:${userId}`,
    2 * 60 * 1000,
    'Another attachment upload is being finalized. Try again shortly',
  )
  try {
    const usage = await env.DB.prepare(
      `SELECT COALESCE(SUM(size), 0) AS bytes FROM attachments WHERE user_id = ?1`,
    ).bind(userId).first<{ bytes: number }>()
    if ((usage?.bytes ?? 0) + incomingBytes > LIMITS.attachmentQuotaBytes) {
      throw ApiError.tooLarge('The account attachment quota has been reached')
    }
    return await task()
  } finally {
    await release()
  }
}

export async function persistAttachmentWithinQuota(
  env: Env,
  input: PersistAttachmentInput,
): Promise<PersistedAttachment> {
  if (input.bytes.byteLength > LIMITS.attachmentMaxBytes) {
    throw ApiError.tooLarge('The file exceeds the 25 MB limit')
  }
  return withAttachmentQuota(env, input.userId, input.bytes.byteLength, () => persistAttachment(env, input))
}


/**
 * 只凭文件头判断真实类型与图片尺寸。调用方只保证传入前缀，不必给全量字节。
 */
function resolveAttachmentType(
  prefix: Uint8Array,
  reportedMime: string,
): { mime: string; dimensions: { width: number; height: number } | null } {
  const mime = safeAttachmentMime(prefix, reportedMime)
  const dimensions = readImageSize(prefix, mime)
  if (!hasReasonableImageDimensions(dimensions)) {
    return { mime: 'application/octet-stream', dimensions: null }
  }
  return { mime, dimensions }
}

interface AttachmentRowInput {
  id: string
  userId: string
  noteId: string | null
  filename: string
  mime: string
  size: number
  sha256: string
  dimensions: { width: number; height: number } | null
  createdAt: number
}

/** 写入元数据行；失败时把已经写下的对象排进清理队列，避免留下孤儿对象。 */
async function insertAttachmentRow(
  env: Env,
  storage: AttachmentObjectStorage,
  objectKey: string,
  row: AttachmentRowInput,
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO attachments (id, user_id, note_id, filename, mime, size, sha256, width, height, storage, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    )
      .bind(
        row.id,
        row.userId,
        row.noteId,
        row.filename,
        row.mime,
        row.size,
        row.sha256,
        row.dimensions?.width ?? null,
        row.dimensions?.height ?? null,
        storage,
        row.createdAt,
      )
      .run()
  } catch (error) {
    // 对象已写入成功，只需清掉 DB 失败后残留的对象。
    try {
      await deleteAttachmentObjects(env, storage, [objectKey])
    } catch (cleanupError) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO attachment_cleanup (object_key, user_id, created_at)
         VALUES (?1, ?2, ?3)`,
      )
        .bind(attachmentCleanupTarget(storage, objectKey), row.userId, Date.now())
        .run()
        .catch(() => {})
      console.warn('[inkstone] Attachment cleanup after a write rollback will retry later:', cleanupError)
    }
    throw error
  }
}

export async function persistAttachment(
  env: Env,
  input: PersistAttachmentInput,
): Promise<PersistedAttachment> {
  if (input.bytes.byteLength > LIMITS.attachmentMaxBytes) {
    throw ApiError.tooLarge('The file exceeds the 25 MB limit')
  }
  const storage = selectAttachmentStorage(env)
  if (!storage) {
    throw new ApiError(
      503,
      'storage_unavailable',
      'Attachment storage is not configured. Bind R2 or Workers KV before uploading files.',
    )
  }

  const { mime, dimensions } = resolveAttachmentType(input.bytes, input.reportedMime)
  const filename = sanitizeAttachmentFilename(input.filename)
  const sha256 = await sha256Hex(input.bytes)
  const objectKey = attachmentObjectKey({ user_id: input.userId, id: input.id, mime, filename })

  await putAttachmentObject(env, storage, objectKey, input.bytes, {
    userId: input.userId,
    objectId: input.id,
    kind: 'attachment',
    filename,
    mime,
    sha256,
  })

  await insertAttachmentRow(env, storage, objectKey, {
    id: input.id,
    userId: input.userId,
    noteId: input.noteId,
    filename,
    mime,
    size: input.bytes.byteLength,
    sha256,
    dimensions,
    createdAt: input.createdAt,
  })

  return {
    id: input.id,
    userId: input.userId,
    noteId: input.noteId,
    filename,
    mime,
    size: input.bytes.byteLength,
    width: dimensions?.width ?? null,
    height: dimensions?.height ?? null,
    storage,
    createdAt: input.createdAt,
  }
}

/**
 * 流式写入附件：Worker 只碰前 `head` 字节，其余透传给存储。
 *
 * 25 MB 全量 SHA-256 线上约 30 ms，是 10 ms 预算的 3 倍；摘要交给调用方算、
 * 由 R2 校验，Worker 就只剩一次流透传。
 * KV 无法校验，缺失摘要时宁可拒绝，也不退回 Worker 计算。
 */
export async function persistAttachmentStream(
  env: Env,
  input: PersistAttachmentStreamInput,
): Promise<PersistedAttachment> {
  if (input.size > LIMITS.attachmentMaxBytes) {
    throw ApiError.tooLarge('The file exceeds the 25 MB limit')
  }
  const storage = selectAttachmentStorage(env)
  if (!storage) {
    throw new ApiError(
      503,
      'storage_unavailable',
      'Attachment storage is not configured. Bind R2 or Workers KV before uploading files.',
    )
  }
  if (!input.declaredSha256) {
    throw ApiError.badRequest(
      'Streamed uploads must declare their SHA-256 so the storage can verify them '
      + 'without recomputing the whole file on the worker',
    )
  }
  const declaredSha256: string = input.declaredSha256
  const filename = sanitizeAttachmentFilename(input.filename)

  // 租约内先把配额算完，再读 body：否则被拒的上传还得把整个文件读一遍。
  const { mime, dimensions, objectKey, actual } = await withAttachmentQuota(
    env,
    input.userId,
    input.size,
    async () => {
      const { head, stream } = await input.openStream()
      const resolved = resolveAttachmentType(head, input.reportedMime)
      const key = attachmentObjectKey({ user_id: input.userId, id: input.id, mime: resolved.mime, filename })
      let digest: string
      try {
        digest = await putAttachmentObjectStream(env, storage, key, stream, {
          userId: input.userId,
          objectId: input.id,
          kind: 'attachment',
          filename,
          mime: resolved.mime,
          sha256: declaredSha256,
        })
      } catch (error) {
        // 摘要对不上是调用方的问题，不是服务端故障。
        if (String(error).includes('checksum you specified did not match')) {
          throw ApiError.badRequest(
            'The declared SHA-256 does not match the uploaded bytes. Send the digest of the exact body',
          )
        }
        throw error
      }
      return { mime: resolved.mime, dimensions: resolved.dimensions, objectKey: key, actual: digest }
    },
  )

  await insertAttachmentRow(env, storage, objectKey, {
    id: input.id,
    userId: input.userId,
    noteId: input.noteId,
    filename,
    mime,
    size: input.size,
    sha256: actual,
    dimensions,
    createdAt: input.createdAt,
  })

  return {
    id: input.id,
    userId: input.userId,
    noteId: input.noteId,
    filename,
    mime,
    size: input.size,
    width: dimensions?.width ?? null,
    height: dimensions?.height ?? null,
    storage,
    createdAt: input.createdAt,
  }
}

export function sanitizeAttachmentFilename(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/[\x00-\x1f]/g, '')
    .replace(/^\.+/, '')
    .trim()
  return truncateText(cleaned || 'file', 180)
}


export async function rollbackPersistedAttachments(
  env: Env,
  attachments: readonly PersistedAttachment[],
): Promise<void> {
  let statements: D1PreparedStatement[] = []
  const flush = async () => {
    if (!statements.length) return
    await env.DB.batch(statements)
    statements = []
  }

  for (const attachment of attachments) {
    const needed = 3
    if (statements.length + needed > 100) await flush()
    const objectKey = attachmentObjectKey({
      user_id: attachment.userId,
      id: attachment.id,
      mime: attachment.mime,
      filename: attachment.filename,
    })
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO attachment_cleanup (object_key, user_id, created_at)
         SELECT ?1, user_id, ?2 FROM attachments WHERE id = ?3 AND user_id = ?4`,
      ).bind(
        attachmentCleanupTarget(attachment.storage, objectKey),
        Date.now(),
        attachment.id,
        attachment.userId,
      ),
    )
    statements.push(
      env.DB.prepare(
        `DELETE FROM import_mappings
          WHERE user_id = ?1 AND entity = 'attachment' AND target_id = ?2`,
      ).bind(attachment.userId, attachment.id),
    )
    statements.push(
      env.DB.prepare(`DELETE FROM attachments WHERE id = ?1 AND user_id = ?2`).bind(
        attachment.id,
        attachment.userId,
      ),
    )
  }
  await flush()
  await drainAttachmentCleanup(env).catch((error) => {
    console.warn('[inkstone] Attachment cleanup after an import rollback will retry later:', error)
  })
}
