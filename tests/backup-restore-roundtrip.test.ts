import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildTar } from '@shared/tar'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { buildSnapshot } from '../src/worker/backup/snapshot'
import { buildBackupPlan } from '../src/worker/backup/progress'
import { renderPlannedNotes } from '../src/worker/backup/snapshot'
import { restoreMarkdownBackupFolder } from '../src/client/lib/backup-import'
import { unpackBackupFiles } from '../src/client/lib/tar-unpack'
import type { Env } from '../src/worker/env'

/**
 * 还原必须同时支持四种历史形态：单卷 tar、多卷 tar、旧散文件目录（v38）、
 * 更早的单 ZIP。前三条都靠「解包成文件列表 → 现有还原流程」，第四条走既有 ZIP 分支。
 */

function harness(notes: number): Env {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA_STATEMENTS.join(';'))
  sqlite.exec(`CREATE TABLE IF NOT EXISTS note_summaries (
    note_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, summary_text TEXT NOT NULL,
    summary_origin TEXT NOT NULL, summary_language TEXT NOT NULL, source_hash TEXT NOT NULL,
    summary_status TEXT NOT NULL, model TEXT, prompt_version TEXT, generated_at INTEGER,
    updated_at INTEGER NOT NULL, summary_evolved INTEGER NOT NULL DEFAULT 0,
    refine_count INTEGER NOT NULL DEFAULT 0, last_fresh_at INTEGER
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
  for (let i = 0; i < notes; i++) {
    const id = `01j${String(i).padStart(23, '0')}`
    insert.run(id, `笔记 ${i}`, `笔记-${i}`, `# 笔记 ${i}\n\n正文 ${i}\n`)
  }
  const db = {
    prepare(sql: string) {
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
  return { DB: db } as unknown as Env
}

const enc = (value: string) => new TextEncoder().encode(value)

interface Collected {
  paths: string[]
  bodies: Map<string, string>
}

function collector(): { send: (batch: File[], manifest: never, paths: string[]) => Promise<never>; got: Collected } {
  const got: Collected = { paths: [], bodies: new Map() }
  const send = async (batch: readonly File[], _manifest: unknown, paths: readonly string[]) => {
    for (let i = 0; i < batch.length; i++) {
      const path = paths[i]!
      got.paths.push(path)
      got.bodies.set(path, await batch[i]!.text())
    }
    return {
      createdNotes: batch.length,
      updatedNotes: 0,
      skippedNotes: 0,
      createdFolders: 0,
      createdAttachments: 0,
      skippedAttachments: 0,
      warnings: [],
    } as never
  }
  return { send: send as never, got }
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
})

/** 按真实布局产出：每卷一份 tar + 控制文件（平铺在同一目录）。 */
async function packedBackup(notes: number, perVolume: number) {
  const env = harness(notes)
  const snapshot = await buildSnapshot(env, 'u1')
  const plan = await buildBackupPlan(snapshot)
  const rendered = await renderPlannedNotes(env, 'u1', plan.files.filter((f) => f.noteId), new Map())

  // 手工按 perVolume 重切，验证「多卷」而不是依赖 500 条阈值
  const chunks: string[][] = []
  const notePaths = plan.files.filter((file) => file.noteId).map((file) => file.path)
  for (let i = 0; i < notePaths.length; i += perVolume) {
    chunks.push(notePaths.slice(i, i + perVolume))
  }

  const files: File[] = []
  chunks.forEach((paths, index) => {
    const bytes = buildTar(
      paths.map((path) => ({ path, data: rendered.get(path)! })),
      1_765_800_000,
    )
    files.push(new File([bytes as BlobPart], `part-${String(index + 1).padStart(3, '0')}.tar`))
  })
  for (const file of plan.files) {
    if (file.inline === undefined) continue
    const bytes = Buffer.from(file.inline, 'base64')
    files.push(new File([new Uint8Array(bytes)], file.path.split('/').at(-1)!))
  }
  return files
}

describe('restore from a single-volume tar backup', () => {
  it('unpacks and sends every note', async () => {
    const files = await packedBackup(3, 500)
    const { send, got } = collector()

    const result = await restoreMarkdownBackupFolder(await unpackBackupFiles(files), send)

    expect(result.createdNotes).toBe(3)
    expect(got.paths).toHaveLength(3)
    expect([...got.bodies.values()].every((body) => body.includes('# 笔记'))).toBe(true)
  })
})

describe('restore from a multi-volume tar backup', () => {
  it('merges volumes and sends every note exactly once', async () => {
    const files = await packedBackup(9, 3) // 3 卷 × 3 篇
    expect(files.filter((file) => file.name.endsWith('.tar'))).toHaveLength(3)

    const { send, got } = collector()
    const result = await restoreMarkdownBackupFolder(await unpackBackupFiles(files), send)

    expect(result.createdNotes).toBe(9)
    expect(got.paths).toHaveLength(9)
    // 路径不重叠：去重后数量不变
    expect(new Set(got.paths).size).toBe(9)
  })
})

describe('restore from a legacy scattered-file backup', () => {
  it('still works without any tar involved', async () => {
    const env = harness(3)
    const snapshot = await buildSnapshot(env, 'u1')
    const plan = await buildBackupPlan(snapshot)
    const rendered = await renderPlannedNotes(env, 'u1', plan.files.filter((f) => f.noteId), new Map())

    const runDir = `backups/${snapshot.stamp}`
    const files: File[] = []
    for (const file of plan.files) {
      const bytes = file.inline !== undefined
        ? new Uint8Array(Buffer.from(file.inline, 'base64'))
        : rendered.get(file.path)!
      const item = new File([bytes as BlobPart], file.path.split('/').at(-1)!)
      Object.defineProperty(item, 'webkitRelativePath', { value: `${runDir}/${file.path}` })
      files.push(item)
    }

    const { send, got } = collector()
    const result = await restoreMarkdownBackupFolder(await unpackBackupFiles(files), send)

    expect(result.createdNotes).toBe(3)
    expect(got.paths).toHaveLength(3)
  })
})

describe('restore tolerates extra files in the folder', () => {
  it('ignores unrelated files next to the backup', async () => {
    const files = await packedBackup(3, 500)
    files.push(new File([enc('notes')], 'notes.txt'))

    const { send, got } = collector()
    const result = await restoreMarkdownBackupFolder(await unpackBackupFiles(files), send)

    expect(result.createdNotes).toBe(3)
    expect(got.paths).toHaveLength(3)
  })
})
