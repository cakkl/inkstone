import { describe, expect, it } from 'vitest'
import { friendlyError } from './common'

describe('friendlyError', () => {
  it('D1 内部错误提示数据库暂时不可用，而不是让人排查 DNS / 端口 / 证书', () => {
    expect(friendlyError(new Error('D1_ERROR: internal error; reference = e_test')))
      .toBe('The database is temporarily unavailable. Try again later')
  })

  it('外部连接类错误仍保留原提示', () => {
    expect(friendlyError(new Error('fetch failed'))).toBe('Could not connect. Check the URL')
  })
})
