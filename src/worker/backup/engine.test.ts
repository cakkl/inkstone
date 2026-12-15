import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Env } from '../env'
import { runBackup, type TargetRow } from './engine'

/**
 * `runBackup` 只负责「拿快照 → 落库 → 启 DO」，一律走续跑路径。
 * 单发路径曾把整个备份塞进一个 HTTP 请求：PUT 几十秒、前端只有转圈，
 * 用户刷新导致请求取消而租约仍在，之后每次点击都是 409。
 */

const mocks = vi.hoisted(() => ({
  release: Object.assign(vi.fn(async () => {}), { renew: vi.fn(async () => true) }),
  payloadCount: { value: 1 },
  dbBatches: { value: 0 },
  activeTask: { value: false },
  runnerStart: vi.fn(),
  buildSnapshotFails: { value: false },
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
    buildSnapshot: vi.fn(async () => {
      if (mocks.buildSnapshotFails.value) throw new Error('snapshot failed')
      return {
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
      }
    }),
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.payloadCount.value = 1
  mocks.dbBatches.value = 0
  mocks.activeTask.value = false
  mocks.buildSnapshotFails.value = false
  mocks.runnerStart.mockResolvedValue(new Response(null, { status: 200 }))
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

it('returns running immediately and hands the work to the durable runner', async () => {
  const run = await runBackup(environment(), 'user', { trigger: 'manual' })

  expect(run.status).toBe('running')
  expect(run.finishedAt).toBeNull()
  // 落库 + 建任务行 + 存计划 + 启闹钟都必须在返回前完成，否则闹钟起来时找不到活。
  expect(mocks.dbBatches.value).toBeGreaterThan(0)
  expect(mocks.runnerStart).toHaveBeenCalledOnce()
  expect(String(mocks.runnerStart.mock.calls[0]![0])).toContain('backup-runner/start')
})

it('does the same for a scheduled backup', async () => {
  const run = await runBackup(environment(), 'user', { trigger: 'cron' })
  expect(run.status).toBe('running')
  expect(run.trigger).toBe('cron')
  expect(mocks.runnerStart).toHaveBeenCalledOnce()
})

/** 用户刷新后租约 / 任务行还在时，再点一次必须得到明确原因而不是重复发起。 */
it('refuses a second backup while a chunked run is unfinished', async () => {
  mocks.activeTask.value = true
  await expect(runBackup(environment(), 'user', { trigger: 'manual' })).rejects.toThrow(
    'A backup is still running',
  )
  expect(mocks.runnerStart).not.toHaveBeenCalled()
})

it('fails visibly when the deployment has no backup runner', async () => {
  const env = environment()
  delete (env as { BACKUP_RUNNER?: unknown }).BACKUP_RUNNER
  const run = await runBackup(env, 'user', { trigger: 'cron' })
  expect(run.status).toBe('failed')
  expect(run.results[0]?.error).toContain('Chunked backups are unavailable')
})

it('fails when the snapshot cannot be built', async () => {
  mocks.buildSnapshotFails.value = true
  const run = await runBackup(environment(), 'user', { trigger: 'manual' })
  expect(run.status).toBe('failed')
  expect(run.results[0]?.error).toContain('snapshot failed')
})

it('reports a failure instead of silently doing nothing when no target is enabled', async () => {
  const env = {
    ...environment(),
    DB: {
      prepare(sql: string) {
        return {
          bind() { return this },
          async all() { return { results: [] } },
          async first() {
            // `backup_tasks` 的「有没有进行中任务」查询必须返回空，否则会被当成 409。
            if (sql.includes('backup_tasks')) return null
            return { settings: '{}' }
          },
          async run() { return { meta: { changes: 1 } } },
        }
      },
      async batch() { return [] },
    },
  } as unknown as Env
  const run = await runBackup(env, 'user', { trigger: 'manual' })
  expect(run.status).toBe('failed')
  expect(run.results).toEqual([])
})

it('releases the lease even when the run fails to start', async () => {
  mocks.buildSnapshotFails.value = true
  await runBackup(environment(), 'user', { trigger: 'manual' })
  expect(mocks.release).toHaveBeenCalledOnce()
})
