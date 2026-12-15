import { describe, expect, it } from 'vitest'
import { buildTar, readTar, tarByteLength, type TarEntry } from './tar'

/**
 * tar 读写。两条约束来自真机实测：`typeflag` 必须在算校验和之前写（否则 bsdtar 报
 * `bad header checksum` 并静默丢弃长路径，GNU tar 会掩盖）；必须预分配大数组一次写出。
 */

const enc = (value: string) => new TextEncoder().encode(value)
const MTime = 1_765_800_000

function entry(path: string, body: string): TarEntry {
  return { path, data: enc(body) }
}

describe('tarByteLength', () => {
  it('matches the actual output for short paths', () => {
    const entries = [entry('notes/a.md', 'hello')]
    expect(tarByteLength(entries)).toBe(buildTar(entries, MTime).byteLength)
  })

  it('accounts for the PAX header on long paths', () => {
    const long = `notes/${'很长的目录名'.repeat(6)}/note.md`
    expect(new TextEncoder().encode(long).length).toBeGreaterThan(100)
    const entries = [entry(long, 'body')]
    expect(tarByteLength(entries)).toBe(buildTar(entries, MTime).byteLength)
  })

  it('includes the trailing zero blocks even with no entries', () => {
    expect(tarByteLength([])).toBe(1024)
    expect(buildTar([], MTime).byteLength).toBe(1024)
  })
})

describe('buildTar', () => {
  it('pads every entry to a 512-byte boundary', () => {
    for (const size of [0, 1, 511, 512, 513, 1024]) {
      const data = new Uint8Array(size)
      const bytes = buildTar([{ path: 'f.bin', data }], MTime)
      expect(bytes.byteLength % 512).toBe(0)
      expect(bytes.byteLength).toBe(1024 + 512 + size + (size % 512 === 0 ? 0 : 512 - (size % 512)))
    }
  })

  it('writes the ustar magic and a valid checksum', () => {
    const bytes = buildTar([entry('notes/a.md', 'x')], MTime)
    const header = bytes.subarray(0, 512)
    expect(new TextDecoder().decode(header.subarray(257, 262))).toBe('ustar')
    expect(header[156]).toBe(0x30) // '0' 普通文件，不是 PAX 的 'x'

    // 校验和按「字段自身算空格」重算，必须与 header 里写的一致
    let sum = 0
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 0x20 : header[i]!
    const declared = Number.parseInt(
      new TextDecoder().decode(header.subarray(148, 155)).replace(/\0/g, '').trim(),
      8,
    )
    expect(declared).toBe(sum)
  })

  /**
   * 真机回归：PAX 头的 typeflag 必须在算校验和之前设置。
   * 写反了 bsdtar 会判为「坏 header 校验和」并静默用截断名。
   */
  it('gives the PAX header a checksum that includes its typeflag', () => {
    const long = `notes/${'深目录'.repeat(10)}/note.md`
    const bytes = buildTar([entry(long, 'body')], MTime)
    const paxHeader = bytes.subarray(0, 512)
    expect(paxHeader[156]).toBe(0x78) // 'x'

    let sum = 0
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 0x20 : paxHeader[i]!
    const declared = Number.parseInt(
      new TextDecoder().decode(paxHeader.subarray(148, 155)).replace(/\0/g, '').trim(),
      8,
    )
    expect(declared).toBe(sum)
  })

  it('stores the size in octal', () => {
    const bytes = buildTar([entry('a.md', 'x'.repeat(1000))], MTime)
    const size = Number.parseInt(
      new TextDecoder().decode(bytes.subarray(124, 135)).replace(/\0/g, '').trim(),
      8,
    )
    expect(size).toBe(1000)
  })
})

describe('round trip', () => {
  it('reads back what it wrote', () => {
    const entries = [
      entry('notes/a.md', '# A'),
      entry('notes/中安金维/告警与推流/b.md', '# B'),
      entry('manifest.json', '{}'),
    ]
    const parsed = readTar(buildTar(entries, MTime))

    expect(parsed.map((e) => e.path)).toEqual(entries.map((e) => e.path))
    expect(new TextDecoder().decode(parsed[1]!.data)).toBe('# B')
  })

  it('round-trips a path longer than the 100-byte ustar name field', () => {
    const long = `notes/${'很长的子目录'.repeat(8)}/超长名字的笔记文件--abcdefgh.md`
    expect(new TextEncoder().encode(long).length).toBeGreaterThan(100)

    const parsed = readTar(buildTar([entry(long, '内容')], MTime))

    expect(parsed).toHaveLength(1)
    expect(parsed[0]!.path).toBe(long)
    expect(new TextDecoder().decode(parsed[0]!.data)).toBe('内容')
  })

  it('handles an empty file', () => {
    const parsed = readTar(buildTar([{ path: 'empty.md', data: new Uint8Array(0) }], MTime))
    expect(parsed).toHaveLength(1)
    expect(parsed[0]!.data.byteLength).toBe(0)
  })

  it('handles a file whose size is an exact multiple of 512', () => {
    const body = 'x'.repeat(1024)
    const parsed = readTar(buildTar([entry('aligned.md', body)], MTime))
    expect(new TextDecoder().decode(parsed[0]!.data)).toBe(body)
  })

  it('handles many entries without mixing up PAX state', () => {
    // 长名与短名交替：状态机写错时 PAX 会串到下一个条目上
    const entries = Array.from({ length: 20 }, (_, i) => (
      i % 2 === 0
        ? entry(`notes/${'深'.repeat(60)}/n${i}.md`, `short-${i}`)
        : entry(`notes/n${i}.md`, `long-${i}`)
    ))
    const parsed = readTar(buildTar(entries, MTime))

    expect(parsed).toHaveLength(20)
    for (let i = 0; i < 20; i++) {
      expect(parsed[i]!.path).toBe(entries[i]!.path)
      // 长名走 PAX 分支，正文是 short-；短名反之。按 UTF-8 字节判断，不是字符数。
      const isLong = new TextEncoder().encode(entries[i]!.path).length > 100
      expect(new TextDecoder().decode(parsed[i]!.data)).toBe(isLong ? `short-${i}` : `long-${i}`)
    }
  })
})

describe('readTar', () => {
  it('rejects a corrupted checksum', () => {
    const bytes = buildTar([entry('a.md', 'x')], MTime)
    bytes[0] ^= 0xff // 破坏文件名，校验和随之不符
    expect(() => readTar(bytes)).toThrow(/checksum/i)
  })

  it('stops at the trailing zero blocks', () => {
    const bytes = buildTar([entry('a.md', 'x')], MTime)
    // 末尾补垃圾数据，不应被当成条目
    const padded = new Uint8Array(bytes.byteLength + 1024)
    padded.set(bytes)
    padded.fill(0x41, bytes.byteLength)
    expect(readTar(padded)).toHaveLength(1)
  })

  it('rejects a truncated entry', () => {
    const bytes = buildTar([entry('a.md', 'x'.repeat(600))], MTime)
    expect(() => readTar(bytes.subarray(0, 700))).toThrow(/truncated|checksum/i)
  })
})
