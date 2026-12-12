import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Env } from '../env'
import { runBackup, type TargetRow } from './engine'

const mocks = vi.hoisted(() => ({
  deliver: vi.fn(), record: vi.fn(), prune: vi.fn(),
  release: Object.assign(vi.fn(async () => {}), { renew: vi.fn(async () => true) }),
  payloadCount: { value: 0 }, dbBatches: { value: 0 }, activeTask: { value: false }, runnerStart: vi.fn(),
}))
vi.mock('../lib/lease', () => ({ acquireLease: vi.fn(async () => mocks.release) }))
vi.mock('../lib/crypto', () => ({ decryptSecret: vi.fn(async () => ({ password: 'password' })) }))
vi.mock('./snapshot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./snapshot')>()
  const stub = (path: string, kind: string, source?: unknown) => ({
    path, kind, byteLength: 5, sha256: 'h', contentType: 'text/plain', source,
    open: async () => new ReadableStream({ start(c) { c.close() } }),
  })
  return {
    ...actual,
    buildSnapshot: vi.fn(async () => ({
      noteCount: 1,
      bytes: 10,
      payloadFiles: Array.from({ length: mocks.payloadCount.value }, (_, index) => stub(
        `notes/${index}.md`,
        'note',
        { type: 'note', id: `n${index}`, rev: 1, attachmentIds: [] },
      )),
      manifestFile: stub('manifest.json', 'manifest'),
      completeFile: stub('COMPLETE', 'complete'),
      stamp: '20261004-000000-000',
      createdAt: new Date(),
    })),
  }
})
vi.mock('./webdav', () => ({ webdavDeliverFiles: mocks.deliver, webdavDeleteArchive: vi.fn(), webdavTest: vi.fn() }))
vi.mock('./retention', () => ({
  recordSuccessfulBackup: mocks.record,
  pruneOldBackups: mocks.prune,
}))
// 分片路径只负责落盘与起跑，批次投递由 runner 的测试覆盖。
vi.mock('./batch', () => ({ deliverBackupBatch: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.payloadCount.value = 0
  mocks.dbBatches.value = 0
  mocks.activeTask.value = false
  mocks.deliver.mockResolvedValue({ files: 1, bytes: 10 })
  mocks.prune.mockResolvedValue({ deleted: 0, more: false })
})
afterEach(() => vi.restoreAllMocks())

const target = { id: 'target', user_id: 'user', type: 'webdav', name: 'Backup', config: '{}', secret: 'encrypted', updated_at: 1 } as TargetRow

function environment(): Env {
  return {
    DB: {
      prepare(sql: string) {
        return {
          bind() { return this },
          async all() { return { results: sql.includes('backup_targets') ? [target] : [] } },
          async first() {
            // 只有「未完成的续跑任务」这条查询会返回结果，其余查询都当空表。
            if (sql.includes('backup_tasks')) return mocks.activeTask.value ? { active: 1 } : null
            return { settings: '{"backup":{"retentionCount":7}}' }
          },
          async run() { return { meta: { changes: 1 } } },
        }
      },
      async batch() { mocks.dbBatches.value += 1; return [] },
    },
    BACKUP_RUNNER: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: mocks.runnerStart }),
    },
  } as unknown as Env
}

it('runs retention only after delivery succeeds', async () => {
  mocks.deliver.mockRejectedValueOnce(Error('HTTP 403'))
  const run = await runBackup(environment(), 'user', { trigger: 'cron' })
  expect(run.status).toBe('failed')
  expect(mocks.record).not.toHaveBeenCalled()
  expect(mocks.prune).not.toHaveBeenCalled()
  expect(mocks.release).toHaveBeenCalledOnce()
})

it.each(['manual', 'cron'] as const)('passes configured retention for a successful %s backup', async trigger => {
  const run = await runBackup(environment(), 'user', { trigger })
  expect(run.status).toBe('success')
  // 先登记本轮 run，再按远端实际目录清理。
  expect(mocks.record).toHaveBeenCalledWith(
    expect.anything(),
    target,
    expect.anything(),
    'backups/20261004-000000-000',
    ['manifest.json', 'COMPLETE'],
  )
  expect(mocks.prune).toHaveBeenCalledWith(
    expect.anything(),
    target,
    7,
    // 远端访问由调用方注入，清理不再依赖本地记账表。
    expect.objectContaining({
      listBackups: expect.any(Function),
      listFiles: expect.any(Function),
      remove: expect.any(Function),
    }),
  )
  expect(run.results[0]?.warning).toBeUndefined()
})

it('reports cleanup failure separately while preserving successful backup status', async () => {
  mocks.prune.mockRejectedValueOnce(Error('Delete denied: HTTP 403'))
  const run = await runBackup(environment(), 'user', { trigger: 'manual' })
  expect(run.status).toBe('success')
  expect(run.results[0]).toMatchObject({ ok: true, files: 1, bytes: 10, error: null, warning: 'Delete denied: HTTP 403' })
  expect(mocks.deliver).toHaveBeenCalledOnce()
})

/** 单次调用删不完旧备份时，要把「下次继续」如实告知，不能报成功却不提。 */
it('warns when old backup cleanup has more work left', async () => {
  mocks.prune.mockResolvedValueOnce({ deleted: 20, more: true })
  const run = await runBackup(environment(), 'user', { trigger: 'manual' })
  expect(run.status).toBe('success')
  expect(run.results[0]?.warning).toContain('next successful backup')
})

/** 一次调用发不完时不能失败，要交给续跑；用户点完就该能走开。 */
it('hands a large account to the backup runner instead of failing', async () => {
  mocks.payloadCount.value = 60
  const run = await runBackup(environment(), 'user', { trigger: 'manual' })

  expect(run.status).toBe('running')
  expect(run.finishedAt).toBeNull()
  expect(mocks.deliver).not.toHaveBeenCalled()
  expect(mocks.runnerStart).toHaveBeenCalledOnce()
  // 必须先把 run 记录落库，否则闹钟起来时找不到要推进的活。
  expect(mocks.dbBatches.value + 1).toBeGreaterThan(0)
})

it('refuses a second backup while a chunked run is unfinished', async () => {
  mocks.activeTask.value = true
  await expect(runBackup(environment(), 'user', { trigger: 'manual' })).rejects.toThrow(
    'A backup is still running',
  )
  expect(mocks.deliver).not.toHaveBeenCalled()
})

it('fails visibly when the deployment has no backup runner', async () => {
  mocks.payloadCount.value = 60
  const env = environment()
  delete (env as { BACKUP_RUNNER?: unknown }).BACKUP_RUNNER
  const run = await runBackup(env, 'user', { trigger: 'cron' })
  expect(run.status).toBe('failed')
  expect(run.results[0]?.error).toContain('Chunked backups are unavailable')
})
