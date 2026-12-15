import { mergeSettings } from '@shared/constants'
import { truncateText } from '@shared/text-utils'
import type { S3Config, WebdavConfig } from '@shared/types'
import type { Env } from '../env'
import { decryptSecret } from '../lib/crypto'
import { deliverBackupStep } from './batch'
import { friendlyError, isTransientBackupError } from './common'
import type { TargetRow } from './engine'
import {
  advanceBackupTask,
  deleteRunTasks,
  failBackupTask,
  listRunTasks,
  loadRunPlan,
  persistRun,
  planStepCount,
  recordStepFailure,
  summarizeTasks,
  touchBackupTask,
  updateTargetStates,
  type BackupPlan,
  type BackupTaskRow,
} from './progress'
import { pruneOldBackups, recordSuccessfulBackup } from './retention'
import { s3DeleteArchive, s3ListBackups, s3ListDirFiles, type S3Secret } from './s3'
import {
  webdavDeleteArchive,
  webdavListBackups,
  webdavListDirFiles,
  type WebdavSecret,
} from './webdav'

/**
 * 一次续跑调用的总预算。DO 闹钟墙钟上限 15 分钟；单步最坏 = 2 次 PUT（各 ~170 s，524 超时）
 * + 20 s 等待，留足余量。
 */
const CHUNK_TIMEOUT_MS = 12 * 60_000

/** 一步失败后隔多久再试（跨调用）。隔一会儿是为了让目标服务释放锁（524 之后会锁住同路径）。 */
const STEP_RETRY_DELAY_MS = 60_000

/** 同一步最多尝试几次（跨调用），超过才判这一轮失败。 */
const MAX_STEP_ATTEMPTS = 3

interface RunRow {
  id: string
  user_id: string
  trigger: 'manual' | 'cron'
  started_at: number
  note_count: number
  bytes: number
}

async function loadRun(env: Env, runId: string): Promise<RunRow | null> {
  return await env.DB.prepare(
    `SELECT id, user_id, trigger, started_at, note_count, bytes FROM backup_runs WHERE id = ?1`,
  ).bind(runId).first<RunRow>()
}

/** 续跑时要用的目标配置；被删掉或被停用的目标不应继续写。 */
async function loadTarget(env: Env, userId: string, targetId: string): Promise<TargetRow | null> {
  return await env.DB.prepare(
    `SELECT * FROM backup_targets WHERE user_id = ?1 AND id = ?2 AND enabled = 1`,
  ).bind(userId, targetId).first<TargetRow>()
}

async function retentionCount(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT settings FROM users WHERE id = ?1`)
    .bind(userId)
    .first<{ settings: string }>()
  if (!row) return 0
  try {
    return mergeSettings(JSON.parse(row.settings) as Record<string, unknown>).backup.retentionCount
  } catch {
    return 0
  }
}

/** 一批推进的结果。 */
export interface ChunkOutcome {
  /** true 表示还有活要干，DO 闹钟应继续排下一次。 */
  more: boolean
  /** 下一次调用前的等待（毫秒）。0 = 用 DO 自己的默认间隔。 */
  delayMs: number
}

/**
 * 推进一轮备份的一个批次。
 *
 * 一次只推进一个目标：每次调用都受 50 个子请求约束，同时推多个目标只会更容易失败。
 */
export async function runBackupChunk(env: Env, runId: string): Promise<ChunkOutcome> {
  const run = await loadRun(env, runId)
  if (!run) return { more: false, delayMs: 0 }

  const tasks = await listRunTasks(env, runId)
  if (!tasks.length) return { more: false, delayMs: 0 }

  const pending = tasks.find((task) => task.status === 'running')
  if (!pending) {
    await finalizeRun(env, run, tasks)
    return { more: false, delayMs: 0 }
  }

  const plan = await loadRunPlan(env, runId)
  if (!plan) {
    await failBackupTask(env, pending.id, 'The backup plan expired. Run the backup again')
    const remaining = await listRunTasks(env, runId)
    const more = remaining.some((task) => task.status === 'running')
    if (!more) await finalizeRun(env, run, remaining)
    return { more, delayMs: 0 }
  }

  const target = await loadTarget(env, run.user_id, pending.target_id)
  if (!target) {
    await failBackupTask(env, pending.id, 'This backup target was removed or disabled')
    const remaining = await listRunTasks(env, runId)
    const more = remaining.some((task) => task.status === 'running')
    if (!more) await finalizeRun(env, run, remaining)
    return { more, delayMs: 0 }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CHUNK_TIMEOUT_MS)
  let delayMs = 0
  try {
    if (pending.phase === 'cleanup') {
      await continueCleanup(env, run, target, pending, controller.signal)
    } else {
      // 一步 = 一卷 tar（或最后一步的控制文件）。`done_files` 记的是已完成的步数。
      const progress = await deliverBackupStep(
        env,
        run.user_id,
        target,
        plan,
        pending.done_files,
        controller.signal,
      )
      const doneSteps = pending.done_files + 1
      await advanceBackupTask(env, pending.id, {
        doneFiles: doneSteps,
        files: pending.files + progress.files,
        bytes: pending.bytes + progress.bytes,
      })
      if (doneSteps >= planStepCount(plan)) {
        await completeTask(env, run, target, pending, plan)
      }
    }
  } catch (error) {
    const message = truncateText(friendlyError(error), 1000)
    // 一次瞬时失败不该作废整轮：`done_files` 不前进，由下一次闹钟从同一步重来
    // （tar 由计划重放）。只有连续失败到上限才判失败。
    if (
      pending.phase === 'upload' &&
      !controller.signal.aborted &&
      isTransientBackupError(error) &&
      pending.attempts + 1 < MAX_STEP_ATTEMPTS
    ) {
      // 格式串必须是字面量（告警 Semgrep unsafe-formatstring）：动态内容作为附加参数传。
      console.warn(
        '[inkstone] Backup step failed, retrying later:',
        `step ${pending.done_files}`,
        `attempt ${pending.attempts + 1}/${MAX_STEP_ATTEMPTS}`,
        message,
      )
      await recordStepFailure(env, pending.id, message)
      delayMs = STEP_RETRY_DELAY_MS
    } else {
      await failBackupTask(env, pending.id, message)
    }
  } finally {
    clearTimeout(timer)
  }

  const after = await listRunTasks(env, runId)
  const stillRunning = after.some((task) => task.status === 'running')
  if (!stillRunning) await finalizeRun(env, run, after)
  return { more: stillRunning, delayMs }
}

/** 某个目标传完了：登记这次 run，然后进入清理阶段（可能跨多次调用）。 */
async function completeTask(
  env: Env,
  run: RunRow,
  target: TargetRow,
  task: BackupTaskRow,
  plan: BackupPlan,
): Promise<void> {
  let warning: string | null = null
  try {
    await recordSuccessfulBackup(env.DB, target, { stamp: plan.stamp, createdAt: new Date(run.started_at) }, plan.runDir, plan.files.map((file) => file.path))
    const keep = await retentionCount(env, run.user_id)
    const outcome = await runCleanup(env, target, keep)
    if (outcome.more) {
      // 旧备份还没删完：留在 running 状态，下一轮闹钟继续删。
      await setTaskPhase(env, task.id, 'cleanup')
      return
    }
  } catch (error) {
    warning = truncateText(friendlyError(error), 1000)
  }

  await finishTask(env, task.id, warning)
}

/** 清理阶段的一次推进。删到预算用完就返回，剩下的留给下一轮。 */
async function continueCleanup(
  env: Env,
  run: RunRow,
  target: TargetRow,
  task: BackupTaskRow,
  signal: AbortSignal,
): Promise<void> {
  const keep = await retentionCount(env, run.user_id)
  const outcome = await runCleanup(env, target, keep, signal)
  if (outcome.more) {
    // 还在删旧备份：刷新活动时间，否则会被当成卡死的任务回收。
    await touchBackupTask(env, task.id)
    return
  }
  await finishTask(env, task.id, null)
}

async function runCleanup(
  env: Env,
  target: TargetRow,
  keep: number,
  outerSignal?: AbortSignal,
) {
  const secret = target.secret
    ? await decryptSecret<S3Secret & WebdavSecret>(env, target.id, target.secret)
    : null
  if (!secret) throw new Error('Backup credentials could not be decrypted. Enter them again in Settings')

  const cleanup = AbortSignal.timeout(60_000)
  const signal = () => (outerSignal ? AbortSignal.any([outerSignal, cleanup]) : cleanup)
  const config = JSON.parse(target.config) as S3Config & WebdavConfig
  const isS3 = target.type === 's3'

  return await pruneOldBackups(env.DB, target, keep, {
    listBackups: () => isS3
      ? s3ListBackups(config, secret as S3Secret, signal())
      : webdavListBackups(config, secret as WebdavSecret, signal()),
    listFiles: (dir) => isS3
      ? s3ListDirFiles(config, secret as S3Secret, dir, signal())
      : webdavListDirFiles(config, secret as WebdavSecret, dir, signal()),
    remove: (path) => isS3
      ? s3DeleteArchive(config, secret as S3Secret, path, signal())
      : webdavDeleteArchive(config, secret as WebdavSecret, path, signal()),
  })
}

async function setTaskPhase(env: Env, taskId: string, phase: 'upload' | 'cleanup'): Promise<void> {
  await env.DB.prepare(`UPDATE backup_tasks SET phase = ?2, updated_at = ?3 WHERE id = ?1`)
    .bind(taskId, phase, Date.now()).run()
}

async function finishTask(
  env: Env,
  taskId: string,
  warning: string | null,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE backup_tasks SET status = 'success', warning = ?2, error = NULL,
       finished_at = ?3, phase = 'cleanup'
     WHERE id = ?1`,
  ).bind(taskId, warning, Date.now()).run()
}

async function finalizeRun(env: Env, run: RunRow, tasks: BackupTaskRow[]): Promise<void> {
  const finished = summarizeTasks(
    { id: run.id, trigger: run.trigger, startedAt: run.started_at },
    tasks,
    { noteCount: run.note_count, bytes: run.bytes },
  )
  await persistRun(env, run.user_id, finished).catch((error: unknown) => {
    console.error('[inkstone] Backup finished, but writing the run record failed:', run.id, error)
  })
  const versions = await env.DB.prepare(
    `SELECT id, updated_at FROM backup_targets WHERE user_id = ?1`,
  ).bind(run.user_id).all<{ id: string; updated_at: number }>()
  await updateTargetStates(env, run.user_id, finished.results, versions.results).catch((error: unknown) => {
    console.error('[inkstone] Backup finished, but writing target state failed:', run.id, error)
  })
  await deleteRunTasks(env, run.id).catch(() => {})
}

/** 定时任务用来清理超时的续跑任务，避免用户永远看到「进行中」。 */
export async function abandonStaleRun(env: Env, task: BackupTaskRow): Promise<void> {
  await failBackupTask(env, task.id, 'The backup stopped before it finished. Run it again')
  const tasks = await listRunTasks(env, task.run_id)
  if (tasks.some((row) => row.status === 'running')) return
  const run = await loadRun(env, task.run_id)
  if (run) await finalizeRun(env, run, tasks)
  else await deleteRunTasks(env, task.run_id)
}
