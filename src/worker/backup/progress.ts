import { LIMITS } from '@shared/constants'
import type { BackupRun, BackupTargetResult } from '@shared/types'
import type { Env } from '../env'
import { newId } from '../lib/id'
import type { BackupFileKind, Snapshot } from './snapshot'

/**
 * 一次备份的可续跑计划。
 *
 * 数据（笔记 + 附件）打成若干卷 tar，每卷一次 PUT；
 * `manifest.json` / `README.txt` / `COMPLETE` 作为小文件单独内联。
 * 计划里只有元数据与重放定位，不存字节——`rev` 不符即失败。
 */
export interface PlannedFile {
  path: string
  kind: BackupFileKind
  byteLength: number
  sha256: string
  contentType: string
  /** 小文件（readme / manifest / complete）直接内联，免得为它们再写一套重放逻辑。 */
  inline?: string
  /** 笔记的重放定位。 */
  noteId?: string
  noteRev?: number
  /** 笔记引用的附件 id，渲染时要把它们改写成备份内的相对路径。 */
  attachmentIds?: string[]
  /** 附件的重放定位。 */
  attachmentId?: string
  /** 太大而无法进卷（见 `VOLUME_MAX_BYTES`）：单独一次 PUT，原字节直传。 */
  external?: boolean
}

/** 一卷 tar：内含一组数据文件（笔记/附件），解压后即 `notes/` 与 `attachments/`。
 *
 * 按条目切而不按字节切 —— 每卷都是完整可解压的 tar，多卷解到同一目录即自然合并。
 */
export interface PlannedVolume {
  /** 卷文件名，如 `part-001.tar`。 */
  path: string
  /** 该卷包含的 `files` 下标（升序）。 */
  indexes: number[]
  /** 卷内数据字节合计（不含 tar 头，用于预算）。 */
  bytes: number
}

export interface BackupPlan {
  stamp: string
  runDir: string
  files: PlannedFile[]
  volumes: PlannedVolume[]
  /** 单独 PUT 的大文件在 `files` 里的下标。旧版落盘的计划没有这个字段。 */
  externals?: number[]
  noteCount: number
  attachmentCount: number
  bytes: number
}

/**
 * 每卷最多条目数。上限来自 tar 构造 CPU：500 条约 3.5–3.9 ms（线上），
 * 加 D1 读取与渲染 1–3 ms 仍在 10 ms 内；2000 条到 13–14.5 ms 就超预算。
 */
export const VOLUME_MAX_ENTRIES = 500

/**
 * 每卷数据字节上限。tar 构造是 O(字节)，线上约 4 ms/MiB；更大的单个文件走 `external`。
 * 2 MiB 卷的 PUT 偶尔撞上 524（125 s 读超时），由 `runner.ts` 的单步重试处理。
 */
export const VOLUME_MAX_BYTES = 2 * 1024 * 1024

/** 卷数上限。60 卷 × 500 条约 3 万篇；再多就该提示用户分批备份。 */
export const VOLUME_MAX_COUNT = 60

/** 控制文件（readme / manifest / complete）：不进卷，单独 PUT。 */
function isControlFile(file: PlannedFile): boolean {
  return file.kind === 'readme' || file.kind === 'manifest' || file.kind === 'complete'
}

/** 把数据文件按条目数/字节切成卷。 */
export function planVolumes(files: readonly PlannedFile[]): PlannedVolume[] {
  const volumes: PlannedVolume[] = []
  let current: PlannedVolume | null = null

  for (let index = 0; index < files.length; index++) {
    const file = files[index]!
    if (isControlFile(file) || file.external) continue

    const tooMany = current !== null && current.indexes.length >= VOLUME_MAX_ENTRIES
    const tooBig = current !== null && current.bytes + file.byteLength > VOLUME_MAX_BYTES
    if (!current || tooMany || tooBig) {
      if (volumes.length >= VOLUME_MAX_COUNT) {
        throw new Error(
          'This notebook is too large for one backup run. '
          + 'Reduce the number of notes or attachments, or wait for volume splitting.',
        )
      }
      current = { path: volumePath(volumes.length), indexes: [], bytes: 0 }
      volumes.push(current)
    }
    current.indexes.push(index)
    current.bytes += file.byteLength
  }

  return volumes
}

/** 卷文件名：`part-001.tar`，序号从 1 开始便于人读。 */
export function volumePath(index: number): string {
  return `part-${String(index + 1).padStart(3, '0')}.tar`
}

/** 一次备份需要推进多少步：每卷一步、每个大文件一步，最后一步传控制文件。 */
export function planStepCount(plan: BackupPlan): number {
  return plan.volumes.length + (plan.externals?.length ?? 0) + 1
}

/** 把快照转成可持久化的计划。内联只给 readme/manifest/complete：按尺寸内联会让 D1 行膨胀。 */
export async function buildBackupPlan(snapshot: Snapshot): Promise<BackupPlan> {
  const files = [...snapshot.payloadFiles, snapshot.manifestFile, snapshot.completeFile]
  const planned: PlannedFile[] = []
  for (const file of files) {
    const base = {
      path: file.path,
      kind: file.kind,
      byteLength: file.byteLength,
      sha256: file.sha256,
      contentType: file.contentType,
    }
    if (file.kind === 'readme' || file.kind === 'manifest' || file.kind === 'complete') {
      planned.push({ ...base, inline: bytesToBase64(await readAll(await file.open())) })
      continue
    }
    if (file.source?.type === 'note') {
      planned.push({
        ...base,
        noteId: file.source.id,
        noteRev: file.source.rev,
        attachmentIds: file.source.attachmentIds,
      })
      continue
    }
    if (file.source?.type === 'attachment') {
      planned.push({
        ...base,
        attachmentId: file.source.id,
        external: file.byteLength > VOLUME_MAX_BYTES,
      })
      continue
    }
    throw new Error(`The backup entry cannot be replayed: ${file.path}`)
  }
  return {
    stamp: snapshot.stamp,
    runDir: `backups/${snapshot.stamp}`,
    files: planned,
    volumes: planVolumes(planned),
    externals: planned.flatMap((file, index) => (file.external ? [index] : [])),
    noteCount: snapshot.noteCount,
    attachmentCount: snapshot.attachmentCount,
    bytes: snapshot.bytes,
  }
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = stream.getReader()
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

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(binary)
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/** 单个计划最多能有多大，防止异常快照把 D1 行撑爆。 */
export const PLAN_MAX_BYTES = 1024 * 1024

export function planTooLarge(plan: BackupPlan): boolean {
  return JSON.stringify(plan).length > PLAN_MAX_BYTES
}

/** 计划存 `backup_runs.plan`，一轮一份：存在任务行上会按目标数翻倍，存 DO storage 会撞单值上限。 */
export async function saveRunPlan(env: Env, runId: string, plan: BackupPlan): Promise<void> {
  await env.DB.prepare(`UPDATE backup_runs SET plan = ?2 WHERE id = ?1`)
    .bind(runId, JSON.stringify(plan))
    .run()
}

export async function loadRunPlan(env: Env, runId: string): Promise<BackupPlan | null> {
  const row = await env.DB.prepare(`SELECT plan FROM backup_runs WHERE id = ?1`)
    .bind(runId)
    .first<{ plan: string | null }>()
  return row?.plan ? (JSON.parse(row.plan) as BackupPlan) : null
}

export interface BackupTaskRow {
  id: string
  run_id: string
  user_id: string
  target_id: string
  target_name: string
  target_type: 'webdav' | 's3'
  /** 该目标在本轮 `backup_runs.detail` 数组里的下标。 */
  slot: number
  /** 已完成的步数（一步 = 一卷 tar，或最后的控制文件）。 */
  done_files: number
  files: number
  bytes: number
  status: 'running' | 'success' | 'failed'
  error: string | null
  warning: string | null
  created_at: number
  /** 任务收尾时刻；进行中为 null。耗时按「创建 → 收尾」算。 */
  finished_at: number | null
  /** `upload` 传文件，`cleanup` 删旧备份。两者都可能跨多次调用。 */
  phase: 'upload' | 'cleanup'
  /** 当前这一步连续失败的次数，成功后清零。 */
  attempts: number
  /** 最后一次有进展的时刻，用于判定卡住的遗留任务。 */
  updated_at: number | null
}

const TASK_COLUMNS = `id, run_id, user_id, target_id, target_name, target_type, slot,
  done_files, files, bytes, status, error, warning, created_at, finished_at, phase, attempts, updated_at`

/** 一轮备份为每个目标各建一个任务行，记录「传到第几个」与最终结果。 */
export async function createRunTasks(
  env: Env,
  input: {
    runId: string
    userId: string
    targets: readonly { id: string; name: string; type: 'webdav' | 's3' }[]
  },
): Promise<void> {
  if (!input.targets.length) return
  const now = Date.now()
  await env.DB.batch(input.targets.map((target, slot) => env.DB.prepare(
    `INSERT INTO backup_tasks (id, run_id, user_id, target_id, target_name, target_type, slot,
       done_files, files, bytes, status, error, warning, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 0, 'running', NULL, NULL, ?8, ?8)`,
  ).bind(newId(), input.runId, input.userId, target.id, target.name, target.type, slot, now)))
}

export async function listRunTasks(env: Env, runId: string): Promise<BackupTaskRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${TASK_COLUMNS} FROM backup_tasks WHERE run_id = ?1 ORDER BY slot ASC`,
  ).bind(runId).all<BackupTaskRow>()
  return results
}

export async function loadRunTask(env: Env, taskId: string): Promise<BackupTaskRow | null> {
  return await env.DB.prepare(`SELECT ${TASK_COLUMNS} FROM backup_tasks WHERE id = ?1`)
    .bind(taskId)
    .first<BackupTaskRow>()
}

export async function advanceBackupTask(
  env: Env,
  taskId: string,
  progress: { doneFiles: number; files: number; bytes: number },
): Promise<void> {
  // 一步成功：重试计数清零，上一次失败的记账也清掉。
  await env.DB.prepare(
    `UPDATE backup_tasks SET done_files = ?2, files = ?3, bytes = ?4,
       attempts = 0, error = NULL, updated_at = ?5 WHERE id = ?1`,
  ).bind(taskId, progress.doneFiles, progress.files, progress.bytes, Date.now()).run()
}

/** 一步失败但还要重试：留在 `running`，只记次数与原因。 */
export async function recordStepFailure(env: Env, taskId: string, error: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE backup_tasks SET attempts = attempts + 1, error = ?2, updated_at = ?3 WHERE id = ?1`,
  ).bind(taskId, error, Date.now()).run()
}

/** 任务还在跑但没有进展（清理的中间批次）：只刷新活动时间，避开陈旧回收。 */
export async function touchBackupTask(env: Env, taskId: string): Promise<void> {
  await env.DB.prepare(`UPDATE backup_tasks SET updated_at = ?2 WHERE id = ?1`)
    .bind(taskId, Date.now()).run()
}

export async function failBackupTask(env: Env, taskId: string, error: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE backup_tasks SET status = 'failed', error = ?2, finished_at = ?3 WHERE id = ?1`,
  ).bind(taskId, error, Date.now()).run()
}

export async function deleteRunTasks(env: Env, runId: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM backup_tasks WHERE run_id = ?1`).bind(runId).run()
}

/** 超时未推进的续跑任务。留着会让用户永远看不到结果，定时任务会把它们清理成失败。 */
export async function listStaleBackupTasks(
  env: Env,
  olderThan: number,
  limit = 20,
): Promise<BackupTaskRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${TASK_COLUMNS} FROM backup_tasks
      WHERE status = 'running' AND COALESCE(updated_at, created_at) < ?1
      ORDER BY created_at ASC LIMIT ?2`,
  ).bind(olderThan, limit).all<BackupTaskRow>()
  return results
}

function toTargetResult(task: BackupTaskRow): BackupTargetResult {
  return {
    targetId: task.target_id,
    targetName: task.target_name,
    targetType: task.target_type,
    ok: task.status === 'success',
    files: task.files,
    bytes: task.bytes,
    ms: task.finished_at === null ? 0 : Math.max(0, task.finished_at - task.created_at),
    error: task.error,
    ...(task.warning ? { warning: task.warning } : {}),
  }
}

/** 把任务行汇总成一轮备份的最终结果。全部完成前不能调用。 */
export function summarizeTasks(
  run: { id: string; trigger: 'manual' | 'cron'; startedAt: number },
  tasks: readonly BackupTaskRow[],
  fallback: { noteCount: number; bytes: number },
): BackupRun {
  const results = tasks.map(toTargetResult)
  const okCount = results.filter((result) => result.ok).length
  return {
    id: run.id,
    trigger: run.trigger,
    status: okCount === results.length ? 'success' : okCount === 0 ? 'failed' : 'partial',
    startedAt: run.startedAt,
    finishedAt: Date.now(),
    noteCount: fallback.noteCount,
    fileCount: results.reduce((sum, result) => sum + result.files, 0),
    bytes: results.reduce((sum, result) => sum + result.bytes, 0),
    results,
  }
}

/** 写入一轮备份的结果，并修剪历史。`note` 用于「连目标都没有」这类整体性失败。 */
export async function persistRun(
  env: Env,
  userId: string,
  run: BackupRun,
  note?: string,
): Promise<void> {
  const detail = JSON.stringify(note ? [{ error: note }, ...run.results] : run.results)
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO backup_runs (id, user_id, trigger, status, started_at, finished_at,
         note_count, file_count, bytes, detail)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         finished_at = excluded.finished_at,
         note_count = excluded.note_count,
         file_count = excluded.file_count,
         bytes = excluded.bytes,
         detail = excluded.detail,
         plan = NULL`,
    ).bind(
      run.id,
      userId,
      run.trigger,
      run.status,
      run.startedAt,
      run.finishedAt,
      run.noteCount,
      run.fileCount,
      run.bytes,
      detail,
    ),
    env.DB.prepare(
      `DELETE FROM backup_runs WHERE id IN (
         SELECT id FROM backup_runs WHERE user_id = ?1 ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET ?2
       )`,
    ).bind(userId, LIMITS.backupRunsKept),
  ])
}

/** 把结果写回目标行，供设置页显示「上次备份」。 */
export async function updateTargetStates(
  env: Env,
  userId: string,
  results: readonly BackupTargetResult[],
  targets: readonly { id: string; updated_at: number }[],
): Promise<void> {
  const now = Date.now()
  if (!results.length) return
  const versions = new Map(targets.map((target) => [target.id, target.updated_at]))
  await env.DB.batch(
    results.flatMap((result) => {
      const version = versions.get(result.targetId)
      return version === undefined ? [] : [
        env.DB.prepare(
          `UPDATE backup_targets SET last_run_at = ?1, last_status = ?2, last_error = ?3, updated_at = ?1
             WHERE id = ?4 AND user_id = ?5 AND updated_at = ?6`,
        ).bind(now, result.ok ? 'success' : 'failed', result.error, result.targetId, userId, version),
      ]
    }),
  )
}
