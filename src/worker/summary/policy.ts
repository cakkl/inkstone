import { mergeSettings } from '@shared/constants'
import { computeSummaryPolicy, type SummaryPolicy } from '@shared/summary-policy'
import type { AiSummaryNoteMode } from '@shared/types'
import { getAiSummarySettings } from '../lib/instance-settings'
import { notifySummaryChanged } from './sync-rows'

export type { SummaryPolicy }

export interface NoteSummaryFlags {
  /** `null` 表示「未设置」，按内容与自动生成推导。 */
  summaryEnabled: boolean | null
  /** 这篇是否允许 AI 摘要（`disabled` 表示不允许）。 */
  aiMode: AiSummaryNoteMode
  /** 单篇自动生成：`null` 表示跟随用户设置。 */
  autoGenerate: boolean | null
  /** 这篇是否允许任何 AI 处理；关掉后摘要与语义索引都停。 */
  aiEnabled: boolean
  /** 这篇是否允许进语义索引。 */
  aiSearchEnabled: boolean
}

export function parseNoteMode(value: unknown): AiSummaryNoteMode {
  return value === 'enabled' || value === 'disabled' ? value : 'inherit'
}

function parseFlag(value: unknown): boolean | null {
  if (value === 1 || value === true) return true
  if (value === 0 || value === false) return false
  return null
}

export async function loadNoteFlags(
  db: D1Database,
  userId: string,
  noteId: string,
): Promise<NoteSummaryFlags> {
  const row = await db
    .prepare(
      `SELECT summary_enabled, auto_mode, auto_generate, ai_enabled, ai_search_enabled
         FROM note_ai_settings WHERE note_id = ?1 AND user_id = ?2`,
    )
    .bind(noteId, userId)
    .first<{
      summary_enabled: number | null
      auto_mode: string
      auto_generate: number | null
      ai_enabled: number
      ai_search_enabled: number
    }>()
  return {
    summaryEnabled: parseFlag(row?.summary_enabled),
    aiMode: parseNoteMode(row?.auto_mode),
    autoGenerate: parseFlag(row?.auto_generate),
    // 没有行（或老数据）时默认允许。
    aiEnabled: row ? row.ai_enabled !== 0 : true,
    aiSearchEnabled: row ? row.ai_search_enabled !== 0 : true,
  }
}

export async function setNoteFlags(
  db: D1Database,
  userId: string,
  noteId: string,
  patch: Partial<NoteSummaryFlags>,
): Promise<void> {
  const current = await loadNoteFlags(db, userId, noteId)
  const next: NoteSummaryFlags = {
    summaryEnabled: patch.summaryEnabled === undefined ? current.summaryEnabled : patch.summaryEnabled,
    aiMode: patch.aiMode === undefined ? current.aiMode : patch.aiMode,
    autoGenerate: patch.autoGenerate === undefined ? current.autoGenerate : patch.autoGenerate,
    aiEnabled: patch.aiEnabled === undefined ? current.aiEnabled : patch.aiEnabled,
    aiSearchEnabled: patch.aiSearchEnabled === undefined ? current.aiSearchEnabled : patch.aiSearchEnabled,
  }
  const encode = (value: boolean | null) => (value === null ? null : value ? 1 : 0)
  await db
    .prepare(
      `INSERT INTO note_ai_settings
         (note_id, user_id, auto_mode, auto_generate, summary_enabled, ai_enabled, ai_search_enabled, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(note_id) DO UPDATE SET
         auto_mode = excluded.auto_mode,
         auto_generate = excluded.auto_generate,
         summary_enabled = excluded.summary_enabled,
         ai_enabled = excluded.ai_enabled,
         ai_search_enabled = excluded.ai_search_enabled,
         updated_at = excluded.updated_at
       WHERE note_ai_settings.user_id = excluded.user_id`,
    )
    .bind(
      noteId,
      userId,
      next.aiMode,
      encode(next.autoGenerate),
      encode(next.summaryEnabled),
      next.aiEnabled ? 1 : 0,
      next.aiSearchEnabled ? 1 : 0,
      Date.now(),
    )
    .run()
  await notifySummaryChanged(db, userId, noteId)
}

/** 判定入口（路由/队列共用）：读取三层设置后交给 `@shared/summary-policy` 算。 */
export async function resolveSummaryPolicy(input: {
  db: D1Database
  userId: string
  noteId: string
  settingsRaw: string
  hasSummary: boolean
}): Promise<SummaryPolicy> {
  const instance = await getAiSummarySettings(input.db)
  let user = mergeSettings({}).aiSummary
  try {
    user = mergeSettings(JSON.parse(input.settingsRaw)).aiSummary
  } catch {
    // Malformed settings fall back to defaults instead of failing the request.
  }
  const flags = await loadNoteFlags(input.db, input.userId, input.noteId)
  return computeSummaryPolicy({
    instance,
    user: { enabled: user.enabled, autoGenerate: user.autoGenerate },
    note: flags,
    hasSummary: input.hasSummary,
  })
}
