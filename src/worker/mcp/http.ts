import { AsyncLocalStorage } from 'node:async_hooks'
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  originValidationResponse,
} from '@modelcontextprotocol/server'
import type { McpServer } from '@modelcontextprotocol/server'

/**
 * `/mcp` 的 HTTP 封装：直接调 MCP SDK 的 `createMcpHandler`，自己只做路由 / Host / Origin 校验与 CORS。
 * 不走 agents 包那层封装是因为它每请求多跑一次 `isLegacyRequest`（克隆请求、重读 body、重新解析 JSON
 * 判协议版本），还要给响应套一层 ALS 的 ReadableStream；协议分类 SDK 内部本来就会做一次。
 */
export interface McpHttpHandlerOptions<T> {
  /** 用于 CORS 的固定来源（与资源元数据里的 origin 一致）。 */
  origin: string
  allowedHostnames: readonly string[]
  allowedOriginHostnames: readonly string[]
  createServer: (context: T) => McpServer
}

export type McpHttpHandler<T> = (request: Request, context: T) => Promise<Response>

const CORS_HEADERS = {
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'MCP-Protocol-Version, MCP-Session-Id',
  'Access-Control-Max-Age': '86400',
} as const

export function createInkstoneMcpHandler<T>(options: McpHttpHandlerOptions<T>): McpHttpHandler<T> {
  // 每请求上下文（env / auth / executionCtx）只能走 ALS 交给工厂：
  // SDK 的 legacy 路径会 clone 请求再调工厂，WeakMap<Request> 的键就对不上了。
  const contextStorage = new AsyncLocalStorage<T>()
  const sdk = createMcpHandler(
    () => {
      const context = contextStorage.getStore()
      if (context === undefined) throw new Error('Missing Inkstone MCP server context for request')
      return options.createServer(context)
    },
    { legacy: 'stateless', responseMode: 'auto' },
  )
  const cors = { ...CORS_HEADERS, 'Access-Control-Allow-Origin': options.origin }
  const withCors = (response: Response): Response => {
    const headers = new Headers(response.headers)
    for (const [name, value] of Object.entries(cors)) headers.set(name, value)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  return async (request, context) => {
    if (new URL(request.url).pathname !== '/mcp') {
      return withCors(new Response('Not Found', { status: 404 }))
    }
    const rejected = hostHeaderValidationResponse(request, [...options.allowedHostnames])
      ?? originValidationResponse(request, [...options.allowedOriginHostnames])
    if (rejected) return withCors(rejected)
    if (request.method === 'OPTIONS') return new Response(null, { headers: new Headers(cors) })
    try {
      return withCors(await contextStorage.run(context, () => sdk.fetch(request)))
    } catch (error) {
      console.error('[inkstone] MCP handler error:', error)
      return withCors(Response.json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      }, { status: 500 }))
    }
  }
}
