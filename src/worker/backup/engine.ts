import { mergeSettings } from '@shared/constants'
import { truncateText } from '@shared/text-utils'
import type {
  BackupRun,
  BackupTarget,
  BackupTargetResult,
  S3Config,
  TestConnectionResult,
  WebdavConfig,
} from '@shared/types'
import type { Env } from '../env'
import { decryptSecret } from '../lib/crypto'
import { ApiError } from '../lib/errors'
import { newId } from '../lib/id'
import { acquireLease } from '../lib/lease'
import { buildSnapshot, type Snapshot } from './snapshot'
import { backupRunDir, backupSnapshotFiles } from './archive'
import { friendlyError, isTransientBackupError, fitsInOneRun } from './common'
import { forEachConcurrent } from './concurrency'
import {
  buildBackupPlan,
  createRunTasks,
  persistRun,
  planTooLarge,
  saveRunPlan,
  updateTargetStates,
} from './progress'
import {
  s3DeliverFiles,
  s3DeleteArchive,
  s3ListBackups,
  s3ListDirFiles,
  s3Test,
  type S3Secret,
} from './s3'
import {
  webdavDeliverFiles,
  webdavDeleteArchive,
  webdavListBackups,
  webdavListDirFiles,
  webdavTest,
  type WebdavSecret,
} from './webdav'
import { pruneOldBackups, recordSuccessfulBackup } from './retention'

export interface TargetRow {
  id: string
  user_id: string
  type: 'webdav' | 's3'
  name: string
  enabled: number
  config: string
  secret: string | null
  last_run_at: number | null
  last_status: string | null
  last_error: string | null
  created_at: number
  updated_at: number
}

export function toBackupTarget(row: TargetRow): BackupTarget {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    enabled: row.enabled === 1,
    config: safeParse(row.config),
    hasSecret: Boolean(row.secret),
    lastRunAt: row.last_run_at,
    lastStatus: (row.last_status as 'success' | 'failed' | null) ?? null,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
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

const TARGET_TIMEOUT_MIN_MS = 12 * 60_000
const TARGET_TIMEOUT_MAX_MS = 2 * 60 * 60_000
const BACKUP_LEASE_TTL_MS = 30 * 60_000
const BACKUP_LEASE_RENEW_MS = 5 * 60_000
const TEST_TIMEOUT_MS = 20_000

export interface RunOptions {
  trigger: 'manual' | 'cron'
  targetIds?: string[]
}


export async function runBackup(env: Env, userId: string, options: RunOptions): Promise<BackupRun> {
  // 分片备份的租约只覆盖「落盘 + 起跑」这一段，剩下的由闹钟推进，
  // 所以必须额外挡住「上一轮还没跑完就再点一次」。
  const active = await env.DB.prepare(
    `SELECT 1 AS active FROM backup_tasks WHERE user_id = ?1 LIMIT 1`,
  ).bind(userId).first<{ active: number }>()
  if (active) {
    throw ApiError.conflict('A backup is still running. Wait for it to finish')
  }

  const release = await acquireLease(
    env.DB,
    `snapshot_lock:${userId}`,
    BACKUP_LEASE_TTL_MS,
    'A backup or export is already running. Try again later',
  )

  const heartbeat = setInterval(() => {
    void release.renew().then((ok) => {
      if (!ok) console.error(`[inkstone] Backup lease was lost for ${userId}`)
    }).catch((error) => {
      console.warn('[inkstone] Backup lease renewal failed:', error instanceof Error ? error.message : error)
    })
  }, BACKUP_LEASE_RENEW_MS)
  try {
    return await runBackupUnlocked(env, userId, options)
  } finally {
    clearInterval(heartbeat)
    await release()
  }
}

async function runBackupUnlocked(
  env: Env,
  userId: string,
  options: RunOptions,
): Promise<BackupRun> {
  const startedAt = Date.now()
  const runId = newId()

  const targets = await loadTargets(env, userId, options.targetIds)
  if (!targets.length) {
    const empty: BackupRun = {
      id: runId,
      trigger: options.trigger,
      status: 'failed',
      startedAt,
      finishedAt: Date.now(),
      noteCount: 0,
      fileCount: 0,
      bytes: 0,
      results: [],
    }
    await persistRunSafely(env, userId, empty, 'No backup targets are enabled')
    return empty
  }

  let snapshot: Snapshot
  try {
    snapshot = await buildSnapshot(env, userId)
  } catch (error) {
    const message = friendlyError(error)
    const results: BackupTargetResult[] = targets.map((target) => ({
      targetId: target.id,
      targetName: target.name,
      targetType: target.type,
      ok: false,
      files: 0,
      bytes: 0,
      ms: Date.now() - startedAt,
      error: truncateText(message, 1000),
    }))
    const failed: BackupRun = {
      id: runId,
      trigger: options.trigger,
      status: 'failed',
      startedAt,
      finishedAt: Date.now(),
      noteCount: 0,
      fileCount: 0,
      bytes: 0,
      results,
    }
    await recordOutcomeSafely(env, userId, failed, targets)
    return failed
  }

  const user = await env.DB.prepare(`SELECT settings FROM users WHERE id = ?1`).bind(userId).first<{ settings: string }>()
  const retentionCount = mergeSettings(user ? safeParse(user.settings) : {}).backup.retentionCount

  const files = backupSnapshotFiles(snapshot)
  if (!fitsInOneRun(files.length)) {
    return await startChunkedRun(env, userId, runId, startedAt, options.trigger, targets, snapshot)
  }

  const results = new Array<BackupTargetResult>(targets.length)
  await forEachConcurrent(targets, 2, async (target, index) => {
    results[index] = await deliverToTarget(env, target, snapshot, retentionCount)
  })

  const okCount = results.filter((r) => r.ok).length
  const run: BackupRun = {
    id: runId,
    trigger: options.trigger,
    status: okCount === results.length ? 'success' : okCount === 0 ? 'failed' : 'partial',
    startedAt,
    finishedAt: Date.now(),
    noteCount: snapshot.noteCount,
    fileCount: results.reduce((sum, r) => sum + r.files, 0),
    bytes: results.reduce((sum, r) => sum + r.bytes, 0),
    results,
  }

  await recordOutcomeSafely(env, userId, run, targets)
  return run
}

/**
 * 一次调用发不完所有上传请求时，把计划与进度落盘后立刻返回 running，
 * 剩下由 `BackupRunner` 的闹钟一批批推进。
 */
async function startChunkedRun(
  env: Env,
  userId: string,
  runId: string,
  startedAt: number,
  trigger: 'manual' | 'cron',
  targets: readonly TargetRow[],
  snapshot: Snapshot,
): Promise<BackupRun> {
  const fail = async (message: string): Promise<BackupRun> => {
    const text = truncateText(message, 1000)
    const results: BackupTargetResult[] = targets.map((target) => ({
      targetId: target.id,
      targetName: target.name,
      targetType: target.type,
      ok: false,
      files: 0,
      bytes: 0,
      ms: Date.now() - startedAt,
      error: text,
    }))
    const failed: BackupRun = {
      id: runId,
      trigger,
      status: 'failed',
      startedAt,
      finishedAt: Date.now(),
      noteCount: snapshot.noteCount,
      fileCount: 0,
      bytes: 0,
      results,
    }
    await recordOutcomeSafely(env, userId, failed, targets)
    return failed
  }

  if (!env.BACKUP_RUNNER) return await fail('Chunked backups are unavailable on this deployment')

  const plan = await buildBackupPlan(snapshot)
  if (planTooLarge(plan)) {
    return await fail('This account has too many notes to back up in batches. Remove some notes first.')
  }

  const running: BackupRun = {
    id: runId,
    trigger,
    status: 'running',
    startedAt,
    finishedAt: null,
    noteCount: snapshot.noteCount,
    fileCount: 0,
    bytes: 0,
    results: targets.map((target) => ({
      targetId: target.id,
      targetName: target.name,
      targetType: target.type,
      ok: false,
      files: 0,
      bytes: 0,
      ms: 0,
      error: null,
    })),
  }

  try {
    await env.DB.prepare(
      `INSERT INTO backup_runs (id, user_id, trigger, status, started_at, finished_at,
         note_count, file_count, bytes, detail)
       VALUES (?1, ?2, ?3, 'running', ?4, NULL, ?5, 0, 0, ?6)`,
    ).bind(runId, userId, trigger, startedAt, snapshot.noteCount, JSON.stringify(running.results)).run()
    await createRunTasks(env, {
      runId,
      userId,
      targets: targets.map((target) => ({ id: target.id, name: target.name, type: target.type })),
    })
    await saveRunPlan(env, runId, plan)
    await env.BACKUP_RUNNER.get(env.BACKUP_RUNNER.idFromName(runId)).fetch('https://backup-runner/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId }),
    })
  } catch (error) {
    return await fail(`Could not start the batch backup: ${friendlyError(error)}`)
  }

  return running
}

async function deliverToTarget(
  env: Env,
  target: TargetRow,
  snapshot: Snapshot,
  retentionCount: number,
): Promise<BackupTargetResult> {
  const started = Date.now()
  const base: Omit<BackupTargetResult, 'ok' | 'files' | 'bytes' | 'ms' | 'error'> = {
    targetId: target.id,
    targetName: target.name,
    targetType: target.type,
  }

  try {
    const config = safeParse(target.config)
    const secret = target.secret
      ? await decryptSecret<S3Secret & WebdavSecret>(env, target.id, target.secret)
      : null
    if (!secret) {
      throw new Error('Backup credentials could not be decrypted. Enter them again in Settings')
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), targetTimeoutMs(snapshot))
      try {
        const runDir = backupRunDir(snapshot)
        const runFiles = backupSnapshotFiles(snapshot)
        const outcome =
          target.type === 's3'
            ? await s3DeliverFiles(config, secret, snapshot, runDir, controller.signal)
            : await webdavDeliverFiles(config, secret, snapshot, runDir, controller.signal)
        let warning: string | undefined
        try {
          await recordSuccessfulBackup(env.DB, target, snapshot, runDir, runFiles.map((file) => file.path))
          const cleanup = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)])
          const signal = () => AbortSignal.any([cleanup, AbortSignal.timeout(10_000)])
          const isS3 = target.type === 's3'
          const pruned = await pruneOldBackups(env.DB, target, retentionCount, {
            listBackups: () => isS3
              ? s3ListBackups(config, secret, signal())
              : webdavListBackups(config, secret, signal()),
            listFiles: (dir) => isS3
              ? s3ListDirFiles(config, secret, dir, signal())
              : webdavListDirFiles(config, secret, dir, signal()),
            remove: (path) => isS3
              ? s3DeleteArchive(config, secret, path, signal())
              : webdavDeleteArchive(config, secret, path, signal()),
          })
          // 单次调用删不完很常见（6 个 68 文件的旧目录要 400+ 个子请求）。
          // 续跑路径会交给 DO 闹钟继续；这里只能如实告知。
          if (pruned.more) {
            warning = 'Old backup cleanup will continue after the next successful backup'
          }
        } catch (error) {
          warning = truncateText(friendlyError(error), 1000)
        }
        return { ...base, ok: true, files: outcome.files, bytes: outcome.bytes, ms: Date.now() - started, error: null, ...(warning ? { warning } : {}) }
      } catch (error) {
        if (attempt > 0 || !isTransientBackupError(error)) throw error
      } finally {
        clearTimeout(timer)
      }
    }
    throw new Error('Backup transfer did not complete')
  } catch (err) {
    return {
      ...base,
      ok: false,
      files: 0,
      bytes: 0,
      ms: Date.now() - started,
      error: truncateText(friendlyError(err), 1000),
    }
  }
}

function targetTimeoutMs(snapshot: Snapshot): number {
  const transferBudget = snapshot.bytes / (128 * 1024) * 1000
  const requestBudget = (snapshot.payloadFiles.length + 2) * 500
  return Math.min(
    TARGET_TIMEOUT_MAX_MS,
    Math.max(TARGET_TIMEOUT_MIN_MS, 5 * 60_000 + transferBudget + requestBudget),
  )
}

async function loadTargets(env: Env, userId: string, ids?: string[]): Promise<TargetRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM backup_targets WHERE user_id = ?1 AND enabled = 1 ORDER BY created_at ASC`,
  )
    .bind(userId)
    .all<TargetRow>()
  if (!ids?.length) return results
  const wanted = new Set(ids)
  return results.filter((t) => wanted.has(t.id))
}

async function persistRunSafely(
  env: Env,
  userId: string,
  run: BackupRun,
  note?: string,
): Promise<void> {
  try {
    await persistRun(env, userId, run, note)
  } catch (error) {
    console.error('[inkstone] Backup completed, but writing the run record failed:', run.id, error)
  }
}

async function recordOutcomeSafely(
  env: Env,
  userId: string,
  run: BackupRun,
  targets: readonly TargetRow[],
): Promise<void> {
  await persistRunSafely(env, userId, run)
  try {
    await updateTargetStates(env, userId, run.results, targets)
  } catch (error) {
    console.error('[inkstone] Backup completed, but writing target state failed:', run.id, error)
  }
}

export async function testTarget(
  env: Env,
  target: TargetRow,
  overrideSecret?: S3Secret & WebdavSecret,
): Promise<TestConnectionResult> {
  const config = safeParse(target.config)
  const secret =
    overrideSecret ??
    (target.secret ? await decryptSecret<S3Secret & WebdavSecret>(env, target.id, target.secret) : null)

  if (!secret) {
    return { ok: false, message: 'Enter credentials before testing' }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS)
  try {
    return target.type === 's3'
      ? await s3Test(config, secret, controller.signal)
      : await webdavTest(config, secret, controller.signal)
  } finally {
    clearTimeout(timer)
  }
}
