


export type UserRole = 'owner' | 'member'

export interface PublicUser {
  id: string
  login: string
  name: string
  avatarUrl: string
  role: UserRole
  createdAt: number

  username: string
}

export interface SiteInfo {
  name: string

  initialized: boolean

  registrationOpen: boolean

  r2Enabled: boolean

  kvEnabled: boolean

  attachmentStorage: 'r2' | 'kv' | null

  realtimeEnabled: boolean
  version: string
  /** 实例级 AI 摘要开关，登录时下发，前端据此隐藏/禁用入口。 */
  aiSummary: { enabled: boolean; allowAutoGenerate: boolean }
}

export interface SessionInfo {
  user: PublicUser | null
  site: SiteInfo
  settings: UserSettings | null
}

export interface TotpLoginChallenge {
  twoFactorRequired: true
  challengeToken: string
  expiresAt: number
}

export type PasswordLoginResult = SessionInfo | TotpLoginChallenge

export type TotpLoginResult = SessionInfo & {
  recoveryCodeUsed: boolean
  recoveryCodesRemaining: number | null
}

export interface TotpStatus {
  available: boolean
  enabled: boolean
  enabledAt: number | null
  recoveryCodesRemaining: number
}

export interface TotpSetupInfo {
  setupToken: string
  secret: string
  uri: string
  expiresAt: number
}

export interface TotpRecoveryCodesResult {
  recoveryCodes: string[]
  recoveryCodesRemaining: number
  generatedAt: number
}

export type ThemePref = 'light' | 'dark' | 'system'
export type AppLocale = 'zh-CN' | 'en-US'
export type AccentName = 'cinnabar' | 'indigo' | 'celadon' | 'amber' | 'terracotta' | 'wisteria' | 'graphite'
export type BackgroundName = 'paper' | 'white'
export type UiDensity = 'comfortable' | 'compact'
export type ProseFont = 'sans' | 'serif'
export type ProseWidth = 'narrow' | 'normal' | 'wide' | 'full'
export type EditorLayout = 'live' | 'split' | 'preview'
export type BackupSchedule = 'off' | 'hourly' | 'sixHourly' | 'daily' | 'weekly' | 'monthly' | 'yearly'

export interface AppearanceSettings {
  language: AppLocale
  theme: ThemePref
  accent: AccentName
  background: BackgroundName
  density: UiDensity
  proseFont: ProseFont
  proseSize: number
  proseWidth: ProseWidth
  proseLineHeight: number
  /** IANA 时区（如 Asia/Shanghai）。空串表示未知，服务端按 UTC 处理。 */
  timezone: string
}

export interface EditorSettings {
  fontSize: number
  fontFamily: 'mono' | 'sans'
  lineNumbers: boolean
  typewriter: boolean
  focusMode: boolean
  spellcheck: boolean
  showToolbar: boolean
  livePreview: boolean
  tabSize: number
  autoSaveDelay: number
}

export interface PreviewSettings {
  layout: EditorLayout
  syncScroll: boolean
  showToc: boolean
  math: boolean
  mermaid: boolean
  codeBlockCollapse: boolean
  codeBlockCollapseLines: number
}

export interface BackupSettings {
  schedule: BackupSchedule
  retentionCount: number
}

export interface SyncSettings {
  realtime: boolean
  pollIntervalMs: number
}

/** 用户级 AI 摘要开关。`autoGenerate` 默认关闭，避免未经同意就把正文发给外部服务。 */
export interface AiSummaryUserSettings {
  enabled: boolean
  autoGenerate: boolean
}

/** 单篇笔记策略：`disabled` 表示该笔记完全不使用 AI 摘要。 */
export type AiSummaryNoteMode = 'inherit' | 'enabled' | 'disabled'

export interface UserSettings {
  appearance: AppearanceSettings
  editor: EditorSettings
  preview: PreviewSettings
  backup: BackupSettings
  sync: SyncSettings
  aiSummary: AiSummaryUserSettings
}


export interface NoteSummary {
  id: string
  title: string
  excerpt: string
  folderId: string | null
  tags: string[]
  isPinned: boolean
  isStarred: boolean
  isArchived: boolean
  wordCount: number
  charCount: number
  rev: number
  position: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
  /** 随笔记同步的摘要本体；`null` 表示这篇没有摘要。 */
  summary?: StoredNoteSummary | null
  /** 单篇摘要设置，缺席时按默认（全跟随）处理。 */
  summarySettings?: NoteSummarySettings
}

export interface Note extends NoteSummary {
  content: string
}

/** AI 摘要的来源：AI 生成后未被手改 / 用户手改过。 */
export type AiSummaryOrigin = 'ai' | 'user'

/** `outdated` 表示正文在摘要生成后已变化，内容可能过期。 */
export type AiSummaryStatus = 'current' | 'outdated'

export interface AiNoteSummary {
  noteId: string
  text: string
  origin: AiSummaryOrigin
  status: AiSummaryStatus
  language: string
  model: string | null
  generatedAt: number | null
  updatedAt: number
}

export interface AiSummaryDraft {
  text: string
  operation: string
  createdAt: number
}

/** 智能生成的两种模式：补充现有摘要，或完全重写。 */
export type SummaryDraftMode = 'fresh' | 'refine'

/** 随笔记同步的摘要：只保留展示与判定需要的字段。 */
export interface StoredNoteSummary {
  text: string
  origin: AiSummaryOrigin
  status: AiSummaryStatus
  updatedAt: number
}

/** 单篇 AI 设置，随笔记同步供客户端本地推导策略。 */
export interface NoteSummarySettings {
  summaryEnabled: boolean | null
  aiMode: AiSummaryNoteMode
  autoGenerate: boolean | null
  /** 这篇是否允许任何 AI 处理；关闭时摘要与语义索引全部停用。 */
  aiEnabled?: boolean
  /** 这篇是否允许进语义索引。 */
  aiSearchEnabled?: boolean
}

export interface AiSummaryVersion {
  id: string
  text: string
  origin: AiSummaryOrigin
  operation: string
  createdAt: number
}

export interface AiNoteSummaryResponse {
  summary: AiNoteSummary | null
  /** 待确认草稿；接受前不影响正式摘要。 */
  draft?: AiSummaryDraft | null
  /** 草稿是「在旧摘要上补充」还是「全新生成」，用于界面提示。 */
  draftMode?: SummaryDraftMode
  /** 生成前需要达到的有效字符数；低于它只能靠手动生成。 */
  minimumCharacters: number
  /** 该笔记当前的有效字符数。 */
  characterCount: number
  /** 今日剩余可用额度（neurons），已用尽时为 0。 */
  remainingNeurons: number
  /** 是否显示摘要区。关闭时整个区域不渲染。 */
  visible: boolean
  /** 是否允许 AI 生成（不影响手写）。 */
  canGenerate: boolean
  /** 是否允许自动生成（夜间排队）。 */
  autoEligible: boolean
  /** 这篇笔记是否真的已排入自动生成队列。 */
  queued: boolean
  /** 单篇设置，用于笔记设置抽屉回显。 */
  settings: {
    summaryEnabled: boolean | null
    aiMode: AiSummaryNoteMode
    autoGenerate: boolean | null
    aiEnabled: boolean
    aiSearchEnabled: boolean
  }
}

export interface Folder {
  id: string
  parentId: string | null
  name: string
  icon: string | null
  color: string | null
  position: number
  createdAt: number
  updatedAt: number

  noteCount?: number
  /** 新建笔记时套用的默认设置；缺省表示「跟随父文件夹」。 */
  noteSettings?: FolderNoteSettings | null
  /** 沿父级解析后的生效值；跟随时就是父级的设置。 */
  noteSettingsEffective?: FolderNoteSettings | null
}

/**
 * 文件夹级笔记默认设置：`null` 表示「本文件夹不表态」，新建笔记时不写入该字段。
 * 与 `NoteSummarySettings` 不同：笔记级的 `aiEnabled` 缺省即「允许」，这里 `null` 是真的不指定。
 */
export interface FolderNoteSettings {
  summaryEnabled: boolean | null
  aiMode: AiSummaryNoteMode | null
  autoGenerate: boolean | null
  aiEnabled: boolean | null
  aiSearchEnabled: boolean | null
}

/** 文件夹设置的局部更新：`followParent` 为 true 时删行（跟随父级）。 */
export interface FolderNoteSettingsPatch extends Partial<FolderNoteSettings> {
  followParent?: boolean
}

export interface Tag {
  id: string
  name: string
  color: string | null
  count: number
  createdAt: number
}

export interface NoteVersionMeta {
  id: string
  noteId: string
  title: string
  size: number
  createdAt: number
}

export interface NoteVersion extends NoteVersionMeta {
  content: string
}

export interface Backlink {
  id: string
  title: string
  context: string
}

export interface Attachment {
  id: string
  noteId: string | null
  filename: string
  mime: string
  size: number
  width: number | null
  height: number | null
  url: string
  createdAt: number
}

export interface AttachmentWithUsage extends Attachment {
  references: number
}


export type ViewKind =
  | 'all'
  | 'recent'
  | 'starred'
  | 'unfiled'
  | 'archived'
  | 'trash'
  | 'folder'
  | 'tag'

export type SortKey = 'updated' | 'created' | 'title'
export type SortOrder = 'asc' | 'desc'

export interface ListNotesQuery {
  view?: ViewKind
  folderId?: string
  tag?: string
  sort?: SortKey
  order?: SortOrder
  limit?: number
  cursor?: string
}

export interface ListNotesResponse {
  notes: NoteSummary[]
  nextCursor: string | null
  total: number
}

export interface CreateNoteBody {
  id?: string
  title?: string
  content?: string
  folderId?: string | null
  isStarred?: boolean
  /** 笔记级 AI 设置；不传则按文件夹默认（若有）处理。 */
  noteSettings?: Partial<NoteSummarySettings>
}

export interface PatchNoteBody {
  rev: number
  title?: string
  content?: string
  folderId?: string | null
  isPinned?: boolean
  isStarred?: boolean
  isArchived?: boolean

  quiet?: boolean
  preserveVersion?: boolean
}

export interface ConflictPayload {
  code: 'conflict'
  message: string
  server: Note
}


export type SearchMode = 'fts' | 'like'

export interface SearchHit {
  note: NoteSummary
  snippet: string
  score: number
}

export interface SearchResponse {
  results: SearchHit[]
  mode: SearchMode
  took: number
  query: {
    text: string
    tags: string[]
    folder: string | null
    starred: boolean | null
    archived: boolean | null
  }
}

export interface GraphNode {
  id: string
  title: string
  kind: 'note' | 'unresolved'
  degree: number
  inDegree: number
  outDegree: number
  folderId: string | null
  folderName: string | null
  folderColor: string | null
  tags: Array<{ name: string; color: string | null }>
}

export interface GraphEdge {
  source: string
  target: string
}

export interface GraphResponse {
  nodes: GraphNode[]
  edges: GraphEdge[]
  meta: {
    mode: 'global' | 'local'
    centerId: string | null
    depth: number
    totalNodes: number
    totalEdges: number
    truncated: boolean
    limit: number
  }
}

export interface GraphQuery {
  mode?: 'global' | 'local'
  center?: string
  depth?: number
  q?: string
  folderId?: string
  tag?: string
  includeOrphans?: boolean
  includeUnresolved?: boolean
  limit?: number
}


export interface SyncDeletion {
  entity: 'note' | 'folder' | 'tag'
  id: string
}

export interface SyncLink {
  sourceId: string
  targetKey: string
  targetTitle: string
  targetId: string | null
}

export interface SyncResponse {
  cursor: number
  full: boolean

  hasMore: boolean

  nextKey: string | null

  facetsFull: boolean

  settingsChanged: boolean
  profileChanged?: boolean
  siteChanged?: boolean
  /**
   * 全量快照第一页随带会话数据，客户端不必再请求 /api/settings 与 /api/auth/session。
   * 旧客户端忽略这些字段，仍按三个 *Changed 标志各自拉取。
   */
  profile?: PublicUser | null
  site?: SiteInfo | null
  settings?: UserSettings | null
  notes: NoteSummary[]
  folders: Folder[]
  tags: Tag[]
  links?: SyncLink[]
  deletions: SyncDeletion[]
  serverTime: number
}

export type RealtimeMessage =
  | { type: 'changed'; cursor: number; origin: string | null }
  | { type: 'ping' }
  | { type: 'pong'; serverTime: number }


export type BackupTargetType = 'webdav' | 's3'
export type BackupMode = 'archive' | 'mirror'

export interface S3Config {
  endpoint: string
  region: string
  bucket: string
  prefix: string
  pathStyle: boolean
  mode: BackupMode
}

export interface WebdavConfig {
  url: string
  username: string
  prefix: string
  mode: BackupMode
}

export type BackupTargetConfig = S3Config | WebdavConfig

export interface BackupTarget {
  id: string
  type: BackupTargetType
  name: string
  enabled: boolean
  config: BackupTargetConfig
  hasSecret: boolean
  lastRunAt: number | null
  lastStatus: 'success' | 'failed' | null
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export interface BackupTargetInput {
  type: BackupTargetType
  name: string
  enabled?: boolean
  config: Partial<S3Config> & Partial<WebdavConfig>

  secret?: {
    password?: string
    accessKeyId?: string
    secretAccessKey?: string
  }
}

export type BackupTargetPatchInput = Partial<BackupTargetInput> & {
  expectedUpdatedAt?: number
}

export interface BackupTargetResult {
  targetId: string
  targetName: string
  targetType: BackupTargetType
  ok: boolean
  warning?: string
  files: number
  bytes: number
  ms: number
  error: string | null
}

export interface BackupRun {
  id: string
  trigger: 'manual' | 'cron'
  status: 'running' | 'success' | 'partial' | 'failed'
  startedAt: number
  finishedAt: number | null
  noteCount: number
  fileCount: number
  bytes: number
  results: BackupTargetResult[]
}

export interface TestConnectionResult {
  ok: boolean
  message: string
  detail?: string
  latencyMs?: number
}


export interface ShareInfo {
  slug: string
  noteId: string
  url: string
  hasPassword: boolean
  expiresAt: number | null
  views: number
  createdAt: number
  /** 分享页是否附带摘要；新建分享默认开启。 */
  includeSummary: boolean
}

export interface ShareListItem extends ShareInfo {
  noteTitle: string
  deletedAt: number | null
}

export type ShareLinkState = 'shared' | 'password' | 'unavailable'

/** 某一次成功解锁的口令会话，客户端在后续嵌入请求里回传。 */
export interface ShareUnlock {
  slug: string
  token: string
}

/** 分享页可解析的链接目标：仅限作者已公开分享的笔记。 */
export interface ShareLink {
  /** normalizeLinkKey(target)，与 links.target_key 同口径。 */
  key: string
  state: ShareLinkState
  /** state 为 shared / password 时才存在。 */
  slug?: string
  /** 目标的当前标题，仅 state 为 shared / password 时存在。 */
  title?: string
}

export interface PublicNote {
  title: string
  content: string
  /** 分享者开启「附带摘要」时才有值。 */
  summary?: { text: string; updatedAt: number } | null
  updatedAt: number
  createdAt: number
  author: { name: string; avatarUrl: string }
  site: { name: string }
  share: { slug: string }
  /** 正文中 wiki 链接/嵌入的解析结果；未公开的目标不出现在标题里。 */
  links?: ShareLink[]
  /** 根分享已加密时回传的解锁凭证，用于继续展开链上的嵌入。 */
  unlocks?: ShareUnlock[]
}

/** 分享页按需拉取的嵌入内容：一次一跳，由客户端递归展开。 */
export interface ShareEmbed {
  key: string
  state: Exclude<ShareLinkState, 'unavailable'>
  slug: string
  title: string
  content: string
  links: ShareLink[]
  /** 目标本身加密时，本次解锁得到的凭证，供客户端继续往下展开。 */
  unlocks?: ShareUnlock[]
}


export interface ExportSummary {
  noteId: string
  text: string
  origin: 'user' | 'ai'
  language: string
  model: string | null
  /** 含用户演化出的口径，导入后自动生成会继续补充。 */
  evolved: boolean
  refineCount: number
  sourceHash: string
  generatedAt: number
  updatedAt: number
}

export type ExportPlanEntryKind = 'note' | 'attachment' | 'readme' | 'manifest' | 'complete'

/**
 * 浏览器组包用的清单条目：小文件内联 `inline`（base64），大文件只给 `url` 逐条下载。
 */
export type ExportPlanEntry =
  | { path: string; kind: ExportPlanEntryKind; bytes: number; sha256: string; inline: string }
  | {
      path: string
      kind: ExportPlanEntryKind
      bytes: number
      sha256: string
      url: string
      /** 笔记的版本号；下载时会带上，防止导出中途被改。 */
      rev?: number
    }

export interface ExportPlan {
  stamp: string
  noteCount: number
  attachmentCount: number
  bytes: number
  entries: ExportPlanEntry[]
}

export interface ExportBundle {

  format: string
  version: 1
  exportedAt: number
  user: { login: string; name: string }
  folders: Folder[]
  tags: Tag[]
  notes: Note[]

  attachments: ExportAttachment[]
  /** 可选：旧导出没有该字段。 */
  summaries?: ExportSummary[]
}

export interface ExportAttachment {
  id: string
  noteId: string | null
  filename: string
  mime: string
  size: number
  width: number | null
  height: number | null
  createdAt: number
  path: string
  sha256: string
}

export interface ImportResult {
  createdNotes: number
  updatedNotes: number
  skippedNotes: number
  createdFolders: number
  createdAttachments: number
  skippedAttachments: number
  warnings: string[]
}


export interface McpPreferences {
  writeEnabled: boolean
  trashEnabled: boolean
  updatedAt: number
}

export interface McpGrant {
  id: string
  clientId: string
  clientName: string
  clientUri: string | null
  scopes: string[]
  createdAt: number
  expiresAt: number | null
}

export interface McpApiKey {
  id: string
  name: string
  scopes: string[]
  createdAt: number
  lastUsedAt: number | null
}

export interface McpAiSearchStatus {
  available: boolean
  enabled: boolean
  model: string
  indexedCount: number
  pendingCount: number
  reason: 'no_ai_binding' | null
}

export interface McpSettingsInfo {
  enabled: boolean
  canManageGlobal: boolean
  endpoint: string
  oauth: true
  preferences: McpPreferences
  apiKeys: McpApiKey[]
  aiSearch: McpAiSearchStatus
  grants: McpGrant[]
  privacy: {
    publicEndpoint: false
    perUserIndex: true
    externalClientReceivesSelectedContent: true
  }
}


export interface ApiErrorBody {
  error: {
    code: string
    message: string
    details?: unknown
  }
}

export type ApiErrorCode =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'bad_request'
  | 'payload_too_large'
  | 'storage_unavailable'
  | 'internal'
  | 'invalid_username'
  | 'invalid_profile_name'
  | 'invalid_avatar'
  | 'weak_password'
  | 'username_taken'
  | 'invalid_credentials'
  | 'invalid_two_factor_code'
  | 'wrong_password'
  | 'too_many_attempts'
  | 'registration_closed'
  | 'server_misconfigured'
  | 'two_factor_already_enabled'
  | 'two_factor_challenge_expired'
  | 'two_factor_not_enabled'
  | 'two_factor_setup_expired'
  | 'two_factor_unavailable'
  | 'ai_unavailable'
  | 'ai_not_configured'
  | 'ai_quota_exhausted'
  | 'ai_failed'
