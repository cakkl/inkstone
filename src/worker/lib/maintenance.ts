const LOGIN_ATTEMPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export interface OperationalPurgeResult {
  sessions: number
  shareAssetSessions: number
  totpLoginChallenges: number
  loginAttempts: number
}

export async function purgeExpiredOperationalData(
  db: D1Database,
  now = Date.now(),
  limit = 500,
): Promise<OperationalPurgeResult> {
  const capped = Math.max(1, Math.min(1_000, Math.trunc(limit)))
  const loginBefore = now - LOGIN_ATTEMPT_RETENTION_MS
  // 四张表多数时候没东西可删：先一条 EXISTS 判空，空则省掉 4 条 DELETE。
  const pending = await db
    .prepare(
      `SELECT
         EXISTS (SELECT 1 FROM sessions WHERE expires_at <= ?1) AS sessions,
         EXISTS (SELECT 1 FROM share_asset_sessions WHERE expires_at <= ?1) AS share_asset_sessions,
         EXISTS (SELECT 1 FROM totp_login_challenges WHERE expires_at <= ?1) AS totp_login_challenges,
         EXISTS (SELECT 1 FROM login_attempts WHERE last_fail_at < ?2) AS login_attempts`,
    )
    .bind(now, loginBefore)
    .first<Record<string, number>>()
  if (!pending || !Object.values(pending).some(Boolean)) {
    return { sessions: 0, shareAssetSessions: 0, totpLoginChallenges: 0, loginAttempts: 0 }
  }
  const [sessions, shareAssetSessions, totpLoginChallenges, loginAttempts] = await db.batch([
    db.prepare(
      `DELETE FROM sessions WHERE id IN (
         SELECT id FROM sessions WHERE expires_at <= ?1 ORDER BY expires_at, id LIMIT ?2
       )`,
    ).bind(now, capped),
    db.prepare(
      `DELETE FROM share_asset_sessions WHERE id IN (
         SELECT id FROM share_asset_sessions WHERE expires_at <= ?1 ORDER BY expires_at, id LIMIT ?2
       )`,
    ).bind(now, capped),
    db.prepare(
      `DELETE FROM totp_login_challenges WHERE id IN (
         SELECT id FROM totp_login_challenges
          WHERE expires_at <= ?1 ORDER BY expires_at, id LIMIT ?2
       )`,
    ).bind(now, capped),
    db.prepare(
      `DELETE FROM login_attempts WHERE key IN (
         SELECT key FROM login_attempts WHERE last_fail_at < ?1 ORDER BY last_fail_at, key LIMIT ?2
       )`,
    ).bind(loginBefore, capped),
  ])
  return {
    sessions: sessions.meta.changes ?? 0,
    shareAssetSessions: shareAssetSessions.meta.changes ?? 0,
    totpLoginChallenges: totpLoginChallenges.meta.changes ?? 0,
    loginAttempts: loginAttempts.meta.changes ?? 0,
  }
}
