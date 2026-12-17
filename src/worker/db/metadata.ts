export async function setMeta(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO app_meta (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE app_meta.value IS NOT excluded.value`,
    )
    .bind(key, value)
    .run()
}

export async function getMeta(db: D1Database, key: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT value FROM app_meta WHERE key = ?1`)
    .bind(key)
    .first<{ value: string }>()
  return row?.value ?? null
}

export async function selectQueueUsersRoundRobin(
  db: D1Database,
  table: 'ai_index_queue' | 'fts_index_queue',
  cursorKey: string,
  limit: number,
): Promise<string[]> {
  const requested = Math.trunc(limit)
  if (!Number.isFinite(requested) || requested <= 0) return []
  const capped = Math.min(1000, requested)
  // 游标在 SQL 里一并读：环形顺序，cursor 之后优先、其次从头补（一次读 + 一次写游标）。
  const { results } = await db
    .prepare(
      `SELECT user_id FROM ${table}
        GROUP BY user_id
        ORDER BY (user_id > COALESCE((SELECT value FROM app_meta WHERE key = ?1), '')) DESC, user_id
        LIMIT ?2`,
    )
    .bind(cursorKey, capped)
    .all<{ user_id: string }>()
  const users = results.map((row) => row.user_id)
  if (users.length) await setMeta(db, cursorKey, users[users.length - 1]!)
  return users
}
