import { describe, expect, it } from 'vitest'
import { createAvatarDataUri, createRandomAvatarPreferences, resolveAvatarSource } from './avatar'

/**
 * 头像由 DiceBear 在客户端生成，只存 seed。这里锁定输出形态：
 * 库大版本升级时（micah 9 的 JS 组件 → dicebear 11 的 JSON 定义）绘图会变，
 * 但「合法 SVG + 同一 seed 稳定 + 自定义颜色生效」这三条不能破。
 */
describe('createAvatarDataUri', () => {
  it('returns an SVG data URI', () => {
    const uri = createAvatarDataUri('0123456789abcdef0123456789abcdef')
    expect(uri).toMatch(/^data:image\/svg\+xml(;charset=utf-8)?,/)
    const svg = decodeURIComponent(uri.slice(uri.indexOf(',') + 1))
    expect(svg.startsWith('<svg')).toBe(true)
    expect(svg).toContain('viewBox="0 0 360 360"')
  })

  it('is deterministic for the same seed', () => {
    expect(createAvatarDataUri('alice')).toBe(createAvatarDataUri('alice'))
  })

  it('differs between seeds', () => {
    expect(createAvatarDataUri('alice')).not.toBe(createAvatarDataUri('bob'))
  })

  /** seed 决定背景色，必须真的写进 SVG —— 否则用户看到的全是默认色。 */
  it('applies the seed-derived background colour', () => {
    const uri = createAvatarDataUri('张三')
    const svg = decodeURIComponent(uri.slice(uri.indexOf(',') + 1))
    expect(svg).toMatch(/fill="#(f87171|fb923c|09acf4|f472b6|a78bfa|34d399)"/)
  })

  /** 空白 seed 会让 DiceBear 的 PRNG 退化，统一回退成 `?`。 */
  it('falls back to a placeholder seed when empty', () => {
    expect(createAvatarDataUri('   ')).toBe(createAvatarDataUri('?'))
  })

  it('caches repeated seeds', () => {
    const first = createAvatarDataUri('cached-seed')
    expect(createAvatarDataUri('cached-seed')).toBe(first)
  })
})

describe('resolveAvatarSource', () => {
  it('generates an avatar for a bare display name', () => {
    expect(resolveAvatarSource(null, 'alice')).toMatch(/^data:image\/svg\+xml/)
  })

  it('prefers a stored generated-avatar preference', () => {
    const preference = 'dicebear:0123456789abcdef0123456789abcdef'
    expect(resolveAvatarSource(preference, 'alice')).toBe(createAvatarDataUri('0123456789abcdef0123456789abcdef'))
  })

  it('prefers an uploaded bitmap avatar', () => {
    const bitmap = 'data:image/png;base64,iVBORw0KGgo='
    expect(resolveAvatarSource(bitmap, 'alice')).toBe(bitmap)
  })
})

describe('createRandomAvatarPreferences', () => {
  it('returns the requested number of distinct 32-hex seeds', () => {
    const preferences = createRandomAvatarPreferences(5)
    expect(preferences).toHaveLength(5)
    for (const preference of preferences) {
      expect(preference).toMatch(/^dicebear:[0-9a-f]{32}$/)
    }
    expect(new Set(preferences).size).toBe(5)
  })
})
