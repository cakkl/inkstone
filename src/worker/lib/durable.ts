import type { Env } from '../env'

/** 本 Worker 导出的 Durable Object 类名 → 命名的 env 绑定。 */
const EXPORTED_DURABLE_OBJECTS = {
  SyncHub: 'SYNC_HUB',
  CredentialVault: 'CREDENTIAL_VAULT',
  BackupRunner: 'BACKUP_RUNNER',
} as const

/**
 * 把本 Worker 自己导出的 Durable Object 注入 env。
 *
 * 必须用 `exports`（Worker 入口的 `ctx.exports` 或 DO 内的 `state.exports`）：
 * `bindings.durableObject()` 指向**已部署** Worker 的命名空间，预览会读写生产数据。
 * DO 内的 env 不带入口那次注入，要在 DO 里再包一次。
 */
export function withDurableExports(env: Env, holder: { readonly exports: unknown }): Env {
  const exported = holder.exports as Record<string, DurableObjectNamespace | undefined>
  const patched: Record<string, unknown> = { ...env }
  for (const [className, binding] of Object.entries(EXPORTED_DURABLE_OBJECTS)) {
    const namespace = exported[className]
    if (namespace) patched[binding] = namespace
  }
  return patched as unknown as Env
}
