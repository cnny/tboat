import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import {
  DEFAULT_LOCALE,
  formatTemplate,
  getLocaleOption,
  LOCALE_STORAGE_KEY,
  normalizeLocale,
  SUPPORTED_LOCALES,
  type Locale,
  type TemplateParams
} from '@tboat/protocol'
import { chatEn, chatZhCN } from './locales/chat'
import { commonEn, commonZhCN } from './locales/common'
import { enterpriseEn, enterpriseZhCN } from './locales/enterprise'
import { settingsEn, settingsZhCN } from './locales/settings'
import { ar } from './packs/ar'
import { de } from './packs/de'
import { es } from './packs/es'
import { fr } from './packs/fr'
import { it } from './packs/it'
import { ja } from './packs/ja'
import { ko } from './packs/ko'
import { ptBR } from './packs/pt-BR'
import { ru } from './packs/ru'
import { zhTW } from './packs/zh-TW'

export { DEFAULT_LOCALE, SUPPORTED_LOCALES, type Locale, type TemplateParams }

export const en = {
  ...commonEn,
  ...chatEn,
  ...settingsEn,
  ...enterpriseEn
} as const

export type DesktopTranslationKey = keyof typeof en

export const zhCN: Record<DesktopTranslationKey, string> = {
  ...commonZhCN,
  ...chatZhCN,
  ...settingsZhCN,
  ...enterpriseZhCN
}

export const MESSAGES: Record<Locale, Record<DesktopTranslationKey, string>> = {
  en,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  ja,
  ko,
  es,
  fr,
  de,
  'pt-BR': ptBR,
  ru,
  it,
  ar
}

function readStoredLocale(): Locale {
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (!raw) return DEFAULT_LOCALE
    return normalizeLocale(raw)
  } catch {
    return DEFAULT_LOCALE
  }
}

let activeLocale: Locale = readStoredLocale()
const listeners = new Set<(locale: Locale) => void>()

export function getLocale(): Locale {
  return activeLocale
}

export function getIntlLocale(locale: Locale = activeLocale): string {
  return getLocaleOption(locale).intlLocale
}

export function setLocale(next: Locale): void {
  const normalized = normalizeLocale(next)
  if (normalized === activeLocale) {
    applyDomLocale(normalized)
    return
  }
  activeLocale = normalized
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, normalized)
  } catch {
    // ignore storage errors
  }
  applyDomLocale(normalized)
  for (const listener of listeners) {
    listener(normalized)
  }
}

function applyDomLocale(locale: Locale): void {
  if (typeof document === 'undefined') return
  const opt = getLocaleOption(locale)
  document.documentElement.lang = opt.htmlLang
  document.documentElement.dir = opt.dir
}

export function t(
  key: DesktopTranslationKey,
  params?: TemplateParams,
  locale: Locale = activeLocale
): string {
  const dict = MESSAGES[locale] ?? en
  const raw = dict[key] ?? en[key] ?? String(key)
  return formatTemplate(raw, params)
}

export interface I18nContextValue {
  locale: Locale
  intlLocale: string
  setLocale: (next: Locale) => void
  t: (key: DesktopTranslationKey, params?: TemplateParams) => string
}

const I18nContext = createContext<I18nContextValue>({
  locale: DEFAULT_LOCALE,
  intlLocale: getLocaleOption(DEFAULT_LOCALE).intlLocale,
  setLocale,
  t: (key, params) => t(key, params, DEFAULT_LOCALE)
})

export function I18nProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const [locale, setLocaleState] = useState<Locale>(() => activeLocale)

  useEffect(() => {
    applyDomLocale(locale)
    const onChange = (next: Locale) => setLocaleState(next)
    listeners.add(onChange)
    return () => {
      listeners.delete(onChange)
    }
  }, [locale])

  const updateLocale = useCallback((next: Locale) => {
    setLocale(next)
  }, [])

  const translate = useCallback(
    (key: DesktopTranslationKey, params?: TemplateParams) => t(key, params, locale),
    [locale]
  )

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      intlLocale: getLocaleOption(locale).intlLocale,
      setLocale: updateLocale,
      t: translate
    }),
    [locale, updateLocale, translate]
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext)
}
