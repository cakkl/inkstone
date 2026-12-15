import type { TestConnectionResult, WebdavConfig } from '@shared/types'
import { BACKUP_USER_AGENT, friendlyError, readResponseBytesWithinLimit } from './common'
import { forEachConcurrent } from './concurrency'
import { normalizeBackupPrefix, parseBackupEndpoint } from './validation'

export interface WebdavSecret {
  password?: string
}

function authHeader(config: WebdavConfig, secret: WebdavSecret): string {
  if (!config.username?.trim() || !secret.password?.trim()) {
    throw new Error('WebDAV username or password is missing')
  }
  const raw = `${config.username ?? ''}:${secret.password ?? ''}`
  const bytes = new TextEncoder().encode(raw)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return `Basic ${btoa(bin)}`
}

function baseUrl(config: WebdavConfig): URL {
  const raw = (config.url ?? '').trim()
  if (!raw) throw new Error('Enter a WebDAV URL')
  const url = parseBackupEndpoint(raw, "WebDAV address")
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

function childUrl(base: URL, relative: string): string {
  const segments = relative
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
  return new URL(base.pathname + segments.join('/'), base.origin).toString()
}

const WEBDAV_REDIRECTS = new Set([301, 302, 307, 308])
const MAX_WEBDAV_REDIRECTS = 4

async function webdavFetch(
  input: string | URL,
  init: RequestInit,
  trustedOrigin: string,
  replayable = true,
): Promise<Response> {
  let current = new URL(input)

  for (let redirects = 0; redirects <= MAX_WEBDAV_REDIRECTS; redirects++) {
    const response = await fetch(current, { ...init, redirect: 'manual' })
    if (!WEBDAV_REDIRECTS.has(response.status)) return response

    const location = response.headers.get('Location')
    if (!location) return response
    if (redirects === MAX_WEBDAV_REDIRECTS) {
      await response.body?.cancel().catch(() => {})
      throw new Error('Too many WebDAV redirects')
    }

    const next = new URL(location, current)
    if (
      next.protocol !== 'https:' ||
      next.origin !== trustedOrigin ||
      next.username ||
      next.password
    ) {
      await response.body?.cancel().catch(() => {})
      throw new Error('WebDAV redirected to another origin. Enter the final HTTPS URL to protect credentials')
    }

    await response.body?.cancel().catch(() => {})
    if (!replayable) {
      throw new Error('WebDAV redirected the streaming upload. Enter the final WebDAV HTTPS URL and try again')
    }
    current = next
  }

  throw new Error('Too many WebDAV redirects')
}

/** MKCOL 一个路径。返回状态码；405 = 已存在（视为成功），409 = 父目录缺失。 */
async function mkcol(
  base: URL,
  auth: string,
  path: string,
  signal?: AbortSignal,
): Promise<number> {
  const res = await webdavFetch(childUrl(base, path), {
    method: 'MKCOL',
    headers: { Authorization: auth, 'User-Agent': BACKUP_USER_AGENT },
    signal,
  }, base.origin)
  await res.body?.cancel().catch(() => {})
  if (res.ok || res.status === 405 || res.status === 409) return res.status
  if (res.status === 401) throw new Error("Incorrect username or password")
  if (res.status === 403) throw new Error('Permission to create folders is missing')
  if (res.status === 507) throw new Error('The server is out of storage')
  throw new Error(`Creating folder ${path} failed: HTTP ${res.status}`)
}

/** 确保目录存在。MKCOL 不建父目录（缺失时回 409），所以先只建最深一层：
 * 备份根已存在时只需 1 次请求，只有首次备份才逐级补齐。
 */
async function ensureDirs(
  base: URL,
  auth: string,
  dirs: string[],
  created: Set<string>,
  signal?: AbortSignal,
): Promise<void> {
  for (const dir of dirs) {
    const parts = dir.split('/').filter(Boolean)
    const path = parts.join('/')
    if (!path || created.has(path)) continue
    if ((await mkcol(base, auth, path, signal)) !== 409) {
      created.add(path)
      continue
    }
    // 409：父目录确实缺失，从浅到深逐级补建
    let prefix = ''
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part
      if (created.has(prefix)) continue
      if ((await mkcol(base, auth, prefix, signal)) === 409) {
        throw new Error(`Creating folder ${prefix} failed because the parent folder does not exist`)
      }
      created.add(prefix)
    }
  }
}

export async function webdavTest(
  config: WebdavConfig,
  secret: WebdavSecret,
  signal?: AbortSignal,
): Promise<TestConnectionResult> {
  const started = Date.now()
  try {
    const base = baseUrl(config)
    const auth = authHeader(config, secret)

    const probe = await webdavFetch(base.toString(), {
      method: 'PROPFIND',
      headers: { Authorization: auth, Depth: '0', 'Content-Type': 'application/xml', 'User-Agent': BACKUP_USER_AGENT },
      signal,
    }, base.origin)
    await probe.body?.cancel().catch(() => {})
    if (probe.status === 401) return { ok: false, message: "Incorrect username or password" }
    if (probe.status === 404) return { ok: false, message: 'The path does not exist. Check the URL' }
    if (!probe.ok && probe.status !== 207 && probe.status !== 405) {
      return { ok: false, message: `Server returned HTTP ${probe.status}` }
    }

    const prefix = normalizeBackupPrefix(config.prefix ?? '')
    if (prefix) await ensureDirs(base, auth, [prefix], new Set(), signal)

    const checkPath = [prefix, `.inkstone-check-${crypto.randomUUID()}`].filter(Boolean).join('/')
    const checkUrl = childUrl(base, checkPath)
    const payload = new TextEncoder().encode(`inkstone ${new Date().toISOString()}`)
    let written = false
    let readWriteSucceeded = false
    let primaryFailure: TestConnectionResult | null = null
    try {
      const put = await webdavFetch(checkUrl, {
        method: 'PUT',
        headers: { Authorization: auth, 'Content-Type': 'text/plain', Overwrite: 'T', 'User-Agent': BACKUP_USER_AGENT },
        body: payload as unknown as BodyInit,
        signal,
      }, base.origin)
      await put.body?.cancel().catch(() => {})
      if (!put.ok) {
        if (put.status === 403) return { ok: false, message: 'Connected, but write access is missing' }
        if (put.status === 507) return { ok: false, message: 'The server is out of storage' }
        return { ok: false, message: `Write test failed: HTTP ${put.status}` }
      }
      written = true

      const get = await webdavFetch(checkUrl, {
        method: 'GET',
        headers: { Authorization: auth, 'User-Agent': BACKUP_USER_AGENT },
        signal,
      }, base.origin)
      if (!get.ok) {
        await get.body?.cancel().catch(() => {})
        primaryFailure = { ok: false, message: `Write succeeded but read failed: HTTP ${get.status}` }
        return primaryFailure
      }
      const downloaded = await readResponseBytesWithinLimit(get, 1024)
      if (!bytesEqual(downloaded, payload)) {
        primaryFailure = { ok: false, message: 'The data read after writing did not match. Check the WebDAV gateway or proxy' }
        return primaryFailure
      }

      readWriteSucceeded = true
      return { ok: true, message: 'Connection succeeded with read and write access', latencyMs: Date.now() - started }
    } finally {
      if (written) {
        let cleanupError: Error | null = null
        try {
          const removed = await webdavFetch(checkUrl, {
            method: 'DELETE',
            headers: { Authorization: auth, 'User-Agent': BACKUP_USER_AGENT },
            signal: AbortSignal.timeout(5_000),
          }, base.origin)
          await removed.body?.cancel().catch(() => {})
          if (!removed.ok && removed.status !== 404) {
            cleanupError = new Error(`The test file could not be removed: HTTP ${removed.status}`)
          }
        } catch (error) {
          cleanupError = new Error(`The test file could not be removed: ${friendlyError(error)}`)
        }
        if (cleanupError) {
          if (readWriteSucceeded) throw cleanupError
          if (primaryFailure) primaryFailure.message += `. ${cleanupError.message}`
          console.warn('[inkstone] WebDAV test file cleanup failed:', cleanupError.message)
        }
      }
    }
  } catch (err) {
    return { ok: false, message: friendlyError(err) }
  }
}

/**
 * 上传已取出的字节。直接传 Uint8Array 而不是包成流：
 * 流式 body 会让运行时丢掉 Content-Length，部分服务端直接回 411。
 */
async function webdavPutBytes(
  base: URL,
  auth: string,
  path: string,
  bytes: Uint8Array,
  contentType: string,
  signal?: AbortSignal,
): Promise<void> {
  const started = Date.now()
  let response: Response
  try {
    response = await webdavFetch(childUrl(base, path), {
      method: 'PUT',
      headers: {
        Authorization: auth,
        'Content-Type': contentType,
        Overwrite: 'T',
        'User-Agent': BACKUP_USER_AGENT,
      },
      body: bytes as unknown as BodyInit,
      signal,
    }, base.origin, false)
  } catch (error) {
    // 抛错时拿不到响应，耗时与原始错误是唯二的线索。
    console.warn(
      `[inkstone] WebDAV PUT error · ${path} · ${bytes.byteLength}B · ${Date.now() - started}ms · ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
    )
    throw error
  }
  await finishPut(response, path, bytes.byteLength, Date.now() - started)
}

/** 报错里带上的服务端原文长度上限。 */
const PUT_ERROR_DETAIL_LIMIT = 256

/** 取响应体里的服务端原文（如 Koofr 的 423 `Locked`）；读不到就退回状态行文本。 */
async function readErrorDetail(response: Response): Promise<string> {
  let text = ''
  try {
    const bytes = await readResponseBytesWithinLimit(response, PUT_ERROR_DETAIL_LIMIT)
    text = new TextDecoder().decode(bytes).replace(/\s+/g, ' ').trim()
  } catch {
    await response.body?.cancel().catch(() => {})
  }
  return (text || response.statusText.trim()).slice(0, PUT_ERROR_DETAIL_LIMIT)
}

async function finishPut(
  response: Response,
  path: string,
  byteLength: number,
  elapsedMs: number,
): Promise<void> {
  if (response.ok) {
    await response.body?.cancel().catch(() => {})
    console.log(`[inkstone] WebDAV PUT ok · ${path} · ${byteLength}B · ${elapsedMs}ms`)
    return
  }
  const detail = await readErrorDetail(response)
  console.warn(
    `[inkstone] WebDAV PUT failed · ${path} · ${byteLength}B · ${elapsedMs}ms · HTTP ${response.status} · ${detail}`,
  )
  if (response.status === 401) throw new Error("Incorrect username or password")
  if (response.status === 403) throw new Error('Write access is missing')
  if (response.status === 404) throw new Error(`Path not found: ${path}`)
  if (response.status === 507) throw new Error('The server is out of storage')
  throw new Error(`Upload ${path} failed: HTTP ${response.status}${detail ? ` · ${detail}` : ''}`)
}

/** 一批待上传的字节。续跑时由调用方重放计划得到，不再依赖快照闭包。 */
export interface BatchFile {
  path: string
  bytes: Uint8Array
  contentType: string
}

/** 批内并发 PUT 上限。 */
const PUT_CONCURRENCY = 3

/** 上传一批文件，供跨调用续跑使用。
 *
 * 批内并发：公网 WebDAV 的固定请求开销远大于带宽，串行 3 个控制文件就是 15 秒。
 * `skipMkdir` 由调用方在同一个 run 的后续步骤里设为 true —— 目录在第一步就建好了，
 * 重复 MKCOL 每次白等一轮往返。
 */
export async function webdavPutBatch(
  config: WebdavConfig,
  secret: WebdavSecret,
  runDir: string,
  files: readonly BatchFile[],
  signal?: AbortSignal,
  options: { skipMkdir?: boolean } = {},
): Promise<{ files: number; bytes: number }> {
  if (files.length === 0) return { files: 0, bytes: 0 }

  const base = baseUrl(config)
  const auth = authHeader(config, secret)
  const prefix = normalizeBackupPrefix(config.prefix ?? '')
  const fullPath = (path: string) => [prefix, runDir, path].filter(Boolean).join('/')

  if (!options.skipMkdir) {
    const dirs = new Set(
      files.map((file) => fullPath(file.path).slice(0, fullPath(file.path).lastIndexOf('/'))),
    )
    await ensureDirs(base, auth, [...dirs], new Set(), signal)
  }

  let bytes = 0
  await forEachConcurrent(files, PUT_CONCURRENCY, async (file) => {
    await webdavPutBytes(base, auth, fullPath(file.path), file.bytes, file.contentType, signal)
    bytes += file.bytes.byteLength
  })
  return { files: files.length, bytes }
}

/**
 * 列出备份根下的 run 目录与遗留 ZIP。`Depth: 1` 只取一层：目录各占一个 `href`，
 * 遗留的单文件 ZIP 也在同一层。以远端实况为准，记账会漂移。
 */
export async function webdavListBackups(
  config: WebdavConfig,
  secret: WebdavSecret,
  signal?: AbortSignal,
): Promise<string[]> {
  const entries = await webdavList(config, secret, joinBackupPath(config, 'backups'), signal)
  return entries.map((entry) => `backups/${entry.name}`)
}

/** 列出某个 run 目录下的全部文件（相对备份根）。逐层递归，靠 `resourcetype` 区分目录。 */
export async function webdavListDirFiles(
  config: WebdavConfig,
  secret: WebdavSecret,
  dir: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const out: string[] = []
  const basePath = joinBackupPath(config, dir)
  const queue = [basePath]
  let visited = 0

  while (queue.length && visited < 40) {
    visited++
    const current = queue.shift()!
    for (const entry of await webdavList(config, secret, current, signal)) {
      const full = `${current}/${entry.name}`
      if (entry.isDir) {
        queue.push(full)
        continue
      }
      // 相对备份根的路径：`backups/<stamp>/notes/x.md`
      out.push(`${dir}${full.slice(basePath.length)}`)
    }
  }
  return out
}

function joinBackupPath(config: WebdavConfig, path: string): string {
  return [normalizeBackupPrefix(config.prefix ?? ''), path].filter(Boolean).join('/')
}

interface WebdavEntry {
  name: string
  isDir: boolean
}

/**
 * 一次 PROPFIND Depth: 1，返回直接子项。`href` 可能是绝对 URL 或路径，且多半带自身，
 * 所以按「以当前路径开头、后面恰剩一段」判定；目录靠 `resourcetype` 的 `collection` 识别。
 */
async function webdavList(
  config: WebdavConfig,
  secret: WebdavSecret,
  path: string,
  signal?: AbortSignal,
): Promise<WebdavEntry[]> {
  const base = baseUrl(config)
  const response = await webdavFetch(childUrl(base, path), {
    method: 'PROPFIND',
    headers: {
      Authorization: authHeader(config, secret),
      Depth: '1',
      'Content-Type': 'application/xml',
      'User-Agent': BACKUP_USER_AGENT,
    },
    signal,
  }, base.origin)
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {})
    return []
  }
  if (response.status === 401) throw new Error('Incorrect username or password')
  if (!response.ok && response.status !== 207) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Listing ${path} failed: HTTP ${response.status}`)
  }

  const body = new TextDecoder().decode(await readResponseBytesWithinLimit(response, 2 * 1024 * 1024))
  const self = `/${path.replace(/^\/+|\/+$/g, '')}/`
  const out = new Map<string, WebdavEntry>()
  // 每个 <response> 内部同时含 href 与 resourcetype，必须成对解析。
  for (const match of body.matchAll(/<[^>]*:?response[\s>][\s\S]*?<\/[^>]*:?response>/gi)) {
    const block = match[0]
    const href = /<[^>]*:?href[^>]*>([\s\S]*?)<\/[^>]*:?href>/i.exec(block)?.[1]
    if (!href) continue
    const decoded = safeDecodeUri(decodeXmlText(href.trim()))
    const index = decoded.indexOf(self)
    if (index === -1) continue
    // 自身只差一个结尾斜杠，所以去掉斜杠后剩余为空。
    const rest = decoded.slice(index + self.length).replace(/\/+$/, '')
    if (!rest || rest.includes('/')) continue
    out.set(rest, { name: rest, isDir: /<[^>]*:?collection\b/i.test(block) })
  }
  return [...out.values()]
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

export async function webdavDeleteArchive(
  config: WebdavConfig,
  secret: WebdavSecret,
  archivePath: string,
  signal?: AbortSignal,
): Promise<void> {
  const base = baseUrl(config)
  const path = [normalizeBackupPrefix(config.prefix ?? ''), archivePath].filter(Boolean).join('/')
  const response = await webdavFetch(childUrl(base, path), {
    method: 'DELETE',
    headers: { Authorization: authHeader(config, secret), 'User-Agent': BACKUP_USER_AGENT },
    signal,
  }, base.origin)
  await response.body?.cancel().catch(() => {})
  if (!response.ok && response.status !== 404) throw new Error(`Deleting an old backup failed: HTTP ${response.status}`)
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  return a.every((value, index) => value === b[index])
}
