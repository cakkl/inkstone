/** Provides pure Markdown analysis shared by the browser and Worker runtimes. */
import { parseDocument } from 'yaml'
import { truncateText } from './text-utils'


export function stripCodeRegions(text: string): string {
  const lines = text.split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const m = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (m) {
      const marker = m[1]!
      const ch = marker[0]!
      if (!inFence && !(ch === '`' && m[2]!.includes('`'))) {
        inFence = true
        fenceChar = ch
        fenceLen = marker.length
        lines[i] = ''
        continue
      }
      if (ch === fenceChar && marker.length >= fenceLen && !m[2]!.trim()) {
        inFence = false
        lines[i] = ''
        continue
      }
    }
    if (inFence) {
      lines[i] = ''
      continue
    }
    lines[i] = line.replace(/`+[^`\n]*`+/g, (s) => ' '.repeat(s.length))
  }
  return stripObsidianCommentRegions(lines.join('\n'))
}

function stripObsidianCommentRegions(text: string): string {
  const chars = text.split('')
  let start = -1
  for (let index = 0; index < text.length - 1; index++) {
    if (!text.startsWith('%%', index) || isEscaped(text, index)) continue
    if (start < 0) start = index
    else {
      for (let cursor = start; cursor <= index + 1; cursor++) {
        if (chars[cursor] !== '\n' && chars[cursor] !== '\r') chars[cursor] = ' '
      }
      start = -1
    }
    index++
  }
  if (start >= 0) {
    for (let cursor = start; cursor < chars.length; cursor++) {
      if (chars[cursor] !== '\n' && chars[cursor] !== '\r') chars[cursor] = ' '
    }
  }
  return chars.join('')
}

export interface FrontMatterResult {
  body: string
  data: Record<string, unknown>
  raw: string

  lineOffset: number
  errors: string[]
}

const FRONT_MATTER_LIMIT = 64 * 1024
const UTF8_ENCODER = new TextEncoder()


export function parseFrontMatter(text: string): FrontMatterResult {
  const source = text.startsWith('\uFEFF') ? text.slice(1) : text
  if (!/^---[ \t]*(?:\r?\n|$)/.test(source)) {
    return { body: source, data: {}, raw: '', lineOffset: 0, errors: [] }
  }

  const lines = source.split(/\r?\n/)
  const separators = source.match(/\r?\n/g) ?? []
  let closing = -1
  let bytes = UTF8_ENCODER.encode(lines[0]!).byteLength
  for (let index = 1; index < lines.length; index++) {
    bytes += UTF8_ENCODER.encode(separators[index - 1] ?? '').byteLength
    bytes += UTF8_ENCODER.encode(lines[index]!).byteLength
    if (bytes > FRONT_MATTER_LIMIT) {
      return {
        body: source,
        data: {},
        raw: '',
        lineOffset: 0,
        errors: ['Front Matter exceeds the 64 KiB safety limit'],
      }
    }
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[index]!)) {
      closing = index
      break
    }
  }
  if (closing < 0) return { body: source, data: {}, raw: '', lineOffset: 0, errors: [] }

  const raw = lines.slice(1, closing).join('\n')
  try {
    const document = parseDocument(raw, {
      prettyErrors: false,
      uniqueKeys: true,
    })
    const errors = document.errors.map((error) => error.message)
    if (errors.length) {
      return {
        body: lines.slice(closing + 1).join('\n'),
        data: {},
        raw,
        lineOffset: closing + 1,
        errors,
      }
    }
    const value = document.toJS({ maxAliasCount: 20 }) as unknown
    const data = isPlainRecord(value) ? value : {}
    if (value != null && !isPlainRecord(value)) {
      errors.push('Front Matter root must be a YAML mapping')
    }
    return {
      body: lines.slice(closing + 1).join('\n'),
      data,
      raw,
      lineOffset: closing + 1,
      errors,
    }
  } catch (error) {
    return {
      body: lines.slice(closing + 1).join('\n'),
      data: {},
      raw,
      lineOffset: closing + 1,
      errors: [error instanceof Error ? error.message : String(error)],
    }
  }
}


export function splitFrontMatter(text: string): { body: string; meta: Record<string, string> } {
  const parsed = parseFrontMatter(text)
  const meta: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value == null) continue
    if (typeof value === 'string') meta[key] = value
    else if (typeof value === 'number' || typeof value === 'boolean') meta[key] = String(value)
    else meta[key] = JSON.stringify(value)
  }
  return { body: parsed.body, meta }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const TAG_RE = /(^|[\s(\uff08[\u3010>\u300c\u300e\uff0c,\u3001;\uff1b])#([\p{L}\p{N}_\-/·]{1,60})(?![\p{L}\p{N}_\-/·])/gu
const TAG_COLLATOR = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

interface BodyTagOccurrence {
  name: string
  hashStart: number
  nameStart: number
  nameEnd: number
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes++
  return slashes % 2 === 1
}

function tagSearchText(text: string): string {
  const protectedChars = new Uint8Array(text.length)
  const protect = (start: number, end: number) => {
    const boundedStart = Math.max(0, start)
    const boundedEnd = Math.min(text.length, end)
    for (let i = boundedStart; i < boundedEnd; i++) protectedChars[i] = 1
  }

  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let lineStart = 0
  while (lineStart < text.length) {
    const newline = text.indexOf('\n', lineStart)
    const lineEnd = newline < 0 ? text.length : newline + 1
    const line = text.slice(lineStart, newline < 0 ? text.length : newline).replace(/\r$/, '')
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      const marker = fence[1]!
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]!
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false
      }
      protect(lineStart, lineEnd)
    } else if (inFence) {
      protect(lineStart, lineEnd)
    }
    lineStart = lineEnd
  }

  for (let i = 0; i < text.length;) {
    if (protectedChars[i] || text[i] !== '`' || isEscaped(text, i)) {
      i++
      continue
    }
    let markerEnd = i + 1
    while (text[markerEnd] === '`') markerEnd++
    const markerLength = markerEnd - i
    let closing = markerEnd
    let matched = false
    while (closing < text.length) {
      closing = text.indexOf('`', closing)
      if (closing < 0) break
      let closingEnd = closing + 1
      while (text[closingEnd] === '`') closingEnd++
      if (closingEnd - closing === markerLength) {
        protect(i, closingEnd)
        i = closingEnd
        matched = true
        break
      }
      closing = closingEnd
    }
    if (!matched) i = markerEnd
  }

  const protectPattern = (pattern: RegExp) => {
    for (const match of text.matchAll(pattern)) {
      const start = match.index
      if (start === undefined) continue
      let overlaps = false
      for (let i = start; i < start + match[0].length; i++) {
        if (protectedChars[i]) {
          overlaps = true
          break
        }
      }
      if (!overlaps) protect(start, start + match[0].length)
    }
  }

  protectPattern(/<!--(?:[\s\S]*?-->|[\s\S]*$)/g)
  protectPattern(/\$\$(?:[\s\S]*?\$\$|[\s\S]*$)/g)
  protectPattern(/\$(?!\s)(?:[^$\\]|\\.)+?(?<!\s)\$/g)

  let commentStart = -1
  for (let index = 0; index < text.length - 1; index++) {
    if (protectedChars[index] || !text.startsWith('%%', index) || isEscaped(text, index)) continue
    if (commentStart < 0) commentStart = index
    else {
      protect(commentStart, index + 2)
      commentStart = -1
    }
    index++
  }
  if (commentStart >= 0) protect(commentStart, text.length)

  lineStart = 0
  while (lineStart < text.length) {
    const newline = text.indexOf('\n', lineStart)
    const lineEnd = newline < 0 ? text.length : newline + 1
    const line = text.slice(lineStart, newline < 0 ? text.length : newline)
    if (/^[ \t]{0,3}\[(?!\^)[^\]\n]+\]:/.test(line)) protect(lineStart, lineEnd)
    lineStart = lineEnd
  }

  const bracketStack: Array<{ start: number; image: boolean }> = []
  for (let i = 0; i < text.length; i++) {
    if (protectedChars[i] || isEscaped(text, i)) continue

    if (text.startsWith('[[', i)) {
      const closing = text.indexOf(']]', i + 2)
      if (closing >= 0) {
        const pipe = text.indexOf('|', i + 2)
        const targetEnd = pipe >= 0 && pipe < closing ? pipe : closing
        protect(i, pipe >= 0 && pipe < closing ? targetEnd + 1 : targetEnd)
        protect(closing, closing + 2)
        i = targetEnd - 1
        continue
      }
    }

    if (text[i] === '<' && /[A-Za-z/!?]/.test(text[i + 1] ?? '')) {
      let end = i + 1
      let quote = ''
      while (end < text.length) {
        const ch = text[end]!
        if (quote) {
          if (ch === quote && !isEscaped(text, end)) quote = ''
        } else if (ch === '"' || ch === "'") {
          quote = ch
        } else if (ch === '>') {
          end++
          break
        }
        end++
      }
      if (end <= text.length && end > i + 1 && text[end - 1] === '>') {
        protect(i, end)
        i = end - 1
        continue
      }
    }

    if (text[i] === '[') {
      bracketStack.push({ start: i, image: i > 0 && text[i - 1] === '!' && !isEscaped(text, i - 1) })
      continue
    }
    if (text[i] !== ']' || bracketStack.length === 0) continue

    const opening = bracketStack.pop()!
    const destinationStart = i + 1
    if (text[destinationStart] === '(') {
      let depth = 1
      let quote = ''
      let end = destinationStart + 1
      for (; end < text.length; end++) {
        if (protectedChars[end] || isEscaped(text, end)) continue
        const ch = text[end]!
        if (quote) {
          if (ch === quote) quote = ''
          continue
        }
        if (ch === '"' || ch === "'") {
          quote = ch
          continue
        }
        if (ch === '(') depth++
        else if (ch === ')' && --depth === 0) {
          end++
          break
        }
      }
      if (depth === 0) {
        protect(destinationStart, end)
        if (opening.image) protect(opening.start - 1, end)
        i = end - 1
      } else if (opening.image) {
        protect(opening.start - 1, i + 1)
      }
    } else if (opening.image) {
      protect(opening.start - 1, i + 1)
    }
  }

  protectPattern(/(?:https?|ftp):\/\/[^\s<>]+|mailto:[^\s<>]+|\bwww\.[^\s<>]+/giu)

  const chars = text.split('')
  for (let i = 0; i < chars.length; i++) {
    if (protectedChars[i] && chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' '
  }
  return chars.join('')
}

function bodyTagOccurrences(content: string): BodyTagOccurrence[] {
  const safe = tagSearchText(content)
  const occurrences: BodyTagOccurrence[] = []
  for (const match of safe.matchAll(TAG_RE)) {
    const raw = match[2]!
    const name = raw.replace(/[.,\uff0c\u3002;\uff1b:\uff1a!\uff01?\uff1f\u3001·/]+$/u, '')
    if (!name || /^\d+$/.test(name) || name.length > 60) continue
    const hashStart = match.index! + match[1]!.length
    const nameStart = hashStart + 1
    occurrences.push({ name, hashStart, nameStart, nameEnd: nameStart + name.length })
  }
  return occurrences
}


export function compareTagNames(a: string, b: string): number {
  return TAG_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)
}

export function sortTagNames(tags: Iterable<string>): string[] {
  return [...tags].sort(compareTagNames)
}


export interface ExtractedTags {
  tags: string[]
  /** 命中上限后丢弃了后续标签。 */
  truncated: boolean
}

const TAG_EXTRACT_LIMIT = 64

export function extractTagsResult(content: string): ExtractedTags {
  const frontMatter = parseFrontMatter(content)
  const out = new Map<string, string>()
  let overflow = false
  const add = (value: string) => {
    if (overflow) return
    const key = value.normalize('NFKC').toLocaleLowerCase()
    if (out.has(key)) return
    if (out.size >= TAG_EXTRACT_LIMIT) {
      overflow = true
      return
    }
    out.set(key, value)
  }
  for (const tag of frontMatterTags(frontMatter.data)) {
    const normalized = tag.replace(/^#/, '').trim()
    if (normalized && normalized.length <= 60 && !/^\d+$/.test(normalized)) add(normalized)
    if (overflow) break
  }
  if (!overflow) {
    for (const occurrence of bodyTagOccurrences(frontMatter.body)) {
      add(occurrence.name)
      if (overflow) break
    }
  }
  return { tags: sortTagNames(out.values()), truncated: overflow }
}

export function extractTags(content: string): string[] {
  return extractTagsResult(content).tags
}

function frontMatterTags(data: Record<string, unknown>): string[] {
  const value = data.tags ?? data.tag
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  if (typeof value !== 'string') return []
  return value
    .replace(/^\[|\]$/g, '')
    .split(/[,\s]+/)
    .filter(Boolean)
}

const WIKI_RE = /\[\[([^[\]|\n]{1,400})(?:\|([^[\]\n]{0,200}))?\]\]/g

export interface WikiLink {
  target: string
  alias: string | null
  key: string
}


export interface ExtractedWikiLinks {
  links: WikiLink[]
  /** 命中上限后丢弃了后续链接。 */
  truncated: boolean
}

const WIKI_LINK_LIMIT = 200

export function extractWikiLinksResult(content: string): ExtractedWikiLinks {
  const safe = stripCodeRegions(splitFrontMatter(content).body)
  const seen = new Set<string>()
  const out: WikiLink[] = []
  let truncated = false
  for (const m of safe.matchAll(WIKI_RE)) {
    const target = m[1]!.trim()
    if (!target) continue
    const noteTarget = wikiNoteTarget(target)
    if (!noteTarget) continue
    const key = normalizeLinkKey(noteTarget)
    if (seen.has(key)) continue
    if (out.length >= WIKI_LINK_LIMIT) {
      truncated = true
      break
    }
    seen.add(key)
    out.push({ target, alias: m[2]?.trim() || null, key })
  }
  return { links: out, truncated }
}

export function extractWikiLinks(content: string): WikiLink[] {
  return extractWikiLinksResult(content).links
}

const ATTACHMENT_REFERENCE_RE =
  /(?:^|[\s(<"'=])(?:https?:\/\/[^/\s<>"']+)?\/api\/files\/([0-9a-hjkmnp-tv-z]{26})(?=$|[\s>)\]"'?#])/g


export function extractAttachmentIds(content: string): string[] {
  const body = splitFrontMatter(content).body
  const ids = new Set<string>()
  for (const match of stripCodeRegions(body).matchAll(ATTACHMENT_REFERENCE_RE)) ids.add(match[1]!)
  // md-example fences are rendered as live markdown by the client renderer,
  // so references inside them count even though stripCodeRegions discards
  // them as ordinary code regions.
  for (const inner of markdownExampleBodies(body)) {
    for (const id of extractAttachmentIds(inner)) ids.add(id)
  }
  return [...ids]
}

function markdownExampleBodies(text: string): string[] {
  const bodies: string[] = []
  const lines = text.split('\n')
  let fenceChar = ''
  let fenceLen = 0
  let collecting: string[] | null = null
  for (const line of lines) {
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      const marker = fence[1]!
      if (!fenceChar && !(marker[0] === '`' && fence[2]!.includes('`'))) {
        fenceChar = marker[0]!
        fenceLen = marker.length
        if (/^\s*(?:md-example|markdown-example)\b/.test(fence[2] ?? '')) collecting = []
        continue
      } else if (marker[0]! === fenceChar && marker.length >= fenceLen && !(fence[2] ?? '').trim()) {
        // A closing fence may only be followed by spaces or tabs.
        if (collecting !== null) bodies.push(collecting.join('\n'))
        collecting = null
        fenceChar = ''
        fenceLen = 0
        continue
      }
    }
    if (collecting !== null) collecting.push(line)
  }
  if (collecting) bodies.push(collecting.join('\n'))
  return bodies
}

export function normalizeLinkKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ')
}


export function wikiNoteTarget(target: string): string {
  const value = target.trim()
  if (!value || value.startsWith('#') || value.startsWith('^')) return ''
  const hash = value.indexOf('#')
  return (hash >= 0 ? value.slice(0, hash) : value).trim()
}

export function replaceTagInContent(content: string, from: string, to: string | null): string {
  const frontMatter = parseFrontMatter(content)
  const hasFrontMatter = frontMatter.lineOffset > 0
  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const header = hasFrontMatter ? lines.slice(0, frontMatter.lineOffset) : []
  const body = hasFrontMatter ? lines.slice(frontMatter.lineOffset).join('\n') : normalized
  const rewrittenFrontMatter = hasFrontMatter && frontMatter.errors.length === 0
    ? replaceTagInFrontMatter(header, frontMatter.raw, from, to)
    : header
  const rewrittenBody = replaceInlineTag(body, from, to)
  return [...rewrittenFrontMatter, rewrittenBody].join('\n')
}

function replaceInlineTag(content: string, from: string, to: string | null): string {
  const matches = bodyTagOccurrences(content).filter((occurrence) => occurrence.name === from)
  let rewritten = content
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i]!
    if (to) {
      rewritten = rewritten.slice(0, match.nameStart) + to + rewritten.slice(match.nameEnd)
    } else {
      rewritten = rewritten.slice(0, match.hashStart) + rewritten.slice(match.nameEnd)
    }
  }
  return rewritten
}

function replaceTagInFrontMatter(
  header: string[],
  raw: string,
  from: string,
  to: string | null,
): string[] {
  const document = parseDocument(raw, { prettyErrors: false, uniqueKeys: true })
  if (document.errors.length) return header
  const data = document.toJS({ maxAliasCount: 20 }) as unknown
  if (!isPlainRecord(data)) return header
  const key = Object.prototype.hasOwnProperty.call(data, 'tags')
    ? 'tags'
    : Object.prototype.hasOwnProperty.call(data, 'tag') ? 'tag' : null
  if (!key) return header
  const value = data[key]
  const rewrite = (tag: string) => {
    const hash = tag.trim().startsWith('#') ? '#' : ''
    const name = tag.trim().replace(/^#/, '')
    if (name !== from) return tag
    return to ? `${hash}${to}` : null
  }
  let next: string[] | string | null = null
  if (Array.isArray(value)) {
    const values = value
      .filter((item): item is string => typeof item === 'string')
      .map(rewrite)
      .filter((item): item is string => item !== null)
    if (values.length === value.length && values.every((item, index) => item === value[index])) return header
    next = values.length ? values : null
  } else if (typeof value === 'string') {
    const separator = value.includes(',') ? ', ' : ' '
    const values = frontMatterTags({ [key]: value })
      .map(rewrite)
      .filter((item): item is string => item !== null)
    const joined = values.join(separator)
    if (joined === value) return header
    next = joined || null
  } else {
    return header
  }
  if (next === null) document.delete(key)
  else document.set(key, next)
  const closing = header.at(-1) ?? '---'
  const serialized = document.toString().replace(/\n$/, '')
  return [header[0] ?? '---', ...(serialized ? serialized.split('\n') : []), closing]
}

function replaceWikiLinkTargetLine(content: string, from: string, to: string): string {
  const fromKey = normalizeLinkKey(from)
  return content.replace(
    /\[\[([^[\]|\n]{1,400})(\|[^[\]\n]{0,200})?\]\]/g,
    (whole, target: string, alias?: string) => {
      const note = wikiNoteTarget(target)
      if (normalizeLinkKey(note) !== fromKey) return whole
      const fragment = target.slice(note.length)
      return `[[${to}${fragment}${alias ?? ''}]]`
    },
  )
}

export function replaceWikiLinkTarget(content: string, from: string, to: string): string {
  const frontMatter = parseFrontMatter(content)
  const lines = content.split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLength = 0
  for (let index = frontMatter.lineOffset; index < lines.length; index++) {
    const line = lines[index]!
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      const marker = fence[1]!
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]!
        fenceLength = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLength) {
        inFence = false
      }
      continue
    }
    if (inFence) continue
    const safe = line.replace(/`+[^`\n]*`+/g, (value) => ' '.repeat(value.length))
    if (safe === line) {
      lines[index] = replaceWikiLinkTargetLine(line, from, to)
      continue
    }
    const replacements: Array<{ start: number; end: number; value: string }> = []
    for (const match of safe.matchAll(WIKI_RE)) {
      const original = line.slice(match.index!, match.index! + match[0].length)
      const value = replaceWikiLinkTargetLine(original, from, to)
      if (value !== original) replacements.push({ start: match.index!, end: match.index! + match[0].length, value })
    }
    let next = line
    for (const replacement of replacements.reverse()) {
      next = next.slice(0, replacement.start) + replacement.value + next.slice(replacement.end)
    }
    lines[index] = next
  }
  return lines.join('\n')
}

/**
 * 只改 frontmatter 里 `title` 的值，供「改名时同步属性标题」使用。
 * 没有 frontmatter、没有 title 字段、或值是块标量（| / >）时原样返回。
 */
export function setFrontMatterTitle(content: string, title: string): string {
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : ''
  const source = bom ? content.slice(1) : content
  const parsed = parseFrontMatter(source)
  if (parsed.lineOffset === 0 || !Object.prototype.hasOwnProperty.call(parsed.data, 'title')) {
    return content
  }
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source.split(/\r?\n/)
  const closing = parsed.lineOffset - 1
  for (let index = 1; index < closing; index++) {
    const match = /^title[ \t]*:(.*)$/.exec(lines[index] ?? '')
    if (!match) continue
    const value = match[1]!.trim()
    if (!value || /^[|>][+-]?$/.test(value)) return content
    lines[index] = `title: ${yamlScalar(title)}`
    return bom + lines.join(newline)
  }
  return content
}

/** YAML 纯量输出：安全字符保持裸值，否则用双引号转义。 */
function yamlScalar(value: string): string {
  const unsafe = value === ''
    || /^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(value)
    || /: | #|\t|[\r\n]/.test(value)
    || /\s$/.test(value)
  return unsafe ? JSON.stringify(value) : value
}

/**
 * 送 AI（摘要、向量）的文本：去掉 YAML 属性块，只把 tags / aliases 提成一行标签留在最前。
 * 属性块对模型是噪音，还会占掉输入长度上限；无属性或属性块超限时原样返回。
 */
export function noteTextForAi(content: string): string {
  const parsed = parseFrontMatter(content)
  if (parsed.lineOffset === 0) return content
  const header: string[] = []
  const tags = frontMatterList(parsed.data.tags)
  if (tags.length) header.push(`Tags: ${tags.join(', ')}`)
  const aliases = frontMatterList(parsed.data.aliases)
  if (aliases.length) header.push(`Aliases: ${aliases.join(', ')}`)
  const body = parsed.body.trim()
  const text = header.length ? (body ? `${header.join('\n')}\n\n${body}` : header.join('\n')) : body
  // 剥完什么都不剩时退回原文：宁可带噪也别送空字符串。
  return text || content
}

/** 属性值里的字符串列表；字符串按逗号拆开，其他类型忽略。 */
function frontMatterList(value: unknown): string[] {
  const items = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : typeof value === 'string' ? value.split(',') : []
  return [...new Set(items.map((item) => item.trim()).filter(Boolean))]
}

export function deriveTitle(content: string, fallback = "Untitled note"): string {
  const { body, meta } = splitFrontMatter(content)
  if (meta.title) return trimTitle(meta.title)
  const safe = stripCodeRegions(body)
  const lines = safe.split('\n')
  for (const line of lines) {
    const h = /^[ \t]{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (h) {
      const t = inlinePlain(h[2]!)
      if (t) return trimTitle(t)
    }
  }
  for (const line of lines) {
    const t = inlinePlain(line.replace(/^[ \t>*+\-]+/, '').replace(/^\d+[.)]\s*/, ''))
    if (t) return trimTitle(t)
  }
  return fallback
}

function trimTitle(t: string): string {
  const clean = t.replace(/\s+/g, ' ').trim()
  return clean.length > 200 ? truncateText(clean, 200) + '…' : clean
}

export function deriveExcerpt(content: string, max = 220): string {
  const plain = toPlainText(content)
  const title = deriveTitle(content, '')
  let text = plain
  if (title && text.startsWith(title)) text = text.slice(title.length)
  text = text.replace(/^[\s\n]+/, '').replace(/\s*\n\s*/g, ' ').trim()
  if (text.length <= max) return text
  return truncateText(text, max).replace(/\s+\S*$/, '') + '…'
}

function inlinePlain(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g, (_s, a: string, b?: string) => b || a)
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/==(.*?)==/g, '$1')
    .replace(/<[^>]{1,200}>/g, '')
    .replace(/`+/g, '')
    .trim()
}


export function toPlainText(md: string): string {
  let t = stripCodeRegions(splitFrontMatter(md).body)
  t = t.replace(/^ {0,3}(?:[-*_][ \t]*){3,}$/gm, '')
  t = t.replace(/^[ \t]{0,3}#{1,6}\s+/gm, '')
  t = t.replace(/^[ \t]{0,3}>[ \t]?/gm, '')
  t = t.replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, '')
  t = t.replace(/^[ \t]*[-*+][ \t]+/gm, '')
  t = t.replace(/^[ \t]*\d+[.)][ \t]+/gm, '')
  t = t.replace(/^[ \t]*\|.*\|[ \t]*$/gm, (row) =>
    /^[ \t]*\|[\s:|-]+\|[ \t]*$/.test(row) ? '' : row.replace(/\|/g, ' '),
  )
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  t = t.replace(/\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g, (_s, a: string, b?: string) => b || a)
  t = t.replace(/\$\$([\s\S]*?)\$\$/g, ' $1 ')
  t = t.replace(/\$([^$\n]+)\$/g, ' $1 ')
  t = t.replace(/(\*\*|__)(.*?)\1/g, '$2')
  t = t.replace(/(\*|_)(.*?)\1/g, '$2')
  t = t.replace(/~~(.*?)~~/g, '$1')
  t = t.replace(/==(.*?)==/g, '$1')
  t = t.replace(/<[^>]{1,300}>/g, '')
  t = t.replace(/^\[\^[^\]]+\]:/gm, '')
  t = t.replace(/\[\^[^\]]+\]/g, '')
  return t.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

const CJK_CHAR = /[\u2e80-\u9fff\uf900-\ufaff]/
const CJK_GLOBAL = /[\u2e80-\u9fff\uf900-\ufaff\uff01-\uffe0]/g


export function countText(md: string): { words: number; chars: number } {
  const plain = toPlainText(md)
  let cjk = 0
  for (const ch of plain) if (CJK_CHAR.test(ch)) cjk++
  const latin = plain.match(/[A-Za-z0-9_'’-]+/g)?.length ?? 0
  return { words: cjk + latin, chars: [...md].length }
}


export function segmentCJK(text: string): string {
  return text.replace(CJK_GLOBAL, (c) => ` ${c} `).replace(/\s{2,}/g, ' ')
}


/**
 * 摘要门槛用的有效字符数。与 `countText` 不同：保留代码块内容（技术笔记常由代码组成），
 * 只去掉格式标记、空白与链接目标。按 Unicode 码位计数。
 */
export function countSummaryCharacters(md: string): number {
  const body = splitFrontMatter(md).body
  // 只删围栏标记行，保留代码内容
  let text = body.replace(/^[ \t]{0,3}(?:`{3,}|~{3,})[^\n]*$/gm, '')
  text = text.replace(/^ {0,3}(?:[-*_][ \t]*){3,}$/gm, '')
  text = text.replace(/^[ \t]{0,3}#{1,6}\s+/gm, '')
  text = text.replace(/^[ \t]{0,3}>[ \t]?/gm, '')
  text = text.replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, '')
  text = text.replace(/^[ \t]*[-*+][ \t]+/gm, '')
  text = text.replace(/^[ \t]*\d+[.)][ \t]+/gm, '')
  text = text.replace(/^[ \t]*\|[\s:|-]+\|[ \t]*$/gm, '')
  text = text.replace(/\|/g, ' ')
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g, (_s, a: string, b?: string) => b || a)
  text = text.replace(/(\*\*|__)(.*?)\1/g, '$2')
  text = text.replace(/(\*|_)(.*?)\1/g, '$2')
  text = text.replace(/~~(.*?)~~/g, '$1')
  text = text.replace(/==(.*?)==/g, '$1')
  text = text.replace(/<[^>]{1,300}>/g, '')
  text = text.replace(/^\[\^[^\]]+\]:/gm, '')
  text = text.replace(/\[\^[^\]]+\]/g, '')
  return [...text].filter((ch) => !/\s/.test(ch)).length
}

export function readingMinutes(words: number): number {
  return Math.max(1, Math.round(words / 300))
}

export function slugifyHeading(text: string): string {
  return (
    text
      .trim()
      .toLowerCase()
      .replace(/[\s\u3000]+/g, '-')
      .replace(/[!-/:-@[-`{-~\uff01-\uff5e\uff0c\u3002\u3001\uff1b\uff1a\uff1f\uff08\uff09\u3010\u3011\u300c\u300d\u300e\u300f]/g, '')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '') || 'section'
  )
}
