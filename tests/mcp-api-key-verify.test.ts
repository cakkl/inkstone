// @vitest-environment node
import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, expect, it, vi } from 'vitest'
import { verifyMcpApiKey } from '../src/worker/mcp/api-keys'
import { sha256Hex } from '../src/worker/lib/encoding'

let sqlite: DatabaseSync
let db: D1Database
let keyHash: string
const token = `ink_${'A'.repeat(43)}`

beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto)
  keyHash = await sha256Hex(token)
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT NOT NULL);
    CREATE TABLE mcp_api_keys (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, key_hash TEXT NOT NULL,
      scopes TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
    );
    CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO users VALUES ('user', 'owner');
  `)
  sqlite.prepare(`INSERT INTO mcp_api_keys VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'key1', 'user', 'test', keyHash, 'notes:read notes:write', Date.now(), Date.now(), null,
  )
  db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql)
      let values: unknown[] = []
      const args = () => /\?\d+/.test(sql)
        ? [Object.fromEntries(values.map((value, index) => [String(index + 1), value]))]
        : values
      const prepared = {
        bind(...bound: unknown[]) { values = bound; return prepared },
        async first() { return statement.get(...args() as never[]) ?? null },
        async run() { return { meta: { changes: Number(statement.run(...args() as never[]).changes) } } },
      }
      return prepared
    },
  } as unknown as D1Database
})

it('returns role, scopes and the MCP switch from one query', async () => {
  sqlite.prepare(`INSERT INTO app_meta VALUES ('mcp-enabled-v1', '0')`).run()
  const disabled = await verifyMcpApiKey(db, token)
  expect(disabled).toMatchObject({ userId: 'user', role: 'owner', mcpEnabled: false })
  expect(disabled?.scopes).toEqual(['notes:read', 'notes:write'])

  sqlite.prepare(`UPDATE app_meta SET value = '1' WHERE key = 'mcp-enabled-v1'`).run()
  const enabled = await verifyMcpApiKey(db, token)
  expect(enabled?.mcpEnabled).toBe(true)
})

it('treats a missing MCP switch row as enabled (same default as isMcpEnabled)', async () => {
  const auth = await verifyMcpApiKey(db, token)
  expect(auth?.mcpEnabled).toBe(true)
})

it('rejects revoked keys', async () => {
  sqlite.prepare(`UPDATE mcp_api_keys SET revoked_at = 1 WHERE id = 'key1'`).run()
  await expect(verifyMcpApiKey(db, token)).resolves.toBeNull()
})
