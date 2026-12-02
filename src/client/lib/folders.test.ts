import { beforeEach, describe, expect, it } from 'vitest'
import type { NoteSummary } from '@shared/types'
import { initI18n, t } from './i18n'
import { countFolderDirectNotes, folderDeleteDescription } from './folders'

const note = (id: string, folderId: string | null, deletedAt: number | null = null): NoteSummary => ({
  id, title: id, excerpt: '', folderId, tags: [], isPinned: false, isStarred: false,
  isArchived: false, wordCount: 0, charCount: 0, rev: 1, position: 0,
  createdAt: 1, updatedAt: 1, deletedAt,
})

describe('countFolderDirectNotes', () => {
  it('把回收站里的笔记单独计数，不算进活跃笔记', () => {
    const counts = countFolderDirectNotes({
      a: note('a', 'target'),
      b: note('b', 'target'),
      c: note('c', 'target', 42),
    }, 'target')
    expect(counts).toEqual({ active: 2, trashed: 1 })
  })

  it('只统计直属笔记，不含子文件夹或别处的笔记', () => {
    const counts = countFolderDirectNotes({
      a: note('a', 'target'),
      b: note('b', 'child'),
      c: note('c', null),
    }, 'target')
    expect(counts).toEqual({ active: 1, trashed: 0 })
  })

  it('空文件夹返回全零', () => {
    expect(countFolderDirectNotes({}, 'target')).toEqual({ active: 0, trashed: 0 })
  })
})

describe('folderDeleteDescription', () => {
  beforeEach(async () => {
    localStorage.clear()
    await initI18n()
  })

  it('空文件夹直接说空', () => {
    expect(folderDeleteDescription(0, 0, 0)).toBe(t('sidebar.this_folder_is_empty'))
  })

  it('只有回收站笔记时说明它们会被提上一层、不会被删', () => {
    expect(folderDeleteDescription(0, 2, 0))
      .toBe(t('folders.delete_only_trashed_notes_move_up', { value0: 2 }))
  })

  it('活跃笔记与回收站笔记并存时各报各的', () => {
    expect(folderDeleteDescription(3, 1, 2))
      .toBe(t('folders.delete_contents_move_up_with_trashed', { value0: 3, value1: 2, value2: 1 }))
  })

  it('没有回收站笔记时沿用原文案', () => {
    expect(folderDeleteDescription(3, 0, 2))
      .toBe(t('folders.delete_contents_move_up', { value0: 3, value1: 2 }))
  })
})
