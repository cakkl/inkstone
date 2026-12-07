import type { NoteSummary, SyncLink } from '@shared/types'

/**
 * 本地快照的结构版本：只有缓存键或索引结构变化才需升号（会让所有客户端重拉全量）。
 * 新增随笔记同步的字段不必升号，`shellCacheIssues()` 会按数据形状发现。
 */
export const SHELL_VERSION = 3

/** 上一次全量快照的链接规模，用来发现「增量同步没把 links 补齐」。 */
export interface LinksFingerprint {
  sources: number
  total: number
}

export interface ShellCacheSnapshot {
  notes: NoteSummary[]
  links: Record<string, SyncLink[]>
  version: number
  fullSyncedAt: number
  linksFingerprint: LinksFingerprint | null
}

export type ShellCacheIssue = 'version' | 'note-fields' | 'links-empty' | 'links-shrunk' | 'stale'

/** `SYNCED_NOTE_FIELDS` 中任一字段在整批笔记里都缺席，即说明缓存由旧版本写入。 */
export const SYNCED_NOTE_FIELDS = ['summary', 'summarySettings'] as const

const FULL_SYNC_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const LINKS_EMPTY_GRACE_MS = 24 * 60 * 60 * 1000
/** 链接数跌破上次全量的这个比例就认为丢了数据；误判最多多付一次全量。 */
const LINKS_SHRINK_RATIO = 0.5

export function linksFingerprint(links: Record<string, SyncLink[]>): LinksFingerprint {
  let sources = 0
  let total = 0
  for (const group of Object.values(links)) {
    if (!group.length) continue
    sources += 1
    total += group.length
  }
  return { sources, total }
}

/** 只诊断不改数据：返回非空即应拉一次全量。结构不合法的缓存由 `loadShell` 判为 null。 */
export function shellCacheIssues(cache: ShellCacheSnapshot, now: number): ShellCacheIssue[] {
  const issues: ShellCacheIssue[] = []
  if (cache.version < SHELL_VERSION) issues.push('version')
  // 必须「整批都缺」才算旧版本：只缺一部分是尚未同步的本地新建笔记。
  if (cache.notes.length > 0 &&
    SYNCED_NOTE_FIELDS.some((field) => cache.notes.every((note) => !(field in note)))) {
    issues.push('note-fields')
  }
  const age = now - cache.fullSyncedAt
  const current = linksFingerprint(cache.links)
  if (cache.notes.length > 0 && current.total === 0 && age > LINKS_EMPTY_GRACE_MS) issues.push('links-empty')
  const fingerprint = cache.linksFingerprint
  if (fingerprint && fingerprint.total > 0 && current.total < fingerprint.total * LINKS_SHRINK_RATIO) {
    issues.push('links-shrunk')
  }
  if (age > FULL_SYNC_MAX_AGE_MS) issues.push('stale')
  return issues
}
