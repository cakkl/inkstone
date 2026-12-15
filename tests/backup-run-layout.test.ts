import { describe, expect, it } from 'vitest'
import { backupRunDir, backupSnapshotFiles } from '../src/worker/backup/archive'
import type { BackupFile, Snapshot } from '../src/worker/backup/snapshot'

/**
 * 一次备份一个自包含目录：路径形如 `backups/<stamp>/`，
 * 内含卷 tar、清单与 `COMPLETE`，可以单独还原。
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
