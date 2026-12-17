import { forEachConcurrent } from '../backup/concurrency'

export type ScheduledTaskEntry = readonly [name: string, run: () => Promise<unknown>]

/** 只跑队列 drain 的那条 cron（配置见 `cloudflare.config.ts`）。 */
export const QUEUE_ONLY_CRON = '15,45 * * * *'

/** `:15` / `:45` 只 drain 队列，整点跑全套；未知 cron 按全套处理。 */
export function isQueueOnlyCron(cron: string): boolean {
  return cron === QUEUE_ONLY_CRON
}

/** D1 的瞬时内部错误（`D1_ERROR: internal error; reference = e_…`），片刻后即可恢复。 */
const TRANSIENT_D1_ERROR = /internal error; reference/i
/** 重试前稍等，避开 D1 的瞬时抖动。 */
const RETRY_DELAY_MS = 1_000

/**
 * 分批执行定时任务。
 *
 * - 单个任务失败只记一条日志，不连累同批其他任务，也不让整轮 cron 记为失败：
 *   此前一处 D1 瞬时错误就会掩盖掉其余任务全部成功的事实。
 * - `concurrency` 限制同时进行的任务数，避免多个任务同时向同一个 D1 发查询
 *   （曾因并发峰值触发 `D1_ERROR: internal error`）。
 */
export async function runScheduledTasks(
  group: string,
  tasks: readonly ScheduledTaskEntry[],
  concurrency: number,
): Promise<void> {
  // 错误已在 run 内部消化，因此不会触发 forEachConcurrent 的快速失败。
  await forEachConcurrent(tasks, concurrency, async ([name, run]) => {
    try {
      await runWithD1Retry(group, name, run)
    } catch (error) {
      // 任务名作为独立参数传入，不拼进格式串。
      console.error('[inkstone] Scheduled task failed:', group, name, error)
    }
  })
}

/** D1 内部错误会同时打掉同批所有任务，片刻后重试可恢复；只重试一次。 */
async function runWithD1Retry(
  group: string,
  name: string,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run()
  } catch (error) {
    if (!TRANSIENT_D1_ERROR.test(errorMessage(error))) throw error
    console.warn('[inkstone] Scheduled task hit a transient D1 error, retrying once:', group, name, error)
    await wait(RETRY_DELAY_MS)
    await run()
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
