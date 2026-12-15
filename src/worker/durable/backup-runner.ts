import type { Env } from '../env'
import { runBackupChunk } from '../backup/runner'
import { withDurableExports } from '../lib/durable'

/** 两批之间的间隔：给目标服务一点喘息，也避免连续打同一个远端。 */
const NEXT_BATCH_DELAY_MS = 500
/** 基础设施级错误的重试间隔与上限，超过就交给定时任务的陈旧清理。 */
const RETRY_DELAY_MS = 30_000
const MAX_CHUNK_FAILURES = 3

/**
 * 驱动大账号备份跨调用续跑。
 *
 * 一个 run 一个实例：run id 唯一，同一个 run 的推进天然串行，
 * 不会有两个 invocation 同时写同一个 `done_files`。
 *
 * 用 DO 而不是前端轮询，是为了用户点完「立即备份」就能走开。
 */
export class BackupRunner implements DurableObject {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method !== 'POST' || url.pathname !== '/start') {
      return Response.json({ error: 'not_found' }, { status: 404 })
    }

    const body = (await request.json().catch(() => null)) as { runId?: string } | null
    if (!body?.runId) return Response.json({ error: 'invalid_request' }, { status: 400 })

    await this.state.storage.put('runId', body.runId)
    // 立刻排一次，而不是等默认延迟：手动备份时用户期待马上就动。
    await this.state.storage.setAlarm(Date.now())
    return Response.json({ ok: true })
  }

  async alarm(): Promise<void> {
    const runId = await this.state.storage.get<string>('runId')
    if (!runId) return

    // 配置里不写 durableObject 绑定，DO 内的 env 不带入口注入的命名空间，需再包一次。
    const env = withDurableExports(this.env, this.state)

    let outcome: { more: boolean; delayMs: number }
    try {
      outcome = await runBackupChunk(env, runId)
    } catch (error) {
      // 单批的异常在 runBackupChunk 内部已落到任务行上；能走到这里说明是基础设施级错误。
      // 重试几次仍失败就放弃，剩下的由定时任务的陈旧清理标记为失败。
      const failures = ((await this.state.storage.get<number>('failures')) ?? 0) + 1
      console.error('[inkstone] Backup chunk failed:', runId, failures, error instanceof Error ? error.message : error)
      if (failures >= MAX_CHUNK_FAILURES) {
        await this.state.storage.deleteAll()
        return
      }
      await this.state.storage.put('failures', failures)
      await this.state.storage.setAlarm(Date.now() + RETRY_DELAY_MS)
      return
    }

    if (!outcome.more) {
      await this.state.storage.deleteAll()
      return
    }
    await this.state.storage.delete('failures')
    // 步骤失败时 chunk 会要一个更长的间隔（给目标服务释放锁），普通续跑用短间隔。
    await this.state.storage.setAlarm(Date.now() + (outcome.delayMs || NEXT_BATCH_DELAY_MS))
  }
}
