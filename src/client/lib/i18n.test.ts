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

  /** 上传失败的原文（如 Koofr 的 423 `Locked`）要跟着走，否则只剩一个状态码。 */
  it('keeps the server detail of a failed upload', () => {
    const text = translate('Upload backups/stamp/part-002.tar failed: HTTP 423 · Locked')
    expect(text).toContain('part-002.tar')
    expect(text).toContain('423')
    expect(text).toContain('Locked')
  })
})

describe('translateApiError', () => {
  let translateApi: typeof import('./i18n').translateApiError

  beforeEach(async () => {
    localStorage.setItem('inkstone-locale', 'zh-CN')
    const mod = await import('./i18n')
    await mod.initI18n()
    translateApi = mod.translateApiError
  })

  it('falls back to the code message when the server sends nothing specific', () => {
    expect(translateApi('conflict', '')).toBe('内容已在别处修改，请刷新后重试')
    expect(translateApi('not_found', '')).toBe('请求的内容不存在')
  })

  /** 真机回归：`conflict` 曾一律显示成「内容已在别处修改」，用户看不出是备份在跑。 */
  it('keeps the specific server reason for a conflict', () => {
    expect(translateApi('conflict', 'A backup is still running. Wait for it to finish'))
      .toBe('已有备份正在进行，请等它结束')
    expect(translateApi('conflict', 'A backup or export is already running. Try again later'))
      .toBe('已有备份或导出正在进行，请稍后再试')
  })

  it('still uses the generic message for unknown conflict reasons', () => {
    expect(translateApi('conflict', 'Some brand new server reason')).toBe('内容已在别处修改，请刷新后重试')
  })
})
