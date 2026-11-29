import { describe, expect, it } from 'vitest'
import {
  countSummaryCharacters,
  extractAttachmentIds,
  extractTags,
  extractTagsResult,
  extractWikiLinks,
  extractWikiLinksResult,
  noteTextForAi,
  setFrontMatterTitle,
} from './markdown-utils'

describe('extractTags', () => {
  it('handles an unterminated inline-code marker with a mismatched trailing marker', () => {
    expect(extractTags('` #visible ``')).toEqual(['visible'])
  })

  it('does not treat tags in complete inline code or fenced blocks as tags', () => {
    expect(extractTags('`#inline`\n```\n#fenced\n```\n#visible')).toEqual(['visible'])
  })
})

describe('extractTagsResult', () => {
  it('reports truncated=false and keeps every tag below the limit', () => {
    const source = Array.from({ length: 10 }, (_, i) => `#tag${i}`).join(' ')
    const result = extractTagsResult(source)
    expect(result.truncated).toBe(false)
    expect(result.tags).toHaveLength(10)
  })

  it('reports truncated=true and still returns exactly the first 64 tags', () => {
    const source = Array.from({ length: 70 }, (_, i) => `#tag${i}`).join(' ')
    const result = extractTagsResult(source)
    expect(result.truncated).toBe(true)
    expect(result.tags).toHaveLength(64)
  })

  it('exactly 64 tags is not truncated', () => {
    const source = Array.from({ length: 64 }, (_, i) => `#tag${i}`).join(' ')
    const result = extractTagsResult(source)
    expect(result.truncated).toBe(false)
    expect(result.tags).toHaveLength(64)
  })

  it('same content yields identical tags through both entry points', () => {
    const source = '#a #b #c'
    expect(extractTagsResult(source).tags).toEqual(extractTags(source))
  })
})

describe('extractWikiLinksResult', () => {
  it('reports truncated=false below the limit', () => {
    const result = extractWikiLinksResult('[[a]] [[b]]')
    expect(result.truncated).toBe(false)
    expect(result.links.map((link) => link.target)).toEqual(['a', 'b'])
  })

  it('reports truncated=true and caps at 200 links', () => {
    const source = Array.from({ length: 210 }, (_, i) => `[[note${i}]]`).join(' ')
    const result = extractWikiLinksResult(source)
    expect(result.truncated).toBe(true)
    expect(result.links).toHaveLength(200)
  })

  it('same content yields identical links through both entry points', () => {
    const source = '[[a|alias]] [[b]]'
    expect(extractWikiLinksResult(source).links).toEqual(extractWikiLinks(source))
  })
})

describe('extractAttachmentIds', () => {
  const idA = '01m1r8923zajxnw9y0dhs6sy8j'
  const idB = '01m1r9qq6zb99ef3cqkjrzrn89'

  it('collects plain and angle-bracket references outside code regions', () => {
    expect(extractAttachmentIds(
      `![a](/api/files/${idA})\n\n![b](</api/files/${idB} "t">)`,
    )).toEqual([idA, idB])
  })

  it('ignores references inside ordinary fenced code', () => {
    expect(extractAttachmentIds(
      '```\n![a](/api/files/' + idA + ')\n```\n![b](/api/files/' + idB + ')',
    )).toEqual([idB])
  })

  it('collects references inside md-example fences, which render as live markdown', () => {
    expect(extractAttachmentIds(
      `~~~~md-example title="Image"\n![a](</api/files/${idA} "a">)\n~~~~`,
    )).toEqual([idA])
  })

  it('keeps stripping nested ordinary code inside an md-example fence', () => {
    expect(extractAttachmentIds(
      `~~~~md-example\n\`\`\`\n![a](/api/files/${idA})\n\`\`\`\n![b](/api/files/${idB})\n~~~~`,
    )).toEqual([idB])
  })

  it('accepts the markdown-example alias', () => {
    expect(extractAttachmentIds(
      `~~~markdown-example\n![a](/api/files/${idA})\n~~~`,
    )).toEqual([idA])
  })

  it('does not close an md-example fence on a marker followed by text', () => {
    expect(extractAttachmentIds(
      `~~~~md-example\n![a](/api/files/${idA})\n~~~~ trailing\n![b](/api/files/${idB})`,
    )).toEqual([idA])
  })

  it('collects absolute attachment URLs', () => {
    expect(extractAttachmentIds(`![a](https://inkstone.example.com/api/files/${idA})`)).toEqual([idA])
  })

  it('does not close ordinary fences on markers followed by text', () => {
    expect(extractAttachmentIds(
      `\`\`\`text\nexample\n\`\`\`not-a-close\nmore code\n\`\`\`\n![b](/api/files/${idB})`,
    )).toEqual([idB])
  })

  it('ignores md-example markers inside ordinary code fences', () => {
    expect(extractAttachmentIds(`~~~~text\n\`\`\`md-example\n![a](/api/files/${idA})\n\`\`\`\n~~~~`)).toEqual([])
  })
})

describe('countSummaryCharacters', () => {
  it('ignores markup, whitespace and front matter but keeps visible text', () => {
    const note = ['---', 'title: ignored', '---', '# Heading', '', '- **bold** item', '> quote'].join('\n')
    // Heading + bold item + quote, whitespace and markers dropped.
    expect(countSummaryCharacters(note)).toBe('Headingbolditemquote'.length)
  })

  it('counts code block content but not the fence lines', () => {
    expect(countSummaryCharacters('```ts\nconst a = 1\n```')).toBe('consta=1'.length)
  })

  it('counts a link once by its visible text', () => {
    expect(countSummaryCharacters('[label](https://example.com/a/very/long/target)')).toBe('label'.length)
  })

  it('reaches the 100 character threshold exactly', () => {
    expect(countSummaryCharacters('字'.repeat(99))).toBe(99)
    expect(countSummaryCharacters('字'.repeat(100))).toBe(100)
  })
})

describe('setFrontMatterTitle', () => {
  it('只替换 title 值，其余属性原样保留', () => {
    const source = '---\ntitle: 旧标题\ntags: [环境]\n---\n\n正文'
    expect(setFrontMatterTitle(source, '新标题')).toBe('---\ntitle: 新标题\ntags: [环境]\n---\n\n正文')
  })

  it('值含冒号时加双引号', () => {
    const source = '---\ntitle: 旧\n---\n'
    expect(setFrontMatterTitle(source, 'MSYS2: 环境配置')).toBe('---\ntitle: "MSYS2: 环境配置"\n---\n')
  })

  it('没有 frontmatter、没有 title 字段或标题未变时原样返回', () => {
    expect(setFrontMatterTitle('正文', '新标题')).toBe('正文')
    expect(setFrontMatterTitle('---\ntags: [a]\n---\n正文', '新标题')).toBe('---\ntags: [a]\n---\n正文')
    expect(setFrontMatterTitle('---\ntitle: 同名\n---\n', '同名')).toBe('---\ntitle: 同名\n---\n')
  })

  it('块标量值不改写', () => {
    const source = '---\ntitle: >\n  多行\n  标题\n---\n'
    expect(setFrontMatterTitle(source, '新标题')).toBe(source)
  })

  it('保留 CRLF 行尾', () => {
    const source = '---\r\ntitle: 旧\r\n---\r\n'
    expect(setFrontMatterTitle(source, '新')).toBe('---\r\ntitle: 新\r\n---\r\n')
  })
})

describe('noteTextForAi', () => {
  it('剥掉属性块，只留正文', () => {
    expect(noteTextForAi('---\ntitle: 属性标题\ncssclass: wide\n---\n\n正文段落')).toBe('正文段落')
  })

  it('把 tags 与 aliases 提成一行放在正文前', () => {
    const source = '---\ntags: [环境, 演示]\naliases: 别名甲, 别名乙\n---\n\n正文'
    expect(noteTextForAi(source)).toBe('Tags: 环境, 演示\nAliases: 别名甲, 别名乙\n\n正文')
  })

  it('tags 写成逗号字符串也能识别，并去重', () => {
    expect(noteTextForAi('---\ntags: 环境, 环境 , 归档\n---\n正文')).toBe('Tags: 环境, 归档\n\n正文')
  })

  it('没有 frontmatter 时原样返回', () => {
    expect(noteTextForAi('纯正文\n第二行')).toBe('纯正文\n第二行')
  })

  it('只有属性没有正文时只留标签行', () => {
    expect(noteTextForAi('---\ntags: [环境]\n---\n')).toBe('Tags: 环境')
  })

  it('剥完为空时退回原文，不送空字符串', () => {
    const source = '---\ntitle: 只有属性\n---\n'
    expect(noteTextForAi(source)).toBe(source)
  })

  it('属性块非法时也不把 YAML 原文漏给 AI', () => {
    expect(noteTextForAi('---\ntags: [未闭合\n---\n\n正文')).toBe('正文')
  })
})
