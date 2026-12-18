// @vitest-environment node
import { McpServer } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { createInkstoneMcpHandler } from './http'

const ORIGIN = 'https://notes.example.com'

interface Context {
  serverId: string
}

function handler() {
  return createInkstoneMcpHandler<Context>({
    origin: ORIGIN,
    allowedHostnames: ['notes.example.com'],
    allowedOriginHostnames: ['notes.example.com', 'localhost'],
    createServer: ({ serverId }) => {
      const server = new McpServer({ name: serverId, version: '1.0.0' })
      server.registerTool('ping', { description: 'ping' }, async () => ({
        content: [{ type: 'text', text: 'pong' }],
      }))
      return server
    },
  })
}

const MODERN = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/list',
  params: {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  },
})

function post(body: string, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: {
      host: 'notes.example.com',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/list',
      ...headers,
    },
    body,
  })
}

describe('MCP HTTP handler', () => {
  it('serves modern tools/list with CORS headers', async () => {
    const response = await handler()(post(MODERN), { serverId: 'test' })
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    const body = await response.json() as { result: { tools: Array<{ name: string }> } }
    expect(body.result.tools.map((tool) => tool.name)).toEqual(['ping'])
  })

  it('serves legacy initialize from the same request context', async () => {
    const response = await handler()(post(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'probe', version: '0' },
      },
    }), { 'mcp-protocol-version': '', 'mcp-method': '' }), { serverId: 'legacy-case' })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('legacy-case')
  })

  it('answers OPTIONS preflight', async () => {
    const response = await handler()(new Request(`${ORIGIN}/mcp`, {
      method: 'OPTIONS',
      headers: { host: 'notes.example.com' },
    }), { serverId: 'test' })
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-methods')).toContain('POST')
  })

  it('rejects unknown paths, hosts and origins', async () => {
    expect((await handler()(new Request(`${ORIGIN}/other`, {
      method: 'POST',
      headers: { host: 'notes.example.com' },
    }), { serverId: 'test' })).status).toBe(404)
    expect((await handler()(post(MODERN, { host: 'evil.example' }), { serverId: 'test' })).status)
      .toBeGreaterThanOrEqual(400)
    expect((await handler()(post(MODERN, { origin: 'https://evil.example' }), { serverId: 'test' })).status)
      .toBe(403)
  })
})
