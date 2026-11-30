import { LIMITS } from '@shared/constants'
import { countSummaryCharacters } from '@shared/markdown-utils'
import type { AiSummaryNoteMode, NoteSummarySettings } from '@shared/types'
import { ApiError } from '../lib/errors'
import { purgeNoteAiIndex } from '../mcp/ai-search'
import { resolveSummaryPolicy, setNoteFlags } from './policy'
import { purgeAiSummary, purgeNoteSummary } from './purge'
import { dropQueuedSummary, enqueueSummary } from './queue'
import { summarySourceHash } from './service'

/** 笔记设置的部分更新：字段缺席表示「不改」，`null` 表示「跟随默认」。 */
export interface NoteSettingsPatch {
  summaryEnabled?: boolean | null
  aiMode?: AiSummaryNoteMode
  autoGenerate?: boolean | null
  aiEnabled?: boolean
  aiSearchEnabled?: boolean
}

/**
 * 校验 HTTP / MCP 传入的原始对象：类型错误 400，未知键忽略。
 */
export function parseNoteSettingsPatch(input: Record<string, unknown>): NoteSettingsPatch {
  const patch: NoteSettingsPatch = {}
  if (input.aiMode !== undefined) {
    if (input.aiMode !== 'inherit' && input.aiMode !== 'enabled' && input.aiMode !== 'disabled') {
      throw ApiError.badRequest('aiMode must be inherit, enabled or disabled')
    }
    patch.aiMode = input.aiMode
  }
  if (input.summaryEnabled !== undefined) {
    if (input.summaryEnabled !== null && typeof input.summaryEnabled !== 'boolean') {
      throw ApiError.badRequest('summaryEnabled must be a boolean or null')
    }
    patch.summaryEnabled = input.summaryEnabled
  }
  if (input.autoGenerate !== undefined) {
    if (input.autoGenerate !== null && typeof input.autoGenerate !== 'boolean') {
      throw ApiError.badRequest('autoGenerate must be a boolean or null')
    }
    patch.autoGenerate = input.autoGenerate
  }
  if (input.aiEnabled !== undefined) {
    if (typeof input.aiEnabled !== 'boolean') throw ApiError.badRequest('aiEnabled must be a boolean')
    patch.aiEnabled = input.aiEnabled
  }
  if (input.aiSearchEnabled !== undefined) {
    if (typeof input.aiSearchEnabled !== 'boolean') {
      throw ApiError.badRequest('aiSearchEnabled must be a boolean')
    }
    patch.aiSearchEnabled = input.aiSearchEnabled
  }
  return patch
}

export function isEmptyNoteSettingsPatch(patch: NoteSettingsPatch): boolean {
  return Object.keys(patch).length === 0
}

/**
 * 笔记设置的唯一写入入口：先落库，再执行开关相关的清理。
 * 只写表会留下「关了 AI，向量与队列还在」的不一致，所以新增写入路径必须走这里。
 */
export async function applyNoteAiSettings(input: {
  db: D1Database
  userId: string
  note: { id: string; title: string; content: string }
  settingsRaw: string
  patch: NoteSettingsPatch
  /** 是否已有摘要；`undefined` 时按需查询。 */
  hasSummary?: boolean
}): Promise<NoteSummarySettings> {
  const { db, userId, note, settingsRaw, patch } = input
  if (isEmptyNoteSettingsPatch(patch)) throw ApiError.badRequest('No settings to update')

  const hasSummary = input.hasSummary ?? Boolean(
    await db
      .prepare(`SELECT 1 AS present FROM note_summaries WHERE note_id = ?1 AND user_id = ?2`)
      .bind(note.id, userId)
      .first<{ present: number }>(),
  )

  await setNoteFlags(db, userId, note.id, patch)

  // 关闭摘要 = 这篇彻底不要了：内容、草稿、历史、任务全部删除。
  if (patch.summaryEnabled === false) {
    await purgeNoteSummary(db, userId, note.id)
  } else if (patch.aiMode === 'disabled' || patch.aiEnabled === false) {
    // 关闭 AI = 只删 AI 生成的；手写摘要与历史保留。
    await purgeAiSummary(db, userId, note.id)
  }
  if (patch.aiEnabled === false || patch.aiSearchEnabled === false) {
    await purgeNoteAiIndex(db, userId, note.id)
  }
  if (patch.autoGenerate === false) {
    await dropQueuedSummary(db, userId, note.id).catch(() => undefined)
  } else if (patch.autoGenerate === true) {
    // 刚打开自动生成就排一次：面板才能如实显示「已排入今晚」。字数不够时不动。
    const policy = await resolveSummaryPolicy({
      db,
      userId,
      noteId: note.id,
      settingsRaw,
      hasSummary,
    })
    if (policy.autoEligible && countSummaryCharacters(note.content) >= LIMITS.aiSummaryMinChars) {
      await enqueueSummary(db, {
        userId,
        noteId: note.id,
        sourceHash: await summarySourceHash(note.title, note.content),
        settingsRaw,
        hasSummary,
      })
    }
  }

  const policy = await resolveSummaryPolicy({ db, userId, noteId: note.id, settingsRaw, hasSummary })
  return {
    summaryEnabled: policy.summaryEnabled,
    aiMode: policy.aiMode,
    autoGenerate: policy.autoGenerate,
    aiEnabled: policy.aiEnabled,
    aiSearchEnabled: policy.aiSearchEnabled,
  }
}
