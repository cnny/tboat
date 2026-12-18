import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  DEFAULT_LOCALE,
  formatTemplate,
  getLocaleOption,
  normalizeLocale,
  SUPPORTED_LOCALE_CODES,
  SUPPORTED_LOCALES,
  type Locale
} from '@tboat/protocol'
import {
  getMainLocale,
  isDefaultNewChatTitle,
  MAIN_MESSAGES,
  setMainLocale,
  tMain
} from '../src/main/i18n.js'
import { DEFAULT_APP_SETTINGS, SettingsStore } from '../src/main/settings/store.js'
import { chatEn, chatZhCN } from '../src/renderer/i18n/locales/chat.js'
import { commonEn, commonZhCN } from '../src/renderer/i18n/locales/common.js'
import { enterpriseEn, enterpriseZhCN } from '../src/renderer/i18n/locales/enterprise.js'
import { settingsEn, settingsZhCN } from '../src/renderer/i18n/locales/settings.js'
import { ar as desktopAr } from '../src/renderer/i18n/packs/ar.js'
import { de as desktopDe } from '../src/renderer/i18n/packs/de.js'
import { es as desktopEs } from '../src/renderer/i18n/packs/es.js'
import { fr as desktopFr } from '../src/renderer/i18n/packs/fr.js'
import { it as desktopIt } from '../src/renderer/i18n/packs/it.js'
import { ja as desktopJa } from '../src/renderer/i18n/packs/ja.js'
import { ko as desktopKo } from '../src/renderer/i18n/packs/ko.js'
import { ptBR as desktopPtBR } from '../src/renderer/i18n/packs/pt-BR.js'
import { ru as desktopRu } from '../src/renderer/i18n/packs/ru.js'
import { zhTW as desktopZhTW } from '../src/renderer/i18n/packs/zh-TW.js'
import { SERVER_MESSAGES } from '../../server/src/lib/i18n.js'

const DESKTOP_RENDERER_EN: Record<string, string> = {
  ...commonEn,
  ...chatEn,
  ...settingsEn,
  ...enterpriseEn
}

const DESKTOP_RENDERER_ZH_CN: Record<string, string> = {
  ...commonZhCN,
  ...chatZhCN,
  ...settingsZhCN,
  ...enterpriseZhCN
}

const DESKTOP_RENDERER_MESSAGES: Record<Locale, Record<string, string>> = {
  en: DESKTOP_RENDERER_EN,
  'zh-CN': DESKTOP_RENDERER_ZH_CN,
  'zh-TW': desktopZhTW,
  ja: desktopJa,
  ko: desktopKo,
  es: desktopEs,
  fr: desktopFr,
  de: desktopDe,
  'pt-BR': desktopPtBR,
  ru: desktopRu,
  it: desktopIt,
  ar: desktopAr
}

function extractPlaceholders(value: string): string[] {
  return Array.from(value.matchAll(/\{\{(\w+)\}\}/g))
    .map((m) => m[1]!)
    .sort()
}

function assertDictionaryParity(
  label: string,
  enDict: Record<string, string>,
  targetDict: Record<string, string>,
  targetLocale: Locale
): void {
  const enKeys = Object.keys(enDict).sort()
  const targetKeys = Object.keys(targetDict).sort()
  assert.deepEqual(enKeys, targetKeys, `${label} (${targetLocale}): keys must match en exactly`)

  for (const key of enKeys) {
    const enVal = enDict[key]!
    const targetVal = targetDict[key]!
    assert.equal(typeof targetVal, 'string', `${label} (${targetLocale}): non-string value for "${key}"`)
    if (!key.endsWith('Unit')) {
      assert.ok(enVal.trim().length > 0, `${label}: empty en translation for "${key}"`)
      assert.ok(targetVal.trim().length > 0, `${label} (${targetLocale}): empty translation for "${key}"`)
    }
    assert.deepEqual(
      extractPlaceholders(enVal),
      extractPlaceholders(targetVal),
      `${label} (${targetLocale}): placeholder mismatch for "${key}"`
    )
    if (targetLocale === 'zh-CN' && !key.endsWith('.keywords')) {
      const withoutNativeLang = enVal.replace(/简体中文/g, '')
      assert.equal(
        /[\u4e00-\u9fff]/.test(withoutNativeLang),
        false,
        `${label}: unexpected CJK in en string for "${key}": ${enVal}`
      )
    }
  }
}

test('protocol i18n supports all 12 mainstream languages, defaults to English, and marks Arabic RTL', () => {
  assert.equal(DEFAULT_LOCALE, 'en')
  assert.equal(SUPPORTED_LOCALES.length, 12)
  assert.deepEqual(SUPPORTED_LOCALE_CODES, [
    'en',
    'zh-CN',
    'zh-TW',
    'ja',
    'ko',
    'es',
    'fr',
    'de',
    'pt-BR',
    'ru',
    'it',
    'ar'
  ])
  assert.equal(getLocaleOption('ar').dir, 'rtl')
  for (const opt of SUPPORTED_LOCALES) {
    if (opt.code !== 'ar') assert.equal(opt.dir, 'ltr')
  }

  assert.equal(normalizeLocale(undefined), 'en')
  assert.equal(normalizeLocale(''), 'en')
  assert.equal(normalizeLocale('en-US,en;q=0.9'), 'en')
  assert.equal(normalizeLocale('zh-CN,zh;q=0.9,en;q=0.8'), 'zh-CN')
  assert.equal(normalizeLocale('zh-Hans'), 'zh-CN')
  assert.equal(normalizeLocale('zh-TW'), 'zh-TW')
  assert.equal(normalizeLocale('zh-HK'), 'zh-TW')
  assert.equal(normalizeLocale('zh-Hant-TW'), 'zh-TW')
  assert.equal(normalizeLocale('ja-JP,ja;q=0.9'), 'ja')
  assert.equal(normalizeLocale('ko-KR'), 'ko')
  assert.equal(normalizeLocale('es-MX'), 'es')
  assert.equal(normalizeLocale('fr-CA'), 'fr')
  assert.equal(normalizeLocale('de-DE'), 'de')
  assert.equal(normalizeLocale('pt-BR'), 'pt-BR')
  assert.equal(normalizeLocale('pt-PT'), 'pt-BR')
  assert.equal(normalizeLocale('ru-RU'), 'ru')
  assert.equal(normalizeLocale('it-IT'), 'it')
  assert.equal(normalizeLocale('ar-SA'), 'ar')
  assert.equal(normalizeLocale('sv-SE'), 'en')

  assert.equal(
    formatTemplate('Hello {{name}}, {{count}} item(s)', { name: 'TBoat', count: 3 }),
    'Hello TBoat, 3 item(s)'
  )
})

test('SettingsStore defaults language to English, persists any supported locale, rejects invalid values, and resets to en', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-i18n-settings-'))
  try {
    assert.equal(DEFAULT_APP_SETTINGS.language, 'en')

    await writeFile(path.join(dir, 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8')
    const store = new SettingsStore(dir)
    const loaded = await store.get()
    assert.equal(loaded.language, 'en')

    for (const lang of ['zh-CN', 'zh-TW', 'ja', 'ko', 'de', 'ar'] as const) {
      const updated = await store.update({ language: lang })
      assert.equal(updated.language, lang)
    }

    const reloaded = new SettingsStore(dir)
    assert.equal((await reloaded.get()).language, 'ar')

    const afterInvalid = await reloaded.update({ language: 'xx-INVALID' as 'en' })
    assert.equal(afterInvalid.language, 'ar')

    const afterReset = await reloaded.reset()
    assert.equal(afterReset.language, 'en')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Desktop main i18n defaults to English and switches cleanly across all 12 languages', () => {
  setMainLocale(DEFAULT_LOCALE)
  assert.equal(getMainLocale(), 'en')
  assert.equal(tMain('engine.newChat'), 'New Chat')

  for (const locale of SUPPORTED_LOCALE_CODES) {
    setMainLocale(locale)
    assert.equal(getMainLocale(), locale)
    const title = tMain('engine.newChat')
    assert.ok(title.trim().length > 0)
    assert.equal(isDefaultNewChatTitle(title), true)
  }
  assert.equal(isDefaultNewChatTitle('Refactor auth'), false)

  setMainLocale('en')
})

test('All 12 languages have 100% key and placeholder parity across Server, Desktop Main, and Desktop Renderer', () => {
  // Ensure zero duplicate keys across modular desktop renderer locale namespaces
  const groups: Array<[string, Record<string, string>]> = [
    ['common', commonEn],
    ['chat', chatEn],
    ['settings', settingsEn],
    ['enterprise', enterpriseEn]
  ]
  const seen = new Map<string, string>()
  for (const [groupName, dict] of groups) {
    for (const key of Object.keys(dict)) {
      const prev = seen.get(key)
      assert.equal(prev, undefined, `Duplicate renderer i18n key "${key}" in ${prev} and ${groupName}`)
      seen.set(key, groupName)
    }
  }

  for (const locale of SUPPORTED_LOCALE_CODES) {
    if (locale === 'en') continue
    assertDictionaryParity('server', SERVER_MESSAGES.en, SERVER_MESSAGES[locale], locale)
    assertDictionaryParity('desktop/main', MAIN_MESSAGES.en, MAIN_MESSAGES[locale], locale)
    assertDictionaryParity(
      'desktop/renderer',
      DESKTOP_RENDERER_EN,
      DESKTOP_RENDERER_MESSAGES[locale],
      locale
    )
  }
})
