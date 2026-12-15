import { describe, expect, it } from 'vitest'
import type { Env } from '../env'
import { withDurableExports } from './durable'

function fakeCtx(exports: Record<string, unknown>): ExecutionContext {
  return { exports } as unknown as ExecutionContext
}

const namespace = (name: string) => ({ idFromName: () => name }) as unknown as DurableObjectNamespace

describe('withDurableExports', () => {
  /**
   * 真机踩过的坑：cf 的 `bindings.durableObject()` 指向**已部署** Worker 的命名空间，
   * 预览会读写生产数据。必须用 `ctx.exports` 才拿到预览自己那份隔离空间。
   */
  it('prefers the wrapper-exported namespaces over env bindings', () => {
    const env = {
      SYNC_HUB: namespace('from-env'),
      CREDENTIAL_VAULT: namespace('from-env'),
      BACKUP_RUNNER: namespace('from-env'),
    } as unknown as Env

    const wrapped = withDurableExports(
      env,
      fakeCtx({
        SyncHub: namespace('ctx'),
        CredentialVault: namespace('ctx'),
        BackupRunner: namespace('ctx'),
      }),
    )

    for (const key of ['SYNC_HUB', 'CREDENTIAL_VAULT', 'BACKUP_RUNNER'] as const) {
      expect((wrapped[key] as unknown as { idFromName: () => string }).idFromName()).toBe('ctx')
    }
  })

  it('keeps the env binding when the export is absent', () => {
    const env = { SYNC_HUB: namespace('from-env') } as unknown as Env
    const wrapped = withDurableExports(env, fakeCtx({}))
    expect((wrapped.SYNC_HUB as unknown as { idFromName: () => string }).idFromName()).toBe('from-env')
  })

  it('leaves unrelated bindings untouched', () => {
    const db = { prepare: () => null } as unknown as D1Database
    const wrapped = withDurableExports({ DB: db } as unknown as Env, fakeCtx({ SyncHub: namespace('ctx') }))
    expect(wrapped.DB).toBe(db)
  })
})
