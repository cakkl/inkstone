/** 用户界面语言（`users.settings.appearance.language`）的读取与回落。 */
import { mergeSettings } from '@shared/constants'
import type { AppLocale } from '@shared/types'

export function isAppLocale(value: unknown): value is AppLocale {
  return value === 'zh-CN' || value === 'en-US'
}

/** 从 `settingsRaw` 解析语言；缺失、非法或解析失败一律回落 `zh-CN`。 */
export function parseUserLocale(settingsRaw: string | null | undefined): AppLocale {
  if (!settingsRaw) return 'zh-CN'
  try {
    const locale = mergeSettings(JSON.parse(settingsRaw)).appearance.language
    return isAppLocale(locale) ? locale : 'zh-CN'
  } catch {
    return 'zh-CN'
  }
}

/** 调用方拿不到 `settingsRaw` 时才查一次 `users.settings`；失败回落 `zh-CN`。 */
export async function loadUserLocale(db: D1Database, userId: string): Promise<AppLocale> {
  try {
    const row = await db
      .prepare(`SELECT settings FROM users WHERE id = ?1`)
      .bind(userId)
      .first<{ settings: string | null }>()
    return parseUserLocale(row?.settings)
  } catch {
    return 'zh-CN'
  }
}
