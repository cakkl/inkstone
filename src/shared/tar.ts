/**
 * 最小可用的 tar（ustar + PAX）读写实现，只覆盖备份需要的子集：
 * 普通文件 + 隐含目录，不做符号链接、硬链接、稀疏文件。
 *
 * 不用 ZIP —— CRC32 是强制字段、成本 O(文件内容)，10 MB 就超 Free 的 10 ms 预算；
 * tar 的校验和只对 512 字节 header 求和，是 O(文件数)。
 */

const BLOCK = 512
const NAME_MAX = 100
const USTAR_MAGIC = 'ustar'
const USTAR_VERSION = '00'

/** ustar header 里 typeflag 的取值。 */
const TYPE_FILE = 0x30 // '0'
const TYPE_PAX = 0x78 // 'x'，紧跟一个 PAX 扩展头

export interface TarEntry {
  /** 归档内路径，正斜杠分隔。 */
  path: string
  /** 文件内容；空文件传长度为 0 的数组。 */
  data: Uint8Array
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function byteLength(value: string): number {
  return encoder.encode(value).length
}

function padToBlock(length: number): number {
  const remainder = length % BLOCK
  return remainder === 0 ? 0 : BLOCK - remainder
}

function writeOctal(target: Uint8Array, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, '0')
  for (let i = 0; i < text.length && i < length - 1; i++) {
    target[offset + i] = text.charCodeAt(i)
  }
  target[offset + length - 1] = 0
}

function writeString(target: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = encoder.encode(value)
  target.set(bytes.subarray(0, Math.min(bytes.length, length)), offset)
}

/** 写一个 512 字节 header。
 *
 * ⚠️ `typeflag` 必须在算校验和**之前**写入：先算再改会让 PAX 头校验和不匹配，
 * bsdtar（Windows 10 1803+ 自带）报 `bad header checksum` 并静默用截断占位名。
 */
function writeHeader(
  target: Uint8Array,
  path: string,
  size: number,
  mtimeSeconds: number,
  typeflag: number = TYPE_FILE,
): void {
  writeString(target, 0, NAME_MAX, path)
  writeOctal(target, 100, 8, 0o644)                  // mode
  writeOctal(target, 108, 8, 0)                      // uid
  writeOctal(target, 116, 8, 0)                      // gid
  writeOctal(target, 124, 12, size)                  // size
  writeOctal(target, 136, 12, mtimeSeconds)          // mtime
  target[156] = typeflag
  writeString(target, 257, 6, USTAR_MAGIC)
  target[262] = 0                                    // ustar 后的 NUL
  writeString(target, 263, 2, USTAR_VERSION)
  for (let i = 148; i < 156; i++) target[i] = 0x20   // 校验和字段先当空格
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += target[i]!
  writeOctal(target, 148, 7, sum)
  target[155] = 0x20                                 // 校验和字段以空格结尾
}

/** PAX 扩展头正文：`"<总长> path=<路径>\n"`。总长含长度字段自身，需迭代求值到稳定。 */
function paxBody(path: string): Uint8Array {
  const pathLen = byteLength(path)
  // 固定部分：" path=" 6 字节 + "\n" 1 字节
  let total = pathLen + 7
  for (let i = 0; i < 2; i++) total = String(total).length + pathLen + 7
  const body = encoder.encode(`${total} path=${path}\n`)
  if (body.byteLength !== total) {
    throw new Error(`PAX length mismatch: expected ${total}, got ${body.byteLength}`)
  }
  return body
}

/** 一个条目在归档里占多少字节（含 PAX 头）。 */
function entryByteLength(entry: TarEntry): number {
  const needsPax = byteLength(entry.path) > NAME_MAX
  const payload = entry.data.byteLength
  let total = BLOCK + payload + padToBlock(payload)
  if (needsPax) {
    const pax = paxBody(entry.path)
    total += BLOCK + pax.byteLength + padToBlock(pax.byteLength)
  }
  return total
}

/** 归档总字节数。长度可精确预算，`buildTar` 靠它一次分配。 */
export function tarByteLength(entries: readonly TarEntry[]): number {
  let total = 1024 // 结尾两个零块
  for (const entry of entries) total += entryByteLength(entry)
  return total
}

/** 构建 tar 字节。
 *
 * ⚠️ 必须预分配大数组一次写入：200 篇笔记时逐块 enqueue（601 次 pull）要 3.00 ms，
 * 一次写出只要 1.00 ms —— 差额全是 JS 调用开销。
 */
export function buildTar(entries: readonly TarEntry[], mtimeSeconds = 0): Uint8Array {
  const total = tarByteLength(entries)
  const out = new Uint8Array(total)
  let offset = 0

  for (const entry of entries) {
    const mtime = mtimeSeconds
    if (byteLength(entry.path) > NAME_MAX) {
      const pax = paxBody(entry.path)
      writeHeader(out.subarray(offset, offset + BLOCK), 'PaxHeader', pax.byteLength, mtime, TYPE_PAX)
      offset += BLOCK
      out.set(pax, offset)
      offset += pax.byteLength + padToBlock(pax.byteLength)
    }
    // 长路径时 ustar header 里放截断的占位名，真实路径由 PAX 覆盖
    writeHeader(out.subarray(offset, offset + BLOCK), entry.path.slice(0, NAME_MAX - 1), entry.data.byteLength, mtime)
    offset += BLOCK
    out.set(entry.data, offset)
    offset += entry.data.byteLength + padToBlock(entry.data.byteLength)
  }

  // 结尾两个零块。每卷都带，所以每卷都能独立解压。
  offset += 1024
  if (offset !== total) {
    throw new Error(`tar length mismatch: planned ${total}, wrote ${offset}`)
  }
  return out
}

// ── 读取 ────────────────────────────────────────────────────────────────────

export interface ParsedTarEntry {
  path: string
  data: Uint8Array
}

function readString(source: Uint8Array, offset: number, length: number): string {
  let end = offset + length
  while (end > offset && source[end - 1] === 0) end--
  return decoder.decode(source.subarray(offset, end))
}

function readOctal(source: Uint8Array, offset: number, length: number): number {
  const text = readString(source, offset, length).trim()
  if (!text) return 0
  const value = Number.parseInt(text, 8)
  return Number.isFinite(value) ? value : 0
}

function isZeroBlock(source: Uint8Array, offset: number): boolean {
  for (let i = offset; i < offset + BLOCK; i++) if (source[i] !== 0) return false
  return true
}

function verifyChecksum(header: Uint8Array, offset: number): void {
  const declared = readOctal(header, offset + 148, 8)
  let sum = 0
  for (let i = 0; i < BLOCK; i++) {
    // 校验和字段本身在求和时按空格计
    sum += (i >= 148 && i < 156) ? 0x20 : header[offset + i]!
  }
  if (declared !== sum) {
    throw new Error(`Corrupt tar header at offset ${offset}: checksum ${declared} != ${sum}`)
  }
}

/** 解析 PAX 正文里的 `path=` 记录。其他关键字段忽略。 */
function readPaxPath(body: Uint8Array): string | null {
  const text = decoder.decode(body)
  for (const line of text.split('\n')) {
    const match = /^\d+ path=(.*)$/.exec(line)
    if (match) return match[1]!
  }
  return null
}

/** 解析 tar 字节，返回所有普通文件。目录条目（typeflag '5'）跳过 ——
 * 解压时按文件路径自动建目录；结尾零块之后的字节忽略。
 */
export function readTar(source: Uint8Array): ParsedTarEntry[] {
  const entries: ParsedTarEntry[] = []
  let offset = 0
  let pendingPath: string | null = null

  while (offset + BLOCK <= source.byteLength) {
    if (isZeroBlock(source, offset)) break
    verifyChecksum(source, offset)

    const name = readString(source, offset, NAME_MAX)
    const size = readOctal(source, offset + 124, 12)
    const typeflag = source[offset + 156]!
    const bodyStart = offset + BLOCK

    if (typeflag === TYPE_PAX) {
      pendingPath = readPaxPath(source.subarray(bodyStart, bodyStart + size))
      offset = bodyStart + size + padToBlock(size)
      continue
    }

    if (typeflag === TYPE_FILE || typeflag === 0) {
      if (bodyStart + size > source.byteLength) {
        throw new Error(`Truncated tar entry at offset ${offset}`)
      }
      entries.push({
        path: pendingPath ?? name,
        data: source.subarray(bodyStart, bodyStart + size),
      })
      pendingPath = null
      offset = bodyStart + size + padToBlock(size)
      continue
    }

    // 目录、符号链接等一律跳过
    pendingPath = null
    offset = bodyStart + size + padToBlock(size)
  }

  return entries
}
