import { describe, expect, it } from 'vitest'
import type { NoteSummary, SyncLink } from '@shared/types'
import { linksFingerprint, shellCacheIssues, SHELL_VERSION, SYNCED_NOTE_FIELDS, type ShellCacheSnapshot } from './shell-cache'

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_700_000_000_000

function note(id: string, extra: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id, title: id, excerpt: '', folderId: null, tags: [], isPinned: false, isStarred: false,
    isArchived: false, wordCount: 0, charCount: 0, rev: 1, position: 0,
    createdAt: 1, updatedAt: 1, deletedAt: null, ...extra,
  }
}
function syncedNote(id: string, extra: Partial<NoteSummary> = {}): NoteSummary {
  return note(id, {
    summary: null,
    summarySettings: { summaryEnabled: null, aiMode: 'inherit', autoGenerate: null },
    ...extra,
  })
}
function link(sourceId: string, targetId: string | null = null): SyncLink {
  return { sourceId, targetKey: `t-${sourceId}`, targetTitle: 'T', targetId }
}
function cache(overrides: Partial<ShellCacheSnapshot> = {}): ShellCacheSnapshot {
  return {
    notes: [syncedNote('a')],
    links: {},
    version: SHELL_VERSION,
    fullSyncedAt: NOW - 60_000,
    linksFingerprint: null,
    ...overrides,
  }
}

describe('shellCacheIssues', () => {
  it('accepts a fresh, complete cache', () => {
    expect(shellCacheIssues(cache(), NOW)).toEqual([])
  })

  it('flags a cache written by an older structure version', () => {
    expect(shellCacheIssues(cache({ version: SHELL_VERSION - 1 }), NOW)).toEqual(['version'])
  })

  it('flags notes written before a synced field existed', () => {
    for (const field of SYNCED_NOTE_FIELDS) {
      const bare: Record<string, unknown> = { ...note('a') }
      delete bare[field]
      expect(shellCacheIssues(cache({ notes: [bare as unknown as NoteSummary] }), NOW)).toEqual(['note-fields'])
    }
  })

  it('keeps the cache when only some notes lack the field (unsynced local notes)', () => {
    expect(shellCacheIssues(cache({ notes: [syncedNote('a'), note('local')] }), NOW)).toEqual([])
  })

  it('flags an empty link index only after the grace window', () => {
    expect(shellCacheIssues(cache({ fullSyncedAt: NOW - 2 * DAY }), NOW)).toEqual(['links-empty'])
    expect(shellCacheIssues(cache({ fullSyncedAt: NOW - DAY / 2 }), NOW)).toEqual([])
  })

  it('flags links that shrank against the last full sync', () => {
    const links = { a: [link('a')], b: [link('b')], c: [link('c')], d: [link('d')] }
    const fingerprint = linksFingerprint(links)
    expect(shellCacheIssues(cache({ links, linksFingerprint: fingerprint }), NOW)).toEqual([])
    expect(shellCacheIssues(cache({ links: { a: [link('a')] }, linksFingerprint: fingerprint }), NOW))
      .toEqual(['links-shrunk'])
  })

  it('does not flag accounts that never had wiki links', () => {
    const empty = linksFingerprint({})
    expect(shellCacheIssues(cache({ linksFingerprint: empty }), NOW)).toEqual([])
  })

  it('flags a snapshot older than a week', () => {
    expect(shellCacheIssues(cache({ fullSyncedAt: NOW - 8 * DAY, links: { a: [link('a')] } }), NOW))
      .toEqual(['stale'])
  })

  it('reports every reason at once and ignores an empty account', () => {
    expect(shellCacheIssues(cache({
      notes: [note('a')],
      version: 1,
      fullSyncedAt: 0,
    }), NOW)).toEqual(['version', 'note-fields', 'links-empty', 'stale'])
    expect(shellCacheIssues(cache({ notes: [], version: 1, fullSyncedAt: 0 }), NOW))
      .toEqual(['version', 'stale'])
  })
})

describe('linksFingerprint', () => {
  it('counts notes with outgoing links and the links themselves', () => {
    expect(linksFingerprint({ a: [link('a'), link('a')], b: [], c: [link('c')] }))
      .toEqual({ sources: 2, total: 3 })
  })
})
