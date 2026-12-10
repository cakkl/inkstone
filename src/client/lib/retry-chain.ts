export interface RetryChainScheduler {
  setTimeout: (callback: () => void, delayMs: number) => number
  clearTimeout: (id: number) => void
}

export interface RetryChainOptions {
  /** 每拍前的等待时间；用尽即停，之后交给 online 事件或用户点击。 */
  delays: readonly number[]
  /** 返回 false 只跳过这一拍（不发请求），仍继续消耗剩余延迟。 */
  shouldRun: () => boolean
  run: () => void
}

/** 有限次退避重试：次数与间隔固定，绝不无限重试。 */
export function startRetryChain(
  options: RetryChainOptions,
  scheduler: RetryChainScheduler,
): () => void {
  let index = 0
  let timer: number | null = null
  let stopped = false

  const schedule = () => {
    if (stopped) return
    const delay = options.delays[index]
    if (delay === undefined) return
    index += 1
    timer = scheduler.setTimeout(() => {
      timer = null
      if (stopped) return
      if (options.shouldRun()) options.run()
      schedule()
    }, delay)
  }

  schedule()

  return () => {
    stopped = true
    if (timer !== null) scheduler.clearTimeout(timer)
    timer = null
  }
}
