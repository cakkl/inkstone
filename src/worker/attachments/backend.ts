import type { Env } from '../env'
import { toHex } from '../lib/encoding'
import type { AttachmentObjectStorage } from './keys'

export interface AttachmentObjectMetadata {
  userId: string
  objectId: string
  kind: 'attachment' | 'avatar'
  filename: string
  mime: string
  sha256: string
}

export interface AttachmentObjectStream {
  body: ReadableStream<Uint8Array>
  size: number | null
  metadata: Partial<AttachmentObjectMetadata> | null
}

export function selectAttachmentStorage(env: Env): AttachmentObjectStorage | null {
  if (env.FILES) return 'r2'
  if (env.FILES_KV) return 'kv'
  return null
}

export function isAttachmentObjectStorage(value: string): value is AttachmentObjectStorage {
  return value === 'r2' || value === 'kv'
}

export function hasAttachmentStorage(env: Env, storage: AttachmentObjectStorage): boolean {
  return storage === 'r2' ? Boolean(env.FILES) : Boolean(env.FILES_KV)
}

export async function putAttachmentObject(
  env: Env,
  storage: AttachmentObjectStorage,
  key: string,
  bytes: Uint8Array,
  metadata: AttachmentObjectMetadata,
): Promise<void> {
  if (storage === 'r2') {
    if (!env.FILES) throw new Error('R2 attachment storage is not configured')
    await env.FILES.put(key, bytes, {
      httpMetadata: { contentType: metadata.mime, cacheControl: 'private, max-age=31536000, immutable' },
      customMetadata: {
        userId: metadata.userId,
        objectId: metadata.objectId,
        kind: metadata.kind,
        sha256: metadata.sha256,
      },
    })
    return
  }

  if (!env.FILES_KV) throw new Error('KV attachment storage is not configured')
  await env.FILES_KV.put(key, bytes, {
    metadata: {
      userId: metadata.userId,
      objectId: metadata.objectId,
      kind: metadata.kind,
      filename: metadata.filename,
      mime: metadata.mime,
      sha256: metadata.sha256,
    },
  })
}

/**
 * 流式写入：Worker 不把文件读进堆。
 *
 * `R2.put` 只接受已知长度的流（`request.body` 或 `FixedLengthStream` 可读端）；
 * 传入 `sha256` 时 R2 边写边校验并回填实际摘要，这是唯一能省掉 Worker 全量 SHA-256 的路径。
 * KV 无校验能力，只能用调用方声明的值。
 *
 * 返回实际落库的 sha256（R2 回填值优先）。
 */
export async function putAttachmentObjectStream(
  env: Env,
  storage: AttachmentObjectStorage,
  key: string,
  stream: ReadableStream<Uint8Array>,
  metadata: AttachmentObjectMetadata,
): Promise<string> {
  if (storage === 'r2') {
    if (!env.FILES) throw new Error('R2 attachment storage is not configured')
    const object = await env.FILES.put(key, stream, {
      httpMetadata: { contentType: metadata.mime, cacheControl: 'private, max-age=31536000, immutable' },
      customMetadata: {
        userId: metadata.userId,
        objectId: metadata.objectId,
        kind: metadata.kind,
        sha256: metadata.sha256,
      },
      sha256: metadata.sha256,
    })
    const actual = object.checksums?.sha256
    return actual ? toHex(actual) : metadata.sha256
  }

  if (!env.FILES_KV) throw new Error('KV attachment storage is not configured')
  await env.FILES_KV.put(key, stream, {
    metadata: {
      userId: metadata.userId,
      objectId: metadata.objectId,
      kind: metadata.kind,
      filename: metadata.filename,
      mime: metadata.mime,
      sha256: metadata.sha256,
    },
  })
  return metadata.sha256
}

export async function readAttachmentObject(
  env: Env,
  storage: AttachmentObjectStorage,
  key: string,
): Promise<Uint8Array | null> {
  if (storage === 'r2') {
    if (!env.FILES) throw new Error('R2 attachment storage is not configured')
    const object = await env.FILES.get(key)
    return object ? new Uint8Array(await object.arrayBuffer()) : null
  }

  if (!env.FILES_KV) throw new Error('KV attachment storage is not configured')
  const value = await env.FILES_KV.get(key, 'arrayBuffer')
  return value ? new Uint8Array(value) : null
}

export async function readAttachmentObjectStream(
  env: Env,
  storage: AttachmentObjectStorage,
  key: string,
): Promise<AttachmentObjectStream | null> {
  if (storage === 'r2') {
    if (!env.FILES) throw new Error('R2 attachment storage is not configured')
    const object = await env.FILES.get(key)
    if (!object) return null
    return {
      body: object.body as ReadableStream<Uint8Array>,
      size: object.size,
      metadata: {
        ...object.customMetadata,
        mime: object.httpMetadata?.contentType,
      },
    }
  }

  if (!env.FILES_KV) throw new Error('KV attachment storage is not configured')
  if (typeof env.FILES_KV.getWithMetadata !== 'function') {
    const body = await env.FILES_KV.get(key, 'stream')
    return body
      ? { body: body as ReadableStream<Uint8Array>, size: null, metadata: null }
      : null
  }
  const object = await env.FILES_KV.getWithMetadata<AttachmentObjectMetadata>(key, 'stream')
  return object.value
    ? {
        body: object.value as ReadableStream<Uint8Array>,
        size: null,
        metadata: object.metadata,
      }
    : null
}

export async function deleteAttachmentObjects(
  env: Env,
  storage: AttachmentObjectStorage,
  keys: readonly string[],
): Promise<void> {
  if (!keys.length) return
  if (storage === 'r2') {
    if (!env.FILES) throw new Error('R2 attachment storage is not configured')
    await env.FILES.delete([...keys])
    return
  }

  if (!env.FILES_KV) throw new Error('KV attachment storage is not configured')
  for (let offset = 0; offset < keys.length; offset += 25) {
    await Promise.all(keys.slice(offset, offset + 25).map((key) => env.FILES_KV!.delete(key)))
  }
}
