import { AwsClient } from 'aws4fetch'
import { truncateText } from '@shared/text-utils'
import type { S3Config, TestConnectionResult } from '@shared/types'
import type { Snapshot } from './snapshot'
import { backupSnapshotFiles } from './archive'
import {
  assertDeliveryFits,
  BACKUP_USER_AGENT,
  friendlyError,
  readResponseBytesWithinLimit,
  type DeliverResult,
} from './common'
import {
  normalizeBackupPrefix,
  normalizeS3Region,
  parseBackupEndpoint,
  validateS3Bucket,
} from './validation'

export interface S3Secret {
  accessKeyId?: string
  secretAccessKey?: string
}

function client(secret: S3Secret, config: S3Config): AwsClient {
  if (!secret.accessKeyId || !secret.secretAccessKey) {
    throw new Error('Access Key or Secret Key is missing')
  }
  return new AwsClient({
    accessKeyId: secret.accessKeyId,
    secretAccessKey: secret.secretAccessKey,
    region: normalizeS3Region(config.region),
    service: 's3',
    retries: 2,
    initRetryMs: 100,
  })
}

export function objectUrl(config: S3Config, key: string): string {
  const region = normalizeS3Region(config.region)
  const raw = config.endpoint?.trim() || `https://s3.${region === 'auto' ? 'us-east-1' : region}.amazonaws.com`
  const endpoint = parseBackupEndpoint(raw, 'Endpoint')
  const bucket = validateS3Bucket(config.bucket ?? '', config.pathStyle === true)
  const encodedKey = key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')

  if (config.pathStyle) {
    const prefix = endpoint.pathname.replace(/\/+$/, '')
    return `${endpoint.origin}${prefix}/${encodeURIComponent(bucket)}/${encodedKey}`
  }
  const prefix = endpoint.pathname.replace(/\/+$/, '')
  return `${endpoint.protocol}//${bucket}.${endpoint.host}${prefix}/${encodedKey}`
}

function joinKey(...parts: (string | undefined)[]): string {
  return parts
    .filter((p): p is string => Boolean(p && p.trim()))
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/')
}

export async function s3DeliverFiles(
  config: S3Config,
  secret: S3Secret,
  snapshot: Snapshot,
  runDir: string,
  signal?: AbortSignal,
): Promise<DeliverResult> {
  const aws = client(secret, config)
  const prefix = normalizeBackupPrefix(config.prefix ?? '')
  const files = backupSnapshotFiles(snapshot)
  assertDeliveryFits(files.length)

  let bytes = 0
  for (const file of files) {
    const key = joinKey(prefix, runDir, file.path)
    await putObject(aws, config, key, await readAll(await file.open()), file.contentType, snapshot.stamp, signal)
    bytes += file.byteLength
  }
  return { files: files.length, bytes }
}

/** 上传一批已取出的字节，供跨调用续跑使用。批大小由 `planBatchSize` 决定。 */
export async function s3PutBatch(
  config: S3Config,
  secret: S3Secret,
  planStamp: string,
  runDir: string,
  files: readonly { path: string; bytes: Uint8Array; contentType: string }[],
  signal?: AbortSignal,
): Promise<{ files: number; bytes: number }> {
  const aws = client(secret, config)
  const prefix = normalizeBackupPrefix(config.prefix ?? '')

  let bytes = 0
  for (const file of files) {
    const key = joinKey(prefix, runDir, file.path)
    await putObject(aws, config, key, file.bytes, file.contentType, planStamp, signal)
    bytes += file.bytes.byteLength
  }
  return { files: files.length, bytes }
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * 上传一个对象。body 必须是已知长度的字节：流式 body 会让运行时丢掉
 * `Content-Length`，S3 兼容存储直接回 411 Length Required（R2 实测）。
 */
async function putObject(
  aws: AwsClient,
  config: S3Config,
  key: string,
  body: Uint8Array,
  contentType: string,
  stamp: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await aws.fetch(objectUrl(config, key), {
    method: 'PUT',
    body: body as unknown as BodyInit,
    headers: {
      'Content-Type': contentType,
      'X-Amz-Meta-Inkstone-Backup': 'markdown-v3',
      'X-Amz-Meta-Inkstone-Snapshot': stamp,
      'User-Agent': BACKUP_USER_AGENT,
    },
    signal,
    redirect: 'manual',
  })
  if (!response.ok) throw new Error(await describeError(response, key))
  await response.body?.cancel().catch(() => {})
}

export async function s3Test(
  config: S3Config,
  secret: S3Secret,
  signal?: AbortSignal,
): Promise<TestConnectionResult> {
  const started = Date.now()
  try {
    if (!config.bucket?.trim()) return { ok: false, message: 'Enter a bucket name' }
    const aws = client(secret, config)
    const key = joinKey(
      normalizeBackupPrefix(config.prefix ?? ''),
      `.inkstone-check-${crypto.randomUUID()}`,
    )
    const url = objectUrl(config, key)
    const payload = new TextEncoder().encode(`inkstone ${new Date().toISOString()}`)
    let written = false
    let readWriteSucceeded = false
    let primaryFailure: TestConnectionResult | null = null
    try {
      const put = await aws.fetch(url, {
        method: 'PUT',
        body: payload as unknown as BodyInit,
        headers: { 'Content-Type': 'text/plain', 'User-Agent': BACKUP_USER_AGENT },
        signal,
        redirect: 'manual',
      })
      if (!put.ok) return { ok: false, message: await describeError(put, key) }
      written = true
      await put.body?.cancel().catch(() => {})

      const get = await aws.fetch(url, { method: 'GET', signal, redirect: 'manual' })
      if (!get.ok) {
        primaryFailure = { ok: false, message: `Write succeeded but read failed: ${await describeError(get, key)}` }
        return primaryFailure
      }
      const downloaded = await readResponseBytesWithinLimit(get, 1024)
      if (!bytesEqual(downloaded, payload)) {
        primaryFailure = { ok: false, message: 'The data read after writing did not match. Check the storage gateway or proxy' }
        return primaryFailure
      }

      readWriteSucceeded = true
      return {
        ok: true,
        message: 'Connection succeeded with read and write access',
        latencyMs: Date.now() - started,
      }
    } finally {
      if (written) {
        let cleanupError: Error | null = null
        try {
          const removed = await aws.fetch(url, {
            method: 'DELETE',
            signal: AbortSignal.timeout(5_000),
            redirect: 'manual',
          })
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
          console.warn('[inkstone] S3 test object cleanup failed:', cleanupError.message)
        }
      }
    }
  } catch (err) {
    return { ok: false, message: friendlyError(err) }
  }
}

async function describeError(res: Response, key: string): Promise<string> {
  let detail = ''
  try {
    const text = truncateText(
      new TextDecoder().decode(await readResponseBytesWithinLimit(res, 4096)),
      800,
    )
    detail = /<Message>([\s\S]*?)<\/Message>/.exec(text)?.[1] ?? text.replace(/<[^>]+>/g, ' ').trim()
  } catch {
  }

  const hints: Record<number, string> = {
    301: 'The bucket region does not match. Check region and endpoint',
    400: 'The request was rejected. Check region and endpoint',
    403: 'The key is invalid or lacks write access to this bucket',
    404: 'The bucket does not exist or the endpoint is incorrect',
    501: 'The service does not support this operation. Enable path-style access',
  }
  const hint = hints[res.status]
  return `HTTP ${res.status}${hint ? ` · ${hint}` : ''}${detail ? ` · ${detail}` : ''} (${key})`
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  return a.every((value, index) => value === b[index])
}

/**
 * 列出备份根下的 run 目录与遗留 ZIP。以远端实况为准而不是本地记账：
 * `delimiter=/` 把一层目录折进 `CommonPrefixes`（带结尾斜杠），根下旧 ZIP 在 `Contents`。
 */
export async function s3ListBackups(
  config: S3Config,
  secret: S3Secret,
  signal?: AbortSignal,
): Promise<string[]> {
  const backupRoot = joinKey(normalizeBackupPrefix(config.prefix ?? ''), 'backups')
  const out: string[] = []
  let token: string | undefined

  for (let page = 0; page < 5; page++) {
    const body = await listObjects(config, secret, backupRoot, '/', token, signal)
    // CommonPrefixes 的 Prefix 带结尾斜杠（delimiter 是 `/`），必须裁掉才对得上路径约定。
    for (const raw of xmlCommonPrefixes(body)) out.push(toBackupPath(raw, backupRoot))
    for (const raw of xmlObjectKeys(body)) out.push(toBackupPath(raw, backupRoot))

    const truncated = /<[^>]*:?IsTruncated>\s*true\s*</i.test(body)
    token = /<[^>]*:?NextContinuationToken>([\s\S]*?)</i.exec(body)?.[1]
    if (!truncated || !token) break
  }
  return out.filter(Boolean)
}

/** 列出某个 run 目录下的全部对象（相对备份根）。目录传 `backups/<stamp>`。 */
export async function s3ListDirFiles(
  config: S3Config,
  secret: S3Secret,
  dir: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const backupRoot = joinKey(normalizeBackupPrefix(config.prefix ?? ''), 'backups')
  const out: string[] = []
  let token: string | undefined

  for (let page = 0; page < 20; page++) {
    const body = await listObjects(
      config,
      secret,
      joinKey(backupRoot, dir.replace(/^backups\//, '')),
      null,
      token,
      signal,
    )
    for (const raw of xmlObjectKeys(body)) out.push(toBackupPath(raw, backupRoot))

    const truncated = /<[^>]*:?IsTruncated>\s*true\s*</i.test(body)
    token = /<[^>]*:?NextContinuationToken>([\s\S]*?)</i.exec(body)?.[1]
    if (!truncated || !token) break
  }
  return out.filter(Boolean)
}

async function listObjects(
  config: S3Config,
  secret: S3Secret,
  prefix: string,
  delimiter: '/' | null,
  token: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const url = new URL(bucketUrl(config))
  url.searchParams.set('list-type', '2')
  url.searchParams.set('prefix', `${prefix}/`)
  if (delimiter) url.searchParams.set('delimiter', delimiter)
  if (token) url.searchParams.set('continuation-token', token)

  const response = await client(secret, config).fetch(url.toString(), {
    method: 'GET',
    headers: { 'User-Agent': BACKUP_USER_AGENT },
    signal,
    redirect: 'manual',
  })
  if (!response.ok) throw new Error(await describeError(response, prefix))
  return new TextDecoder().decode(await readResponseBytesWithinLimit(response, 1024 * 1024))
}

/**
 * `<CommonPrefixes>` 块里的 `<Prefix>` 值（目录 key，带结尾斜杠）。
 *
 * 正则是字面量而不是拼接出来的：授权解析里用动态 `RegExp` 会被判 ReDoS，
 * 而且块名/tag 本来就只有这两种组合。
 */
function xmlCommonPrefixes(body: string): string[] {
  const out: string[] = []
  const blocks = body.matchAll(/<[^>]*:?CommonPrefixes[\s>][\s\S]*?<\/[^>]*:?CommonPrefixes>/gi)
  for (const block of blocks) {
    const inner = /<[^>]*:?Prefix>([\s\S]*?)<\/[^>]*:?Prefix>/i.exec(block[0])
    if (inner?.[1]) out.push(decodeXmlText(inner[1]))
  }
  return out
}

/** `<Contents>` 块里的 `<Key>` 值（对象 key）。 */
function xmlObjectKeys(body: string): string[] {
  const out: string[] = []
  const blocks = body.matchAll(/<[^>]*:?Contents[\s>][\s\S]*?<\/[^>]*:?Contents>/gi)
  for (const block of blocks) {
    const inner = /<[^>]*:?Key>([\s\S]*?)<\/[^>]*:?Key>/i.exec(block[0])
    if (inner?.[1]) out.push(decodeXmlText(inner[1]))
  }
  return out
}

/**
 * 把 S3 返回的完整 key 裁成相对备份根的路径（`backups/<stamp>` 或 `backups/<name>.zip`），
 * 并去掉结尾斜杠：`CommonPrefixes` 里的目录 key 一定带它。
 */
function toBackupPath(fullKey: string, backupRoot: string): string {
  const prefix = `${backupRoot}/`
  const relative = fullKey.startsWith(prefix) ? fullKey.slice(prefix.length) : fullKey
  const trimmed = relative.replace(/\/+$/, '')
  // 只认 `backups/` 下的条目，越界（前缀配错）时宁可不返回。
  return trimmed ? `backups/${trimmed}` : ''
}

/** bucket 级地址，用于 ListObjects（`objectUrl` 是对象级）。 */
function bucketUrl(config: S3Config): string {
  const object = new URL(objectUrl(config, ''))
  return object.toString().replace(/\/+$/, '')
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

export async function s3DeleteArchive(
  config: S3Config,
  secret: S3Secret,
  archivePath: string,
  signal?: AbortSignal,
): Promise<void> {
  const key = joinKey(normalizeBackupPrefix(config.prefix ?? ''), archivePath)
  const response = await client(secret, config).fetch(objectUrl(config, key), {
    method: 'DELETE', signal, redirect: 'manual',
  })
  if (!response.ok && response.status !== 404) throw new Error(await describeError(response, key))
  await response.body?.cancel().catch(() => {})
}
