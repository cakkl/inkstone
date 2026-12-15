import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import type { Env } from '../src/worker/env'
import { sha256Hex } from '../src/worker/lib/encoding'
import { planStepCount, planVolumes, type BackupPlan } from '../src/worker/backup/progress'
import { renderPlannedNotes } from '../src/worker/backup/snapshot'
import { runBackupChunk } from '../src/worker/backup/runner'

/**
 * 大账号备份必须能跨多次调用推进：每次调用只发一批，
 * 中途被回收也不丢进度。这里用真实的 SQLite 模拟 D1，验证
 * 「按批推进 → 全部传完 → 汇总成一轮结果 → 删掉任务」这条链路。
 */

const uploads: string[] = []
const retentionCalls = vi.hoisted(() => ({
  record: vi.fn(async () => {}),
  prune: vi.fn(async () => ({ deleted: 0, more: false })),
}))

vi.mock('../src/worker/lib/crypto', () => ({
  decryptSecret: vi.fn(async () => ({ username: 'user', password: 'pass' })),
}))

// 远端只记录被上传的顺序，其余细节由 batch/webdav 各自的测试覆盖。
vi.mock('../src/worker/backup/webdav', () => ({
  webdavPutBatch: vi.fn(async (_config, _secret, _runDir, batch: { path: string }[]) => {
    for (const file of batch) uploads.push(file.path)
    return { files: batch.length, bytes: batch.length * 5 }
  }),
  webdavDeleteArchive: vi.fn(async () => {}),
  webdavTest: vi.fn(),
}))
vi.mock('../src/worker/backup/s3', () => ({
  s3PutBatch: vi.fn(async () => ({ files: 0, bytes: 0 })),
  s3DeleteArchive: vi.fn(async () => {}),
  s3Test: vi.fn(),
}))
vi.mock('../src/worker/backup/retention', () => ({
  recordSuccessfulBackup: retentionCalls.record,
  pruneOldBackups: retentionCalls.prune,
}))

let sqlite: DatabaseSync
let env: Env

const NOTE_COUNT = 70
const RUN_ID = 'run-1'

/**
 * 计划从**真实渲染结果**生成，而不是硬编码长度：
 * 续跑要校验 `sha256`，随手编的字节数会让每一批都判定「文件已变」。
 */
async function plan(db: Env): Promise<BackupPlan> {
  const refs = Array.from({ length: NOTE_COUNT }, (_, index) => ({
    path: `notes/${index}.md`,
    noteId: `n${index}`,
    noteRev: 1,
    attachmentIds: [],
  }))
  const rendered = await renderPlannedNotes(db, 'user', refs, new Map())
  const files = []
  for (const ref of refs) {
    const bytes = rendered.get(ref.path)!
    files.push({
      ...ref,
      kind: 'note' as const,
      byteLength: bytes.byteLength,
      sha256: await sha256Hex(bytes),
      contentType: 'text/markdown; charset=utf-8',
    })
  }
  const complete = new TextEncoder().encode('{"ok":true}')
  files.push({
    path: 'COMPLETE',
    kind: 'complete' as never,
    byteLength: complete.byteLength,
    sha256: await sha256Hex(complete),
    contentType: 'application/json',
    inline: Buffer.from(complete).toString('base64'),
  } as never)
  return {
    stamp: '20261212-000000-000',
    runDir: 'backups/20261212-000000-000',
    noteCount: NOTE_COUNT,
    attachmentCount: 0,
    bytes: files.reduce((sum, file) => sum + file.byteLength, 0),
    files,
    volumes: planVolumes(files),
  }
}

beforeEach(async () => {
  uploads.length = 0
  retentionCalls.record.mockClear()
  retentionCalls.prune.mockReset()
  retentionCalls.prune.mockResolvedValue({ deleted: 0, more: false })
  vi.stubGlobal('crypto', webcrypto)
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA_STATEMENTS.join(';'))

  sqlite.prepare(
    `INSERT INTO backup_targets (id, user_id, type, name, config, secret, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1)`,
  ).run('target', 'user', 'webdav', 'Backup', '{"url":"https://dav.example.com/"}', 'encrypted')
  sqlite.prepare(`INSERT INTO users (id, username, password_hash, login, created_at, last_seen_at, settings)
    VALUES ('user', 'user', 'x', 'user', 1, 1, '{"backup":{"retentionCount":7}}')`).run()

  // 笔记内容由 renderPlannedNotes 一次批量取回，所以这里只需提供 id/rev/content。
  for (let index = 0; index < NOTE_COUNT; index++) {
    sqlite.prepare(
      `INSERT INTO notes (id, user_id, title, content, rev, created_at, updated_at)
       VALUES (?, 'user', ?, ?, 1, 1, 1)`,
    ).run(`n${index}`, `Note ${index}`, `body ${index}`)
  }

  env = {
    DB: {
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
      async batch(statements: { run: () => Promise<unknown> }[]) {
        const results = []
        for (const statement of statements) results.push(await statement.run())
        return results
      },
    },
  } as unknown as Env

  const full = await plan(env)
  sqlite.prepare(
    `INSERT INTO backup_runs (id, user_id, trigger, status, started_at, finished_at, note_count, file_count, bytes, detail, plan)
     VALUES (?, ?, 'manual', 'running', ?, NULL, ?, 0, 0, '[]', ?)`,
  ).run(RUN_ID, 'user', Date.now(), NOTE_COUNT, JSON.stringify(full))
  sqlite.prepare(
    `INSERT INTO backup_tasks (id, run_id, user_id, target_id, target_name, target_type, slot,
       done_files, files, bytes, status, error, warning, created_at)
     VALUES ('task', ?, 'user', 'target', 'Backup', 'webdav', 0, 0, 0, 0, 'running', NULL, NULL, ?)`,
  // 把一个任务的创建时间放到 5 秒前，便于断言收尾时算出了真实耗时。
  ).run(RUN_ID, Date.now() - 5000)
})
afterEach(() => { sqlite.close(); vi.unstubAllGlobals() })

const taskRow = () => sqlite.prepare(`SELECT * FROM backup_tasks WHERE id = 'task'`).get()
const runRow = () => sqlite.prepare(`SELECT * FROM backup_runs WHERE id = ?`).get(RUN_ID)

/** 把重试前的 20 秒等待短路掉（整轮的中止定时器照常保留）。 */
function skipRetryWait(): void {
  const realSetTimeout = globalThis.setTimeout
  vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => (
    ms === 20_000 ? (fn(), 0 as never) : realSetTimeout(fn, ms)
  ))
}

describe('chunked backup continuation', () => {
  /**
   * 卷 tar 的核心收益：一个上传步骤只发一次 PUT。
   * 散文件时代 70 篇笔记要 70 次请求，公网 WebDAV 上会拖到十几分钟。
   */
  it('packs every note into volumes instead of one request per file', async () => {
    const built = await plan(env)
    expect(built.volumes).toHaveLength(1)
    expect(built.volumes[0]!.indexes).toHaveLength(NOTE_COUNT)
    // 1 卷 + 1 次控制文件
    expect(planStepCount(built)).toBe(2)
  })

  it('finishes a 70-note backup across the volume steps', async () => {
    // 循环计数的是「还要继续」的次数：2 步 = 1 次继续 + 1 次收尾。
    let calls = 0
    while ((await runBackupChunk(env, RUN_ID)).more) {
      calls += 1
      expect(calls).toBeLessThan(20)
    }
    calls += 1

    // 一步一卷，最后一步传控制文件
    expect(calls).toBe(2)
    expect(uploads).toEqual(['part-001.tar', 'COMPLETE'])
    // COMPLETE 必须是最后一次上传，否则还原方会把半份备份当成完整快照。
    expect(uploads.at(-1)).toBe('COMPLETE')
    // 任务推进到全部完成就删掉，用户不会看到「永远进行中」。
    expect(taskRow()).toBeUndefined()

    const run = runRow()!
    expect(run.status).toBe('success')
    // 收尾时计划要清掉，避免长期占着几 MB 的 D1 行。
    expect(run.plan).toBeNull()
    // 耗时必须来自「建任务 → 任务收尾」，不能是写死的 0——否则界面会显示「0毫秒」。
    const detail = JSON.parse(String(run.detail)) as { ms: number }[]
    expect(detail[0]!.ms).toBeGreaterThanOrEqual(5000)
    // 登记与清理只在全部传完之后跑一次。
    expect(retentionCalls.record).toHaveBeenCalledOnce()
    expect(retentionCalls.prune).toHaveBeenCalledOnce()
  })

  /**
   * 清理失败不能把已经成功的备份改判为失败——那会让人以为没备份成、
   * 于是再跑一遍，白白多传一次。
   */
  it('keeps the backup successful when old-backup cleanup fails', async () => {
    retentionCalls.prune.mockRejectedValueOnce(new Error('Delete denied: HTTP 403'))

    while ((await runBackupChunk(env, RUN_ID)).more) {
      // 推到全部结束
    }

    const run = runRow()!
    expect(run.status).toBe('success')
    const detail = JSON.parse(String(run.detail)) as { ok: boolean; warning?: string }[]
    expect(detail[0]!.ok).toBe(true)
    expect(detail[0]!.warning).toContain('Delete denied')
  })

  /** 交付失败时不能登记成功，也不能触发清理。 */
  it('does not record or prune when delivery fails', async () => {
    const { webdavPutBatch } = await import('../src/worker/backup/webdav')
    vi.mocked(webdavPutBatch).mockRejectedValueOnce(new Error('Upload failed: HTTP 403'))

    while ((await runBackupChunk(env, RUN_ID)).more) {
      // 推到失败收尾
    }

    expect(retentionCalls.record).not.toHaveBeenCalled()
    expect(retentionCalls.prune).not.toHaveBeenCalled()
    expect(runRow()!.status).toBe('failed')
  })

  it('resumes from the recorded progress instead of restarting', async () => {
    await runBackupChunk(env, RUN_ID)
    const afterFirst = Number(taskRow()!.done_files)
    expect(afterFirst).toBeGreaterThan(0)

    const uploadedBefore = uploads.length
    await runBackupChunk(env, RUN_ID)
    // 第二批只传剩下的，不重传第一批。
    expect(uploads.length).toBeGreaterThan(uploadedBefore)
    expect(new Set(uploads).size).toBe(uploads.length)
  })

  /** 524 之后立刻重试会撞 423 锁：必须先等，且失败原文要进日志。 */
  it('waits and retries when the target is reported as locked', async () => {
    const { webdavPutBatch } = await import('../src/worker/backup/webdav')
    vi.mocked(webdavPutBatch).mockClear()
    vi.mocked(webdavPutBatch).mockRejectedValueOnce(
      new Error('Upload backups/20261212-000000-000/part-001.tar failed: HTTP 423 · Locked'),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    skipRetryWait()

    try {
      // 只推这一批：重试成功就算过，后面的控制文件步骤不影响这条断言。
      expect((await runBackupChunk(env, RUN_ID)).more).toBe(true)

      // 第一次失败 + 重试成功，各发一次 PUT。
      expect(webdavPutBatch).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenCalled()
      expect(uploads).toEqual(['part-001.tar'])
      expect(taskRow()!.error).toBeNull()
    } finally {
      vi.unstubAllGlobals()
      warn.mockRestore()
    }
  })

  /** 524（125 s 读超时）不该作废整轮：`done_files` 不前进，下一次闹钟从同一步重来。 */
  it('retries the failed step later instead of failing the whole run', async () => {
    const { webdavPutBatch } = await import('../src/worker/backup/webdav')
    vi.mocked(webdavPutBatch).mockClear()
    const timeout = new Error('Upload backups/20261212-000000-000/part-001.tar failed: HTTP 524 · error code: 524')
    // 本次调用内的重试也用完 ⇒ 这一步失败。
    vi.mocked(webdavPutBatch).mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    skipRetryWait()

    try {
      const first = await runBackupChunk(env, RUN_ID)
      // 还有活，但要等一会儿（给 Koofr 时间解锁）。
      expect(first).toEqual({ more: true, delayMs: 60_000 })
      expect(taskRow()!.status).toBe('running')
      expect(taskRow()!.done_files).toBe(0)
      expect(taskRow()!.attempts).toBe(1)

      // 下一次闹钟：从同一步重来并成功，计数清零。
      const second = await runBackupChunk(env, RUN_ID)
      expect(second).toEqual({ more: true, delayMs: 0 })
      expect(taskRow()!.done_files).toBe(1)
      expect(taskRow()!.attempts).toBe(0)
      expect(taskRow()!.error).toBeNull()
      expect(uploads).toEqual(['part-001.tar'])
    } finally {
      vi.unstubAllGlobals()
      warn.mockRestore()
    }
  })

  /** 重试次数有上限：一直失败就落到失败结局，不能无限重试。 */
  it('stops after the configured number of attempts', async () => {
    const { webdavPutBatch } = await import('../src/worker/backup/webdav')
    vi.mocked(webdavPutBatch).mockClear()
    vi.mocked(webdavPutBatch).mockRejectedValue(
      new Error('Upload backups/20261212-000000-000/part-001.tar failed: HTTP 524 · error code: 524'),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    skipRetryWait()

    try {
      while ((await runBackupChunk(env, RUN_ID)).more) {
        // 推到失败收尾
      }

      // 3 次步骤尝试 × 每次调用内 2 次 PUT。
      expect(webdavPutBatch).toHaveBeenCalledTimes(6)
      expect(runRow()!.status).toBe('failed')
      expect(JSON.parse(String(runRow()!.detail))[0].error).toContain('524')
    } finally {
      vi.unstubAllGlobals()
      warn.mockRestore()
    }
  })

  it('keeps the task when the plan is gone so the run is not silently lost', async () => {
    sqlite.prepare(`UPDATE backup_runs SET plan = NULL WHERE id = ?`).run(RUN_ID)
    const more = await runBackupChunk(env, RUN_ID)

    expect(more.more).toBe(false)
    expect(uploads).toHaveLength(0)
    expect(runRow()!.status).toBe('failed')
    expect(JSON.parse(String(runRow()!.detail))[0].error).toContain('plan expired')
  })
})
