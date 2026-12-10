import { describe, expect, it, vi } from 'vitest'
import { startRetryChain, type RetryChainScheduler } from './retry-chain'

function fakeScheduler() {
  const pending = new Map<number, { at: number; callback: () => void }>()
  let nextId = 1
  let now = 0
  const scheduler: RetryChainScheduler = {
    setTimeout: (callback, delayMs) => {
      const id = nextId++
      pending.set(id, { at: now + delayMs, callback })
      return id
    },
    clearTimeout: (id) => { pending.delete(id) },
  }
  const advance = (ms: number) => {
    now += ms
    for (const [id, entry] of [...pending].sort((left, right) => left[1].at - right[1].at)) {
      if (entry.at > now) continue
      pending.delete(id)
      entry.callback()
    }
  }
  return { scheduler, advance, pending }
}

describe('startRetryChain', () => {
  it('runs each delay in order, then stops', () => {
    const { scheduler, advance } = fakeScheduler()
    const run = vi.fn()
    startRetryChain({ delays: [100, 200, 300], shouldRun: () => true, run }, scheduler)

    advance(99)
    expect(run).not.toHaveBeenCalled()
    advance(1)
    expect(run).toHaveBeenCalledTimes(1)
    advance(199)
    expect(run).toHaveBeenCalledTimes(1)
    advance(1)
    expect(run).toHaveBeenCalledTimes(2)
    advance(300)
    expect(run).toHaveBeenCalledTimes(3)
    advance(10_000)
    expect(run).toHaveBeenCalledTimes(3)
  })

  it('skips a beat without running but still uses up the remaining delays', () => {
    const { scheduler, advance } = fakeScheduler()
    const run = vi.fn()
    let allowed = false
    startRetryChain({ delays: [100, 100], shouldRun: () => allowed, run }, scheduler)

    advance(100)
    expect(run).not.toHaveBeenCalled()
    allowed = true
    advance(100)
    expect(run).toHaveBeenCalledTimes(1)
    advance(100)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('stop() cancels the pending timer and prevents further runs', () => {
    const { scheduler, advance, pending } = fakeScheduler()
    const run = vi.fn()
    const stop = startRetryChain({ delays: [100, 100], shouldRun: () => true, run }, scheduler)
    expect(pending.size).toBe(1)

    stop()
    expect(pending.size).toBe(0)
    advance(1_000)
    expect(run).not.toHaveBeenCalled()
  })

  it('does nothing with an empty delay list', () => {
    const { scheduler, advance, pending } = fakeScheduler()
    const run = vi.fn()
    startRetryChain({ delays: [], shouldRun: () => true, run }, scheduler)
    expect(pending.size).toBe(0)
    advance(1_000)
    expect(run).not.toHaveBeenCalled()
  })
})
