import { APP_VERSION } from '@shared/constants'

export interface DeliverResult {
  files: number
  bytes: number
}


export const BACKUP_USER_AGENT = `Mozilla/5.0 (compatible; InkstoneBackup/${APP_VERSION})`

/** 一次调用能发的子请求数。Free 是 50 且 D1 查询也算，所以要给快照构建与状态写入留余量。 */
const DELIVERY_SUBREQUEST_BUDGET = 40

/** 一次调用发不完时，备份会自动切成多次调用续跑（见 `durable/backup-runner.ts`）。 */
export function fitsInOneRun(plannedSubrequests: number): boolean {
  return plannedSubrequests <= DELIVERY_SUBREQUEST_BUDGET
}

/**
 * 单次调用装不下时提前拒绝。
 *
 * 传到一半失败会在目标上留半份备份；提前报错才能给出可操作的原因。
 * （大账号主线用 `durable/backup-runner.ts` 续跑，不走这里。）
 */
export function assertDeliveryFits(plannedSubrequests: number): void {
  if (fitsInOneRun(plannedSubrequests)) return
  throw new Error(
    `This backup needs about ${plannedSubrequests} requests, over the `
    + `${DELIVERY_SUBREQUEST_BUDGET} the Workers Free plan can issue in one run. `
    + 'Reduce the number of notes or attachments, or wait for chunked backups.',
  )
}


export function friendlyError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (/SignatureDoesNotMatch/i.test(message)) return 'Signature mismatch. Check the Secret Key and region'
  if (/InvalidAccessKeyId/i.test(message)) return 'The Access Key is invalid'
  if (/aborted|timeout/i.test(message)) return 'Connection timed out. Check the network and URL'
  if (/fetch failed|Network|ENOTFOUND|getaddrinfo/i.test(message)) {
    return 'Could not connect. Check the URL'
  }
  if (/internal error; reference/i.test(message)) {
    return 'Could not connect. Check DNS, the port, and the TLS certificate'
  }
  return message
}


export function isTransientBackupError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return (
    /\bHTTP\s+(?:408|425|429|5\d\d)\b/i.test(message) ||
    /aborted|timeout|fetch failed|network|enotfound|getaddrinfo|internal error; reference/i.test(message)
  )
}


export async function readResponseBytesWithinLimit(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get('Content-Length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new Error('The third-party response exceeds the safety limit')
  }
  if (!response.body) return new Uint8Array()

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error('The third-party response exceeds the safety limit')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}
