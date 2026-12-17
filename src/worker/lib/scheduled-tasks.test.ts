import { describe, expect, it, vi } from 'vitest'
import { isQueueOnlyCron, QUEUE_ONLY_CRON, runScheduledTasks } from './scheduled-tasks'

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5))

describe('runScheduledTasks', () => {
  it('单个任务失败不影响同批其他任务', async () => {
    const done: string[] = []
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

    await runScheduledTasks('maintenance', [
      ['ok-1', async () => { await tick(); done.push('ok-1') }],
      // 模拟 D1 抛出的 internal error。
      ['broken', async () => { throw new Error('D1_ERROR: internal error') }],
      ['ok-2', async () => { await tick(); done.push('ok-2') }],
    ], 2)

    expect(done.sort()).toEqual(['ok-1', 'ok-2'])
    // 失败要能指出是哪个任务：格式串在前，分组名与任务名作为独立参数。
    expect(errors).toHaveBeenCalledTimes(1)
    const [, group, name] = errors.mock.calls[0]!
    expect(group).toBe('maintenance')
    expect(name).toBe('broken')
    errors.mockRestore()
  })

  it('全部失败也不抛出，避免整轮 cron 被记为失败', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(
      runScheduledTasks('batch', [
        ['a', async () => { throw new Error('boom') }],
        ['b', async () => { throw new Error('boom') }],
      ], 1),
    ).resolves.toBeUndefined()
    expect(errors).toHaveBeenCalledTimes(2)
    errors.mockRestore()
  })

  it('同时进行的任务数不超过给定并发', async () => {
    let active = 0
    let peak = 0
    const tasks = Array.from({ length: 6 }, (_, index) => [
      `task-${index}`,
      async () => {
        active++
        peak = Math.max(peak, active)
        await tick()
        active--
      },
    ] as const)

    await runScheduledTasks('maintenance', tasks, 2)
    expect(peak).toBe(2)
  })

  it('D1 内部错误重试一次即可恢复，不算失败', async () => {
    vi.useFakeTimers()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {})

    let calls = 0
    const running = runScheduledTasks('batch', [
      ['flaky', async () => {
        calls++
        if (calls === 1) throw new Error('D1_ERROR: internal error; reference = e_test')
      }],
    ], 1)
    await vi.advanceTimersByTimeAsync(1_000)
    await running

    expect(calls).toBe(2)
    expect(warns).toHaveBeenCalledTimes(1)
    expect(errors).not.toHaveBeenCalled()
    warns.mockRestore()
    errors.mockRestore()
    vi.useRealTimers()
  })

  it('D1 内部错误重试仍失败时才记一条失败日志（只重试一次）', async () => {
    vi.useFakeTimers()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {})

    let calls = 0
    const running = runScheduledTasks('batch', [
      ['broken', async () => {
        calls++
        throw new Error('D1_ERROR: internal error; reference = e_test')
      }],
    ], 1)
    await vi.advanceTimersByTimeAsync(1_000)
    await running

    expect(calls).toBe(2)
    expect(warns).toHaveBeenCalledTimes(1)
    expect(errors).toHaveBeenCalledTimes(1)
    warns.mockRestore()
    errors.mockRestore()
    vi.useRealTimers()
  })
})

describe('isQueueOnlyCron', () => {
  it('只有 :15 / :45 那条 cron 只跑队列，其余（含整点）都跑全套', () => {
    expect(isQueueOnlyCron(QUEUE_ONLY_CRON)).toBe(true)
    expect(isQueueOnlyCron('15,45 * * * *')).toBe(true)
    expect(isQueueOnlyCron('0 * * * *')).toBe(false)
    expect(isQueueOnlyCron('')).toBe(false)
  })
})
