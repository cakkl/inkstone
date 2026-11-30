import { describe, expect, it } from 'vitest'
import { computeEffectiveFolderSettings } from '../src/shared/folder-settings'
import type { FolderNoteSettings } from '../src/shared/types'

const settings = (patch: Partial<FolderNoteSettings> = {}): FolderNoteSettings => ({
  summaryEnabled: null,
  aiMode: null,
  autoGenerate: null,
  aiEnabled: null,
  aiSearchEnabled: null,
  ...patch,
})

describe('computeEffectiveFolderSettings', () => {
  it('没有设置行的层级沿父级穿透', () => {
    const folders = [
      { id: 'a', parentId: null },
      { id: 'b', parentId: 'a' },
      { id: 'c', parentId: 'b' },
    ]
    const own = new Map([['a', settings({ aiEnabled: false })]])
    const effective = computeEffectiveFolderSettings(folders, own)
    expect(effective.get('c')?.aiEnabled).toBe(false)
  })

  it('子级有自己的设置时不再向上找', () => {
    const folders = [
      { id: 'a', parentId: null },
      { id: 'b', parentId: 'a' },
    ]
    const own = new Map([
      ['a', settings({ aiEnabled: false })],
      ['b', settings({ aiEnabled: true })],
    ])
    const effective = computeEffectiveFolderSettings(folders, own)
    expect(effective.get('b')?.aiEnabled).toBe(true)
  })

  it('全空但存在设置行时仍然阻断继承', () => {
    const folders = [
      { id: 'a', parentId: null },
      { id: 'b', parentId: 'a' },
    ]
    const own = new Map([
      ['a', settings({ aiEnabled: false })],
      ['b', settings()],
    ])
    const effective = computeEffectiveFolderSettings(folders, own)
    expect(effective.get('b')?.aiEnabled).toBeNull()
  })

  it('顶层没有设置时不产生生效值', () => {
    const effective = computeEffectiveFolderSettings([{ id: 'a', parentId: null }], new Map())
    expect(effective.has('a')).toBe(false)
  })

  it('脏数据成环也不会死循环', () => {
    const folders = [
      { id: 'a', parentId: 'b' },
      { id: 'b', parentId: 'a' },
    ]
    expect(() => computeEffectiveFolderSettings(folders, new Map())).not.toThrow()
  })
})
