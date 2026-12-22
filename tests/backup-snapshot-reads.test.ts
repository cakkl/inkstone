import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { buildSnapshot } from '../src/worker/backup/snapshot'
import type { Env } from '../src/worker/env'

interface Harness {
  env: Env
  prepareCount: () => number
  updateNote: (id: string, content: string) => void
  deleteNote: (id: string) => void
}

/**
 * Free 计划单次调用只有 50 个 subrequest，D1 查询也算在内。因此导出快照
 * 不能按笔记篇数逐条查库——这里用 prepare 调用次数作为代理指标。
 */
function createHarness(noteCount: number): Harness {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA_STATEMENTS.join(';'))
  // 摘要表不全在 SCHEMA_STATEMENTS 里，快照会读它，这里补一张最小结构。
  sqlite.exec(`CREATE TABLE IF NOT EXISTS note_summaries (
    note_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    summary_text TEXT NOT NULL,
    summary_origin TEXT NOT NULL,
    summary_language TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    summary_status TEXT NOT NULL,
    model TEXT,
    prompt_version TEXT,
    generated_at INTEGER,
    updated_at INTEGER NOT NULL,
    summary_evolved INTEGER NOT NULL DEFAULT 0,
    refine_count INTEGER NOT NULL DEFAULT 0,
    last_fresh_at INTEGER
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS note_ai_settings (
    note_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, auto_mode TEXT NOT NULL DEFAULT 'inherit',
    updated_at INTEGER NOT NULL, summary_enabled INTEGER, auto_generate INTEGER,
    ai_enabled INTEGER NOT NULL DEFAULT 1, ai_search_enabled INTEGER NOT NULL DEFAULT 1
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS folder_note_settings (
    folder_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, summary_enabled INTEGER, auto_mode TEXT,
    auto_generate INTEGER, ai_enabled INTEGER, ai_search_enabled INTEGER, updated_at INTEGER NOT NULL
  )`)
  const insert = sqlite.prepare(
    `INSERT INTO notes (id, user_id, title, title_key, content, excerpt, rev, word_count, char_count,
                        is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at)
     VALUES (?, 'u1', ?, ?, ?, '', 1, 1, 1, 0, 0, 0, 0, 'h', 1, 2)`,
  )
  for (let index = 0; index < noteCount; index++) {
    const id = `01j${String(index).padStart(23, '0')}`
    insert.run(id, `笔记 ${index}`, `笔记-${index}`, `正文 ${index}`)
  }

  let prepares = 0
  const db = {
    prepare(sql: string) {
      prepares += 1
      const statement = sqlite.prepare(sql)
      let values: unknown[] = []
      const args = () => [Object.fromEntries(values.map((value, index) => [String(index + 1), value]))]
      const prepared = {
        bind(...bound: unknown[]) { values = bound; return prepared },
        async first() { return statement.get(...args() as never[]) ?? null },
        async all() { return { results: statement.all(...args() as never[]) } },
        async run() { return { meta: { changes: Number(statement.run(...args() as never[]).changes) } } },
      }
      return prepared
    },
    async batch(list: { all: () => Promise<unknown> }[]) {
      return Promise.all(list.map((statement) => statement.all()))
    },
  } as unknown as D1Database

  return {
    env: { DB: db } as unknown as Env,
    prepareCount: () => prepares,
    updateNote: (id, content) => {
      sqlite.prepare('UPDATE notes SET content = ?, rev = rev + 1 WHERE id = ?').run(content, id)
    },
    deleteNote: (id) => { sqlite.prepare('DELETE FROM notes WHERE id = ?').run(id) },
  }
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = []
  const reader = stream.getReader()
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  const total = chunks.reduce((sum, part) => sum + part.byteLength, 0)
  const joined = new Uint8Array(total)
  let offset = 0
  for (const part of chunks) {
    joined.set(part, offset)
    offset += part.byteLength
  }
  return new TextDecoder().decode(joined)
}

describe('buildSnapshot note reads', () => {
  it('does not query once per note', async () => {
    vi.stubGlobal('crypto', webcrypto)
    // 构建阶段 + 流式读取都要算进去：真实导出会把所有文件流出去。
    const small = createHarness(20)
    const smallSnapshot = await buildSnapshot(small.env, 'u1')
    for (const file of smallSnapshot.payloadFiles) await readAll(await file.open())
    const smallPrepares = small.prepareCount()

    const large = createHarness(260)
    const largeSnapshot = await buildSnapshot(large.env, 'u1')
    for (const file of largeSnapshot.payloadFiles) await readAll(await file.open())
    const largePrepares = large.prepareCount()

    expect(smallSnapshot.noteCount).toBe(20)
    expect(largeSnapshot.noteCount).toBe(260)
    // 260 篇跨 3 页：查询数应基本恒定，而不是跟着篇数线性增长。
    expect(largePrepares).toBeLessThan(smallPrepares + 20)
    expect(largePrepares).toBeLessThan(50)
  })

  it('keeps every note and its content across page boundaries', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const harness = createHarness(205)
    const snapshot = await buildSnapshot(harness.env, 'u1')
    const noteFiles = snapshot.payloadFiles.filter((file) => file.kind === 'note')
    expect(noteFiles).toHaveLength(205)

    const bodies = new Set<string>()
    for (const file of noteFiles) bodies.add(await readAll(await file.open()))
    expect(bodies.size).toBe(205)
    // 每页批次都要产出完整内容，不能漏掉末页。
    expect([...bodies].some((body) => body.includes('正文 204'))).toBe(true)
  })

  it('rejects when a note changes before the stream reads it', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const harness = createHarness(3)
    const snapshot = await buildSnapshot(harness.env, 'u1')
    const target = `01j${String(1).padStart(23, '0')}`
    harness.updateNote(target, '被并发修改的正文')

    const noteFile = snapshot.payloadFiles.find(
      (file) => file.kind === 'note' && file.path.includes('笔记 1--'),
    )!
    await expect(noteFile.open()).rejects.toThrow(/changed while the backup was running/)
  })

  it('rejects when a note disappears before the stream reads it', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const harness = createHarness(3)
    const snapshot = await buildSnapshot(harness.env, 'u1')
    const target = `01j${String(2).padStart(23, '0')}`
    harness.deleteNote(target)

    const noteFile = snapshot.payloadFiles.find(
      (file) => file.kind === 'note' && file.path.includes('笔记 2--'),
    )!
    await expect(noteFile.open()).rejects.toThrow(/changed while the backup was running/)
  })

  it('serves each page with a single query even when read out of order', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const harness = createHarness(150)
    const snapshot = await buildSnapshot(harness.env, 'u1')
    const before = harness.prepareCount()
    const noteFiles = snapshot.payloadFiles.filter((file) => file.kind === 'note')

    // 末页 → 首页 → 末页：跨页切换只应各查一次
    await readAll(await noteFiles[149]!.open())
    await readAll(await noteFiles[0]!.open())
    await readAll(await noteFiles[148]!.open())
    expect(harness.prepareCount() - before).toBe(3)
  })
})
