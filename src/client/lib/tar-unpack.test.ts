import { describe, expect, it } from 'vitest'
import { buildTar } from '@shared/tar'
import { unpackBackupFiles } from './tar-unpack'

/**
 * 备份产物是每卷一份 tar；还原时先解包成普通文件，复用现有还原流程。
 * 多卷解到同一虚拟目录必须自然合并（路径不重叠）。
 */

const enc = (value: string) => new TextEncoder().encode(value)

function tarFile(name: string, entries: { path: string; body: string }[]): File {
  const bytes = buildTar(
    entries.map((entry) => ({ path: entry.path, data: enc(entry.body) })),
    1_765_800_000,
  )
  return new File([bytes as BlobPart], name, { type: 'application/x-tar' })
}

describe('unpackBackupFiles', () => {
  it('turns a tar volume into files that keep their archive paths', async () => {
    const files = await unpackBackupFiles([
      tarFile('part-001.tar', [
        { path: 'notes/中安金维/告警与推流/a.md', body: '# A' },
        { path: 'manifest.json', body: '{}' },
      ]),
    ])

    expect(files.map((file) => file.webkitRelativePath)).toEqual([
      'notes/中安金维/告警与推流/a.md',
      'manifest.json',
    ])
    expect(await files[0]!.text()).toBe('# A')
  })

  it('merges several volumes into one flat list', async () => {
    const files = await unpackBackupFiles([
      tarFile('part-001.tar', [{ path: 'notes/a.md', body: 'A' }]),
      tarFile('part-002.tar', [{ path: 'notes/b.md', body: 'B' }]),
    ])

    expect(files.map((file) => file.webkitRelativePath).sort()).toEqual(['notes/a.md', 'notes/b.md'])
  })

  it('passes non-tar files through untouched', async () => {
    const manifest = new File(['{}'], 'manifest.json')
    const files = await unpackBackupFiles([manifest])
    expect(files).toEqual([manifest])
  })

  it('passes through a .tar that is not actually a tar', async () => {
    const fake = new File([enc('not a tar at all')], 'part-001.tar')
    const files = await unpackBackupFiles([fake])
    // 交给后续流程报明确的错，而不是在这里静默丢掉
    expect(files).toEqual([fake])
  })

  it('preserves long CJK paths through the round trip', async () => {
    const longPath = `notes/${'很深的子目录'.repeat(6)}/超长笔记.md`
    const files = await unpackBackupFiles([tarFile('part-001.tar', [{ path: longPath, body: 'x' }])])
    expect(files[0]!.webkitRelativePath).toBe(longPath)
  })
})
