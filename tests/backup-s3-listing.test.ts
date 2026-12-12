import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { S3Config } from '../src/shared/types'
import { s3ListBackups, s3ListDirFiles } from '../src/worker/backup/s3'

/**
 * 真机回归：R2 的 `ListObjectsV2`（`delimiter=/`）把目录折进 `CommonPrefixes`，
 * 而 `<Prefix>` **带结尾斜杠**。不裁掉就对不上 `RUN_DIR_RE`，列表为空、
 * 清理静默跳过，现象是「目录数只增不减」。
 */

const responses = vi.hoisted(() => ({ queue: [] as string[] }))

vi.mock('aws4fetch', () => ({
  AwsClient: class {
    async fetch() {
      const body = responses.queue.shift() ?? '<ListBucketResult></ListBucketResult>'
      return new Response(body, { status: 200 })
    }
  },
}))

const config: S3Config = {
  endpoint: 'https://account.r2.cloudflarestorage.com',
  region: 'auto',
  bucket: 'backup-test',
  prefix: 'inkstone',
  pathStyle: true,
}
const secret = { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' }

/** R2 实际返回的样子：目录前缀带结尾斜杠，根下遗留 ZIP 在 Contents 里。 */
const LISTING = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>backup-test</Name>
  <Prefix>inkstone/backups/</Prefix>
  <Delimiter>/</Delimiter>
  <IsTruncated>false</IsTruncated>
  <CommonPrefixes><Prefix>inkstone/backups/20261212-170132-321/</Prefix></CommonPrefixes>
  <CommonPrefixes><Prefix>inkstone/backups/20261212-170316-958/</Prefix></CommonPrefixes>
  <Contents><Key>inkstone/backups/inkstone-backup-20261101-000000-000.zip</Key></Contents>
</ListBucketResult>`

const DIR_LISTING = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <IsTruncated>false</IsTruncated>
  <Contents><Key>inkstone/backups/20261212-170132-321/manifest.json</Key></Contents>
  <Contents><Key>inkstone/backups/20261212-170132-321/notes/a.md</Key></Contents>
</ListBucketResult>`

beforeEach(() => {
  responses.queue.length = 0
})

describe('S3 backup listing', () => {
  it('strips the trailing slash so run directories match the cleanup pattern', async () => {
    responses.queue.push(LISTING)
    const dirs = await s3ListBackups(config, secret, AbortSignal.timeout(1000))

    expect(dirs).toContain('backups/20261212-170132-321')
    expect(dirs).toContain('backups/20261212-170316-958')
    // 带斜杠的形式一定不能被返回，否则清理侧的正则过滤会把它丢掉。
    expect(dirs.some((dir) => dir.endsWith('/'))).toBe(false)
  })

  it('keeps legacy single-file ZIPs found at the backup root', async () => {
    responses.queue.push(LISTING)
    const dirs = await s3ListBackups(config, secret, AbortSignal.timeout(1000))
    expect(dirs).toContain('backups/inkstone-backup-20261101-000000-000.zip')
  })

  it('returns file keys relative to the backup root', async () => {
    responses.queue.push(DIR_LISTING)
    const files = await s3ListDirFiles(
      config,
      secret,
      'backups/20261212-170132-321',
      AbortSignal.timeout(1000),
    )
    expect(files.sort()).toEqual([
      'backups/20261212-170132-321/manifest.json',
      'backups/20261212-170132-321/notes/a.md',
    ])
  })

  it('works when no prefix is configured', async () => {
    responses.queue.push(`<?xml version="1.0"?><ListBucketResult>
      <CommonPrefixes><Prefix>backups/20261212-170132-321/</Prefix></CommonPrefixes>
    </ListBucketResult>`)
    const dirs = await s3ListBackups({ ...config, prefix: '' }, secret, AbortSignal.timeout(1000))
    expect(dirs).toEqual(['backups/20261212-170132-321'])
  })
})
