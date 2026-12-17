import { runAttachmentCleanup } from './attachments/cleanup'
import { runScheduledBackups } from './backup/scheduler'
import type { Env } from './env'
import { initializeDatabase } from './db/schema'
import { drainAllFtsQueues } from './db/fts'
import { runScheduledTasks, isQueueOnlyCron } from './lib/scheduled-tasks'
import { AI_INDEX_DRAIN_BUDGET, drainAiIndexQueue } from './mcp/ai-search'
import { drainSummaryQueue, requeueSummariesForNewPromptVersion } from './summary/queue'
import { drainPendingPurges } from './summary/drain-purge'
import { createOAuthProvider, purgeExpiredOAuthData } from './mcp/oauth'
import { purgeRevokedMcpApiKeys } from './mcp/api-keys'
import { purgeExpiredMcpOperations } from './mcp/operations'
import { purgeExpiredOperationalData } from './lib/maintenance'
import { ApiError } from './lib/errors'
import { withDurableExports } from './lib/durable'
import { normalizeRepeatedOAuthResource } from './lib/oauth-request'

export { SyncHub } from './realtime/sync-hub'
export { CredentialVault } from './durable/credential-vault'
export { BackupRunner } from './durable/backup-runner'

// Codex CLI drops the `iss` callback parameter while its rmcp
// dependency enforces it whenever the authorization server advertises
// `authorization_response_iss_parameter_supported` (openai/codex#31573), so
// login fails even though the parameter is on the wire. Serve the metadata
// without that flag to keep codex compatible; the standard RFC 9207 `iss`
// parameter is still appended to callbacks for conforming clients.
const OAUTH_AUTHORIZATION_SERVER_METADATA = '/.well-known/oauth-authorization-server'

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    let oauthRequest: Request
    try {
      oauthRequest = await normalizeRepeatedOAuthResource(request)
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      return Response.json(
        { error: 'invalid_request', error_description: error.message },
        { status: error.status },
      )
    }
    const runtimeEnv = withDurableExports(env, ctx)
    const provider = createOAuthProvider(oauthRequest, runtimeEnv)
    if (new URL(oauthRequest.url).pathname === OAUTH_AUTHORIZATION_SERVER_METADATA) {
      return oauthMetadataWithoutIssParameter(provider, oauthRequest, runtimeEnv, ctx)
    }
    return provider.fetch(oauthRequest, runtimeEnv, ctx)
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil((async () => {
      const runtimeEnv = withDurableExports(env, ctx)
      try {
        await initializeDatabase(runtimeEnv)
      } catch (error) {
        console.error('[inkstone] Scheduled run skipped: database initialization failed', error)
        return
      }

      // `:15` / `:45` 只 drain 队列，整点才跑清理 / 备份 / prompt 重排。
      if (!isQueueOnlyCron(event.cron)) {
        // 轻维护：每个任务只有一两次查询，并发也不会把 D1 压垮。
        await runScheduledTasks('maintenance', [
          ['attachments', () => runAttachmentCleanup(runtimeEnv)],
          ['mcp-operations', () => purgeExpiredMcpOperations(runtimeEnv.DB)],
          ['operational-data', () => purgeExpiredOperationalData(runtimeEnv.DB)],
          ['mcp-api-keys', () => purgeRevokedMcpApiKeys(runtimeEnv.DB)],
          ['oauth', () => purgeExpiredOAuthData(runtimeEnv)],
          ['summary-purge', () => drainPendingPurges(runtimeEnv)],
        ], 3)

        // 重活：串行（并发 1），并发峰值会让 D1 同时打回同批所有任务（`D1_ERROR: internal error`）。
        await runScheduledTasks('batch', [
          ['backup', () => runScheduledBackups(runtimeEnv)],
          // prompt 升版后旧摘要按新口径重算；重算完就不再命中。
          ['summary-prompt-upgrade', () => requeueSummariesForNewPromptVersion(runtimeEnv.DB)],
        ], 1)
      }

      // 队列 drain：每条 cron 都跑（有积压才会真的查库）。
      await runScheduledTasks('queue', [
        ['fts-index', () => drainAllFtsQueues(runtimeEnv.DB)],
        ['ai-index', () => drainAiIndexQueue(runtimeEnv, AI_INDEX_DRAIN_BUDGET)],
        // 每小时最多 25 篇；额度耗尽会在内部 break，不会烧超。
        ['summary-queue', () => drainSummaryQueue(runtimeEnv, 25)],
      ], 1)
    })())
  },
} satisfies ExportedHandler<Env>

async function oauthMetadataWithoutIssParameter(
  provider: ReturnType<typeof createOAuthProvider>,
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const response = await provider.fetch(request, env, ctx)
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.ok || !contentType.includes('application/json')) return response
  const metadata = (await response.json()) as Record<string, unknown>
  delete metadata.authorization_response_iss_parameter_supported
  const headers = new Headers(response.headers)
  headers.delete('Content-Length')
  headers.set('Content-Type', 'application/json')
  return new Response(JSON.stringify(metadata), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
