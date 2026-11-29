import type { AiSummaryNoteMode } from './types'

/**
 * 摘要策略的唯一判定函数，前后端共用。
 *
 * 后端用它生成接口响应，前端用同一套规则从本地同步下来的设置推导，
 * 所以规则只此一处：改这里不会出现「按钮可点但请求被拒」的错位。
 */

export interface SummaryInstanceInput {
  enabled: boolean
  allowAutoGenerate: boolean
}

export interface SummaryUserInput {
  enabled: boolean
  autoGenerate: boolean
}

export interface SummaryNoteInput {
  /** `null` 表示未设置，按内容与自动生成推导。 */
  summaryEnabled: boolean | null
  /** 这篇是否允许 AI 摘要。 */
  aiMode: AiSummaryNoteMode
  /** 单篇自动生成；`null` 表示跟随用户设置。 */
  autoGenerate: boolean | null
  /** 这篇是否允许任何 AI 处理（摘要与语义索引）；缺省视为允许。 */
  aiEnabled?: boolean
  /** 这篇是否允许进语义索引；缺省视为允许。 */
  aiSearchEnabled?: boolean
}

export interface SummaryPolicy extends Omit<SummaryNoteInput, 'aiEnabled' | 'aiSearchEnabled'> {
  instanceEnabled: boolean
  userEnabled: boolean
  /** 是否显示摘要区。 */
  visible: boolean
  /** 是否允许 AI 生成（手写不受影响）。 */
  canGenerate: boolean
  /** 是否允许自动生成（夜间排队）。 */
  autoEligible: boolean
  /** 单篇 AI 总开关（已归一默认值）。 */
  aiEnabled: boolean
  /** 单篇语义索引开关（已归一默认值）。 */
  aiSearchEnabled: boolean
}

export const DEFAULT_NOTE_SUMMARY_SETTINGS: SummaryNoteInput = {
  summaryEnabled: null,
  aiMode: 'inherit',
  autoGenerate: null,
  aiEnabled: true,
  aiSearchEnabled: true,
}

export function normalizeNoteSummarySettings(value: unknown): SummaryNoteInput {
  if (!value || typeof value !== 'object') return DEFAULT_NOTE_SUMMARY_SETTINGS
  const raw = value as Partial<SummaryNoteInput>
  const summaryEnabled = typeof raw.summaryEnabled === 'boolean' ? raw.summaryEnabled : null
  const autoGenerate = typeof raw.autoGenerate === 'boolean' ? raw.autoGenerate : null
  const aiMode: AiSummaryNoteMode =
    raw.aiMode === 'enabled' || raw.aiMode === 'disabled' ? raw.aiMode : 'inherit'
  // 缺字段（老客户端/老数据）一律按「允许」处理。
  const aiEnabled = raw.aiEnabled !== false
  const aiSearchEnabled = raw.aiSearchEnabled !== false
  return { summaryEnabled, aiMode, autoGenerate, aiEnabled, aiSearchEnabled }
}

export function computeSummaryPolicy(input: {
  instance: SummaryInstanceInput
  user: SummaryUserInput
  note: SummaryNoteInput
  hasSummary: boolean
}): SummaryPolicy {
  const { instance, user, note } = input
  const aiEnabled = note.aiEnabled !== false
  const aiSearchEnabled = note.aiSearchEnabled !== false
  // 单篇总闸关闭时，摘要与语义索引都停，不再看下级开关。
  const canGenerate = aiEnabled && instance.enabled && user.enabled && note.aiMode !== 'disabled'
  const autoOn = note.autoGenerate ?? user.autoGenerate
  // 单篇关闭摘要即完全退出自动生成，否则编辑正文仍会排队。
  const autoEligible =
    canGenerate && note.summaryEnabled !== false && instance.allowAutoGenerate && autoOn
  // 只有明确关闭才隐藏面板：关「自动生成」不等于不要手动摘要。
  const visible = note.summaryEnabled !== false
  return {
    ...note,
    instanceEnabled: instance.enabled,
    userEnabled: user.enabled,
    visible,
    canGenerate,
    autoEligible,
    aiEnabled,
    aiSearchEnabled,
  }
}
