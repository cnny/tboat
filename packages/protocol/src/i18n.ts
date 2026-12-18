import { z } from 'zod';

export const LocaleSchema = z.enum([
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
  'ar',
]);
export type Locale = z.infer<typeof LocaleSchema>;

export const DEFAULT_LOCALE: Locale = 'en';

export interface LocaleOption {
  code: Locale;
  label: string;
  nativeLabel: string;
  htmlLang: string;
  intlLocale: string;
  dir: 'ltr' | 'rtl';
}

export const SUPPORTED_LOCALES: readonly LocaleOption[] = [
  {
    code: 'en',
    label: 'English',
    nativeLabel: 'English',
    htmlLang: 'en',
    intlLocale: 'en-US',
    dir: 'ltr',
  },
  {
    code: 'zh-CN',
    label: 'Simplified Chinese',
    nativeLabel: '简体中文',
    htmlLang: 'zh-CN',
    intlLocale: 'zh-CN',
    dir: 'ltr',
  },
  {
    code: 'zh-TW',
    label: 'Traditional Chinese',
    nativeLabel: '繁體中文',
    htmlLang: 'zh-TW',
    intlLocale: 'zh-TW',
    dir: 'ltr',
  },
  {
    code: 'ja',
    label: 'Japanese',
    nativeLabel: '日本語',
    htmlLang: 'ja',
    intlLocale: 'ja-JP',
    dir: 'ltr',
  },
  {
    code: 'ko',
    label: 'Korean',
    nativeLabel: '한국어',
    htmlLang: 'ko',
    intlLocale: 'ko-KR',
    dir: 'ltr',
  },
  {
    code: 'es',
    label: 'Spanish',
    nativeLabel: 'Español',
    htmlLang: 'es',
    intlLocale: 'es-ES',
    dir: 'ltr',
  },
  {
    code: 'fr',
    label: 'French',
    nativeLabel: 'Français',
    htmlLang: 'fr',
    intlLocale: 'fr-FR',
    dir: 'ltr',
  },
  {
    code: 'de',
    label: 'German',
    nativeLabel: 'Deutsch',
    htmlLang: 'de',
    intlLocale: 'de-DE',
    dir: 'ltr',
  },
  {
    code: 'pt-BR',
    label: 'Portuguese (Brazil)',
    nativeLabel: 'Português (Brasil)',
    htmlLang: 'pt-BR',
    intlLocale: 'pt-BR',
    dir: 'ltr',
  },
  {
    code: 'ru',
    label: 'Russian',
    nativeLabel: 'Русский',
    htmlLang: 'ru',
    intlLocale: 'ru-RU',
    dir: 'ltr',
  },
  {
    code: 'it',
    label: 'Italian',
    nativeLabel: 'Italiano',
    htmlLang: 'it',
    intlLocale: 'it-IT',
    dir: 'ltr',
  },
  {
    code: 'ar',
    label: 'Arabic',
    nativeLabel: 'العربية',
    htmlLang: 'ar',
    intlLocale: 'ar-SA',
    dir: 'rtl',
  },
] as const;

export const SUPPORTED_LOCALE_CODES: readonly Locale[] = SUPPORTED_LOCALES.map(
  (opt) => opt.code,
);

export const LOCALE_STORAGE_KEY = 'tboat.locale';

export function normalizeLocale(input?: string | null): Locale {
  if (!input) return DEFAULT_LOCALE;
  const candidates = input
    .split(',')
    .map((part) => part.split(';')[0]?.trim().toLowerCase().replace(/_/g, '-') ?? '')
    .filter(Boolean);

  for (const tag of candidates) {
    if (tag === 'en' || tag.startsWith('en-')) return 'en';
    if (
      tag === 'zh-tw' ||
      tag === 'zh-hk' ||
      tag === 'zh-mo' ||
      tag === 'zh-hant' ||
      tag.startsWith('zh-hant-')
    ) {
      return 'zh-TW';
    }
    if (tag === 'zh' || tag.startsWith('zh-')) return 'zh-CN';
    if (tag === 'ja' || tag.startsWith('ja-')) return 'ja';
    if (tag === 'ko' || tag.startsWith('ko-')) return 'ko';
    if (tag === 'es' || tag.startsWith('es-')) return 'es';
    if (tag === 'fr' || tag.startsWith('fr-')) return 'fr';
    if (tag === 'de' || tag.startsWith('de-')) return 'de';
    if (tag === 'pt' || tag.startsWith('pt-')) return 'pt-BR';
    if (tag === 'ru' || tag.startsWith('ru-')) return 'ru';
    if (tag === 'it' || tag.startsWith('it-')) return 'it';
    if (tag === 'ar' || tag.startsWith('ar-')) return 'ar';
  }
  return DEFAULT_LOCALE;
}

export function getLocaleOption(locale: Locale): LocaleOption {
  return SUPPORTED_LOCALES.find((opt) => opt.code === locale) ?? SUPPORTED_LOCALES[0];
}

export type TemplateParams = Record<string, string | number | boolean | null | undefined>;

export function formatTemplate(template: string, params?: TemplateParams): string {
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
    const value = params[key];
    return value === null || value === undefined ? '' : String(value);
  });
}

export function pickLocaleText<T>(locale: Locale, map: Record<Locale, T>): T {
  return map[locale] ?? map[DEFAULT_LOCALE];
}
