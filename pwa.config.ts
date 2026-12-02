import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'

const rootFile = (path: string) => fileURLToPath(new URL(path, import.meta.url))

const CORE_PUBLIC_ASSETS = [
  'apple-touch-icon.png',
  'inkstone-logo.svg',
  'manifest.webmanifest',
  'pwa-192x192.png',
  'pwa-512x512.png',
  'pwa-maskable-512x512.png',
] as const

const OPTIONAL_PUBLIC_ASSETS = [
  'inkstone-markdown-demo.svg',
] as const

const PUBLIC_ASSETS = [...CORE_PUBLIC_ASSETS, ...OPTIONAL_PUBLIC_ASSETS] as const

const CORE_LAZY_MODULES = [
  '/src/client/App.tsx',
  '/src/client/features/shell/AppShell.tsx',
  '/src/shared/locales/en-US.ts',
  '/src/shared/locales/zh-CN.ts',
] as const

/** 缓存协议版本：缓存键或 SW 缓存语义变化时提升，内容变化靠 buildId。 */
const PWA_CACHE_SCHEMA_VERSION = 'offline-shell-root-v3'

// `/index.html` 会被 Assets 重定向到 `/`，预缓存与导航回退都必须用后者。
const toRuntimeUrl = (fileName: string): string => (fileName === 'index.html' ? '/' : `/${fileName}`)

type BuildChunk = {
  type: 'chunk'
  fileName: string
  code: string
  isEntry: boolean
  imports: string[]
  facadeModuleId: string | null
  viteMetadata?: {
    importedCss?: Set<string>
  }
}

type BuildAsset = {
  type: 'asset'
  fileName: string
  source: string | Uint8Array
}

type BuildBundle = Record<string, BuildChunk | BuildAsset>

export function inkstonePwa(): Plugin {
  return {
    name: 'inkstone:pwa',
    apply: 'build',
    applyToEnvironment: (environment) => environment.name === 'client',
    generateBundle(_options, bundle) {
      const bundleFiles = Object.values(bundle)
        .map((entry) => entry.fileName)
        .filter((fileName) => !fileName.endsWith('.map'))
      const allFiles = [...new Set([
        'index.html',
        ...bundleFiles,
        ...PUBLIC_ASSETS,
      ])].sort()
      const coreFiles = collectCoreFiles(bundle as BuildBundle)

      const hash = createHash('sha256')
      for (const entry of Object.values(bundle).sort((left, right) =>
        left.fileName.localeCompare(right.fileName))) {
        hash.update(entry.fileName)
        hash.update(entry.type === 'chunk' ? entry.code : entry.source)
      }
      for (const fileName of PUBLIC_ASSETS) {
        hash.update(fileName)
        hash.update(readFileSync(rootFile(`./public/${fileName}`)))
      }
      hash.update(PWA_CACHE_SCHEMA_VERSION)
      const buildId = hash.digest('hex').slice(0, 16)

      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: serviceWorkerSource(
          buildId,
          coreFiles.map(toRuntimeUrl),
          allFiles.map(toRuntimeUrl),
        ),
      })
    },
  }
}

function collectCoreFiles(bundle: BuildBundle): string[] {
  const files = new Set<string>(['index.html', ...CORE_PUBLIC_ASSETS])
  const pending = Object.values(bundle)
    .filter((entry): entry is BuildChunk =>
      entry.type === 'chunk' && (entry.isEntry || isCoreLazyChunk(entry)))

  while (pending.length) {
    const chunk = pending.pop()!
    if (files.has(chunk.fileName)) continue
    files.add(chunk.fileName)
    for (const style of chunk.viteMetadata?.importedCss ?? []) files.add(style)
    for (const imported of chunk.imports) {
      const dependency = bundle[imported]
      if (dependency?.type === 'chunk') pending.push(dependency)
    }
  }

  const index = bundle['index.html']
  if (index?.type === 'asset') {
    const html = typeof index.source === 'string'
      ? index.source
      : new TextDecoder().decode(index.source)
    for (const match of html.matchAll(/(?:src|href)=["']\/?([^"'#?]+)["']/g)) {
      const fileName = match[1]
      if (fileName && (bundle[fileName] || CORE_PUBLIC_ASSETS.includes(fileName as never))) {
        files.add(fileName)
      }
    }
  }

  return [...files].sort()
}

function isCoreLazyChunk(chunk: BuildChunk): boolean {
  const moduleId = chunk.facadeModuleId?.replaceAll('\\', '/')
  return Boolean(moduleId && CORE_LAZY_MODULES.some((suffix) => moduleId.endsWith(suffix)))
}

function serviceWorkerSource(buildId: string, coreUrls: string[], allUrls: string[]): string {
	return `const BUILD_ID = ${JSON.stringify(buildId)}
	const SHELL_CACHE = ${JSON.stringify(`inkstone-shell-${buildId}`)}
	const ASSET_CACHE = 'inkstone-assets-v1'
	const CORE_URLS = ${JSON.stringify(coreUrls)}
	const ALL_OFFLINE_URLS = ${JSON.stringify(allUrls)}
	const OPTIONAL_URLS = ALL_OFFLINE_URLS.filter((url) => !CORE_URLS.includes(url))
	const OPTIONAL_URL_SET = new Set(OPTIONAL_URLS)
	const CACHE_META_URL = '/.inkstone-cache-meta'
	const MANIFEST_META_PREFIX = '/.inkstone-offline-manifest/'
	const CURRENT_MANIFEST_URL = MANIFEST_META_PREFIX + BUILD_ID
	const NETWORK_ONLY_EXACT_PATHS = ['/authorize', '/mcp']
	const NETWORK_ONLY_PATH_PREFIXES = ['/api/', '/authorize/', '/mcp/', '/oauth/', '/.well-known/']
	const FILES_CACHE = 'inkstone-files-v1'
	const FILE_PATH_RE = new RegExp(${JSON.stringify('^/api/files/[0-9a-hjkmnp-tv-z]{26}$')})
	const MAX_CACHED_FILES = 240
	const MAX_CACHED_FILE_BYTES = 8 * 1024 * 1024
	const SHELL_REVALIDATE_TIMEOUT_MS = 8000
	const FIRST_LOAD_TIMEOUT_MS = 8000
let warmPromise = null
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const previousShells = (await caches.keys()).filter((key) =>
      key.startsWith('inkstone-shell-') && key !== SHELL_CACHE)
    await cacheCoreResources()
    if (previousShells.length) await warmOfflineCache(false)
  })())
})

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting()
    return
  }
  if (event.data?.type === 'GET_OFFLINE_CACHE_STATUS') {
    event.waitUntil(reportOfflineStatus(event.source))
    return
  }
  if (event.data?.type === 'WARM_OFFLINE_CACHE') {
    event.waitUntil(warmOfflineCache(false))
  }
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys
      .filter((key) => key.startsWith('inkstone-shell-') && key !== SHELL_CACHE)
      .map((key) => caches.delete(key)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin === self.location.origin && FILE_PATH_RE.test(url.pathname)) {
    event.respondWith(cacheFirstAttachment(request, url.pathname))
    return
  }
	  if (
	    url.origin !== self.location.origin ||
	    NETWORK_ONLY_EXACT_PATHS.includes(url.pathname) ||
	    NETWORK_ONLY_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))
	  ) return

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const shell = await caches.open(SHELL_CACHE)
      const cached = await shell.match('/')
      if (cached) {
        // 有缓存就直接给，网络只在后台校准；边缘变慢时不阻塞首屏。
        revalidateShell(request)
        if (await shellIsServableFromCache(shell, await cached.clone().text()))
          return cached
      }
      // 缓存缺失或已失效：只能走网络，但要有上限，别挂到浏览器自己超时。
      try {
        const response = await fetch(request, { signal: AbortSignal.timeout(FIRST_LOAD_TIMEOUT_MS) })
        if (isHtmlShell(response)) {
          void storeShellHtml(response.clone())
          return response
        }
      } catch {
      }
      const fallback = await shell.match('/')
      if (fallback) return fallback
      return new Response('Inkstone is not available offline.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })
    })())
    return
  }

  event.respondWith((async () => {
    const cached = await caches.match(request, { ignoreSearch: true, ignoreVary: true })
    if (cached) return cached
    try {
      const response = await fetch(request)
      // 同源 /assets 带 hash、不可变：用过就落盘，离线缓存随之自然补齐。
      if (response.ok && (OPTIONAL_URL_SET.has(url.pathname) || url.pathname.startsWith('/assets/'))) {
        const assets = await caches.open(ASSET_CACHE)
        await assets.put(url.pathname, response.clone())
      }
      return response
    } catch {
      return Response.error()
    }
  })())
})

function isHtmlShell(response) {
  if (!response.ok || response.redirected || response.type === 'opaqueredirect') return false
  return (response.headers.get('content-type') || '').toLowerCase().includes('text/html')
}

function shellAssetPaths(html) {
  const paths = []
  // 用 [/] 而不是 \/：模板字符串里 \/ 会被吃成一个 /，正则会提前结束。
  const pattern = /(?:src|href)=["']([/]assets[/][^"'#?]+)["']/g
  let match
  while ((match = pattern.exec(html))) paths.push(match[1])
  return paths
}

/**
 * 读缓存时的判定：只要入口脚本在缓存里就能用。
 * 不能要求全部 /assets 就绪——核心预缓存里少一个 modulepreload（弱网下超时被跳过），
 * 就会让每次导航都退回网络，缓存优先完全失效（实测 2026-12-02）。
 * 旧构建的 HTML 不会被当成外壳：activate 会删掉旧 shell 缓存，根路径只存在于当前 build 的缓存里。
 */
async function shellIsServableFromCache(shell, html) {
  const entry = /src=["']([/]assets[/]index-[^"']+\.js)["']/.exec(html)
  if (!entry) return false
  return Boolean(await shell.match(entry[1]))
}

/** 写入新 HTML 时仍要求全部 /assets 就绪，避免「新 HTML 配旧资源」。 */
async function allShellAssetsCached(shell, paths) {
  if (!paths.length) return false
  const assets = await caches.open(ASSET_CACHE)
  for (const path of paths) {
    if (await shell.match(path)) continue
    if (await assets.match(path, { ignoreSearch: true })) continue
    return false
  }
  return true
}

async function storeShellHtml(response) {
  try {
    const html = await response.text()
    const shell = await caches.open(SHELL_CACHE)
    if (!(await allShellAssetsCached(shell, shellAssetPaths(html)))) return
    const cached = await shell.match('/')
    if (cached && (await cached.text()) === html) return
    const headers = new Headers(response.headers)
    for (const name of ['content-length', 'content-encoding', 'transfer-encoding', 'etag', 'last-modified'])
      headers.delete(name)
    await shell.put('/', new Response(html, { status: 200, headers }))
  } catch {
  }
}

/**
 * 后台校准：只写缓存，不参与本次响应，失败静默。
 * 站点换了构建时新 HTML 的 /assets 不在缓存里，会直接放弃——
 * 外壳升级交给现有的 SW 更新流程（新 BUILD_ID + 更新提示）。
 */
function revalidateShell(request) {
  fetch(request.url, {
    cache: 'no-cache',
    credentials: 'same-origin',
    redirect: 'follow',
    signal: AbortSignal.timeout(SHELL_REVALIDATE_TIMEOUT_MS),
  })
    .then((response) => (isHtmlShell(response) ? storeShellHtml(response) : undefined))
    .catch(() => {})
}

async function cacheCoreResources() {
  const shell = await caches.open(SHELL_CACHE)
  await forEachConcurrent(CORE_URLS, 4, async (url) => {
    try {
      if (await shell.match(url)) return
      let response = null
      if (isImmutableAsset(url)) response = await caches.match(url, { ignoreSearch: true })
      if (!response) response = await fetchRequired(url)
      await shell.put(url, response.clone())
    } catch {
    }
  })
  await shell.put(CACHE_META_URL, new Response(String(Date.now())))
}

async function cacheFirstAttachment(request, pathname) {
  const cache = await caches.open(FILES_CACHE)
  const cached = await cache.match(pathname)
  if (cached) return cached
  let response
  try {
    response = await fetch(request)
  } catch {
    return Response.error()
  }
  if (response.status === 200) {
    const length = Number(response.headers.get('content-length'))
    if (!Number.isFinite(length) || length <= MAX_CACHED_FILE_BYTES) {
      await cache.put(pathname, response.clone())
      await pruneFileCache(cache)
    }
  }
  return response
}

async function pruneFileCache(cache) {
  const keys = await cache.keys()
  const excess = keys.length - MAX_CACHED_FILES
  if (excess <= 0) return
  for (let index = 0; index < excess; index++) await cache.delete(keys[index])
}

function warmOfflineCache(notifyWhenComplete) {
  if (!warmPromise) {    warmPromise = (async () => {
      if (!(await warmAllowed())) return
      await runOfflineWarmup(notifyWhenComplete)
    })().finally(() => {
      warmPromise = null
    })
  }
  return warmPromise
}

/**
 * 退避状态存 Cache Storage 而不是内存：SW 随时会被回收，只存内存会「忘了刚失败过」。
 */
const WARM_STATE_URL = '/.inkstone-warm-state'
const WARM_BACKOFF_BASE_MS = 30 * 1000
const WARM_BACKOFF_MAX_MS = 30 * 60 * 1000

async function readWarmState() {
  try {
    const assets = await caches.open(ASSET_CACHE)
    const stored = await assets.match(WARM_STATE_URL)
    if (!stored) return null
    const value = await stored.json()
    const retryAt = Number(value?.retryAt)
    if (!Number.isFinite(retryAt)) return null
    const failures = Number(value?.failures)
    return { retryAt, failures: Number.isFinite(failures) ? failures : 0 }
  } catch {
    return null
  }
}

async function warmAllowed() {
  const state = await readWarmState()
  return !state || Date.now() >= state.retryAt
}

async function recordWarmFailure() {
  const state = await readWarmState()
  const failures = (state?.failures ?? 0) + 1
  const delay = Math.min(WARM_BACKOFF_MAX_MS, WARM_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 6))
  try {
    const assets = await caches.open(ASSET_CACHE)
    await assets.put(WARM_STATE_URL, new Response(JSON.stringify({ failures, retryAt: Date.now() + delay }), {
      headers: { 'Content-Type': 'application/json' },
    }))
  } catch {
  }
}

async function clearWarmState() {
  try {
    const assets = await caches.open(ASSET_CACHE)
    await assets.delete(WARM_STATE_URL)
  } catch {
  }
}

async function runOfflineWarmup(notifyWhenComplete) {
  const assets = await caches.open(ASSET_CACHE)
  if (await assets.match(CURRENT_MANIFEST_URL)) {
    await broadcastStatus('ready', ALL_OFFLINE_URLS.length, ALL_OFFLINE_URLS.length, false)
    return
  }
  let completed = await countAvailable()
  let processed = 0
  await broadcastStatus('preparing', completed, ALL_OFFLINE_URLS.length, false)

  try {
    // Fill the complete offline cache quietly after the app is ready. A single
    // request at a time plus a short yield keeps foreground traffic responsive.
    await forEachConcurrent(OPTIONAL_URLS, 1, async (url) => {
      if (isImmutableAsset(url) && await assets.match(url)) return
      const reused = isImmutableAsset(url)
        ? await caches.match(url, { ignoreSearch: true })
        : null
      const response = reused || await fetchRequired(url)
      await assets.put(url, response.clone())
      if (!reused) completed++
      processed++
      if (processed % 8 === 0) {
        await broadcastStatus('preparing', completed, ALL_OFFLINE_URLS.length, false)
      }
      await pauseBackgroundWarmup()
    })
    await writeCurrentManifest(assets)
    await pruneAssetCache(assets)
    await clearWarmState()
    await broadcastStatus('ready', ALL_OFFLINE_URLS.length, ALL_OFFLINE_URLS.length, notifyWhenComplete)
  } catch (error) {
    await recordWarmFailure()
    await broadcastStatus('error', await countAvailable(), ALL_OFFLINE_URLS.length, false)
    throw error
  }
}

async function reportOfflineStatus(target) {
  const assets = await caches.open(ASSET_CACHE)
  const complete = Boolean(await assets.match(CURRENT_MANIFEST_URL))
  const completed = complete ? ALL_OFFLINE_URLS.length : await countAvailable()
  const message = statusMessage(complete ? 'ready' : 'preparing', completed, ALL_OFFLINE_URLS.length, false)
  if (target && 'postMessage' in target) target.postMessage(message)
  else await broadcast(message)
}

async function countAvailable() {
  let count = 0
  await forEachConcurrent(ALL_OFFLINE_URLS, 8, async (url) => {
    if (await caches.match(url, { ignoreSearch: true })) count++
  })
  return count
}

async function writeCurrentManifest(cache) {
  await cache.put(CURRENT_MANIFEST_URL, new Response(JSON.stringify({
    buildId: BUILD_ID,
    createdAt: Date.now(),
    urls: OPTIONAL_URLS,
  }), { headers: { 'Content-Type': 'application/json' } }))
}

async function pruneAssetCache(cache) {
  const keys = await cache.keys()
  const manifests = []
  for (const request of keys) {
    const path = new URL(request.url).pathname
    if (!path.startsWith(MANIFEST_META_PREFIX)) continue
    try {
      const value = await (await cache.match(request)).json()
      if (Array.isArray(value.urls)) manifests.push(value)
    } catch {
    }
  }
  manifests.sort((left, right) => Number(right.createdAt) - Number(left.createdAt))
  const retained = manifests.slice(0, 2)
  const retainedUrls = new Set(retained.flatMap((manifest) => manifest.urls))
  const retainedBuilds = new Set(retained.map((manifest) => manifest.buildId))

  await Promise.all(keys.map(async (request) => {
    const path = new URL(request.url).pathname
    if (path.startsWith(MANIFEST_META_PREFIX)) {
      const id = path.slice(MANIFEST_META_PREFIX.length)
      if (!retainedBuilds.has(id)) await cache.delete(request)
      return
    }
    if (!retainedUrls.has(path)) await cache.delete(request)
  }))
}

async function fetchRequired(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error('Failed to cache ' + url + ': HTTP ' + response.status)
  return response
}

function pauseBackgroundWarmup() {
  return new Promise((resolve) => setTimeout(resolve, 75))
}

function isImmutableAsset(url) {
  return url.startsWith('/assets/')
}

async function forEachConcurrent(values, concurrency, work) {
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor++
      await work(values[index])
    }
  })
  await Promise.all(workers)
}

function statusMessage(status, completed, total, notify) {
  return { type: 'OFFLINE_CACHE_STATUS', buildId: BUILD_ID, status, completed, total, notify }
}

async function broadcastStatus(status, completed, total, notify) {
  await broadcast(statusMessage(status, completed, total, notify))
}

async function broadcast(message) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  for (const client of clients) client.postMessage(message)
}
`
}
