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
