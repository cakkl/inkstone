import { LIMITS, mergeSettings } from '@shared/constants'
import { countText, deriveExcerpt, deriveTitle, extractTags, sortTagNames } from '@shared/markdown-utils'
import { truncateText } from '@shared/text-utils'
import { welcomeNoteTemplates } from '@shared/welcome-notes'
import type {
  Attachment,
  BackupRun,
  BackupTarget,
  Folder,
  FolderNoteSettings,
  Note,
  NoteSummary,
  NoteVersion,
  PublicUser,
  ShareInfo,
  SyncLink,
  Tag,
  UserSettings,
} from '@shared/types'
import { buildTitleIndex, linksForContent } from '../lib/note-links'

export interface DemoAttachment {
  meta: Attachment
  file: File
}

export interface DemoShare {
  info: ShareInfo
  password: string | null
}

export interface DemoState {
  authenticated: boolean
  password: string
  registrationOpen: boolean
  /** 每次重建状态都取新值：客户端缓存的 cursor 一旦与它相等就会跳过同步。 */
  cursor: number
  user: PublicUser
  settings: UserSettings
  notes: Map<string, Note>
  folders: Map<string, Folder>
  tagIds: Map<string, string>
  tagColors: Map<string, string | null>
  versions: Map<string, NoteVersion[]>
  attachments: Map<string, DemoAttachment>
  shares: Map<string, DemoShare>
  backupTargets: Map<string, BackupTarget>
  backupRuns: BackupRun[]
  /** 演示用的摘要状态：key 为 noteId，值模拟服务端返回的字段。 */
  summaries: Map<string, DemoSampleSummary>
  /** AI 生成的待确认草稿：不覆盖用户已手写的摘要。 */
  summaryDrafts: Map<string, DemoSampleSummary>
  /** 摘要历史版本，最新的在前。 */
  summaryVersions: Map<string, DemoSampleSummary[]>
  summarySettings: Map<string, { summaryEnabled: boolean | null; aiMode: 'inherit' | 'enabled' | 'disabled'; autoGenerate: boolean | null }>
  /** 实例级 AI 摘要开关：关闭后相关设置项在界面上隐藏。 */
  aiSummaryInstance: { enabled: boolean; allowAutoGenerate: boolean }
}

export interface DemoSampleSummary {
  text: string
  origin: 'ai' | 'user'
  language: string
  updatedAt: number
}

const seedId = (value: number) => `01j${String(value).padStart(23, '0')}`

export function newDemoId(): string {
  // 字母表 32 个字符整除 256，取低 5 位不会产生取模偏差。
  const alphabet = '0123456789abcdefghjkmnpqrstvwxyz'
  const bytes = crypto.getRandomValues(new Uint8Array(26))
  return [...bytes].map((value) => alphabet[value & 31]).join('')
}

export function createDemoState(): DemoState {
  const now = Date.now()
  const folders: Folder[] = []
  const notes = welcomeNoteTemplates('zh-CN').map(({ content }, index) =>
    note(seedId(20 + index), content, null, now - index, { isPinned: true, isStarred: true }),
  )
  const tagIds = new Map<string, string>()
  for (const item of notes) {
    for (const name of item.tags) if (!tagIds.has(name)) tagIds.set(name, newDemoId())
  }
  const tagColors = new Map<string, string | null>([['getting-started', '#6366f1']])
  const preferredLocaleTag = notes[0]?.tags.find((name) => name !== 'Inkstone')
  if (preferredLocaleTag) tagColors.set(preferredLocaleTag, '#b5482e')
  const welcomeShare: ShareInfo = {
    slug: 'welcome',
    noteId: notes[0]!.id,
    url: '/s/welcome',
    hasPassword: false,
    expiresAt: null,
    views: 12,
    createdAt: now - 86_400_000 * 4,
    includeSummary: true,
  }

  return {
    authenticated: false,
    password: 'password',
    registrationOpen: false,
    cursor: Date.now(),
    user: {
      id: seedId(1),
      login: 'admin',
      username: 'admin',
      name: 'Demo Admin',
      avatarUrl: 'dicebear:0123456789abcdef0123456789abcdef',
      role: 'owner',
      createdAt: now - 86_400_000 * 30,
    },
    settings: mergeSettings({ sync: { realtime: false, pollIntervalMs: 300_000 } }),
    notes: new Map(notes.map((item) => [item.id, item])),
    folders: new Map(folders.map((item) => [item.id, item])),
    tagIds,
    tagColors,
    versions: new Map(),
    attachments: new Map(),
    shares: new Map([[welcomeShare.noteId, { info: welcomeShare, password: null }]]),
    backupTargets: new Map(),
    backupRuns: [],
    summaries: new Map([[notes[0]!.id, {
      text: notes[0]!.excerpt || notes[0]!.content.replace(/\s+/g, ' ').slice(0, 120),
      origin: 'ai',
      language: 'zh-CN',
      updatedAt: now - 3_600_000,
    }]]),
    summaryDrafts: new Map(),
    summaryVersions: new Map(),
    summarySettings: new Map(),
    aiSummaryInstance: { enabled: true, allowAutoGenerate: false },
  }
}

export function summarize(note: Note): NoteSummary {
  const { content: _content, ...summary } = note
  return summary
}

export function refreshNote(note: Note, content: string, title?: string): Note {
  const counted = countText(content)
  return {
    ...note,
    content,
    title: title === undefined ? note.title : truncateText(title.trim(), LIMITS.titleMaxLength),
    excerpt: deriveExcerpt(content),
    tags: sortTagNames(extractTags(content)),
    wordCount: counted.words,
    charCount: counted.chars,
  }
}

export function listFolders(state: DemoState): Folder[] {
  return [...state.folders.values()]
    .map((item) => ({
      ...item,
      noteCount: [...state.notes.values()].filter(
        (note) => note.folderId === item.id && note.deletedAt === null,
      ).length,
      // 跟随时客户端靠生效值显示父级设置，demo 侧也要算出来。
      noteSettingsEffective: effectiveFolderSettings(state, item.id),
    }))
    .sort((left, right) => left.position - right.position || left.createdAt - right.createdAt || left.id.localeCompare(right.id))
}

export function effectiveFolderSettings(state: DemoState, folderId: string): FolderNoteSettings | null {
  let cursor: string | null = folderId
  for (let depth = 0; cursor && depth <= 12; depth += 1) {
    const folder = state.folders.get(cursor)
    if (!folder) return null
    if (folder.noteSettings) return folder.noteSettings
    cursor = folder.parentId
  }
  return null
}

export function listTags(state: DemoState): Tag[] {
  const counts = new Map<string, number>()
  for (const item of state.notes.values()) {
    if (item.deletedAt !== null) continue
    for (const name of item.tags) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const names = new Set([...state.tagIds.keys(), ...counts.keys()])
  return sortTagNames(names).map((name) => {
    let id = state.tagIds.get(name)
    if (!id) {
      id = newDemoId()
      state.tagIds.set(name, id)
    }
    return {
      id,
      name,
      color: state.tagColors.get(name) ?? null,
      count: counts.get(name) ?? 0,
      createdAt: Date.now() - 86_400_000,
    }
  })
}

/** 图谱与反链的数据源；双链标题对不上时 targetId 为 null（客户端据此画待创建虚线圈）。 */
export function listLinks(state: DemoState): SyncLink[] {
  const notes = [...state.notes.values()].filter((item) => item.deletedAt === null)
  const index = buildTitleIndex(Object.fromEntries(notes.map((item) => [item.id, summarize(item)])))
  return notes.flatMap((item) => linksForContent(item.id, item.content, index))
}

function note(
  id: string,
  content: string,
  folderId: string | null,
  createdAt: number,
  flags: Partial<Pick<Note, 'isPinned' | 'isStarred' | 'isArchived' | 'deletedAt'>> = {},
): Note {
  const counted = countText(content)
  return {
    id,
    title: deriveTitle(content),
    excerpt: deriveExcerpt(content),
    content,
    folderId,
    tags: sortTagNames(extractTags(content)),
    isPinned: flags.isPinned ?? false,
    isStarred: flags.isStarred ?? false,
    isArchived: flags.isArchived ?? false,
    wordCount: counted.words,
    charCount: counted.chars,
    rev: 1,
    position: createdAt,
    createdAt,
    updatedAt: createdAt,
    deletedAt: flags.deletedAt ?? null,
  }
}
