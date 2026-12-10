import { create } from 'zustand'
import { DEFAULT_SETTINGS, mergeSettings, mergeSettingsPatch } from '@shared/constants'
import type { PublicUser, SessionInfo, SiteInfo, TotpLoginChallenge, UserSettings } from '@shared/types'
import { api, ApiError } from '../lib/api'
import { getLocale, setLocale, t } from '../lib/i18n'
import { localDb } from '../lib/db'
import { detectedTimezone, shouldUpdateTimezone } from '../lib/timezone'
import { applyThemeToDom, useUi } from './ui'

interface SessionState {
  /** 没有可用缓存且连不上服务端：给可重试界面，不伪装成未登录。 */
  status: 'loading' | 'anonymous' | 'authed' | 'unavailable'
  user: PublicUser | null
  site: SiteInfo | null
  settings: UserSettings
  authError: string | null

  load: () => Promise<void>
  passwordLogin: (username: string, password: string) => Promise<TotpLoginChallenge | null>
  totpLogin: (challengeToken: string, code: string) => Promise<void>
  passwordRegister: (username: string, password: string) => Promise<void>
  refresh: () => Promise<void>
  refreshSettings: () => Promise<void>
  /** 全量快照里带下来的设置 / 资料 / 站点，直接采用，不再单独请求。 */
  applyPushedSession: (info: SessionInfo) => void
  updateProfile: (patch: { name?: string; avatarUrl?: string }) => Promise<PublicUser>
  updateRegistration: (enabled: boolean, password: string) => Promise<void>
  logout: () => Promise<void>
  updateSettings: (patch: DeepPartial<UserSettings>, options?: { silent?: boolean }) => void
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? Partial<T[K]> : T[K] }

let saveTimer: number | undefined
let pendingSettingsPatch: DeepPartial<UserSettings> | null = null
let inFlightSettingsPatch: DeepPartial<UserSettings> | null = null
let pendingSettingsShouldNotify = false
let settingsSaveInFlight = false
let settingsRetryDelay = 1_500
let settingsEpoch = 0
let settingsSaveToken = 0
let settingsSaveCompletion: Promise<void> = Promise.resolve()
let settingsUserId: string | null = null
let settingsRequestSequence = 0
let sessionRequestSequence = 0
let logoutPromise: Promise<void> | null = null
let registrationMutationSequence = 0
let sessionCacheTask: Promise<void> = Promise.resolve()
let sessionCacheEpoch = 0
let loadTask: Promise<void> | null = null

async function clearAttachmentCache(): Promise<void> {
  if (typeof caches === 'undefined')
    return
  try {
    const keys = await caches.keys()
    await Promise.all(keys
      .filter((key) => key.startsWith('inkstone-files-'))
      .map((key) => caches.delete(key)))
  } catch {
  }
}

export const useSession = create<SessionState>((set, get) => ({
  status: 'loading',
  user: null,
  site: null,
  settings: DEFAULT_SETTINGS,
  authError: null,

  load() {
    if (loadTask)
      return loadTask
    loadTask = runLoad(set, get).finally(() => { loadTask = null })
    return loadTask
  },

  async passwordLogin(username, password) {
    const sequence = ++sessionRequestSequence
    const result = await api.auth.login(username, password)
    if (sequence !== sessionRequestSequence) return null
    if ('twoFactorRequired' in result) return result
    const info = result
    await persistSession(info)
    if (sequence !== sessionRequestSequence) return null
    adopt(info, set)
    return null
  },

  async totpLogin(challengeToken, code) {
    const sequence = ++sessionRequestSequence
    const info = await api.auth.totp.completeLogin(challengeToken, code)
    if (sequence !== sessionRequestSequence) return
    await persistSession(info)
    if (sequence !== sessionRequestSequence) return
    adopt(info, set)
    if (info.recoveryCodeUsed) {
      useUi.getState().toast({
        title: t('auth.recovery_code_used'),
        description: t('auth.recovery_codes_remaining', {
          count: info.recoveryCodesRemaining ?? 0,
        }),
        tone: info.recoveryCodesRemaining && info.recoveryCodesRemaining > 2 ? 'success' : 'danger',
      })
    }
  },

  async passwordRegister(username, password) {
    const sequence = ++sessionRequestSequence
    const info = await api.auth.register(username, password)
    if (sequence !== sessionRequestSequence) return
    await persistSession(info)
    if (sequence !== sessionRequestSequence) return
    adopt(info, set)
  },


  async refresh() {
    const sequence = ++sessionRequestSequence
    const info = await api.session()
    if (sequence !== sessionRequestSequence) return
    await persistSession(info)
    if (sequence !== sessionRequestSequence) return
    adopt(info, set)
  },

  applyPushedSession(info) {
    adopt(info, set)
    void persistSession(info).catch((error) => { console.warn('[inkstone] session cache write failed', error) })
  },

  async refreshSettings() {
    const epoch = settingsEpoch
    const sequence = ++settingsRequestSequence
    const remote = await api.settings.get()
    if (epoch !== settingsEpoch || sequence !== settingsRequestSequence) return
    const localPatch = outstandingSettingsPatch()
    const settings = localPatch ? mergeSettingsPatch(remote, localPatch) : remote
    set({ settings })
    syncAppearanceToDom(settings)
    cacheCurrentSession(get())
    adoptTimezone(get, settings)
  },

  async updateProfile(patch) {
    const before = get().user
    if (before) {
      set({ user: { ...before, ...patch } })
      cacheCurrentSession(get())
    }
    try {
      const user = await api.auth.updateProfile(patch)
      const current = get().user
      if (current?.id === user.id) {
        set({
          user: {
            ...user,
            name: patch.name === undefined || current.name !== patch.name ? current.name : user.name,
            avatarUrl: patch.avatarUrl === undefined || current.avatarUrl !== patch.avatarUrl
              ? current.avatarUrl
              : user.avatarUrl,
          },
        })
        cacheCurrentSession(get())
      }
      return user
    } catch (error) {
      const current = get().user
      if (before && current?.id === before.id) {
        set({
          user: {
            ...current,
            ...(patch.name !== undefined && current.name === patch.name ? { name: before.name } : {}),
            ...(patch.avatarUrl !== undefined && current.avatarUrl === patch.avatarUrl
              ? { avatarUrl: before.avatarUrl }
              : {}),
          },
        })
        cacheCurrentSession(get())
      }
      throw error
    }
  },

  async updateRegistration(enabled, password) {
    const before = get().site
    const sequence = ++registrationMutationSequence
    if (before) {
      set({ site: { ...before, registrationOpen: enabled } })
      cacheCurrentSession(get())
    }
    try {
      const result = await api.auth.updateRegistration(enabled, password)
      if (sequence === registrationMutationSequence && get().site) {
        set({ site: { ...get().site!, registrationOpen: result.registrationOpen } })
        cacheCurrentSession(get())
      }
    } catch (error) {
      if (sequence === registrationMutationSequence && before) {
        set({ site: before })
        cacheCurrentSession(get())
      }
      throw error
    }
  },

  async logout() {
    if (logoutPromise) return logoutPromise
    const task = (async () => {
      // Push unsaved offline edits before clearing local data, otherwise
      // they would be silently dropped. Dynamic import keeps the session
      // store free of a circular dependency on the notes store.
      let pending = 0
      try {
        const { useNotes } = await import('../store/notes')
        try {
          await useNotes.getState().flush({ immediate: true })
        } catch {
          pending = Math.max(1, useNotes.getState().pendingCount)
        }
        pending = Math.max(pending, useNotes.getState().pendingCount)
      } catch {
        pending = 1
      }

      window.clearTimeout(saveTimer)
      if (settingsSaveInFlight) await settingsSaveCompletion
      window.clearTimeout(saveTimer)
      await flushSettingsPatch(set, get)
      const unsaved = pending + (pendingSettingsPatch ? 1 : 0)
      if (unsaved > 0) {
        const proceed = window.confirm(t('session.logout_pending_changes', { count: String(unsaved) }))
        if (!proceed) return
      }

      try {
        await api.logout()
      } catch (err) {
        useUi.getState().toast({
          title: t('session.logout_failed'),
          description: err instanceof ApiError ? err.message : String(err),
          tone: 'danger',
        })
        return
      }

      sessionRequestSequence++
      sessionCacheEpoch++
      const pendingSessionCache = sessionCacheTask
      resetSettingsPersistence(null)
      await pendingSessionCache.catch(() => {})
      await localDb.clear()
      await clearAttachmentCache()
      set({ status: 'anonymous', user: null, settings: DEFAULT_SETTINGS })
      location.reload()
    })()
    logoutPromise = task
    try {
      await task
    } finally {
      // 只有当前调用会设置该变量（并发调用在上面的提前返回里），所以无需比对身份。
      logoutPromise = null
    }
  },

  updateSettings(patch, options) {
    const next = mergeSettingsPatch(get().settings, patch)
    set({ settings: next })
    syncAppearanceToDom(next)
    cacheCurrentSession(get())
    pendingSettingsPatch = mergeSettingsPatches(pendingSettingsPatch, patch)
    pendingSettingsShouldNotify ||= !options?.silent


    window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => void flushSettingsPatch(set, get), 420)
  },
}))

type SessionSetter = (partial: Partial<SessionState>) => void

async function flushSettingsPatch(set: SessionSetter, get: () => SessionState): Promise<void> {
  saveTimer = undefined
  if (settingsSaveInFlight || !pendingSettingsPatch) return

  const outgoing = pendingSettingsPatch
  const shouldNotify = pendingSettingsShouldNotify
  pendingSettingsPatch = null
  pendingSettingsShouldNotify = false
  inFlightSettingsPatch = outgoing
  settingsSaveInFlight = true
  let resolveCompletion!: () => void
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve
  })
  settingsSaveCompletion = completion
  const epoch = settingsEpoch
  const token = ++settingsSaveToken
  const responseSequence = ++settingsRequestSequence
  try {
    const saved = await api.settings.save(outgoing as Partial<UserSettings>)
    if (epoch !== settingsEpoch || token !== settingsSaveToken) return
    settingsRetryDelay = 1_500
    if (responseSequence === settingsRequestSequence) {
      const settings = pendingSettingsPatch
        ? mergeSettingsPatch(saved, pendingSettingsPatch)
        : saved
      set({ settings })
      syncAppearanceToDom(settings)
      cacheCurrentSession(get())
    }
  } catch (err) {
    if (epoch !== settingsEpoch || token !== settingsSaveToken) return

    pendingSettingsPatch = mergeSettingsPatches(outgoing, pendingSettingsPatch)
    if (shouldNotify) {
      useUi.getState().toast({
        title: t("session.could_not_save_settings"),
        description: err instanceof ApiError ? err.message : String(err),
        tone: 'danger',
      })
    }
    window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(
      () => void flushSettingsPatch(set, get),
      settingsRetryDelay,
    )
    settingsRetryDelay = Math.min(30_000, settingsRetryDelay * 2)
  } finally {
    if (epoch === settingsEpoch && token === settingsSaveToken) {
      inFlightSettingsPatch = null
      settingsSaveInFlight = false
      if (pendingSettingsPatch && saveTimer === undefined) {
        saveTimer = window.setTimeout(() => void flushSettingsPatch(set, get), 0)
      }
    }
    resolveCompletion()
  }
}

function resetSettingsPersistence(userId: string | null): void {
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  pendingSettingsPatch = null
  inFlightSettingsPatch = null
  pendingSettingsShouldNotify = false
  settingsSaveInFlight = false
  settingsSaveCompletion = Promise.resolve()
  settingsRetryDelay = 1_500
  settingsUserId = userId
  settingsEpoch++
  settingsSaveToken++
  settingsRequestSequence++
}

function outstandingSettingsPatch(): DeepPartial<UserSettings> | null {
  return mergeSettingsPatches(inFlightSettingsPatch, pendingSettingsPatch)
}

function mergeSettingsPatches(
  first: DeepPartial<UserSettings> | null,
  second: DeepPartial<UserSettings> | null,
): DeepPartial<UserSettings> | null {
  if (!first) return second
  if (!second) return first
  return {
    ...(first.appearance || second.appearance
      ? { appearance: { ...first.appearance, ...second.appearance } }
      : {}),
    ...(first.editor || second.editor
      ? { editor: { ...first.editor, ...second.editor } }
      : {}),
    ...(first.preview || second.preview
      ? { preview: { ...first.preview, ...second.preview } }
      : {}),
    ...(first.backup || second.backup
      ? { backup: { ...first.backup, ...second.backup } }
      : {}),
    ...(first.sync || second.sync
      ? { sync: { ...first.sync, ...second.sync } }
      : {}),
  }
}

function adopt(info: SessionInfo, set: (partial: Partial<SessionState>) => void): void {
  const nextUserId = info.user?.id ?? null
  if (settingsUserId !== nextUserId) resetSettingsPersistence(nextUserId)
  const remote = mergeSettings(info.settings ?? {})
  const localPatch = outstandingSettingsPatch()
  const settings = localPatch ? mergeSettingsPatch(remote, localPatch) : remote
  set({
    status: info.user ? 'authed' : 'anonymous',
    user: info.user,
    site: info.site,
    settings,
    authError: null,
  })
  if (info.user) syncAppearanceToDom(settings)
}

/**
 * 自动摘要只在用户本地夜间执行，服务端需要用户时区。
 * 缺失或与当前设备不一致时静默写回（换时区/出差后窗口才不会按旧时区算）。
 */
function adoptTimezone(get: () => SessionState, settings: UserSettings): void {
  const detected = detectedTimezone()
  if (!shouldUpdateTimezone(settings.appearance.timezone, detected)) return
  get().updateSettings({ appearance: { timezone: detected } }, { silent: true })
}

async function persistSession(info: SessionInfo): Promise<void> {
  if (info.user) await queueSessionCache(info)
  else {
    sessionCacheEpoch++
    await sessionCacheTask.catch(() => {})
    // 服务端返回匿名：清缓存，下次启动就是「无缓存」状态。
    await localDb.clearSession()
  }
}

async function runLoad(
  set: (partial: Partial<SessionState>) => void,
  get: () => SessionState,
): Promise<void> {
  const sequence = ++sessionRequestSequence
  const cached = await localDb.loadSession()
  if (sequence !== sessionRequestSequence)
    return
  if (cached?.user) {
    adopt(cached, set)
    // 与下面的会话请求并行拉外壳；未登录不发。
    void import('../features/shell/AppShell').catch(() => {})
  }
  try {
    const info = await api.session()
    if (sequence !== sessionRequestSequence) return
    adopt(info, set)
    if (info.user)
      void persistSession(info).catch((error) => { console.warn('[inkstone] session cache write failed', error) })
    else
      await persistSession(info)
  } catch (err) {
    if (sequence !== sessionRequestSequence) return
    // 会话确实失效才回登录页。
    if (err instanceof ApiError && err.isAuth) {
      // 这条会直接导致「下次启动无会话缓存」，必须留下痕迹。
      console.warn('[inkstone] session cache cleared: server reports the session is invalid')
      void localDb.clearSession()
      set({ status: 'anonymous', user: null, authError: null })
      return
    }
    // 有缓存会话时，瞬时失败只是「还没对齐」：保持可用，等 online / 可见性 / WS 重连再试。
    if (get().status === 'authed') return
    // 没缓存又连不上：可重试的失败态。文案在渲染时翻译——请求可能早于 i18n 加载而失败。
    console.warn('[inkstone] session load failed:', err)
    set({ status: 'unavailable', authError: null })
  }
}

function cacheCurrentSession(state: SessionState): void {
  if (!state.user || !state.site) return
  void queueSessionCache({ user: state.user, site: state.site, settings: state.settings })
}

function queueSessionCache(info: SessionInfo): Promise<void> {
  const epoch = sessionCacheEpoch
  const task = sessionCacheTask.then(async () => {
    if (epoch === sessionCacheEpoch) await localDb.saveSession(info)
  })
  sessionCacheTask = task.catch(() => {})
  return task
}


export function syncAppearanceToDom(settings: UserSettings): void {
  const { appearance, preview } = settings
  const root = document.documentElement
  const setStyle = (name: string, value: string) => {
    if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value)
  }
  setStyle('--prose-size', `${appearance.proseSize}px`)
  setStyle('--prose-line', String(appearance.proseLineHeight))
  setStyle(
    '--prose-width',
    { narrow: '58ch', normal: '72ch', wide: '88ch', full: '100%' }[appearance.proseWidth] ?? '72ch',
  )
  setStyle('--editor-size', `${settings.editor.fontSize}px`)
  if (root.dataset.preview !== preview.layout) root.dataset.preview = preview.layout
  if (getLocale() !== appearance.language) setLocale(appearance.language)

  useUi.getState().applyAppearance({
    theme: appearance.theme,
    accent: appearance.accent,
    background: appearance.background,
    fontScale: appearance.proseSize,
  })
  if (useUi.getState().density !== appearance.density) useUi.setState({ density: appearance.density })
}

export function watchSystemTheme(): () => void {
  const media = window.matchMedia('(prefers-color-scheme: dark)')
  const onChange = () => {
    if (useSession.getState().settings.appearance.theme === 'system') {
      applyThemeToDom(useUi.getState())
    }
  }
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}
