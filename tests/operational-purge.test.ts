import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { purgeExpiredOperationalData } from '../src/worker/lib/maintenance'

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_000 * DAY

function harness() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`)
  sqlite.exec(`CREATE TABLE share_asset_sessions (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL, password_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`)
  sqlite.exec(`CREATE TABLE totp_login_challenges (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
    claimed_by TEXT, created_at INTEGER NOT NULL)`)
  sqlite.exec(`CREATE TABLE login_attempts (
    key TEXT PRIMARY KEY, fails INTEGER NOT NULL DEFAULT 0,
    last_fail_at INTEGER NOT NULL, locked_until INTEGER)`)

  let prepares = 0
  const db = {
    prepare(sql: string) {
      prepares++
      const statement = sqlite.prepare(sql)
      let values: unknown[] = []
      const args = () => [Object.fromEntries(values.map((value, index) => [String(index + 1), value]))]
      const prepared = {
        bind(...bound: unknown[]) { values = bound; return prepared },
        async first() { return statement.get(...args() as never[]) ?? null },
        async all() { return { results: statement.all(...args() as never[]) } },
        async run() { return { meta: { changes: Number(statement.run(...args() as never[]).changes) } } },
      }
      return prepared
    },
    async batch(list: { run: () => Promise<unknown> }[]) {
      return Promise.all(list.map((statement) => statement.run()))
    },
  } as unknown as D1Database
  return { db, sqlite, prepares: () => prepares }
}

describe('purgeExpiredOperationalData', () => {
  it('没有过期数据时只发一条判空查询，不发 DELETE', async () => {
    const h = harness()
    expect(await purgeExpiredOperationalData(h.db, NOW)).toEqual({
      sessions: 0, shareAssetSessions: 0, totpLoginChallenges: 0, loginAttempts: 0,
    })
    expect(h.prepares()).toBe(1)
  })

  it('有过期数据时才执行 DELETE 并返回删除条数', async () => {
    const h = harness()
    h.sqlite.exec(`INSERT INTO sessions VALUES ('s1', 'u1', ${NOW - 1}, 1)`)
    h.sqlite.exec(`INSERT INTO sessions VALUES ('s2', 'u1', ${NOW + DAY}, 1)`)
    h.sqlite.exec(`INSERT INTO totp_login_challenges VALUES ('c1', 'u1', ${NOW - 1}, NULL, 1)`)
    h.sqlite.exec(`INSERT INTO login_attempts VALUES ('k1', 3, ${NOW - 8 * DAY}, NULL)`)

    expect(await purgeExpiredOperationalData(h.db, NOW)).toEqual({
      sessions: 1, shareAssetSessions: 0, totpLoginChallenges: 1, loginAttempts: 1,
    })
    // 未过期的 session 保留
    expect(h.sqlite.prepare(`SELECT COUNT(*) AS n FROM sessions`).get()).toEqual({ n: 1 })
  })
})
