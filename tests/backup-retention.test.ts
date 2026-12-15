import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import type { TargetRow } from '../src/worker/backup/engine'
import {
  pruneOldBackups,
  recordSuccessfulBackup,
  type RemoteBackupLayout,
} from '../src/worker/backup/retention'

/**
 * 旧备份清理以**远端实际目录**为真相，不以 `backup_archives` 记账：
 * 记账会漂移（`retentionCount = 0` 期间的 run 从未登记，改成 7 后成了孤儿）。
 */

let sqlite: DatabaseSync
let db: D1Database
const target = {
  id: 'target',
  user_id: 'user',
  type: 'webdav',
  name: 'Test',
  config: '{"url":"https://dav.example.com/","prefix":"notes"}',
  updated_at: 1,
} as TargetRow

const stamp = (day: number) => `202610${String(day).padStart(2, '0')}-000000-000`
const runDir = (day: number) => `backups/${stamp(day)}`
const filesOf = (day: number, count = 3) =>
  Array.from({ length: count }, (_, index) => `${runDir(day)}/notes/n${index}.md`)

/**
 * 模拟远端。目录必须单独跟踪：真实 WebDAV 删空后目录仍在、仍会被 `listBackups` 列出，
 * 只按文件路径反推目录会让「空目录」凭空消失，测不出目录删除逻辑。
 */
function makeRemote(files: string[] = [], dirs: string[] = []) {
  const fileSet = new Set(files)
  const dirSet = new Set(dirs)
  const removed: string[] = []
  const layout: RemoteBackupLayout = {
    listBackups: async () => [...dirSet].filter((dir) => dir.startsWith('backups/') && !dir.slice(8).includes('/')),
    listFiles: async (dir) => [...fileSet].filter((path) => path.startsWith(`${dir}/`)),
    remove: async (path) => {
      removed.push(path)
      fileSet.delete(path)
      dirSet.delete(path)
    },
  }
  return { layout, removed, files: fileSet, dirs: dirSet }
}

function seedRemote(dayCount: number, filesPerDir = 3) {
  const files: string[] = []
  const dirs: string[] = []
  for (let day = 1; day <= dayCount; day++) {
    dirs.push(runDir(day))
    files.push(...filesOf(day, filesPerDir))
  }
  const remote = makeRemote(files, dirs)
  // 登记成「成功备份」：未登记的目录会被当成失败残骸先删、不占 keep
  // （见 pruneOldBackups 的孤儿判定），这里模拟正常历史。
  recordSeededRuns(dayCount)
  return remote
}

/** 把前 `dayCount` 天的目录都登记进 backup_archives。 */
function recordSeededRuns(dayCount: number) {
  const now = 1_760_000_000_000
  const insert = sqlite.prepare(
    `INSERT INTO backup_archives (user_id, target_id, destination, archive_path, archive_files, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  for (let day = 1; day <= dayCount; day++) {
    insert.run(target.user_id, target.id, 'dest', runDir(day), JSON.stringify(filesOf(day)), now + day)
  }
}

/** 反复调用直到没有剩余，模拟 DO 闹钟一轮轮推进。 */
async function pruneUntilDone(keep: number, remote: RemoteBackupLayout, maxRounds = 40) {
  let rounds = 0
  let deleted = 0
  for (; rounds < maxRounds; rounds++) {
    const result = await pruneOldBackups(db, target, keep, remote)
    deleted += result.deleted
    if (!result.more) return { rounds: rounds + 1, deleted }
  }
  throw new Error(`cleanup did not converge in ${maxRounds} rounds`)
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA_STATEMENTS.join(';'))
  sqlite.prepare(
    'INSERT INTO backup_targets (id, user_id, type, name, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)',
  ).run(target.id, target.user_id, target.type, 'Test', target.config)
  db = {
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
  } as unknown as D1Database
})
afterEach(() => { sqlite.close(); vi.unstubAllGlobals() })

const archiveRows = () =>
  sqlite.prepare('SELECT archive_path FROM backup_archives ORDER BY archive_path').all().map((r) => String(r.archive_path))

describe('recording a successful backup', () => {
  it('records the run directory with its file list', async () => {
    await recordSuccessfulBackup(db, target, { stamp: stamp(1), createdAt: new Date() }, runDir(1), [
      'manifest.json',
      'COMPLETE',
      'notes/a.md',
    ])
    const row = sqlite.prepare('SELECT archive_path, archive_files FROM backup_archives').get()!
    expect(row.archive_path).toBe(runDir(1))
    expect(JSON.parse(String(row.archive_files))).toEqual(['manifest.json', 'COMPLETE', 'notes/a.md'])
  })

  /** 之前 `keep <= 0` 时直接 return 不登记，导致改设置后这些 run 成了盲区。 */
  it('records runs even when cleanup is disabled', async () => {
    await recordSuccessfulBackup(db, target, { stamp: stamp(1), createdAt: new Date() }, runDir(1), filesOf(1).map((p) => p.slice(runDir(1).length + 1)))
    expect(archiveRows()).toEqual([runDir(1)])
  })

  it('skips recording when the target was removed during upload', async () => {
    sqlite.prepare('DELETE FROM backup_targets').run()
    await recordSuccessfulBackup(db, target, { stamp: stamp(1), createdAt: new Date() }, runDir(1), ['manifest.json'])
    expect(archiveRows()).toEqual([])
  })
})

describe('pruning old backups', () => {
  it('deletes every file of the excess run and the folder itself', async () => {
    const remote = seedRemote(3)
    await pruneUntilDone(2, remote.layout)

    expect(remote.removed.filter((path) => path !== runDir(1)).sort()).toEqual(filesOf(1).sort())
    expect(remote.removed).toContain(runDir(1))
  })

  it('never deletes a run that is within the keep window', async () => {
    const remote = seedRemote(3)
    await pruneUntilDone(1, remote.layout)
    expect(remote.files.has(`${runDir(3)}/notes/n0.md`)).toBe(true)
  })

  /**
   * 真机回归：13 个 68 文件的目录，删 6 个需要 400+ 个子请求，单次调用最多 50。
   * 清理必须能跨调用续跑，否则「立刻备份」永远清不完。
   */
  it('makes progress across many calls when the backlog is far larger than one call', async () => {
    const remote = seedRemote(13, 68)
    const { rounds, deleted } = await pruneUntilDone(7, remote.layout)

    expect(rounds).toBeGreaterThan(1)
    // 68 × 6 = 408 个数据文件 + 6 个目录。
    expect(deleted).toBe(414)
    expect(remote.files.size).toBe(68 * 7)
  })

  it('reports more work in a single call when the backlog does not fit', async () => {
    const remote = seedRemote(13, 68)
    const first = await pruneOldBackups(db, target, 7, remote.layout)

    expect(first.more).toBe(true)
    // 单次调用最多 50 个子请求，所以一轮不可能删完 400+。
    expect(first.deleted).toBeLessThan(50)
    expect(first.deleted).toBeGreaterThan(0)
  })

  /**
   * 失败残骸：远端有目录、但从未登记进 backup_archives。
   * 它们必须先删、且不占 keep 名额，否则会挤掉真正的历史备份。
   */
  it('deletes leftovers of failed runs without spending the keep window', async () => {
    const remote = seedRemote(3)
    // 两个比所有成功备份都新的残骸目录（只有零散文件，没有 COMPLETE）
    for (const dir of [runDir(8), runDir(9)]) {
      remote.dirs.add(dir)
      remote.files.add(`${dir}/notes/half.md`)
    }

    await pruneUntilDone(1, remote.layout)

    // 最新的**成功**备份必须还在，残骸全部消失
    expect(remote.dirs.has(runDir(3))).toBe(true)
    expect(remote.dirs.has(runDir(8))).toBe(false)
    expect(remote.dirs.has(runDir(9))).toBe(false)
    expect(remote.files.size).toBe(3)
  })

  /** 记账表为空时不能把远端所有目录当成残骸一次性删光。 */
  it('treats nothing as a leftover when there is no history to compare against', async () => {
    // 不调 seedRemote，手工造目录但不登记
    const files: string[] = []
    const dirs: string[] = []
    for (let day = 1; day <= 6; day++) {
      dirs.push(runDir(day))
      files.push(...filesOf(day))
    }
    const remote = makeRemote(files, dirs)
    expect(archiveRows()).toEqual([])

    await pruneUntilDone(5, remote.layout)

    expect(remote.dirs.size).toBe(5)
    expect(remote.files.size).toBe(15)
  })

  it('keeps everything when the remote has no more than keep', async () => {
    const remote = seedRemote(2)
    const result = await pruneOldBackups(db, target, 5, remote.layout)
    expect(result).toEqual({ deleted: 0, more: false })
    expect(remote.removed).toEqual([])
  })

  it('keeps everything when cleanup is disabled', async () => {
    const remote = seedRemote(5)
    const result = await pruneOldBackups(db, target, 0, remote.layout)
    expect(result).toEqual({ deleted: 0, more: false })
    expect(remote.removed).toEqual([])
  })

  it('never deletes paths outside the backup namespace', async () => {
    const remote = makeRemote([...filesOf(1), 'notes/keep-me.md', 'backups/random-folder/file.txt'])
    await pruneUntilDone(1, remote.layout)

    expect(remote.files.has('notes/keep-me.md')).toBe(true)
    expect(remote.files.has('backups/random-folder/file.txt')).toBe(true)
    expect(remote.removed.every((path) => path.startsWith('backups/'))).toBe(true)
  })

  it('removes the bookkeeping row of each pruned run', async () => {
    const remote = seedRemote(3)
    expect(archiveRows()).toEqual([runDir(1), runDir(2), runDir(3)])

    await pruneUntilDone(1, remote.layout)

    expect(archiveRows()).toEqual([runDir(3)])
  })
})
