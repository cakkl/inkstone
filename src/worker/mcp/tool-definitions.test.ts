import { describe, expect, it } from 'vitest'
import type { Env } from '../env'
import { createInkstoneMcpServer, type McpAuthProps } from './server'
import { MCP_SCOPES } from './settings'

/** 注册阶段不触碰 env 与 executionCtx，占位对象即可。 */
const env = {} as Env
const executionCtx = {} as ExecutionContext
const auth: McpAuthProps = { userId: 'test-user', role: 'owner', scopes: [MCP_SCOPES.read] }

type ServerInternals = {
  _registeredTools: Record<string, { inputSchema?: unknown; outputSchema?: unknown }>
}

function internals() {
  return createInkstoneMcpServer({
    env,
    auth,
    origin: 'https://example.com',
    ftsEnabled: false,
    executionCtx,
  }) as unknown as ServerInternals
}

// 守住「模块级复用 + JSON Schema 缓存」：工具定义若每请求现建，tools/list 曾平均 40 ms CPU。
describe('MCP 工具定义模块级复用', () => {
  it('多次创建 server 复用同一份 schema 对象', () => {
    const first = internals()._registeredTools
    const second = internals()._registeredTools
    expect(second['search']!.inputSchema).toBe(first['search']!.inputSchema)
    expect(second['search']!.outputSchema).toBe(first['search']!.outputSchema)
    expect(second['create_note']).toBeUndefined()
  })

  it('schema 的 JSON Schema 转换结果被缓存（同一 schema 只转一次）', () => {
    const tool = internals()._registeredTools['search'] as unknown as {
      inputSchema: {
        '~standard': { jsonSchema: { input: (options: unknown) => unknown; output: (options: unknown) => unknown } }
      }
      outputSchema: {
        '~standard': { jsonSchema: { output: (options: unknown) => unknown } }
      }
    }
    const target = { target: 'draft-2020-12' }
    expect(tool.inputSchema['~standard'].jsonSchema.input(target))
      .toBe(tool.inputSchema['~standard'].jsonSchema.input(target))
    expect(tool.outputSchema['~standard'].jsonSchema.output(target))
      .toBe(tool.outputSchema['~standard'].jsonSchema.output(target))
  })

  it('tools/list 结果按 scope 组合缓存复用（跨请求 / 跨 server 实例同一个对象）', async () => {
    const list = async (scopes: string[]) => {
      const server = createInkstoneMcpServer({
        env,
        auth: { ...auth, scopes },
        origin: 'https://example.com',
        ftsEnabled: false,
        executionCtx,
      }) as unknown as {
        server: { _requestHandlers: Map<string, (req: unknown, ctx: unknown) => Promise<unknown>> }
      }
      const handler = server.server._requestHandlers.get('tools/list')!
      return await handler({ method: 'tools/list', params: {} }, {})
    }

    const first = await list([MCP_SCOPES.read])
    const second = await list([MCP_SCOPES.read])
    expect(second).toBe(first)
    expect((first as { tools: unknown[] }).tools).toHaveLength(19)

    // 不同 scope 组合各自缓存，工具数不同
    const readWrite = await list([MCP_SCOPES.read, MCP_SCOPES.write])
    expect(readWrite).not.toBe(first)
    expect((readWrite as { tools: unknown[] }).tools).toHaveLength(39)
  })
})
