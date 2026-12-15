import type { TargetRow } from './engine'

/** 清理是独立调用（续跑时由 DO 闹钟驱动），不占上传预算；50 的上限留余量给状态写入。 */
const CLEANUP_SUBREQUEST_BUDGET = 40
/**
 * 列一个 run 目录的子请求数（从清理预算里扣）。WebDAV 每层一个 PROPFIND、
 * S3 每页一次 ListObjects；实测 1–2 次，取 3 留余量。不计入会让「列目录 + 删文件」越限。
 */
const LIST_DIR_SUBREQUESTS = 3
const RUN_DIR_RE = /^backups\/\d{8}-\d{6}-\d{3}$/
const LEGACY_ZIP_RE = /^backups\/inkstone-backup-\d{8}-\d{6}-\d{3}\.zip$/

/** 远端备份根下的实际内容，由调用方按目标类型提供。 */
export interface RemoteBackupLayout {
  /** 列出备份根下所有 run 目录与遗留 ZIP（相对备份根，如 `backups/<stamp>`）。 */
  listBackups: () => Promise<string[]>
  /** 列出某个 run 目录下的全部文件（相对备份根）。 */
  listFiles: (dir: string) => Promise<string[]>
  /** 删除一个远端对象或目录（相对备份根）。目录在 S3 上不存在，实现方需容忍。 */
  remove: (path: string) => Promise<void>
}

export interface RetentionResult {
  /** 本轮删掉的对象数。 */
  deleted: number
  /** true 表示还有旧备份待清理，调用方应再排一次。 */
  more: boolean
}

/**
 * 记录本轮备份。以**远端实际目录**为真相，而不是本地 `backup_archives` 记账：
 * 记账会漂移——`retentionCount = 0`（全部保留）期间创建的 run 从未登记，
 * 用户后来改成 7，那些目录就成了永远找不到的孤儿。
 */
export async function recordSuccessfulBackup(
  db: D1Database,
  target: TargetRow,
  snapshot: { stamp: string; createdAt: Date },
  runDir: string,
  files: readonly string[],
): Promise<void> {
  const current = await db.prepare(
    `SELECT config FROM backup_targets WHERE user_id = ?1 AND id = ?2 AND enabled = 1`,
  ).bind(target.user_id, target.id).first<{ config: string }>()
  if (!current || current.config !== target.config) return

  await db.prepare(
    `INSERT OR REPLACE INTO backup_archives (user_id, target_id, destination, archive_path, archive_files, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
  ).bind(
    target.user_id,
    target.id,
    await destinationOf(target),
    runDir,
    JSON.stringify(files),
    snapshot.createdAt.getTime(),
  ).run()
}

/**
 * 删掉超出 `keep` 的旧备份，直到预算用完。每轮重新列远端，因此可重复执行、
 * 也能跨调用续跑（上轮删到一半中断，下轮从现状继续）；`keep <= 0` 表示全部保留。
 *
 * 失败的 run 会在远端留下半份目录，但从未登记进 `backup_archives`。
 * 这些残骸必须先删且**不占 keep 名额**——否则它们会挤掉真正的历史备份。
 */
export async function pruneOldBackups(
  db: D1Database,
  target: TargetRow,
  keep: number,
  remote: RemoteBackupLayout,
): Promise<RetentionResult> {
  if (!Number.isInteger(keep) || keep <= 0) return { deleted: 0, more: false }

  // 列顶层目录占一次子请求。
  let budget = CLEANUP_SUBREQUEST_BUDGET - 1
  const all = await remote.listBackups()

  const candidates = all.filter((path) => RUN_DIR_RE.test(path) || LEGACY_ZIP_RE.test(path))

  // 只有已经存在成功记录时才把「未登记的目录」当残骸：
  // 记账表被清空或换过配置时，不能一次性删光远端所有目录。
  const known = await db.prepare(
    `SELECT archive_path FROM backup_archives WHERE user_id = ?1 AND target_id = ?2`,
  ).bind(target.user_id, target.id).all<{ archive_path: string }>()
  const knownPaths = new Set(known.results.map((row) => row.archive_path))
  const orphanSet = knownPaths.size
    ? new Set(candidates.filter((path) => !knownPaths.has(path)))
    : new Set<string>()

  const orphans = [...orphanSet]
  const doomed = [
    ...orphans,
    // 成功备份按 stamp 倒序保留最新 `keep` 个。stamp 定长，字符串序即时间序。
    ...candidates
      .filter((path) => !orphanSet.has(path))
      .sort((a, b) => stampOf(b).localeCompare(stampOf(a)))
      .slice(keep),
  ]

  let deleted = 0

  for (const dir of doomed) {
    const legacyZip = LEGACY_ZIP_RE.test(dir)
    const leaves = legacyZip ? [dir] : await remote.listFiles(dir).catch(() => [])
    // 列目录本身也花子请求（WebDAV 每层一个 PROPFIND），必须从预算里扣。
    budget -= legacyZip ? 1 : LIST_DIR_SUBREQUESTS
    // 至少删一个：否则列目录太贵时会在这个目录上永久打转。
    if (budget <= 0) budget = 1

    // 完整删掉一个 run 需要 `文件数 + 1` 次操作（目录本身）。装不下就尽量删、
    // 剩下的留给下一次调用；这里报「已完成」会让空目录永远留在远端。
    const needed = leaves.length + (legacyZip ? 0 : 1)
    if (needed > budget) {
      for (const path of leaves) {
        if (budget <= 0) break
        await remote.remove(path)
        budget -= 1
        deleted++
      }
      return { deleted, more: true }
    }

    for (const path of leaves) {
      await remote.remove(path)
      budget -= 1
      deleted++
    }
    if (!legacyZip) {
      // WebDAV 的 DELETE 只删文件，空目录会一直留在远端并被后续每轮再次选中。
      // S3 没有目录概念，这次请求 404，实现方已容忍。
      await remote.remove(dir).catch(() => {})
      budget -= 1
      deleted++
    }
    await forgetArchive(db, target, dir)
  }

  return { deleted, more: false }
}

/** `backups/<stamp>` 或 `backups/inkstone-backup-<stamp>.zip` 里取出 stamp。 */
function stampOf(path: string): string {
  const match = /(\d{8}-\d{6}-\d{3})/.exec(path)
  return match ? match[1]! : path
}

async function forgetArchive(db: D1Database, target: TargetRow, archivePath: string): Promise<void> {
  await db.prepare(
    `DELETE FROM backup_archives WHERE user_id = ?1 AND target_id = ?2 AND archive_path = ?3`,
  ).bind(target.user_id, target.id, archivePath).run()
}

async function destinationOf(target: TargetRow): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${target.type}:${target.config}`),
  )
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
