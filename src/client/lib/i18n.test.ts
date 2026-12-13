import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type IdleCallback = () => void

const loadI18n = async () => {
  vi.resetModules()
  return import('./i18n')
}

describe('initI18n', () => {
  let idleCallbacks: IdleCallback[]

  beforeEach(() => {
    idleCallbacks = []
    localStorage.clear()
    vi.stubGlobal('requestIdleCallback', (callback: IdleCallback) => {
      idleCallbacks.push(callback)
      return idleCallbacks.length
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('首帧只等当前语言，另一门语言推迟到空闲', async () => {
    localStorage.setItem('inkstone-locale', 'zh-CN')
    const i18n = await loadI18n()

    await i18n.initI18n()

    // 当前语言已就绪：文案是中文，不是键名也不是英文。
    expect(i18n.getLocale()).toBe('zh-CN')
    expect(i18n.t('common.loading')).toBe('加载中…')
    // 兜底字典没有阻塞首帧，而是排进了空闲回调。
    expect(idleCallbacks).toHaveLength(1)
  })

  it('空闲回调执行后仍可正常切换语言', async () => {
    localStorage.setItem('inkstone-locale', 'en-US')
    const i18n = await loadI18n()
    await i18n.initI18n()
    expect(i18n.t('common.loading')).toBe('Loading…')

    for (const callback of idleCallbacks) callback()
    await i18n.setLocaleAsync('zh-CN')

    expect(i18n.getLocale()).toBe('zh-CN')
    expect(i18n.t('common.loading')).toBe('加载中…')
  })
})

describe('translateServiceMessage', () => {
  // 只导入一次：`loadI18n` 会 resetModules，再 import 会拿到没加载字典的新实例。
  let translate: typeof import('./i18n').translateServiceMessage

  beforeEach(async () => {
    localStorage.setItem('inkstone-locale', 'zh-CN')
    const mod = await import('./i18n')
    await mod.initI18n()
    translate = mod.translateServiceMessage
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  /**
   * 真机回归：错误凭据时服务端存的是
   * `HTTP 403 · 提示 · The request signature ... Check your secret access key (路径)`；
   * 只显示状态码会丢掉最有用的一句。
   */
  it('keeps the actionable part of a storage error', () => {
    const message =
      'HTTP 403 · The key is invalid or lacks write access to this bucket · ' +
      'The request signature we calculated does not match the signature you provided. ' +
      'Check your secret access key and signing method. (inkstone/backups/20261212-180019-001/notes/a.md)'

    const text = translate(message)

    expect(text).toContain('403')
    // 具体原因必须保留，路径这类噪声可以丢。
    expect(text).toContain('signature')
    expect(text).not.toContain('inkstone/backups/')
  })

  it('falls back to the plain status message when there is no detail', () => {
    expect(translate('HTTP 403')).toContain('403')
  })
})
