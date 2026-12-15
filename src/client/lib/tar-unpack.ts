import { readTar } from '@shared/tar'

/**
 * 把 tar 分卷拆成普通 `File`，交给现有的 `restoreMarkdownBackupFolder`。
 *
 * 备份产物是「每卷一份独立可解压的 tar」+ `manifest.json` + `COMPLETE`，而现有还原逻辑
 * 只认「一个文件夹里的一堆文件」—— 拆成同样形状就不必改还原逻辑。
 */

const TAR_MAGIC_OFFSET = 257

function looksLikeTar(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 512) return false
  const decoder = new TextDecoder()
  return decoder.decode(bytes.subarray(TAR_MAGIC_OFFSET, TAR_MAGIC_OFFSET + 5)) === 'ustar'
}

function isTarFile(file: File): boolean {
  return file.name.toLowerCase().endsWith('.tar')
}

/** 解包所有 tar 分卷，非 tar 文件原样保留。
 * 多卷路径互不重叠（备份时按条目切分），直接拼接即自然合并。
 */
export async function unpackBackupFiles(files: readonly File[]): Promise<File[]> {
  const out: File[] = []

  for (const file of files) {
    if (!isTarFile(file)) {
      out.push(file)
      continue
    }
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (!looksLikeTar(bytes)) {
      // 扩展名是 .tar 但内容不是 —— 原样交给后续流程，让它给出明确的报错。
      out.push(file)
      continue
    }
    for (const entry of readTar(bytes)) {
      const unpacked = new File([entry.data as BlobPart], entry.path.split('/').at(-1) ?? 'file')
      // 还原流程靠 `webkitRelativePath` 取归档内路径，File 构造器不接受它，只能在这里补。
      Object.defineProperty(unpacked, 'webkitRelativePath', { value: entry.path })
      out.push(unpacked)
    }
  }

  return out
}
