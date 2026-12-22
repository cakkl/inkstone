import { truncateText } from '@shared/text-utils'
import type {
  AppLocale,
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
import { friendlyError } from './common'
import {
  buildBackupPlan,
  createRunTasks,
  persistRun,
  planTooLarge,
  saveRunPlan,
  updateTargetStates,
} from './progress'
import { s3Test, type S3Secret } from './s3'
import { webdavTest, type WebdavSecret } from './webdav'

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

/**
 * 备份租约 TTL 与续期间隔。走 DO 后持锁只有秒级。
 * 取短值是因为**客户端断开时 worker 被中断、`finally` 里的 release 跑不到**：
 * 30 分钟的旧 TTL 会让一次误刷新把备份锁死在 409 里半小时。
 */
const BACKUP_LEASE_TTL_MS = 2 * 60_000
const BACKUP_LEASE_RENEW_MS = 30_000
/** 测试连接的总预算：WebDAV 测试 5 次串行请求，Koofr 每个 ~5.3 s ⇒ ~26.5 s；20 s 会把「慢」误报成「连不上」。 */
const TEST_TIMEOUT_MS = 60_000

export interface RunOptions {
  trigger: 'manual' | 'cron'
  targetIds?: string[]
  /** 备份内 README.txt 的语言；不传则由 `buildSnapshot` 查一次用户设置。 */
  locale?: AppLocale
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
    snapshot = await buildSnapshot(env, userId, options.locale)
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

  // 一律交给 DO 续跑。单发路径会把「构建 tar + PUT + 清理」塞进一个 HTTP 请求：
  // 公网 WebDAV 上一次 PUT 可能几十秒，期间前端只有转圈，用户刷新导致请求被取消
  // 而租约仍在，之后每次点击都是 409。走 DO 则先落库 `running` 再返回，
  // 前端能立刻提示，刷新后也能从 runs 列表看到进行中。
  return await startChunkedRun(env, userId, runId, startedAt, options.trigger, targets, snapshot)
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
