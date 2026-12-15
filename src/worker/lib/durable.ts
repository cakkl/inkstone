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
 * 必须用 `ctx.exports`：`bindings.durableObject()` 指向**已部署** Worker 的命名空间
 * （哪怕名字就是自己），预览会读写生产数据。
 */
export function withDurableExports(env: Env, ctx: ExecutionContext): Env {
  const exported = ctx.exports as unknown as Record<string, DurableObjectNamespace | undefined>
  const patched: Record<string, unknown> = { ...env }
  for (const [className, binding] of Object.entries(EXPORTED_DURABLE_OBJECTS)) {
    const namespace = exported[className]
    if (namespace) patched[binding] = namespace
  }
  return patched as unknown as Env
}
