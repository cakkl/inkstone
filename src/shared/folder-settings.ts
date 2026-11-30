import type { Folder, FolderNoteSettings } from './types'
/**
 * 由「文件夹树 + 各自设置行」算出每个文件夹的生效值：没有设置行就是跟随父级。
 * 前后端共用同一份实现，避免本地乐观更新与服务端解析出现偏差。
 */
export function computeEffectiveFolderSettings(
  folders: readonly Pick<Folder, 'id' | 'parentId'>[],
  own: ReadonlyMap<string, FolderNoteSettings>,
): Map<string, FolderNoteSettings> {
  const parents = new Map(folders.map((folder) => [folder.id, folder.parentId]))
  const effective = new Map<string, FolderNoteSettings>()
  const resolving = new Set<string>()

  const resolve = (id: string): FolderNoteSettings | null => {
    const cached = effective.get(id)
    if (cached) return cached
    // 环保护：脏数据不该让界面卡死。
    if (resolving.has(id)) return null
    const ownSettings = own.get(id)
    if (ownSettings) {
      effective.set(id, ownSettings)
      return ownSettings
    }
    const parentId = parents.get(id) ?? null
    if (!parentId) return null
    resolving.add(id)
    const inherited = resolve(parentId)
    resolving.delete(id)
    if (inherited) effective.set(id, inherited)
    return inherited
  }

  for (const folder of folders) resolve(folder.id)
  return effective
}
