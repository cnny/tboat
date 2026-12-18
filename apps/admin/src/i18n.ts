import {
  formatTemplate,
  getLocaleOption,
  LOCALE_STORAGE_KEY,
  normalizeLocale,
  type Locale,
  type TemplateParams,
} from '@tboat/protocol'
import { loadMessages, type Messages } from './locales'
import { apiBase } from './base'

export type MessageKey = keyof Messages
let messages: Messages

const localeStorageKey = `${LOCALE_STORAGE_KEY}:${apiBase}`
const url = new URL(location.href)
const requested = url.searchParams.get('lang')
let stored: string | null = null
try {
  stored = localStorage.getItem(localeStorageKey) ?? localStorage.getItem(LOCALE_STORAGE_KEY)
} catch {
  // Storage is optional in a private browser window.
}

export let locale = normalizeLocale(requested || stored || navigator.languages.join(','))
export let intl = getLocaleOption(locale).intlLocale

export async function applyLanguage(next: Locale) {
  messages = (await loadMessages[next]()).default
  locale = next
  const option = getLocaleOption(next)
  intl = option.intlLocale
  document.documentElement.lang = option.htmlLang
  document.documentElement.dir = option.dir
  try {
    localStorage.setItem(localeStorageKey, next)
  } catch {
    // The current tab can still use the selected language.
  }
  return next
}

if (requested) {
  url.searchParams.delete('lang')
  history.replaceState(null, '', url)
}

export function tr(key: MessageKey, params?: TemplateParams) {
  return formatTemplate(messages[key], params)
}
export function number(value: number, options?: Intl.NumberFormatOptions) {
  return value.toLocaleString(intl, options)
}
export function date(iso: string, options: Intl.DateTimeFormatOptions = { dateStyle: 'medium' }) {
  return new Date(iso).toLocaleDateString(intl, { timeZone: 'UTC', ...options })
}
export function joinNames(values: string[]) {
  return new Intl.ListFormat(intl, { type: 'unit', style: 'short' }).format(values)
}
