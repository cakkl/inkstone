import { mergeSettings } from '@shared/constants'
import type { Env } from '../env'
import { resolveSummaryPolicy } from './policy'
import { isSummaryDue, isSummaryStale, nextAvailableAt } from './quiet-window'
import { generateSummary, summarySourceHash } from './service'
import { createWorkersAiProvider, PROMPT_VERSION } from './workers-ai'

/** 失败重试上限：超过就不再自动重试，等下次编辑重新入队。 */
export const SUMMARY_MAX_ATTEMPTS = 3
const LEASE_MS = 5 * 60 * 1000

interface QueueRow {
  note_id: string
  user_id: string
  source_hash: string
  attempts: number
  created_at: number
  settings: string | null
  title: string | null
  content: string | null
  updated_at: number | null
}

/**
 * 登记一次自动摘要：同一篇只保留一行，排期取较早的一方；
 * 静默期由 `isSummaryDue` 按最后编辑时间把关，这里不能往后推。
 */
export async function enqueueSummary(
  db: D1Database,
  input: {
    userId: string
    noteId: string
    sourceHash: string
    now?: number
    settingsRaw?: string
    hasSummary?: boolean
  },
): Promise<void> {
  const now = input.now ?? Date.now()
  const policy = await resolveSummaryPolicy({
    db,
    userId: input.userId,
    noteId: input.noteId,
    settingsRaw: input.settingsRaw ?? '{}',
    hasSummary: input.hasSummary ?? false,
  })
  if (!policy.autoEligible) return
  await db
    .prepare(
      `INSERT INTO note_summary_queue
         (note_id, user_id, source_hash, status, available_at, attempts, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'pending', ?4, 0, ?5, ?5)
       ON CONFLICT(note_id) DO UPDATE SET
         source_hash = excluded.source_hash,
         status = 'pending',
         available_at = MIN(note_summary_queue.available_at, excluded.available_at),
         attempts = CASE
                      WHEN note_summary_queue.source_hash = excluded.source_hash
                        THEN note_summary_queue.attempts
                      ELSE 0
                    END,
         lease_until = NULL,
         last_error = NULL,
         updated_at = excluded.updated_at
       WHERE note_summary_queue.user_id = excluded.user_id`,
    )
    .bind(input.noteId, input.userId, input.sourceHash, nextAvailableAt(now), now)
    .run()
}

export async function dropQueuedSummary(db: D1Database, userId: string, noteId: string): Promise<void> {
  await db
    .prepare(`DELETE FROM note_summary_queue WHERE note_id = ?1 AND user_id = ?2`)
    .bind(noteId, userId)
    .run()
}

/** 这篇笔记是否真的在队列里（待执行或执行中），用于区分「今晚会生成」与「只是开了自动生成」。 */
export async function hasQueuedSummary(db: D1Database, userId: string, noteId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS present FROM note_summary_queue
        WHERE note_id = ?1 AND user_id = ?2 AND status IN ('pending', 'running')`,
    )
    .bind(noteId, userId)
    .first<{ present: number }>()
  return Boolean(row?.present)
}

/** 关闭自动生成时立刻清空积压，不必等 drain 逐条丢弃。 */
export async function clearUserQueue(db: D1Database, userId: string): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM note_summary_queue WHERE user_id = ?1 AND status = 'pending'`)
    .bind(userId)
    .run()
  return result.meta.changes ?? 0
}

/**
 * prompt 升版后把旧版本 AI 摘要重新排队；用户自写、关了自动生成的不动。
 * 已在队列的跳过；排期按「最后编辑 + 静默期」，用当前时间会被每个 tick 推出窗口。
 */
export async function requeueSummariesForNewPromptVersion(db: D1Database): Promise<number> {
  const { results } = await db.prepare(
    `SELECT m.note_id, m.user_id, n.title, n.content, n.updated_at AS note_updated_at,
            u.settings AS settings
       FROM note_summaries m
       JOIN notes n ON n.id = m.note_id AND n.deleted_at IS NULL
       JOIN users u ON u.id = m.user_id
       LEFT JOIN note_ai_settings s ON s.note_id = m.note_id AND s.user_id = m.user_id
      WHERE m.summary_origin = 'ai'
        AND (m.prompt_version IS NULL OR m.prompt_version != ?1)
        AND (s.ai_enabled IS NULL OR s.ai_enabled != 0)
        AND (s.summary_enabled IS NULL OR s.summary_enabled = 1)
        AND (s.auto_mode IS NULL OR s.auto_mode != 'disabled')
        AND (s.auto_generate IS NULL OR s.auto_generate = 1)
        AND NOT EXISTS (
              SELECT 1 FROM note_summary_queue q
               WHERE q.note_id = m.note_id AND q.user_id = m.user_id
                 AND q.status IN ('pending', 'running'))
      ORDER BY m.updated_at ASC
      LIMIT 200`,
  ).bind(PROMPT_VERSION).all<{
    note_id: string
    user_id: string
    title: string
    content: string
    note_updated_at: number
    settings: string | null
  }>()
  for (const row of results) {
    await enqueueSummary(db, {
      userId: row.user_id,
      noteId: row.note_id,
      sourceHash: await summarySourceHash(row.title, row.content),
      settingsRaw: row.settings ?? '{}',
      hasSummary: true,
      now: row.note_updated_at,
    })
  }
  return results.length
}

/** 只给「还没有摘要」的笔记补投任务，已有摘要（含过期）不动。 */
export async function backfillMissingSummaries(
  db: D1Database,
  input: { userId: string; settingsRaw: string; minCharacters: number; now?: number },
): Promise<{ candidates: number; queued: number }> {
  const now = input.now ?? Date.now()
  const { results } = await db.prepare(
    `SELECT n.id, n.title, n.content, n.updated_at
       FROM notes n
       LEFT JOIN note_ai_settings s ON s.note_id = n.id AND s.user_id = n.user_id
       LEFT JOIN note_summaries m ON m.note_id = n.id AND m.user_id = n.user_id
      WHERE n.user_id = ?1
        AND n.deleted_at IS NULL
        AND m.note_id IS NULL
        AND (s.summary_enabled IS NULL OR s.summary_enabled = 1)
        AND (s.auto_mode IS NULL OR s.auto_mode != 'disabled')
        AND (s.auto_generate IS NULL OR s.auto_generate = 1)
        AND length(n.content) >= ?2
      ORDER BY n.updated_at DESC
      LIMIT 2000`,
  )
    .bind(input.userId, input.minCharacters)
    .all<{ id: string; title: string; content: string; updated_at: number }>()

  if (results.length === 0) return { candidates: 0, queued: 0 }

  const statements = await Promise.all(
    results.map(async (row, index) =>
      db
        .prepare(
          `INSERT INTO note_summary_queue
             (note_id, user_id, source_hash, status, available_at, attempts, created_at, updated_at)
           VALUES (?1, ?2, ?3, 'pending', ?4, 0, ?5, ?5)
           ON CONFLICT(note_id) DO UPDATE SET
             source_hash = excluded.source_hash,
             status = 'pending',
             available_at = excluded.available_at,
             attempts = 0,
             lease_until = NULL,
             last_error = NULL,
             updated_at = excluded.updated_at
           WHERE note_summary_queue.user_id = excluded.user_id`,
        )
        .bind(
          row.id,
          input.userId,
          await summarySourceHash(row.title, row.content),
          // 摊开排期，避免整点一起涌入。
          nextAvailableAt(row.updated_at) + index * 30_000,
          now,
        ),
    ),
  )

  // D1 批里有条数上限，分批写而不是一次 2000 条。
  for (let offset = 0; offset < statements.length; offset += 100) {
    await db.batch(statements.slice(offset, offset + 100))
  }
  return { candidates: results.length, queued: statements.length }
}

/** 脏 JSON 不能让整轮中断：解析失败按默认设置处理。 */
function userSettings(settingsRaw: string | null) {
  try {
    return mergeSettings(JSON.parse(settingsRaw ?? '{}'))
  } catch {
    return mergeSettings({})
  }
}

/** 只跑「静默期满 + 夜间窗口内」的任务，所以单次抓取量很小。 */
export async function drainSummaryQueue(env: Env, limit = 5, now = Date.now()): Promise<number> {
  const provider = env.AI ? createWorkersAiProvider(env.AI) : null
  if (!provider) return 0

  // 执行中断会把行留在 running，而取数只看 pending：租约过期必须回收，否则永久卡死。
  await env.DB.prepare(
    `UPDATE note_summary_queue
        SET status = 'pending', lease_until = NULL, updated_at = ?2
      WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ?1`,
  )
    .bind(now, now)
    .run()

  const { results } = await env.DB.prepare(
    `SELECT q.note_id, q.user_id, q.source_hash, q.attempts, q.created_at,
            u.settings AS settings, n.title, n.content, n.updated_at
       FROM note_summary_queue q
       JOIN users u ON u.id = q.user_id
       LEFT JOIN notes n ON n.id = q.note_id AND n.deleted_at IS NULL
      WHERE q.status = 'pending'
        AND q.available_at <= ?1
        AND (q.lease_until IS NULL OR q.lease_until < ?1)
      ORDER BY q.available_at ASC
      LIMIT ?2`,
  )
    .bind(now, limit)
    .all<QueueRow>()

  let processed = 0
  for (const row of results) {
    if (row.content === null || row.updated_at === null || row.title === null) {
      await dropQueuedSummary(env.DB, row.user_id, row.note_id)
      continue
    }
    // 积压太久：按当前时间重新排期，而不是立刻补跑。
    if (isSummaryStale(row.created_at, now)) {
      await env.DB.prepare(
        `UPDATE note_summary_queue
            SET status = 'pending', lease_until = NULL, available_at = ?2,
                created_at = ?3, updated_at = ?3
          WHERE note_id = ?1 AND user_id = ?4`,
      )
        .bind(row.note_id, nextAvailableAt(now), now, row.user_id)
        .run()
      continue
    }
    const settings = userSettings(row.settings)
    const due = isSummaryDue({ now, lastEditAt: row.updated_at, timezone: settings.appearance.timezone })
    if (!due) continue
    // 排队后开关可能被关掉：这里再确认一次，关闭就丢掉任务。
    const policy = await resolveSummaryPolicy({
      db: env.DB,
      userId: row.user_id,
      noteId: row.note_id,
      settingsRaw: row.settings ?? '{}',
      hasSummary: true,
    })
    if (!policy.autoEligible || !policy.visible) {
      await dropQueuedSummary(env.DB, row.user_id, row.note_id)
      continue
    }

    // 正文又变了：等下一轮按新的 available_at 处理。
    const currentHash = await summarySourceHash(row.title, row.content)
    // 同一份正文已有摘要（手动生成、采用草稿、恢复历史都算）：再跑只会重复烧额度
    // 并覆盖用户刚确认的版本。
    const existing = await env.DB
      .prepare(`SELECT source_hash FROM note_summaries WHERE note_id = ?1 AND user_id = ?2`)
      .bind(row.note_id, row.user_id)
      .first<{ source_hash: string }>()
    if (existing?.source_hash === row.source_hash) {
      await dropQueuedSummary(env.DB, row.user_id, row.note_id)
      continue
    }
    if (currentHash !== row.source_hash) {
      await enqueueSummary(env.DB, {
        userId: row.user_id,
        noteId: row.note_id,
        sourceHash: currentHash,
        now: row.updated_at,
      })
      continue
    }

    await env.DB.prepare(
      `UPDATE note_summary_queue
          SET status = 'running', lease_until = ?2, attempts = attempts + 1, updated_at = ?3
        WHERE note_id = ?1`,
    )
      .bind(row.note_id, now + LEASE_MS, now)
      .run()

    const outcome = await generateSummary({
      db: env.DB,
      provider,
      userId: row.user_id,
      note: { id: row.note_id, title: row.title, content: row.content },
      locale: settings.appearance.language,
    })

    if (outcome.ok) {
      await dropQueuedSummary(env.DB, row.user_id, row.note_id)
      processed += 1
      continue
    }

    // 额度耗尽不是这篇笔记的问题：保留任务，等额度恢复。
    if (outcome.code === 'quota_exhausted') {
      await env.DB.prepare(
        `UPDATE note_summary_queue SET status = 'pending', lease_until = NULL, updated_at = ?2 WHERE note_id = ?1`,
      )
        .bind(row.note_id, now)
        .run()
      break
    }

    if (row.attempts + 1 >= SUMMARY_MAX_ATTEMPTS) {
      await dropQueuedSummary(env.DB, row.user_id, row.note_id)
      continue
    }
    await env.DB.prepare(
      `UPDATE note_summary_queue
          SET status = 'pending', lease_until = NULL, last_error = ?2,
              available_at = ?3, updated_at = ?4
        WHERE note_id = ?1`,
    )
      .bind(row.note_id, outcome.code, now + 60 * 60 * 1000, now)
      .run()
  }
  return processed
}
