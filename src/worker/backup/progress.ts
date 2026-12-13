import { LIMITS } from '@shared/constants'
import type { BackupRun, BackupTargetResult } from '@shared/types'
import type { Env } from '../env'
import { newId } from '../lib/id'
import type { BackupFileKind, Snapshot } from './snapshot'

/**
 * 一次备份的可续跑计划。
 *
 * 散文件备份每个文件一次 PUT，而 Free 每次调用只有 50 个子请求，
 * 所以「传哪些文件」得先落盘、后续每次只推进一批。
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
}

export interface BackupPlan {
  stamp: string
  runDir: string
  files: PlannedFile[]
  noteCount: number
  attachmentCount: number
  bytes: number
}

/** 单批可用的子请求数。Free 每次调用 50 个，留余量给任务读写、解凭据与收尾。 */
const BATCH_SUBREQUEST_BUDGET = 34

/** 上传 1 次；附件还要多一次 D1 与一次 R2 读取。笔记查询按批合并，单独计一次。 */
function entryCost(file: PlannedFile): number {
  if (file.inline !== undefined) return 1
  if (file.attachmentId) return 3
  return 1
}

/**
 * 这一批能放多少个文件。
 *
 * 不能按固定条数切：附件一条要 3 个子请求，30 条就超额度。
 * 按实际开销累加，并保证至少取一条（否则再贵的文件也永远卡住）。
 */
export function planBatchSize(files: readonly PlannedFile[], from: number): number {
  let cost = 0
  let count = 0
  let noteQueryCounted = false
  for (let i = from; i < files.length; i++) {
    const file = files[i]
    const noteQuery = file.noteId !== undefined && !noteQueryCounted ? 1 : 0
    const next = cost + entryCost(file) + noteQuery
    if (count > 0 && next > BATCH_SUBREQUEST_BUDGET) break
    cost = next
    if (noteQuery) noteQueryCounted = true
    count++
  }
  return count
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
      planned.push({ ...base, attachmentId: file.source.id })
      continue
    }
    throw new Error(`The backup entry cannot be replayed: ${file.path}`)
  }
  return {
    stamp: snapshot.stamp,
    runDir: `backups/${snapshot.stamp}`,
    files: planned,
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
}

const TASK_COLUMNS = `id, run_id, user_id, target_id, target_name, target_type, slot,
  done_files, files, bytes, status, error, warning, created_at, finished_at, phase`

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
       done_files, files, bytes, status, error, warning, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 0, 'running', NULL, NULL, ?8)`,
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
  await env.DB.prepare(
    `UPDATE backup_tasks SET done_files = ?2, files = ?3, bytes = ?4 WHERE id = ?1`,
  ).bind(taskId, progress.doneFiles, progress.files, progress.bytes).run()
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
      WHERE status = 'running' AND created_at < ?1 ORDER BY created_at ASC LIMIT ?2`,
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
