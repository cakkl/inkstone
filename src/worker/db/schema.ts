/** Defines the idempotent final D1 schema initialized by every Worker isolate. */
import type { DatabaseState, Env } from '../env'
import { isTransientStorageError } from '../lib/errors'
import { getMeta, setMeta } from './metadata'

const BACKUP_ARCHIVES_TABLE = `CREATE TABLE IF NOT EXISTS backup_archives (
  user_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  archive_path TEXT NOT NULL,
  archive_files TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, target_id, destination, archive_path)
)`
const BACKUP_ARCHIVES_INDEX = `CREATE INDEX IF NOT EXISTS idx_backup_archives_retention
  ON backup_archives(user_id, target_id, destination, created_at DESC, archive_path DESC)`

export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    login TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    avatar_url TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'member',
    settings TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS folders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    parent_id TEXT,
    name TEXT NOT NULL,
    icon TEXT,
    color TEXT,
    position REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_folders_user ON folders(user_id, parent_id, position)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_unique_sibling
     ON folders(user_id, IFNULL(parent_id, ''), lower(name)) WHERE deleted_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    folder_id TEXT,
    title TEXT NOT NULL DEFAULT '',
    title_key TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    excerpt TEXT NOT NULL DEFAULT '',
    rev INTEGER NOT NULL DEFAULT 1,
    word_count INTEGER NOT NULL DEFAULT 0,
    char_count INTEGER NOT NULL DEFAULT 0,
    is_pinned INTEGER NOT NULL DEFAULT 0,
    is_starred INTEGER NOT NULL DEFAULT 0,
    is_archived INTEGER NOT NULL DEFAULT 0,
    position REAL NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_notes_user_updated
     ON notes(user_id, deleted_at, is_archived, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_notes_folder ON notes(user_id, folder_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_notes_starred ON notes(user_id, is_starred, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_notes_trash ON notes(user_id, deleted_at)`,
  `CREATE INDEX IF NOT EXISTS idx_notes_title_key
     ON notes(user_id, title_key, deleted_at, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_notes_user_id ON notes(user_id, id)`,

  `CREATE TABLE IF NOT EXISTS tags (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    color TEXT,
    is_manual INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_unique ON tags(user_id, name)`,
  `CREATE INDEX IF NOT EXISTS idx_tags_name_nocase ON tags(user_id, name COLLATE NOCASE)`,

  `CREATE TABLE IF NOT EXISTS note_tags (
    note_id TEXT NOT NULL,
    tag_id TEXT NOT NULL,
    PRIMARY KEY (note_id, tag_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_note_tags_tag ON note_tags(tag_id)`,

  `CREATE TABLE IF NOT EXISTS links (
    source_note_id TEXT NOT NULL,
    target_key TEXT NOT NULL,
    target_title TEXT NOT NULL,
    target_note_id TEXT,
    user_id TEXT NOT NULL,
    PRIMARY KEY (source_note_id, target_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_links_target ON links(user_id, target_key)`,
  `CREATE INDEX IF NOT EXISTS idx_links_target_note ON links(target_note_id)`,

  `CREATE TABLE IF NOT EXISTS note_versions (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_versions_note ON note_versions(note_id, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_versions_user ON note_versions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_versions_user_id ON note_versions(user_id, id)`,

  `CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    note_id TEXT,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    storage TEXT NOT NULL CHECK (storage IN ('r2', 'kv')),
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_attachments_user ON attachments(user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_attachments_user_sha ON attachments(user_id, sha256)`,
  `CREATE INDEX IF NOT EXISTS idx_attachments_note ON attachments(note_id)`,

  `CREATE TABLE IF NOT EXISTS attachment_cleanup (
    object_key TEXT PRIMARY KEY CHECK (object_key GLOB 'r2:?*' OR object_key GLOB 'kv:?*'),
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_attachment_cleanup_created
     ON attachment_cleanup(created_at, object_key)`,
  `CREATE INDEX IF NOT EXISTS idx_attachment_cleanup_user
     ON attachment_cleanup(user_id, created_at, object_key)`,

  `CREATE TABLE IF NOT EXISTS import_mappings (
    user_id TEXT NOT NULL,
    entity TEXT NOT NULL CHECK (entity IN ('note', 'attachment')),
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, entity, source_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_import_mappings_target
     ON import_mappings(user_id, entity, target_id)`,

  `CREATE TABLE IF NOT EXISTS backup_targets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config TEXT NOT NULL DEFAULT '{}',
    secret TEXT,
    last_run_at INTEGER,
    last_status TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_targets_user ON backup_targets(user_id, created_at)`,
  BACKUP_ARCHIVES_TABLE,
  BACKUP_ARCHIVES_INDEX,

  `CREATE TABLE IF NOT EXISTS backup_runs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    note_count INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    detail TEXT NOT NULL DEFAULT '[]',
    plan TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_runs_user ON backup_runs(user_id, started_at DESC, id DESC)`,

  // 大账号备份的续跑进度：每个目标一行，计划本身在 backup_runs.plan。
  `CREATE TABLE IF NOT EXISTS backup_tasks (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    target_name TEXT NOT NULL,
    target_type TEXT NOT NULL,
    slot INTEGER NOT NULL,
    done_files INTEGER NOT NULL DEFAULT 0,
    files INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'running',
    error TEXT,
    warning TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    phase TEXT NOT NULL DEFAULT 'upload',
    attempts INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_backup_tasks_run ON backup_tasks(run_id, slot)`,
  `CREATE INDEX IF NOT EXISTS idx_backup_tasks_user ON backup_tasks(user_id, created_at)`,

  `CREATE TABLE IF NOT EXISTS shares (
    slug TEXT PRIMARY KEY,
    note_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    password_hash TEXT,
    expires_at INTEGER,
    views INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_shares_note ON shares(note_id)`,
  `CREATE INDEX IF NOT EXISTS idx_shares_user_created ON shares(user_id, created_at DESC, slug DESC)`,

  `CREATE TABLE IF NOT EXISTS share_asset_sessions (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_share_asset_sessions_slug
     ON share_asset_sessions(slug)`,
  `CREATE INDEX IF NOT EXISTS idx_share_asset_sessions_expires
     ON share_asset_sessions(expires_at)`,

  `CREATE TABLE IF NOT EXISTS changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    op TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_changes_user ON changes(user_id, seq)`,

  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_expires_id ON sessions(expires_at, id)`,

  `CREATE TABLE IF NOT EXISTS login_attempts (
    key TEXT PRIMARY KEY,
    fails INTEGER NOT NULL DEFAULT 0,
    last_fail_at INTEGER NOT NULL,
    locked_until INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_login_attempts_last_fail ON login_attempts(last_fail_at)`,

  `CREATE TABLE IF NOT EXISTS totp_credentials (
    user_id TEXT PRIMARY KEY,
    secret_ciphertext TEXT NOT NULL,
    enabled_at INTEGER,
    pending_token_hash TEXT,
    pending_session_id TEXT,
    pending_expires_at INTEGER,
    recovery_generation TEXT NOT NULL DEFAULT '',
    last_used_step INTEGER,
    last_used_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS totp_recovery_codes (
    user_id TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    generation TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER,
    used_by TEXT,
    PRIMARY KEY (user_id, code_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_totp_recovery_codes_user
     ON totp_recovery_codes(user_id, generation, used_at)`,

  `CREATE TABLE IF NOT EXISTS totp_login_challenges (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    claimed_by TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_totp_challenges_user
     ON totp_login_challenges(user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_totp_challenges_expires
     ON totp_login_challenges(expires_at)`,

  `CREATE TABLE IF NOT EXISTS mcp_preferences (
    user_id TEXT PRIMARY KEY,
    write_enabled INTEGER NOT NULL DEFAULT 1 CHECK (write_enabled IN (0, 1)),
    trash_enabled INTEGER NOT NULL DEFAULT 0 CHECK (trash_enabled IN (0, 1)),
    updated_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS mcp_operations (
    user_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, operation_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_operations_created
     ON mcp_operations(created_at)`,

  `CREATE TABLE IF NOT EXISTS mcp_api_keys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL DEFAULT 'notes:read',
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_user
     ON mcp_api_keys(user_id, revoked_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_revoked
     ON mcp_api_keys(revoked_at)`,

  `CREATE TABLE IF NOT EXISTS ai_note_embeddings (
    user_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    model TEXT NOT NULL,
    vector BLOB NOT NULL,
    indexed_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, note_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ai_embeddings_indexed
     ON ai_note_embeddings(user_id, indexed_at)`,

  `CREATE TABLE IF NOT EXISTS ai_index_queue (
    user_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('embed', 'delete')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, note_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ai_index_queue_due
     ON ai_index_queue(user_id, created_at, note_id)`,

  `CREATE TABLE IF NOT EXISTS fts_index_queue (
    user_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('upsert', 'delete')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, note_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_fts_index_queue_due
     ON fts_index_queue(user_id, created_at, note_id)`,

  // 文件夹级笔记默认设置：每列都可空，NULL 表示「本文件夹不指定」，新建笔记时不写入。
  `CREATE TABLE IF NOT EXISTS folder_note_settings (
    folder_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    summary_enabled INTEGER,
    auto_mode TEXT,
    auto_generate INTEGER,
    ai_enabled INTEGER,
    ai_search_enabled INTEGER,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_folder_note_settings_user
     ON folder_note_settings(user_id, folder_id)`,
]

interface SchemaMigration {
  version: number
  statements: readonly string[]
  skipIfColumnExists?: { table: string; column: string }
}

const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  {
    // Explicit whitelist (not a regex over SCHEMA_STATEMENTS) so later
    // additions like mcp_api_keys can never be picked up accidentally.
    version: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version INTEGER PRIMARY KEY,
         applied_at INTEGER NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS mcp_preferences (
         user_id TEXT PRIMARY KEY,
         write_enabled INTEGER NOT NULL DEFAULT 1 CHECK (write_enabled IN (0, 1)),
         trash_enabled INTEGER NOT NULL DEFAULT 0 CHECK (trash_enabled IN (0, 1)),
         updated_at INTEGER NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS mcp_operations (
         user_id TEXT NOT NULL,
         operation_id TEXT NOT NULL,
         tool TEXT NOT NULL,
         request_hash TEXT NOT NULL,
         response_json TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         PRIMARY KEY (user_id, operation_id)
       )`,
      `CREATE INDEX IF NOT EXISTS idx_mcp_operations_created
         ON mcp_operations(created_at)`,
    ],
  },
  {
    // Only CREATE TABLE / INDEX statements: D1 does not reliably support
    // ALTER TABLE ADD COLUMN with constraints, so the AI search preference
    // lives in app_meta (key `ai-search-enabled:<userId>`) instead of a
    // new column on the pre-existing mcp_preferences table.
    version: 2,
    statements: [
      `CREATE TABLE IF NOT EXISTS mcp_api_keys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL DEFAULT 'notes:read',
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_user
         ON mcp_api_keys(user_id, revoked_at)`,
      `CREATE TABLE IF NOT EXISTS ai_note_embeddings (
        user_id TEXT NOT NULL,
        note_id TEXT NOT NULL,
        model TEXT NOT NULL,
        vector BLOB NOT NULL,
        indexed_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, note_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_ai_embeddings_indexed
         ON ai_note_embeddings(user_id, indexed_at)`,
      `CREATE TABLE IF NOT EXISTS ai_index_queue (
        user_id TEXT NOT NULL,
        note_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('embed', 'delete')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, note_id)
      )`,
    ],
  },
  {
    version: 3,
    statements: [
      `CREATE TABLE IF NOT EXISTS fts_index_queue (
        user_id TEXT NOT NULL,
        note_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('upsert', 'delete')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, note_id)
      )`,
    ],
  },
  {
    version: 4,
    statements: [
      `CREATE INDEX IF NOT EXISTS idx_fts_index_queue_due
         ON fts_index_queue(user_id, created_at, note_id)`,
    ],
  },
  {
    version: 5,
    skipIfColumnExists: { table: 'folders', column: 'color' },
    statements: [
      `ALTER TABLE folders ADD COLUMN color TEXT`,
    ],
  },
  {
    version: 6,
    skipIfColumnExists: { table: 'tags', column: 'is_manual' },
    statements: [
      `ALTER TABLE tags ADD COLUMN is_manual INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: 7,
    statements: [
      `CREATE INDEX IF NOT EXISTS idx_attachments_user_sha ON attachments(user_id, sha256)`,
    ],
  },
  {
    version: 8,
    statements: [
      `CREATE INDEX IF NOT EXISTS idx_ai_index_queue_due
         ON ai_index_queue(user_id, created_at, note_id)`,
    ],
  },
  {
    version: 9,
    statements: [
      `CREATE INDEX IF NOT EXISTS idx_attachment_cleanup_user
         ON attachment_cleanup(user_id, created_at, object_key)`,
    ],
  },
  {
    version: 10,
    statements: [
      `CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_revoked
         ON mcp_api_keys(revoked_at)`,
    ],
  },
  {
    version: 11,
    statements: [
      `CREATE TABLE IF NOT EXISTS totp_credentials (
        user_id TEXT PRIMARY KEY,
        secret_ciphertext TEXT NOT NULL,
        enabled_at INTEGER,
        pending_token_hash TEXT,
        pending_session_id TEXT,
        pending_expires_at INTEGER,
        recovery_generation TEXT NOT NULL DEFAULT '',
        last_used_step INTEGER,
        last_used_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS totp_recovery_codes (
        user_id TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        generation TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        used_at INTEGER,
        used_by TEXT,
        PRIMARY KEY (user_id, code_hash)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_totp_recovery_codes_user
         ON totp_recovery_codes(user_id, generation, used_at)`,
      `CREATE TABLE IF NOT EXISTS totp_login_challenges (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        claimed_by TEXT,
        created_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_totp_challenges_user
         ON totp_login_challenges(user_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_totp_challenges_expires
         ON totp_login_challenges(expires_at)`,
    ],
  },
  {
    version: 12,
    statements: [
      `DROP INDEX IF EXISTS idx_versions_note`,
      `CREATE INDEX idx_versions_note ON note_versions(note_id, created_at DESC, id DESC)`,
      `DROP INDEX IF EXISTS idx_runs_user`,
      `CREATE INDEX idx_runs_user ON backup_runs(user_id, started_at DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_notes_user_id ON notes(user_id, id)`,
      `CREATE INDEX IF NOT EXISTS idx_tags_name_nocase ON tags(user_id, name COLLATE NOCASE)`,
      `CREATE INDEX IF NOT EXISTS idx_versions_user ON note_versions(user_id)`,
    ],
  },
  {
    version: 13,
    statements: [BACKUP_ARCHIVES_TABLE, BACKUP_ARCHIVES_INDEX],
  },
  {
    // 补复合索引：单列索引无法支撑 (user_id,id) 翻页与 (expires_at,id) 排序。
    version: 14,
    statements: [
      `CREATE INDEX IF NOT EXISTS idx_versions_user_id ON note_versions(user_id, id)`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_expires_id ON sessions(expires_at, id)`,
    ],
  },
  {
    // AI 摘要：正文之外的附属内容，不改动 notes 行。
    version: 15,
    statements: [
      `CREATE TABLE IF NOT EXISTS note_summaries (
        note_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        summary_origin TEXT NOT NULL DEFAULT 'ai',
        summary_language TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        summary_status TEXT NOT NULL DEFAULT 'current',
        model TEXT,
        prompt_version TEXT,
        generated_at INTEGER,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_note_summaries_user
         ON note_summaries(user_id, updated_at DESC)`,
      `CREATE TABLE IF NOT EXISTS ai_summary_usage_daily (
        user_id TEXT NOT NULL,
        date_utc TEXT NOT NULL,
        model TEXT NOT NULL,
        request_count INTEGER NOT NULL DEFAULT 0,
        success_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        neurons REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, date_utc, model)
      )`,
    ],
  },
  {
    // 草稿与历史：用户改过的摘要不能被后台自动覆盖，只能先进草稿待确认。
    version: 16,
    statements: [
      `CREATE TABLE IF NOT EXISTS note_summary_drafts (
        note_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        draft_text TEXT NOT NULL,
        operation TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        base_updated_at INTEGER,
        model TEXT,
        prompt_version TEXT,
        created_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_note_summary_drafts_user
         ON note_summary_drafts(user_id, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS note_summary_versions (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        summary_origin TEXT NOT NULL,
        summary_language TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        operation TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_note_summary_versions_note
         ON note_summary_versions(note_id, created_at DESC, id DESC)`,
    ],
  },
  {
    // 自动摘要队列：每篇笔记一条，重复修改只更新时间，不叠加任务。
    version: 17,
    statements: [
      `CREATE TABLE IF NOT EXISTS note_summary_queue (
        note_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        available_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_until INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_note_summary_queue_due
         ON note_summary_queue(status, available_at, note_id)`,
    ],
  },
  {
    // 单篇策略单独存：没有摘要的笔记也要能提前标记「不要 AI 摘要」。
    version: 18,
    statements: [
      `CREATE TABLE IF NOT EXISTS note_summary_settings (
        note_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        auto_mode TEXT NOT NULL DEFAULT 'inherit',
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    // 摘要本体与 AI 解耦：summary_enabled 为 NULL 表示「未设置」，按内容/自动生成推导；
    // auto_mode 收窄为「这篇是否允许 AI 摘要」，auto_generate 控制单篇自动生成。
    version: 19,
    statements: [
      `ALTER TABLE note_summary_settings ADD COLUMN summary_enabled INTEGER`,
      `ALTER TABLE note_summary_settings ADD COLUMN auto_generate INTEGER`,
      // 已有摘要的笔记回填为「开启」，避免升级后摘要突然消失。
      `UPDATE note_summary_settings SET summary_enabled = 1 WHERE note_id IN (SELECT note_id FROM note_summaries)`,
    ],
  },  {
    // 分享页默认附带摘要，可由分享设置关闭。
    version: 21,
    statements: [
      `ALTER TABLE shares ADD COLUMN include_summary INTEGER NOT NULL DEFAULT 1`,
    ],
  },
  {
    // 谱系与 origin 分离：evolved=1 表示这份摘要含用户演化出来的口径，自动生成要接着补充而非推翻。
    version: 20,
    statements: [
      `ALTER TABLE note_summaries ADD COLUMN summary_evolved INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE note_summaries ADD COLUMN refine_count INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE note_summaries ADD COLUMN last_fresh_at INTEGER`,
      // 手写摘要天然是用户口径。
      `UPDATE note_summaries SET summary_evolved = 1 WHERE summary_origin = 'user'`,
    ],
  },
  {
    // 单篇设置现在也管 AI 总开关与语义索引，表名随之改掉；旧库靠 RENAME 迁移。
    // skipIfColumnExists 让重复启动跳过整批：已改名的库列已存在。
    version: 22,
    statements: [
      `ALTER TABLE note_summary_settings RENAME TO note_ai_settings`,
      `ALTER TABLE note_ai_settings ADD COLUMN ai_enabled INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE note_ai_settings ADD COLUMN ai_search_enabled INTEGER NOT NULL DEFAULT 1`,
    ],
    skipIfColumnExists: { table: 'note_ai_settings', column: 'ai_enabled' },
  },
  {
    // 备份从「单个 ZIP」改为「每次运行一个目录」，清理旧备份需要知道目录里有哪些文件。
    version: 23,
    statements: [`ALTER TABLE backup_archives ADD COLUMN archive_files TEXT`],
    skipIfColumnExists: { table: 'backup_archives', column: 'archive_files' },
  },
  {
    // 散文件备份为每个文件发一次 PUT，大账号必须跨调用续跑，
    // 因此把「要传哪些文件 + 传到哪了」落盘。
    version: 24,
    statements: [
      `CREATE TABLE IF NOT EXISTS backup_tasks (
         id TEXT PRIMARY KEY,
         run_id TEXT NOT NULL,
         user_id TEXT NOT NULL,
         target_id TEXT NOT NULL,
         target_name TEXT NOT NULL,
         target_type TEXT NOT NULL,
         slot INTEGER NOT NULL,
         done_files INTEGER NOT NULL DEFAULT 0,
         files INTEGER NOT NULL DEFAULT 0,
         bytes INTEGER NOT NULL DEFAULT 0,
         status TEXT NOT NULL DEFAULT 'running',
         error TEXT,
         warning TEXT,
         created_at INTEGER NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS idx_backup_tasks_run ON backup_tasks(run_id, slot)`,
      `CREATE INDEX IF NOT EXISTS idx_backup_tasks_user ON backup_tasks(user_id, created_at)`,
    ],
  },
  {
    // 大账号的备份计划按 run 存一份，任务行只记「传到第几个」，
    // 否则每个目标都要重复存一整份计划（几 MB × 目标数）。
    version: 25,
    statements: [`ALTER TABLE backup_runs ADD COLUMN plan TEXT`],
    skipIfColumnExists: { table: 'backup_runs', column: 'plan' },
  },
  {
    // 分片备份的耗时只能按「建任务 → 任务收尾」算，否则结果里的时长是 0。
    version: 26,
    statements: [`ALTER TABLE backup_tasks ADD COLUMN finished_at INTEGER`],
    skipIfColumnExists: { table: 'backup_tasks', column: 'finished_at' },
  },
  {
    // 旧备份清理也要跨调用续跑：删掉 6 个 68 文件的旧目录需要 400+ 个子请求，
    // 单次调用最多 50 个，所以任务分「上传」与「清理」两个阶段。
    version: 27,
    statements: [`ALTER TABLE backup_tasks ADD COLUMN phase TEXT NOT NULL DEFAULT 'upload'`],
    skipIfColumnExists: { table: 'backup_tasks', column: 'phase' },
  },
  {
    // 单步失败不再作废整轮：记这一步连续失败几次（成功后清零），`updated_at` 用于判定
    // 「还在重试的任务」而非「卡死的遗留」。
    // 版本号跳过 28：预览库被一次未合并实验占了 28，撞号会被 `applied.has(version)` 跳过。
    version: 29,
    statements: [
      `ALTER TABLE backup_tasks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE backup_tasks ADD COLUMN updated_at INTEGER`,
    ],
    skipIfColumnExists: { table: 'backup_tasks', column: 'attempts' },
  },
]

const FTS_STATEMENT = `CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  note_id,
  user_id UNINDEXED,
  title,
  body,
  tokenize = "unicode61 remove_diacritics 2"
)`

const DATABASE_STATE_KEY = 'database-state-v1'

const TABLE_SCHEMA_STATEMENTS = SCHEMA_STATEMENTS.filter((statement) =>
  /^\s*CREATE TABLE IF NOT EXISTS/.test(statement),
)
const INDEX_SCHEMA_STATEMENTS = SCHEMA_STATEMENTS.filter((statement) =>
  /^\s*CREATE (?:UNIQUE )?INDEX IF NOT EXISTS/.test(statement),
)

const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  app_meta: ['key', 'value'],
  schema_migrations: ['version', 'applied_at'],
  users: ['id', 'username', 'password_hash', 'login', 'name', 'avatar_url', 'role', 'settings', 'created_at', 'last_seen_at'],
  folders: ['id', 'user_id', 'parent_id', 'name', 'icon', 'color', 'position', 'created_at', 'updated_at', 'deleted_at'],
  notes: ['id', 'user_id', 'folder_id', 'title', 'title_key', 'content', 'excerpt', 'rev', 'word_count', 'char_count', 'is_pinned', 'is_starred', 'is_archived', 'position', 'content_hash', 'created_at', 'updated_at', 'deleted_at'],
  tags: ['id', 'user_id', 'name', 'color', 'is_manual', 'created_at'],
  note_tags: ['note_id', 'tag_id'],
  links: ['source_note_id', 'target_key', 'target_title', 'target_note_id', 'user_id'],
  note_versions: ['id', 'note_id', 'user_id', 'title', 'content', 'size', 'created_at'],
  attachments: ['id', 'user_id', 'note_id', 'filename', 'mime', 'size', 'sha256', 'width', 'height', 'storage', 'created_at'],
  attachment_cleanup: ['object_key', 'user_id', 'created_at'],
  import_mappings: ['user_id', 'entity', 'source_id', 'target_id', 'updated_at'],
  backup_targets: ['id', 'user_id', 'type', 'name', 'enabled', 'config', 'secret', 'last_run_at', 'last_status', 'last_error', 'created_at', 'updated_at'],
  backup_archives: ['user_id', 'target_id', 'destination', 'archive_path', 'archive_files', 'created_at'],
  backup_tasks: ['id', 'run_id', 'user_id', 'target_id', 'target_name', 'target_type', 'slot',
    'done_files', 'files', 'bytes', 'status', 'error', 'warning', 'created_at', 'finished_at', 'phase',
    'attempts', 'updated_at'],
  backup_runs: ['id', 'user_id', 'trigger', 'status', 'started_at', 'finished_at', 'note_count', 'file_count', 'bytes', 'detail', 'plan'],
  shares: ['slug', 'note_id', 'user_id', 'password_hash', 'expires_at', 'views', 'created_at', 'include_summary'],
  share_asset_sessions: ['id', 'slug', 'password_hash', 'expires_at', 'created_at'],
  changes: ['seq', 'user_id', 'entity', 'entity_id', 'op', 'at'],
  sessions: ['id', 'user_id', 'expires_at', 'created_at'],
  login_attempts: ['key', 'fails', 'last_fail_at', 'locked_until'],
  totp_credentials: ['user_id', 'secret_ciphertext', 'enabled_at', 'pending_token_hash', 'pending_session_id', 'pending_expires_at', 'recovery_generation', 'last_used_step', 'last_used_by', 'created_at', 'updated_at'],
  totp_recovery_codes: ['user_id', 'code_hash', 'generation', 'created_at', 'used_at', 'used_by'],
  totp_login_challenges: ['id', 'user_id', 'expires_at', 'claimed_by', 'created_at'],
  mcp_preferences: ['user_id', 'write_enabled', 'trash_enabled', 'updated_at'],
  mcp_operations: ['user_id', 'operation_id', 'tool', 'request_hash', 'response_json', 'created_at'],
  mcp_api_keys: ['id', 'user_id', 'name', 'key_hash', 'scopes', 'created_at', 'last_used_at', 'revoked_at'],
  ai_note_embeddings: ['user_id', 'note_id', 'model', 'vector', 'indexed_at'],
  ai_index_queue: ['user_id', 'note_id', 'kind', 'created_at'],
  fts_index_queue: ['user_id', 'note_id', 'kind', 'created_at'],
  note_summaries: ['note_id', 'user_id', 'summary_text', 'summary_origin', 'summary_language', 'source_hash', 'summary_status', 'model', 'prompt_version', 'generated_at', 'updated_at', 'summary_evolved', 'refine_count', 'last_fresh_at'],
  ai_summary_usage_daily: ['user_id', 'date_utc', 'model', 'request_count', 'success_count', 'failure_count', 'input_tokens', 'output_tokens', 'neurons'],
  note_summary_drafts: ['note_id', 'user_id', 'draft_text', 'operation', 'source_hash', 'base_updated_at', 'model', 'prompt_version', 'created_at'],
  note_summary_versions: ['id', 'note_id', 'user_id', 'summary_text', 'summary_origin', 'summary_language', 'source_hash', 'operation', 'created_at'],
  note_summary_queue: ['note_id', 'user_id', 'source_hash', 'status', 'available_at', 'attempts', 'lease_until', 'last_error', 'created_at', 'updated_at'],
  note_ai_settings: ['note_id', 'user_id', 'auto_mode', 'updated_at', 'summary_enabled', 'auto_generate', 'ai_enabled', 'ai_search_enabled'],
  folder_note_settings: ['folder_id', 'user_id', 'summary_enabled', 'auto_mode', 'auto_generate', 'ai_enabled', 'ai_search_enabled', 'updated_at'],
} as const

const REQUIRED_TABLES = [
  'app_meta',
  'schema_migrations',
  'users',
  'folders',
  'notes',
  'tags',
  'note_tags',
  'links',
  'note_versions',
  'attachments',
  'attachment_cleanup',
  'import_mappings',
  'backup_targets',
  'backup_archives',
  'backup_runs',
  'backup_tasks',
  'shares',
  'share_asset_sessions',
  'changes',
  'sessions',
  'login_attempts',
  'totp_credentials',
  'totp_recovery_codes',
  'totp_login_challenges',
  'mcp_preferences',
  'mcp_operations',
  'mcp_api_keys',
  'ai_note_embeddings',
  'ai_index_queue',
  'fts_index_queue',
  'note_summaries',
  'ai_summary_usage_daily',
  'note_summary_drafts',
  'note_summary_versions',
  'note_summary_queue',
  'note_ai_settings',
  'folder_note_settings',
] as const

const REQUIRED_INDEXES = [
  'idx_folders_user',
  'idx_folders_unique_sibling',
  'idx_notes_user_updated',
  'idx_notes_folder',
  'idx_notes_starred',
  'idx_notes_trash',
  'idx_notes_title_key',
  'idx_notes_user_id',
  'idx_tags_unique',
  'idx_tags_name_nocase',
  'idx_note_tags_tag',
  'idx_links_target',
  'idx_links_target_note',
  'idx_versions_note',
  'idx_versions_user',
  'idx_versions_user_id',
  'idx_attachments_user',
  'idx_attachments_user_sha',
  'idx_attachments_note',
  'idx_attachment_cleanup_created',
  'idx_attachment_cleanup_user',
  'idx_import_mappings_target',
  'idx_targets_user',
  'idx_backup_archives_retention',
  'idx_runs_user',
  'idx_shares_note',
  'idx_shares_user_created',
  'idx_share_asset_sessions_slug',
  'idx_share_asset_sessions_expires',
  'idx_changes_user',
  'idx_sessions_user',
  'idx_sessions_expires',
  'idx_sessions_expires_id',
  'idx_login_attempts_last_fail',
  'idx_totp_recovery_codes_user',
  'idx_totp_challenges_user',
  'idx_totp_challenges_expires',
  'idx_mcp_operations_created',
  'idx_mcp_api_keys_user',
  'idx_mcp_api_keys_revoked',
  'idx_ai_embeddings_indexed',
  'idx_ai_index_queue_due',
  'idx_fts_index_queue_due',
  'idx_note_summaries_user',
  'idx_note_summary_drafts_user',
  'idx_note_summary_versions_note',
  'idx_note_summary_queue_due',
  'idx_folder_note_settings_user',
] as const


// 只缓存已完成的状态，不缓存 promise：workerd 规定 promise 只能在其创建请求内 settle，
// 复用别的请求创建的未完成 promise 会让后续请求永远挂住。
const initializedState = new WeakMap<D1Database, DatabaseState>()

export async function initializeDatabase(env: Env): Promise<DatabaseState> {
  const ready = initializedState.get(env.DB)
  if (ready) return ready

  // 失败不写缓存（下一个请求会重跑幂等迁移）；瞬时故障在本次请求内重试一次。
  for (let attempt = 1; ; attempt += 1) {
    try {
      const state = await createSchema(env.DB)
      initializedState.set(env.DB, state)
      return state
    } catch (error) {
      if (attempt >= 2 || !isTransientStorageError(error)) throw error
    }
  }
}

async function createSchema(db: D1Database): Promise<DatabaseState> {
  const stored = await readStoredDatabaseState(db)
  if (stored) return stored

  const initialized = await db
    .prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'users'`)
    .first<{ present: number }>()
  if (!initialized) {
    await withPhase('schema', () => db.batch(SCHEMA_STATEMENTS.map((statement) => db.prepare(statement))))
  } else {
    // Existing installations must converge additively. CREATE IF NOT EXISTS
    // never rewrites user data; running table creation before indexes also
    // lets a partially initialized database recover missing feature tables.
    await withPhase('tables', () => db.batch(TABLE_SCHEMA_STATEMENTS.map((statement) => db.prepare(statement))))
  }
  await withPhase('migrations', () => applyMigrations(db))
  if (initialized) {
    await withPhase('indexes', () => db.batch(INDEX_SCHEMA_STATEMENTS.map((statement) => db.prepare(statement))))
  }
  await withPhase('verify', () => assertFinalSchema(db))

  let state: DatabaseState
  try {
    await db.prepare(FTS_STATEMENT).run()
    await upgradeFtsIdentifiers(db)
    state = { ftsEnabled: true }
  } catch (error) {
    console.warn(
      '[inkstone] Full-text index initialization or upgrade failed; search will use LIKE:',
      error instanceof Error ? error.message : error,
    )
    state = { ftsEnabled: false }
  }
  if (state.ftsEnabled) {
    await withPhase('state', () => setMeta(db, DATABASE_STATE_KEY, JSON.stringify({
      schema: schemaFingerprint(),
      ftsEnabled: true,
    })))
  }
  return state
}

/** D1 偶发抛出无 message 的错误（线上只剩堆栈），这里补上阶段名；有 message 的原样抛出。 */
async function withPhase<T>(phase: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof Error && error.message) throw error
    const reason = error instanceof Error ? error.name : String(error)
    throw new Error(`[db-init:${phase}] ${reason || 'unknown error'}`, { cause: error })
  }
}

async function upgradeFtsIdentifiers(db: D1Database): Promise<void> {
  const table = await db.prepare(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'`,
  ).first<{ sql: string }>()
  if (!table || !/note_id\s+UNINDEXED/i.test(table.sql)) return
  // Keep the existing indexed text and rowids. The batch either replaces the
  // complete index or rolls back, including when an old installation retries.
  await db.batch([
    db.prepare(FTS_STATEMENT.replace('notes_fts', 'notes_fts_identifiers')),
    db.prepare(`INSERT INTO notes_fts_identifiers (rowid, note_id, user_id, title, body)
      SELECT rowid, note_id, user_id, title, body FROM notes_fts`),
    db.prepare(`DROP TABLE notes_fts`),
    db.prepare(`ALTER TABLE notes_fts_identifiers RENAME TO notes_fts`),
  ])
}

async function applyMigrations(db: D1Database): Promise<void> {
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version INTEGER PRIMARY KEY,
       applied_at INTEGER NOT NULL
     )`,
  ).run()
  const { results } = await db.prepare(`SELECT version FROM schema_migrations`).all<{ version: number }>()
  const applied = new Set(results.map((row) => row.version))

  for (const migration of SCHEMA_MIGRATIONS) {
    if (applied.has(migration.version)) continue
    let migrationStatements = migration.statements
    if (migration.skipIfColumnExists) {
      const { table, column } = migration.skipIfColumnExists
      const { results: columns } = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()
      if (columns.some((entry) => entry.name === column)) migrationStatements = []
    }
    const statements = migrationStatements.map((statement) => db.prepare(statement))
    statements.push(
      db.prepare(`INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?1, ?2)`)
        .bind(migration.version, Date.now()),
    )
    try {
      await db.batch(statements)
    } catch (error) {
      // 多个 isolate 冷启动会并发跑同一批迁移；D1 的 batch 是事务，重放时 ALTER 会报
      // duplicate column。这说明另一个实例已落地，补写版本记录即可，不能让整站 500。
      if (!isAlreadyAppliedError(error)) throw error
      await db.prepare(`INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?1, ?2)`)
        .bind(migration.version, Date.now())
        .run()
    }
  }
}

// 迁移在旧库上重跑时，表/列往往已经就位；只要错误是这个形状就当作已应用。
// `no such table` 用于「表已被改名的旧迁移」这种残留语句。
const ALREADY_APPLIED_PATTERN = /duplicate column name|already exists|no such table/i

function isAlreadyAppliedError(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string' ? error : ''
  return ALREADY_APPLIED_PATTERN.test(message)
}

async function readStoredDatabaseState(db: D1Database): Promise<DatabaseState | null> {
  try {
    const raw = await getMeta(db, DATABASE_STATE_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as { schema?: unknown; ftsEnabled?: unknown }
    if (value.schema !== schemaFingerprint() || value.ftsEnabled !== true) return null
    return { ftsEnabled: true }
  } catch {
    return null
  }
}

function schemaFingerprint(): string {
  const migrationSource = SCHEMA_MIGRATIONS.map((migration) => JSON.stringify({
    version: migration.version,
    statements: migration.statements,
    skipIfColumnExists: migration.skipIfColumnExists ?? null,
  }))
  const source = [...SCHEMA_STATEMENTS, FTS_STATEMENT, ...migrationSource].join('\n')
  let hash = 0x811c9dc5
  for (let index = 0; index < source.length; index++) {
    hash = Math.imul(hash ^ source.charCodeAt(index), 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

async function assertFinalSchema(db: D1Database): Promise<void> {
  const { results: tableRows } = await db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all<{ name: string }>()
  const tables = new Set(tableRows.map((row) => row.name))
  const missingTables = REQUIRED_TABLES.filter((table) => !tables.has(table))
  if (missingTables.length) {
    throw new Error(
      `The database migration did not produce the required tables: ${missingTables.join(', ')}`,
    )
  }

  const { results: indexRows } = await db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
    .all<{ name: string }>()
  const indexes = new Set(indexRows.map((row) => row.name))
  const missingIndexes = REQUIRED_INDEXES.filter((index) => !indexes.has(index))
  if (missingIndexes.length) {
    throw new Error(
      `The database migration did not produce the required indexes: ${missingIndexes.join(', ')}`,
    )
  }

  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    const { results } = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()
    const columns = new Set(results.map((row) => row.name))
    const missing = required.filter((column) => !columns.has(column))
    if (missing.length) {
      throw new Error(
        `The database schema is incompatible (${table} is missing ${missing.join(', ')})`,
      )
    }
  }
}
