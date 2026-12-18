import type { Locale } from '@tboat/protocol'
import type en from './en.json'

export type Messages = typeof en

export const loadMessages: Record<Locale, () => Promise<{ default: Messages }>> = {
  en: () => import('./en.json'),
  'zh-CN': () => import('./zh-CN.json'),
  'zh-TW': () => import('./zh-TW.json'),
  ja: () => import('./ja.json'),
  ko: () => import('./ko.json'),
  es: () => import('./es.json'),
  fr: () => import('./fr.json'),
  de: () => import('./de.json'),
  'pt-BR': () => import('./pt-BR.json'),
  ru: () => import('./ru.json'),
  it: () => import('./it.json'),
  ar: () => import('./ar.json'),
}
