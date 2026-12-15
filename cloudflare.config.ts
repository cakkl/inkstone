import { bindings, defineConfig, exports, triggers } from 'cf/config'

// 生产资源只写名称：`cf deploy` 按名字找同名 D1 / R2，找不到就建；
// KV 没有 name 概念（只接受 id），不写 id 时先继承已部署 Worker 的同名绑定。
// ⚠️ 预览分支必须带 ID（`cf previews deploy` 不做 provisioning，缺 ID 的绑定会被静默丢弃），
// 所以预览 ID 从环境变量读（见 .env.example）。
function previewResourceId(envKey: string, label: string): string {
  const value = process.env[envKey]?.trim()
  if (!value) {
    throw new Error(
      `Missing preview resource ID: set ${envKey} to the ${label} for Preview deployments before running cf previews deploy`,
    )
  }
  return value
}

const R2 = {
  production: 'inkstone-files',
  preview: 'inkstone-files-preview',
} as const

/**
 * 三个 Durable Object 都只通过 `ctx.exports` 访问（见 src/worker/lib/durable.ts）：
 * cf 的 `bindings.durableObject()` 指向已部署 Worker 的命名空间，预览会读写生产数据。
 */
const WORKER_EXPORTS = {
  SyncHub: exports.durableObject({ storage: 'sqlite' }),
  CredentialVault: exports.durableObject({ storage: 'sqlite' }),
  BackupRunner: exports.durableObject({ storage: 'sqlite' }),
} as const

const RUN_WORKER_FIRST = [
  '/',
  '/index.html',
  '/api',
  '/api/*',
  '/s',
  '/s/*',
  '/authorize',
  '/authorize/*',
  '/oauth/*',
  '/mcp',
  '/mcp/*',
  '/.well-known/*',
]

/**
 * mode 变体：默认 = 生产（R2 存附件）；`kv` = KV 存附件；`demo` = 纯静态体验版。
 * `isPreview` 时 D1 / KV / R2 指向预览资源（ID 来自环境变量），DO 由 `ctx.exports` 隔离。
 */
export default defineConfig(({ isPreview, mode }) => {
  // 纯静态体验版：没有 Worker 入口，所以只能用 `cf deploy ./dist/demo --mode demo` 部署。
  if (mode === 'demo') {
    return {
      worker: {
        name: 'inkstone-demo',
        compatibilityDate: '2026-12-10',
        assets: { notFoundHandling: 'single-page-application' },
        observability: { enabled: true },
      },
    }
  }

  const isKvStorage = mode === 'kv'

  // 只有预览部署会读到（`isPreview` 由 `cf previews deploy` 置为 true）。
  const previewDbId = isPreview
    ? previewResourceId('INKSTONE_PREVIEW_D1_ID', 'D1 database')
    : undefined
  const previewOauthKvId = isPreview
    ? previewResourceId('INKSTONE_PREVIEW_OAUTH_KV_ID', 'KV namespace')
    : undefined

  // 本地开发不带 AI 绑定（workerd 连不上远程 AI 会报错）；`kv` 变体本来就没有 AI。
  // 需要 AI 时用 `cf dev --mode ai`。
  const includeAi = mode !== 'development' && mode !== 'test' && mode !== 'kv'

  return {
    worker: {
      name: 'inkstone',
      entrypoint: 'src/worker/index.ts',
      // 运行时行为版本：改它等于换一套默认行为，改完需照着清单冒烟（登录 / 同步 / 附件 / 分享 / AI / 备份）。
      compatibilityDate: '2026-12-10',
      compatibilityFlags: ['global_fetch_strictly_public'],
      // 关掉自带的 workers.dev 与版本预览地址，避免绕过自定义域名的访问面。
      workersDev: false,
      previewUrls: false,
      observability: isPreview
        ? {
            enabled: true,
            logs: { enabled: true, invocationLogs: true, persist: true },
            traces: { enabled: true, headSamplingRate: 1, persist: true },
          }
        : {
            enabled: true,
            logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 },
            traces: { enabled: true, headSamplingRate: 0.1 },
            issues: { enabled: true },
          },
      assets: {
        notFoundHandling: 'single-page-application',
        runWorkerFirst: RUN_WORKER_FIRST,
      },
      // 定时任务只对生产生效：Preview 不触发 cron。
      triggers: isPreview
        ? []
        : [
            triggers.scheduled({ schedule: '0 * * * *' }),
            triggers.scheduled({ schedule: '15,45 * * * *' }),
          ],
      env: {
        APP_NAME: bindings.text('Inkstone'),
        DB: bindings.d1(isPreview
          ? { id: previewDbId, name: 'inkstone-db-preview' }
          : { name: 'inkstone-db' }),
        OAUTH_KV: bindings.kv(isPreview ? { id: previewOauthKvId } : {}),
        ...(isKvStorage
          // 未预先创建：首次 `cf deploy --mode kv` 时由 cf 自动开通命名空间。
          ? { FILES_KV: bindings.kv({}) }
          : { FILES: bindings.r2({ name: isPreview ? R2.preview : R2.production }) }),
        ...(includeAi ? { AI: bindings.ai({}) } : {}),
        ASSETS: bindings.assets(),
      },
      exports: WORKER_EXPORTS,
    },
  }
})
