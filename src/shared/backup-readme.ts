/** 备份 README.txt 文案。不放 locales 字典：取字典会把整份语言包拖进 Worker bundle。 */
import type { AppLocale } from './types'

export interface BackupReadmeCounts {
  stamp: string
  notes: number
  active: number
  archived: number
  trash: number
  attachments: number
}

/** 纯文本说明（text/plain）：不写 Markdown 语法，也不提「解压」或 ZIP。 */
export function backupReadmeText(locale: AppLocale, counts: BackupReadmeCounts): string {
  return locale === 'en-US' ? english(counts) : chinese(counts)
}

function chinese(counts: BackupReadmeCounts): string {
  return [
    'Inkstone Markdown 备份',
    '',
    `快照 (UTC)：${counts.stamp}`,
    `笔记总数：${counts.notes}`,
    `活动：${counts.active}`,
    `已归档：${counts.archived}`,
    `回收站：${counts.trash}`,
    `附件：${counts.attachments}`,
    '',
    '快照目录里包含：',
    '  manifest.json   笔记、附件与标签的元数据及校验和',
    '  README.txt      本说明',
    '  part-NNN.tar    备份数据卷，含笔记与附件；数据量大时会分成多个卷',
    '  COMPLETE        完成标记，内含 manifest.json 的 SHA-256',
    '',
    'notes/、archived/、trash/ 按文件夹层级分别存放活动、已归档和回收站中的笔记。',
    'attachments/ 存放被笔记引用的附件原始文件；文件名里的校验和用于避免重名冲突。',
    '',
    '还原方法：',
    '打开 Inkstone 的「设置 → 数据 → 选择备份文件夹」，选中整个快照目录（内含全部 part-NNN.tar、manifest.json 与 COMPLETE 的那一层），应用会自动处理其中的分卷。',
    '',
    '注意事项：',
    '- 必须选中整个快照目录，不能只选其中一个 part-NNN.tar。',
    '- 只有 COMPLETE 存在且其中的 manifest-sha256 与 manifest.json 一致时，这份快照才完整；缺少 COMPLETE 或校验对不上的快照会被跳过。',
    '',
  ].join('\n')
}

function english(counts: BackupReadmeCounts): string {
  return [
    'Inkstone Markdown backup',
    '',
    `Snapshot (UTC): ${counts.stamp}`,
    `Total notes: ${counts.notes}`,
    `Active: ${counts.active}`,
    `Archived: ${counts.archived}`,
    `Trash: ${counts.trash}`,
    `Attachments: ${counts.attachments}`,
    '',
    'Each snapshot folder contains:',
    '  manifest.json   metadata and checksums for notes, attachments and tags',
    '  README.txt      this file',
    '  part-NNN.tar    backup volumes holding notes and attachments (split into several volumes when large)',
    '  COMPLETE        completion marker with the SHA-256 of manifest.json',
    '',
    'notes/, archived/ and trash/ hold active, archived and trashed notes in their folder hierarchy.',
    'attachments/ holds the original bytes of referenced attachments; the checksum in each filename prevents collisions.',
    '',
    'To restore:',
    'In Inkstone open Settings -> Data -> Select backup folder and choose the whole snapshot folder (the level that contains every part-NNN.tar, manifest.json and COMPLETE). Inkstone handles the volumes for you.',
    '',
    'Notes:',
    '- Select the whole snapshot folder, never a single part-NNN.tar.',
    '- A snapshot is complete only when COMPLETE exists and its manifest-sha256 matches manifest.json; snapshots without COMPLETE or with a mismatching checksum are skipped.',
    '',
  ].join('\n')
}
