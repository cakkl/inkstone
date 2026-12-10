import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublicUser, SessionInfo, SiteInfo } from '@shared/types'

const mocks = vi.hoisted(() => ({
  mem: new Map<string, unknown>(),
  failSet: false,
}))

vi.mock('idb-keyval', () => ({
  createStore: () => ({}),
  get: async (key: string) => mocks.mem.get(key),
  set: async (key: string, value: unknown) => {
    if (mocks.failSet) throw new Error('QuotaExceededError')
    mocks.mem.set(key, value)
  },
  del: async (key: string) => { mocks.mem.delete(key) },
  getMany: async (keys: string[]) => keys.map((key) => mocks.mem.get(key)),
  setMany: async (entries: Array<[string, unknown]>) => {
    for (const [key, value] of entries) mocks.mem.set(key, value)
  },
  update: async () => {},
  clear: async () => { mocks.mem.clear() },
}))

const { localDb } = await import('./db')

const user: PublicUser = {
  id: 'user-1', login: 'tester', name: 'Tester', avatarUrl: '',
  role: 'owner', createdAt: 1, username: 'tester',
}
const site: SiteInfo = {
  name: 'Inkstone', initialized: true, registrationOpen: false, r2Enabled: true,
  kvEnabled: false, attachmentStorage: 'r2', realtimeEnabled: true, version: '0.0.0',
  aiSummary: { enabled: false, allowAutoGenerate: false },
}
const session: SessionInfo = { user, site, settings: null }

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  mocks.mem.clear()
  mocks.failSet = false
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  warn.mockRestore()
})

const warned = (fragment: string) => warn.mock.calls.some((call: unknown[]) =>
  call.map((part) => String(part)).join(' ').includes(fragment))

describe('loadSession diagnostics', () => {
  it('stays silent when nothing was ever cached', async () => {
    expect(await localDb.loadSession()).toBeNull()
    expect(warn).not.toHaveBeenCalled()
  })

  it('logs a distinct reason per rejection', async () => {
    mocks.mem.set('session', { user: null, site })
    expect(await localDb.loadSession()).toBeNull()
    expect(warned('invalid structure')).toBe(true)

    warn.mockClear()
    mocks.mem.set('session', { user, site, settings: 5 })
    expect(await localDb.loadSession()).toBeNull()
    expect(warned('invalid settings')).toBe(true)

    warn.mockClear()
    mocks.mem.set('session', session)
    mocks.mem.set('userId', 'another-user')
    expect(await localDb.loadSession()).toBeNull()
    expect(warned('user mismatch')).toBe(true)
  })

  it('returns the cached session without logging when everything matches', async () => {
    mocks.mem.set('session', session)
    mocks.mem.set('userId', user.id)
    expect(await localDb.loadSession()).toMatchObject({ user: { id: user.id } })
    expect(warn).not.toHaveBeenCalled()
  })

  it('never logs session contents', async () => {
    mocks.mem.set('session', { user: null, site })
    await localDb.loadSession()
    const logged = warn.mock.calls.flat().map((part: unknown) => String(part)).join(' ')
    expect(logged).not.toContain('tester')
    expect(logged).not.toContain('user-1')
  })
})

describe('saveSession diagnostics', () => {
  it('reports a failed write only once until a write succeeds again', async () => {
    mocks.failSet = true
    await localDb.saveSession(session)
    await localDb.saveSession(session)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warned('write failed')).toBe(true)
    expect(warn.mock.calls[0]!.at(-1)).toBeInstanceOf(Error)

    mocks.failSet = false
    await localDb.saveSession(session)
    expect(mocks.mem.get('session')).toMatchObject({ user: { id: user.id } })

    mocks.failSet = true
    await localDb.saveSession(session)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('does not warn on a successful write', async () => {
    await localDb.saveSession(session)
    expect(warn).not.toHaveBeenCalled()
  })
})
