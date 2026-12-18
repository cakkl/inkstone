import { OAuthProvider } from '@cloudflare/workers-oauth-provider'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { createMcpHandler } from 'agents/mcp/server'
import { createApp } from '../app'
import { initializeDatabase } from '../db/schema'
import type { Env } from '../env'
import { consumeAttemptBudget, ThrottleError } from '../lib/throttle'
import { parseApiKey, verifyMcpApiKey } from './api-keys'
import { createInkstoneMcpServer, type InkstoneMcpServerOptions, type McpAuthProps } from './server'
import { withDurableExports } from '../lib/durable'
import { isMcpEnabled, MCP_SUPPORTED_SCOPES, readMcpAccess } from './settings'

let app: ReturnType<typeof createApp> | undefined

/** 首次需要时才建 Hono 应用：冷启动（含 cron）不为它付费。 */
function getApp(): ReturnType<typeof createApp> {
  return (app ??= createApp())
}

export class InkstoneMcpApi extends WorkerEntrypoint<Env, McpAuthProps> {
  async fetch(request: Request): Promise<Response> {
    try {
      return await this.handleRequest(request)
    } catch (error) {
      // /mcp 不经过 Hono 的 app.onError；未捕获异常统一降级成 JSON，客户端才能区分边缘拦截与服务端故障。
      console.error('[inkstone] MCP request failed:', error)
      return Response.json(
        { error: 'MCP temporarily unavailable', code: 'internal' },
        { status: 503, headers: { 'cache-control': 'no-store' } },
      )
    }
  }

  private async handleRequest(request: Request): Promise<Response> {
    const env = withDurableExports(this.env, this.ctx)
    const database = await initializeDatabase(env)
    const auth = this.ctx.props
    if (!isAuthProps(auth)) return Response.json({ error: 'Invalid OAuth grant' }, { status: 401 })

    // API key 路径的开关已在 verifyMcpApiKey 顺带读出；OAuth grant 的 props 是签发时快照，得现查。
    let role: 'owner' | 'member' = auth.role
    const fresh = auth.freshAccess
    if (fresh) {
      if (!fresh.mcpEnabled) return mcpDisabled()
    } else {
      const access = await readMcpAccess(env.DB, auth.userId)
      if (!access) {
        // 账号已删：保持「先判总开关、再报账号不存在」的原有顺序。
        if (!await isMcpEnabled(env.DB)) return mcpDisabled()
        return Response.json({ error: 'Inkstone account no longer exists' }, { status: 401 })
      }
      if (!access.enabled) return mcpDisabled()
      role = access.role === 'owner' ? 'owner' : 'member'
    }

    const requestUrl = new URL(request.url)
    const origin = canonicalOrigin(request, env.PUBLIC_URL)
    const canonicalHost = new URL(origin).hostname
    // handler 按 origin+host 缓存；每请求的 env / auth / ctx 经 WeakMap 交给 server 工厂。
    requestServerOptions.set(request, {
      env,
      auth: { userId: auth.userId, role, scopes: auth.scopes },
      origin,
      ftsEnabled: database.ftsEnabled,
      executionCtx: this.ctx,
    })
    return mcpHandlerFor(origin, requestUrl.hostname, canonicalHost)(request, env, this.ctx)
  }
}

function mcpDisabled(): Response {
  return Response.json({ error: 'MCP is disabled in Inkstone settings' }, { status: 403 })
}

type McpHttpHandler = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>

/** 缓存键含请求来源 host（PUBLIC_URL 未设时 origin 取自请求）；正常只有 1~2 条，超限整体清空。 */
const CACHE_LIMIT = 8

/** 按 origin+host 缓存 handler：SDK 每请求现建会重复分配 event bus、listen router、legacy 兜底等对象。 */
const mcpHandlers = new Map<string, McpHttpHandler>()
/** 用请求对象作键：SDK 在 modern 与 legacy 路径都把同一个 Request 传给工厂。 */
const requestServerOptions = new WeakMap<Request, InkstoneMcpServerOptions>()

function mcpHandlerFor(origin: string, requestHostname: string, canonicalHost: string): McpHttpHandler {
  const key = `${origin}|${requestHostname}`
  const cached = mcpHandlers.get(key)
  if (cached) return cached
  const handler: McpHttpHandler = createMcpHandler(
    ({ requestInfo }) => {
      const options = requestInfo ? requestServerOptions.get(requestInfo) : undefined
      if (!options) throw new Error('Missing Inkstone MCP server options for request')
      return createInkstoneMcpServer(options)
    },
    {
      route: '/mcp',
      legacy: 'stateless',
      responseMode: 'auto',
      corsOptions: {
        origin,
        headers: 'Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id',
        exposeHeaders: 'MCP-Protocol-Version, MCP-Session-Id',
      },
      allowedHostnames: [...new Set([requestHostname, canonicalHost])],
      allowedOriginHostnames: [...new Set([
        requestHostname,
        canonicalHost,
        'localhost',
        '127.0.0.1',
        '::1',
      ])],
    },
  )
  if (mcpHandlers.size >= CACHE_LIMIT) mcpHandlers.clear()
  mcpHandlers.set(key, handler)
  return handler
}

export function createOAuthProvider(request: Request, env: Env): OAuthProvider<Env> {
  const origin = canonicalOrigin(request, env.PUBLIC_URL)
  return providerForOrigin(origin, env)
}

export function providerForScheduled(env: Env): OAuthProvider<Env> {
  const origin = configuredOrigin(env.PUBLIC_URL) ?? 'https://inkstone.invalid'
  return providerForOrigin(origin, env)
}

/**
 * OAuthProvider 构造要跑整套选项校验（线上 profile 占 /mcp 热路径 ~2.7%），实例不存请求状态 ⇒ 按 origin 缓存。
 * env 一并记最新：`clientRegistrationCallback` 的入参只有请求副本，拿不到 env。
 */
const oauthProviders = new Map<string, { provider: OAuthProvider<Env>; env: Env }>()

const PURGE_CURSOR_KEY = 'purge-cursor'

/**
 * 分批清理过期的 OAuth grant 与 token。
 *
 * 1.2 起 purgeExpiredData 未扫完时会返回 cursor；不持久化它的话，每次 cron
 * 都从头重扫，超过 batchSize 的那部分永远清不到。
 */
export async function purgeExpiredOAuthData(env: Env): Promise<void> {
  if (!env.OAUTH_KV) return
  const cursor = (await env.OAUTH_KV.get(PURGE_CURSOR_KEY)) ?? undefined
  const result = await providerForScheduled(env).purgeExpiredData(env, { batchSize: 100, cursor })
  if (result.cursor) await env.OAUTH_KV.put(PURGE_CURSOR_KEY, result.cursor)
  else await env.OAUTH_KV.delete(PURGE_CURSOR_KEY)
}

function providerForOrigin(origin: string, env: Env): OAuthProvider<Env> {
  const cached = oauthProviders.get(origin)
  if (cached) {
    cached.env = env
    return cached.provider
  }
  const mcpResource = `${origin}/mcp`
  const provider = new OAuthProvider<Env>({
    apiRoute: '/mcp',
    apiHandler: InkstoneMcpApi,
    defaultHandler: {
      fetch(request, bindings, ctx) {
        return getApp().fetch(request, bindings, ctx)
      },
    },
    authorizeEndpoint: `${origin}/authorize`,
    tokenEndpoint: `${origin}/oauth/token`,
    clientRegistrationEndpoint: `${origin}/oauth/register`,
    scopesSupported: [...MCP_SUPPORTED_SCOPES],
    // 1.x 起必填，且必须与既有 grant 的 resource 逐字一致，否则所有会话失效。
    // 1.2 起 scopes_supported 由 requiredScopes 取代，两者同设会抛错。
    requiredScopes: [...MCP_SUPPORTED_SCOPES],
    resourceMetadata: {
      resource: mcpResource,
      ...(origin.startsWith('https:') ? { authorization_servers: [origin] } : {}),
      bearer_methods_supported: ['header'],
      resource_name: 'Inkstone private knowledge base',
    },
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 60 * 60,
    refreshTokenTTL: 30 * 24 * 60 * 60,
    clientRegistrationTTL: 90 * 24 * 60 * 60,
    // Static API keys let small or generic MCP clients authenticate with a
    // plain `Authorization: Bearer ink_...` header instead of running the
    // full OAuth 2.1 dance. Keys are hashed and revocable.
    resolveExternalToken: async ({ token, env }) => {
      // This path runs before the API handler, so ensure the schema exists
      // (cheap after the first request thanks to the initialization cache).
      await initializeDatabase(env)
      const auth = await verifyMcpApiKey(env.DB, token)
      if (!auth) {
        // 只记原因不记 token：格式不合法与已撤销/查不到，排查方向完全不同。
        console.warn(
          '[inkstone] MCP API key rejected:',
          parseApiKey(token) ? 'unknown-or-revoked' : 'malformed',
        )
        return null
      }
      return {
        props: {
          userId: auth.userId,
          role: auth.role,
          scopes: auth.scopes,
          freshAccess: { mcpEnabled: auth.mcpEnabled },
        },
        audience: mcpResource,
      }
    },
    clientRegistrationCallback: async ({ request }) => {
      const currentEnv = oauthProviders.get(origin)?.env
      if (!currentEnv) return { code: 'server_error', description: 'Registration unavailable', status: 500 }
      await initializeDatabase(currentEnv)
      if (!await isMcpEnabled(currentEnv.DB)) {
        return { code: 'access_denied', description: 'MCP is disabled', status: 403 }
      }
      const ip = request.headers.get('CF-Connecting-IP')?.slice(0, 80) || 'unknown'
      try {
        await consumeAttemptBudget(currentEnv.DB, [{
          key: `mcp-dcr:${ip}`,
          maxAttempts: 20,
          windowMs: 60 * 60 * 1000,
          lockMs: 60 * 60 * 1000,
        }])
      } catch (error) {
        if (error instanceof ThrottleError) {
          return {
            code: 'temporarily_unavailable',
            description: 'Too many client registrations; try again later',
            status: 429,
          }
        }
        throw error
      }
    },
    onError(error) {
      if (error.internal) {
        console.warn('[inkstone] OAuth error:', error.internal.category, error.internal.reason)
      }
    },
  })
  if (oauthProviders.size >= CACHE_LIMIT) oauthProviders.clear()
  oauthProviders.set(origin, { provider, env })
  return provider
}

function canonicalOrigin(request: Request, value?: string): string {
  return configuredOrigin(value) ?? new URL(request.url).origin
}

function configuredOrigin(value?: string): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
      return null
    }
    return url.origin
  } catch {
    return null
  }
}

function isAuthProps(value: unknown): value is McpAuthProps {
  if (!value || typeof value !== 'object') return false
  const props = value as Partial<McpAuthProps>
  if (!(typeof props.userId === 'string' &&
    (props.role === 'owner' || props.role === 'member') &&
    Array.isArray(props.scopes) &&
    props.scopes.every((scope) => typeof scope === 'string'))) return false
  const fresh = props.freshAccess
  if (fresh !== undefined) {
    if (typeof fresh !== 'object' || fresh === null || typeof fresh.mcpEnabled !== 'boolean') {
      return false
    }
  }
  return true
}
