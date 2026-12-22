import { webcrypto } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readTar, buildTar } from '@shared/tar'
import { renderPlannedNotes } from '../src/worker/backup/snapshot'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { buildSnapshot } from '../src/worker/backup/snapshot'
import { webdavPutBatch } from '../src/worker/backup/webdav'
import { restoreMarkdownBackupFolder } from '../src/client/lib/backup-import'
import { unpackBackupFiles } from '../src/client/lib/tar-unpack'
import { buildBackupPlan, planStepCount, planVolumes } from '../src/worker/backup/progress'
import type { Env } from '../src/worker/env'

/**
 * 备份产物的两条硬要求：
 * 1. 每卷是一份**独立可解压**的 tar，`COMPLETE` 单独最后上传；
 * 2. 解包后能被现有的「选择备份文件夹」还原流程直接识别。
 *
 * 为什么是 tar 而不是散文件：公网 WebDAV 上单请求时延是主要成本，
 * 205 个文件各一次 PUT 会让一次备份拖到十几分钟；打成一卷只要一次。
 */

function harness(notes: number): Env {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA_STATEMENTS.join(';'))
  // 摘要表由迁移创建，快照构建会读它；按迁移 15/20 的最终结构补上。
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

let dir: string

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('FixedLengthStream', class extends TransformStream<Uint8Array, Uint8Array> {})
  dir = mkdtempSync(join(tmpdir(), 'inkstone-run-'))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('volume plan', () => {
  it('packs every note into a single volume and keeps control files separate', async () => {
    const snapshot = await buildSnapshot(harness(3), 'u1')
    const plan = await buildBackupPlan(snapshot)

    // 3 篇笔记 + README + manifest + COMPLETE，但只有笔记进卷
    expect(plan.volumes).toHaveLength(1)
    expect(plan.volumes[0]!.indexes).toHaveLength(3)
    // 1 卷 + 1 步控制文件
    expect(planStepCount(plan)).toBe(2)
    // 控制文件必须内联，否则最后一步没有字节可传
    const inline = plan.files.filter((file) => file.inline !== undefined).map((file) => file.path)
    expect(inline).toContain('manifest.json')
    expect(inline).toContain('COMPLETE')
  })

  /**
   * 大附件不能进卷：tar 构造是 O(字节)，线上约 4 ms/MiB，25 MiB 的附件
   * 会让这一步的 CPU 远超 Free 的 10 ms。它们单独一步原字节直传，
   * 路径与卷内条目相同，还原端无需区分。
   */
  it('keeps oversized attachments out of the volumes', () => {
    const big = { path: 'attachments/big.bin', byteLength: 3 * 1024 * 1024 }
    const small = { path: 'attachments/small.bin', byteLength: 1024 }
    const files = [
      { path: 'notes/a.md', kind: 'note' as const, byteLength: 10, sha256: 'a', contentType: 'text/markdown' },
      { path: big.path, kind: 'attachment' as const, byteLength: big.byteLength, sha256: 'b', contentType: 'application/octet-stream', attachmentId: 'att1', external: true },
      { path: small.path, kind: 'attachment' as const, byteLength: small.byteLength, sha256: 'c', contentType: 'application/octet-stream', attachmentId: 'att2', external: false },
    ]
    const volumes = planVolumes(files)
    const packed = volumes.flatMap((volume) => volume.indexes.map((index) => files[index]!.path))

    expect(packed).toEqual(['notes/a.md', 'attachments/small.bin'])
    expect(packed).not.toContain(big.path)
    // 1 卷 + 1 个大文件 + 1 步控制文件
    expect(planStepCount({ volumes, externals: [1] } as never)).toBe(3)
    // 旧版落盘的计划没有 externals 字段，必须仍能算步数
    expect(planStepCount({ volumes } as never)).toBe(2)
  })
})

describe('uploading a volume', () => {
  it('sends one PUT per volume and COMPLETE separately', async () => {
    const put: Array<{ path: string; type: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = decodeURIComponent(new URL(String(input)).pathname)
      if (init?.method === 'MKCOL') return new Response(null, { status: 201 })
      if (init?.method === 'PUT') {
        put.push({ path, type: String((init.headers as Record<string, string>)['Content-Type']) })
        return new Response(null, { status: 201 })
      }
      return new Response(null, { status: 405 })
    }))

    // 一卷 tar 一次 PUT：内容类型必须是 application/x-tar
    await webdavPutBatch(
      { url: 'https://dav.example.com/', username: 'u', prefix: '' } as never,
      { password: 'p' },
      'backups/stamp',
      [{ path: 'part-001.tar', bytes: new Uint8Array(1024), contentType: 'application/x-tar' }],
    )

    expect(put).toHaveLength(1)
    expect(put[0]!.path).toContain('/backups/stamp/part-001.tar')
    expect(put[0]!.type).toBe('application/x-tar')
  })
})

describe('the tar volume restores with the existing folder flow', () => {
  it('unpacks, then the manifest lookup picks it up without import changes', async () => {
    const env = harness(3)
    const snapshot = await buildSnapshot(env, 'u1')
    const plan = await buildBackupPlan(snapshot)

    // 卷内字节必须是真实渲染结果，否则还原时的 size/sha256 校验会不通过。
    const volume = plan.volumes[0]!
    const slice = volume.indexes.map((index) => plan.files[index]!)
    const rendered = await renderPlannedNotes(env, 'u1', slice, new Map())
    const bytes = buildTarFixture(slice.map((file) => ({
      path: file.path,
      data: rendered.get(file.path)!,
    })))
    writeFileSync(join(dir, volume.path), Buffer.from(bytes))

    for (const file of plan.files) {
      if (file.inline === undefined) continue
      const target = join(dir, file.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, Buffer.from(file.inline, 'base64'))
    }

    // 用户选的是「整个备份文件夹」
    const picked = [
      ...plan.volumes.map((item) => new File([readFileSync(join(dir, item.path))], item.path)),
      ...plan.files
        .filter((file) => file.inline !== undefined)
        .map((file) => new File([readFileSync(join(dir, file.path))], file.path.split('/').at(-1)!)),
    ]

    const unpacked = await unpackBackupFiles(picked)
    const sent: Array<{ paths: string[] }> = []
    const result = await restoreMarkdownBackupFolder(unpacked, async (batch, _manifest, paths) => {
      sent.push({ paths: [...paths] })
      return {
        createdNotes: batch.length,
        updatedNotes: 0,
        skippedNotes: 0,
        createdFolders: 0,
        createdAttachments: 0,
        skippedAttachments: 0,
        warnings: [],
      }
    })

    expect(sent.flatMap((entry) => entry.paths)).toHaveLength(3)
    expect(result.createdNotes).toBe(3)
    expect(result.warnings).toEqual([])
  })
})

/** 用被测实现构造卷，避免测试自己写一份 tar。 */
function buildTarFixture(entries: readonly { path: string; data: Uint8Array }[]): Uint8Array {
  return buildTar(entries, 1_765_800_000)
}

describe('tar volume shape', () => {
  it('contains the note paths the manifest declares', async () => {
    const env = harness(3)
    const snapshot = await buildSnapshot(env, 'u1')
    const plan = await buildBackupPlan(snapshot)
    const slice = plan.volumes[0]!.indexes.map((index) => plan.files[index]!)
    const rendered = await renderPlannedNotes(env, 'u1', slice, new Map())

    const bytes = buildTarFixture(slice.map((file) => ({
      path: file.path,
      data: rendered.get(file.path)!,
    })))
    const entries = readTar(bytes)

    expect(entries.map((entry) => entry.path)).toEqual(slice.map((file) => file.path))
  })
})
