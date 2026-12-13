import type { S3Config, WebdavConfig } from '@shared/types'
import type { Env } from '../env'
import { decryptSecret } from '../lib/crypto'
import { sha256Hex } from '../lib/encoding'
import { friendlyError, isTransientBackupError } from './common'
import type { TargetRow } from './engine'
import { openAttachmentForBackup, plannedAttachmentPaths, renderPlannedNotes } from './snapshot'
import { base64ToBytes, planBatchSize, type BackupPlan, type PlannedFile } from './progress'
import { s3PutBatch, type S3Secret } from './s3'
import { webdavPutBatch, type BatchFile, type WebdavSecret } from './webdav'

export interface BatchProgress {
  /** 本批实际传上去的文件数与字节数。 */
  files: number
  bytes: number
  /** 传完这一批后还剩多少个文件。 */
  remaining: number
}

function safeParse(raw: string): S3Config & WebdavConfig {
  try {
    const value = JSON.parse(raw) as unknown
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as S3Config & WebdavConfig)
      : ({} as S3Config & WebdavConfig)
  } catch {
    return {} as S3Config & WebdavConfig
  }
}

async function readAll(object: { body: ReadableStream<Uint8Array> }): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = object.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** 取出一个批次要上传的字节。笔记按批查询，附件逐个读。 */
async function materializeBatch(
  env: Env,
  userId: string,
  slice: readonly PlannedFile[],
  attachmentPaths: ReadonlyMap<string, string>,
): Promise<BatchFile[]> {
  const notes = await renderPlannedNotes(env, userId, slice, attachmentPaths)

  const batch: BatchFile[] = []
  for (const file of slice) {
    let bytes: Uint8Array
    if (file.inline !== undefined) {
      bytes = base64ToBytes(file.inline)
    } else if (file.noteId) {
      const rendered = notes.get(file.path)
      if (!rendered) throw new Error(`A note disappeared during the backup: ${file.path}`)
      bytes = rendered
    } else if (file.attachmentId) {
      bytes = await readAll(await openAttachmentForBackup(env, userId, file.attachmentId))
    } else {
      throw new Error(`The backup entry cannot be replayed: ${file.path}`)
    }
    if (bytes.byteLength !== file.byteLength) {
      throw new Error(`A file changed during the backup: ${file.path}`)
    }
    // 笔记与小文件的字节是我们自己渲染的，可以直接比对摘要；
    // 附件动辄几十 MB，重算摘要的 CPU 不划算——它的长度与 R2 元数据已在读取时校验过。
    if (file.attachmentId === undefined && (await sha256Hex(bytes)) !== file.sha256) {
      throw new Error(`A file changed during the backup: ${file.path}`)
    }
    batch.push({ path: file.path, bytes, contentType: file.contentType })
  }
  return batch
}

/**
 * 把计划里从 `from` 开始的一批文件传到目标上。
 *
 * 续跑时快照已不在内存，字节靠计划里的定位重新取；
 * 长度或 `rev` 不符即失败——把过期内容写进备份比不传更糟。
 */
export async function deliverBackupBatch(
  env: Env,
  userId: string,
  target: TargetRow,
  plan: BackupPlan,
  from: number,
  signal: AbortSignal,
): Promise<BatchProgress> {
  const slice = plan.files.slice(from, from + planBatchSize(plan.files, from))
  if (!slice.length) return { files: 0, bytes: 0, remaining: 0 }

  const config = safeParse(target.config)
  const secret = target.secret
    ? await decryptSecret<S3Secret & WebdavSecret>(env, target.id, target.secret)
    : null
  if (!secret) {
    throw new Error('Backup credentials could not be decrypted. Enter them again in Settings')
  }

  const batch = await materializeBatch(env, userId, slice, plannedAttachmentPaths(plan.files))

  const result = await withRetry(() => (
    target.type === 's3'
      ? s3PutBatch(config, secret, plan.stamp, plan.runDir, batch, signal)
      : webdavPutBatch(config, secret, plan.runDir, batch, signal)
  ))

  return {
    files: result.files,
    bytes: result.bytes,
    remaining: plan.files.length - from - result.files,
  }
}

/**
 * 网络抖动重试一次。只在明确的瞬时错误上重试——签名错、权限错重试也没用。
 */
async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!isTransientBackupError(error)) throw new Error(friendlyError(error))
    return await run().catch((retryError: unknown) => { throw new Error(friendlyError(retryError)) })
  }
}
