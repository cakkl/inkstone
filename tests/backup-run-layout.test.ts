import { describe, expect, it } from 'vitest'
import { backupRunDir, backupSnapshotFiles } from '../src/worker/backup/archive'
import { assertDeliveryFits } from '../src/worker/backup/common'
import type { BackupFile, Snapshot } from '../src/worker/backup/snapshot'

/**
 * 散文件备份：每个文件各发一次 PUT，所以文件数直接决定子请求数。
 * Workers Free 每次调用只有 50 个子请求，超限必须提前拒绝，
 * 否则会在目标上留下没有 `COMPLETE` 的半份备份。
 */

function file(path: string, kind: BackupFile['kind'], byteLength = 10): BackupFile {
  return {
    path,
    kind,
    byteLength,
    sha256: 'a'.repeat(64),
    contentType: 'text/plain',
    open: async () => new ReadableStream({ start(c) { c.close() } }),
  }
}

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  const note = file('notes/notes/a.md', 'note')
  return {
    payloadFiles: [note, file('README.txt', 'readme')],
    manifestFile: file('manifest.json', 'manifest'),
    completeFile: file('COMPLETE', 'complete'),
    noteCount: 1,
    attachmentCount: 0,
    bytes: 30,
    stamp: '20261212-010203-004',
    createdAt: new Date(),
    ...overrides,
  }
}

describe('backup run layout', () => {
  it('puts each run in its own directory so it can be restored alone', () => {
    expect(backupRunDir(snapshot())).toBe('backups/20261212-010203-004')
  })

  it('lists every file that has to be uploaded, without a ZIP', () => {
    const paths = backupSnapshotFiles(snapshot()).map((f) => f.path)
    expect(paths).toEqual(['notes/notes/a.md', 'README.txt', 'manifest.json', 'COMPLETE'])
    expect(paths.some((p) => p.endsWith('.zip'))).toBe(false)
  })

  it('keeps COMPLETE last so a partial run is recognizable', () => {
    // 还原方靠同目录下的 COMPLETE 判断备份是否完整，必须最后上传。
    const paths = backupSnapshotFiles(snapshot()).map((f) => f.path)
    expect(paths.at(-1)).toBe('COMPLETE')
  })
})

describe('delivery subrequest budget', () => {
  it('allows a run that fits in one invocation', () => {
    expect(() => assertDeliveryFits(40)).not.toThrow()
  })

  it('rejects a run that would exceed the per-invocation budget', () => {
    expect(() => assertDeliveryFits(41)).toThrow(/Workers Free plan/)
  })

  it('names the actual size so the user can act on it', () => {
    expect(() => assertDeliveryFits(120)).toThrow(/120 requests/)
  })
})
