import type { S3Config, WebdavConfig } from '@shared/types'
import { buildTar, type TarEntry } from '@shared/tar'
import type { Env } from '../env'
import { decryptSecret } from '../lib/crypto'
import { sha256Hex } from '../lib/encoding'
import { friendlyError, isTransientBackupError } from './common'
import type { TargetRow } from './engine'
import { base64ToBytes, planStepCount, type BackupPlan, type PlannedFile } from './progress'
import { openAttachmentForBackup, plannedAttachmentPaths, renderPlannedNotes } from './snapshot'
import { s3PutBatch, type S3Secret } from './s3'
import { webdavPutBatch, type BatchFile, type WebdavSecret } from './webdav'

export interface BatchProgress {
  /** 本步实际传上去的文件数与字节数。 */
  files: number
  bytes: number
  /** 传完这一步后还剩多少步。 */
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

/** 读一个对象体。长度已知时先分配再单次拷贝，避免 chunks 数组带来的第二次全量拷贝。 */
async function readAll(
  object: { body: ReadableStream<Uint8Array> },
  byteLength: number,
): Promise<Uint8Array> {
  const out = new Uint8Array(byteLength)
  const reader = object.body.getReader()
  let offset = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (offset + value.byteLength > byteLength) throw new Error('An attachment changed size during the backup')
    out.set(value, offset)
    offset += value.byteLength
  }
  if (offset !== byteLength) throw new Error('An attachment changed size during the backup')
  return out
}

/** 取出一个条目要写入卷的字节。笔记按批查询，附件逐个读。 */
async function materializeEntries(
  env: Env,
  userId: string,
  files: readonly PlannedFile[],
  attachmentPaths: ReadonlyMap<string, string>,
): Promise<TarEntry[]> {
  const notes = await renderPlannedNotes(env, userId, files, attachmentPaths)
  const entries: TarEntry[] = []

  for (const file of files) {
    let bytes: Uint8Array
    if (file.inline !== undefined) {
      bytes = base64ToBytes(file.inline)
    } else if (file.noteId) {
      const rendered = notes.get(file.path)
      if (!rendered) throw new Error(`A note disappeared during the backup: ${file.path}`)
      bytes = rendered
    } else if (file.attachmentId) {
      bytes = await readAll(await openAttachmentForBackup(env, userId, file.attachmentId), file.byteLength)
    } else {
      throw new Error(`The backup entry cannot be replayed: ${file.path}`)
    }
    if (bytes.byteLength !== file.byteLength) {
      throw new Error(`A file changed during the backup: ${file.path}`)
    }
    // 笔记与小文件是我们自己渲染的，可以直接比对摘要；
    // 附件动辄几十 MB，重算摘要的 CPU 不划算——它的长度与 R2 元数据已在读取时校验过。
    if (file.attachmentId === undefined && (await sha256Hex(bytes)) !== file.sha256) {
      throw new Error(`A file changed during the backup: ${file.path}`)
    }
    entries.push({ path: file.path, data: bytes })
  }
  return entries
}

/**
 * 推进备份的一步。
 *
 * 步与卷一一对应，大文件各占一步，最后一步传控制文件（manifest / readme / COMPLETE）。
 * 每卷打成一份独立可解压的 tar，因此一次调用只需要一次 PUT ——
 * 这正是替换「每文件一次 PUT」的原因：公网 WebDAV 上单请求时延是主要成本。
 */
export async function deliverBackupStep(
  env: Env,
  userId: string,
  target: TargetRow,
  plan: BackupPlan,
  step: number,
  signal: AbortSignal,
): Promise<BatchProgress> {
  const config = safeParse(target.config)
  const secret = target.secret
    ? await decryptSecret<S3Secret & WebdavSecret>(env, target.id, target.secret)
    : null
  if (!secret) {
    throw new Error('Backup credentials could not be decrypted. Enter them again in Settings')
  }

  const stepCount = planStepCount(plan)
  const mtime = Math.floor(Date.now() / 1000)
  const volumeCount = plan.volumes.length
  const externals = plan.externals ?? []

  let batch: BatchFile[]
  if (step < volumeCount) {
    const volume = plan.volumes[step]!
    const slice = volume.indexes.map((index) => plan.files[index]!)
    const entries = await materializeEntries(env, userId, slice, plannedAttachmentPaths(plan.files))
    batch = [{
      path: volume.path,
      bytes: buildTar(entries, mtime),
      contentType: 'application/x-tar',
    }]
  } else if (step < volumeCount + externals.length) {
    // 超过单卷字节上限的文件：原字节直传。还原方看到的就是同路径的普通文件，
    // 与卷内条目无差别，因此 manifest 不需要任何额外标记。
    const file = plan.files[externals[step - volumeCount]!]!
    const [entry] = await materializeEntries(env, userId, [file], plannedAttachmentPaths(plan.files))
    batch = [{ path: file.path, bytes: entry!.data, contentType: file.contentType }]
  } else {
    // 控制文件：内联小文件直接落盘，体积可忽略
    batch = plan.files
      .filter((file) => file.inline !== undefined)
      .map((file) => ({
        path: file.path,
        bytes: base64ToBytes(file.inline!),
        contentType: file.contentType,
      }))
  }

  const result = await withRetry(() => (
    target.type === 's3'
      ? s3PutBatch(config, secret, plan.stamp, plan.runDir, batch, signal)
      : webdavPutBatch(config, secret, plan.runDir, batch, signal, { skipMkdir: step > 0 })
  ), signal)

  return {
    files: result.files,
    bytes: result.bytes,
    remaining: stepCount - step - 1,
  }
}

/**
 * 调用内重试一次。失败后必须等一会儿：Koofr 在 524（125 s 读超时）之后仍锁着同一路径，
 * 立刻重发必撞 423 Locked。连续失败由 runner 的单步重试（隔 60 s、跨调用）接手。
 */
const UPLOAD_RETRY_DELAY_MS = 20_000
const MAX_UPLOAD_ATTEMPTS = 2

/** 可被中止提前唤醒的等待。 */
function waitBeforeRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = () => {
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

async function withRetry<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt++) {
    try {
      return await run()
    } catch (error) {
      lastError = error
      // 签名错、权限错重试也没用；整轮预算已耗尽时重试只会再拿一个中止错误。
      if (!isTransientBackupError(error) || signal.aborted || attempt === MAX_UPLOAD_ATTEMPTS) break
      // 每次都写日志：落库的只有最后一次的错误，没有这几行看不出根因
      // （例如 524 超时后重试撞上 423，只留 423 会让人以为是锁的问题）。
      // 格式串必须是字面量（告警 Semgrep unsafe-formatstring）：动态内容一律作为附加参数传。
      console.warn(
        '[inkstone] Backup upload failed, retrying:',
        `attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS}`,
        `after ${UPLOAD_RETRY_DELAY_MS}ms`,
        friendlyError(error),
      )
      await waitBeforeRetry(UPLOAD_RETRY_DELAY_MS, signal)
    }
  }
  throw new Error(friendlyError(lastError))
}
