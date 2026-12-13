import { describe, expect, it } from 'vitest'
import {
  MARKDOWN_BACKUP_FORMAT,
  MARKDOWN_BACKUP_VERSION,
  parseMarkdownBackupManifest,
} from '../src/shared/backup-format'
import { LIMITS } from '../src/shared/constants'

/**
 * 标签的颜色、手动标记在 Markdown 备份里单独记一份。标签与笔记的关联由
 * 正文 `#tag` 派生、恢复时自动重建，所以清单只需要「名字 → 颜色 / 是否手动」。
 */

const noteId = 'a'.repeat(26)
const hash = 'b'.repeat(64)

const base = {
  format: MARKDOWN_BACKUP_FORMAT,
  version: MARKDOWN_BACKUP_VERSION,
  appVersion: '1.0.0',
  createdAt: '2026-12-13T00:00:00.000Z',
  snapshot: '20261213-000000-000',
  notes: [
    {
      id: noteId,
      path: `notes/测试--${noteId.slice(-8)}.md`,
      title: '测试',
      folder: [],
      attachmentHashes: [],
      state: 'notes' as const,
      archived: false,
      bytes: 10,
      sha256: hash,
      createdAt: 1,
      updatedAt: 2,
      deletedAt: null,
    },
  ],
  attachments: [],
}

const tag = { name: 'getting-started', color: '#3b82f6', isManual: true }

describe('backup manifest tags', () => {
  it('accepts a manifest without tags (old backups)', () => {
    const parsed = parseMarkdownBackupManifest({ ...base })
    expect(parsed).not.toBeNull()
    expect(parsed?.tags).toBeUndefined()
  })

  it('keeps valid tags', () => {
    const parsed = parseMarkdownBackupManifest({ ...base, tags: [tag] })
    expect(parsed?.tags).toEqual([tag])
  })

  it('allows a null color for tags that never had one', () => {
    const parsed = parseMarkdownBackupManifest({
      ...base,
      tags: [{ name: '入门', color: null, isManual: false }],
    })
    expect(parsed?.tags?.[0]).toEqual({ name: '入门', color: null, isManual: false })
  })

  it('rejects an invalid color', () => {
    for (const color of ['blue', '#fff', '#GGGGGG', '3b82f6']) {
      expect(parseMarkdownBackupManifest({ ...base, tags: [{ ...tag, color }] })).toBeNull()
    }
  })

  it('rejects tag names that cannot come from note content', () => {
    for (const name of ['', '#tag', 'has space', ' padded', 'tab\there']) {
      expect(parseMarkdownBackupManifest({ ...base, tags: [{ ...tag, name }] })).toBeNull()
    }
  })

  it('rejects duplicate names ignoring case', () => {
    const parsed = parseMarkdownBackupManifest({
      ...base,
      tags: [tag, { ...tag, name: 'Getting-Started' }],
    })
    expect(parsed).toBeNull()
  })

  it('rejects a missing isManual flag', () => {
    const parsed = parseMarkdownBackupManifest({
      ...base,
      tags: [{ name: 'tag', color: null }],
    })
    expect(parsed).toBeNull()
  })

  it('caps the number of tags in one manifest', () => {
    const many = Array.from({ length: LIMITS.backupTagsMax + 1 }, (_, index) => ({
      name: `tag-${index}`,
      color: null,
      isManual: false,
    }))
    expect(parseMarkdownBackupManifest({ ...base, tags: many })).toBeNull()
  })
})
