import { downloadZip } from 'client-zip'
import type { ExportPlan, ExportPlanEntry } from '@shared/types'
import { api } from './api'

/**
 * 在浏览器里组装备份 ZIP。
 *
 * ZIP 每个条目都要 CRC32，线上实测约 6.5 ms/MiB，Free 计划的 10 ms 预算连 1 MiB 都不够。
 * 把组装放到用户机器上，服务端只剩清单与逐条下载，CPU 与文件大小解耦。
 */

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function fetchEntry(url: string): Promise<Response> {
  const response = await fetch(url, {
    headers: { 'X-Inkstone-Client': '1' },
    credentials: 'same-origin',
  })
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download a backup entry (HTTP ${response.status})`)
  }
  return response
}

/** 惰性生成条目：`client-zip` 消费到某条目时才 fetch，实测在途上限为 1。 */
async function* toInputs(entries: readonly ExportPlanEntry[]) {
  const lastModified = new Date()
  for (const entry of entries) {
    if ('inline' in entry) {
      const input = base64ToBytes(entry.inline)
      yield { name: entry.path, size: entry.bytes, lastModified, input }
      continue
    }
    const url = entry.kind === 'note' && entry.rev !== undefined
      ? `${entry.url}?path=${encodeURIComponent(entry.path)}`
      : entry.url
    yield { name: entry.path, size: entry.bytes, lastModified, input: await fetchEntry(url) }
  }
}

export interface BrowserExportResult {
  filename: string
  entryCount: number
}

/**
 * 下载整站备份。支持 File System Access 时边生成边写盘，内存占用与备份大小无关；
 * 否则退回 Blob，受浏览器内存限制。
 */
export async function downloadBackupInBrowser(plan: ExportPlan): Promise<BrowserExportResult> {
  const filename = `inkstone-backup-${plan.stamp}.zip`

  const picker = (window as Window & {
    showSaveFilePicker?: (options: {
      suggestedName: string
      types: Array<{ description: string; accept: Record<string, string[]> }>
    }) => Promise<FileSystemFileHandle>
  }).showSaveFilePicker

  if (picker) {
    let handle: FileSystemFileHandle
    try {
      handle = await picker({
        suggestedName: filename,
        types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }],
      })
    } catch (error) {
      // 用户取消选择位置：不是错误，直接放弃。
      if ((error as Error)?.name === 'AbortError') {
        return { filename, entryCount: 0 }
      }
      throw error
    }
    const writable = await handle.createWritable()
    try {
      await downloadZip(toInputs(plan.entries)).body!.pipeTo(writable)
    } catch (error) {
      await writable.abort().catch(() => {})
      throw error
    }
    return { filename, entryCount: plan.entries.length }
  }

  const blob = await downloadZip(toInputs(plan.entries)).blob()
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.append(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
  return { filename, entryCount: plan.entries.length }
}

/** 拉清单并组包。清单只有元数据，字节在组包时逐条取。 */
export async function exportBackup(): Promise<BrowserExportResult> {
  const plan = await api.transfer.plan()
  return downloadBackupInBrowser(plan)
}
