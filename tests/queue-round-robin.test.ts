import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { selectQueueUsersRoundRobin } from '../src/worker/db/metadata'

function harness(users: string[]) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  sqlite.exec(`CREATE TABLE fts_index_queue (
    user_id TEXT NOT NULL, note_id TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, note_id))`)
  const insert = sqlite.prepare(`INSERT INTO fts_index_queue VALUES (?, ?, 'upsert', 1)`)
  for (const user of users) insert.run(user, `n-${user}`)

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

describe('selectQueueUsersRoundRobin', () => {
  it('从游标之后开始环形取用户', async () => {
    const h = harness(['a', 'b', 'c'])
    h.sqlite.exec(`INSERT INTO app_meta VALUES ('cursor', 'a')`)
    expect(await selectQueueUsersRoundRobin(h.db, 'fts_index_queue', 'cursor', 10)).toEqual(['b', 'c', 'a'])
  })

  it('没有游标时按 user_id 升序，并把最后一个用户写回游标', async () => {
    const h = harness(['b', 'a', 'c'])
    expect(await selectQueueUsersRoundRobin(h.db, 'fts_index_queue', 'cursor', 10)).toEqual(['a', 'b', 'c'])
    const row = h.sqlite.prepare(`SELECT value FROM app_meta WHERE key = 'cursor'`).get() as { value: string }
    expect(row.value).toBe('c')
  })

  it('受 limit 限制并在游标处接续', async () => {
    const h = harness(['a', 'b', 'c', 'd'])
    h.sqlite.exec(`INSERT INTO app_meta VALUES ('cursor', 'b')`)
    expect(await selectQueueUsersRoundRobin(h.db, 'fts_index_queue', 'cursor', 2)).toEqual(['c', 'd'])
  })

  it('一次调用只发两条查询（读列表 + 写游标）', async () => {
    const h = harness(['a'])
    await selectQueueUsersRoundRobin(h.db, 'fts_index_queue', 'cursor', 10)
    expect(h.prepares()).toBe(2)
  })
})
