import { describe, expect, it } from 'vitest'
import { welcomeNoteContent, welcomeNoteTemplates } from './welcome-notes'

describe('welcomeNoteContent', () => {
  it('两种语言都有正文，且互不相同', () => {
    const zh = welcomeNoteContent('zh-CN')
    const en = welcomeNoteContent('en-US')
    expect(zh.length).toBeGreaterThan(100)
    expect(en.length).toBeGreaterThan(100)
    expect(zh).not.toBe(en)
  })

  it('模板按首选项在前、另一种语言补后', () => {
    const templates = welcomeNoteTemplates('en-US')
    expect(templates.map((entry) => entry.locale)).toEqual(['en-US', 'zh-CN'])
    expect(templates[0]!.content).toBe(welcomeNoteContent('en-US'))
  })
})
