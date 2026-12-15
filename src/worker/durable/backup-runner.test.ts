import { beforeEach, describe, expect, it, vi } from 'vitest'

const chunk = vi.hoisted(() => ({
  run: vi.fn(async (_env: unknown, _runId: string): Promise<{ more: boolean; delayMs: number }> => ({
    more: true,
    delayMs: 0,
  })),
}))

vi.mock('../backup/runner', () => ({ runBackupChunk: chunk.run }))

import type { Env } from '../env'
import { BackupRunner } from './backup-runner'

function fakeState(initial: Record<string, unknown>) {
  const store = new Map(Object.entries(initial))
  return {
    exports: { CredentialVault: { idFromName: () => 'vault' } },
    storage: {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => { store.set(key, value) },
      delete: async (key: string) => { store.delete(key) },
      deleteAll: async () => { store.clear() },
      setAlarm: async () => {},
    },
  }
}

beforeEach(() => {
  chunk.run.mockClear()
  chunk.run.mockResolvedValue({ more: true, delayMs: 0 })
})

describe('BackupRunner alarm', () => {
  /**
   * 真机回归：DO 内的 env 不带入口注入的命名空间，alarm 里解密凭据会报
   * "missing the CREDENTIAL_VAULT Durable Object binding"。
   */
  it('injects ctx-exported namespaces into the env passed to the chunk runner', async () => {
    const state = fakeState({ runId: 'run-1' })
    const env = { DB: {} } as unknown as Env

    await new BackupRunner(state as unknown as DurableObjectState, env).alarm()

    expect(chunk.run).toHaveBeenCalledTimes(1)
    const passed = chunk.run.mock.calls[0]![0] as unknown as Record<string, unknown>
    expect(passed.CREDENTIAL_VAULT).toBe(state.exports.CredentialVault)
  })
})
