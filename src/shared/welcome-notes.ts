import { WELCOME_NOTE_CONTENT } from './welcome-note-content'
import type { AppLocale } from './types'

export interface WelcomeNoteTemplate {
  locale: AppLocale
  content: string
}

export function welcomeNoteContent(locale: AppLocale): string {
  return WELCOME_NOTE_CONTENT[locale]
}

export function welcomeNoteTemplates(preferredLocale: AppLocale = 'zh-CN'): WelcomeNoteTemplate[] {
  const secondaryLocale: AppLocale = preferredLocale === 'zh-CN' ? 'en-US' : 'zh-CN'
  return [preferredLocale, secondaryLocale].map((locale) => ({
    locale,
    content: welcomeNoteContent(locale),
  }))
}
