import type { ITheme } from '@xterm/xterm'
import type { CodeFontPreference, TerminalThemePreference } from '../../shared/types'
import { t } from '../i18n'

export interface CodeFontOption {
  value: CodeFontPreference
  label: string
  description: string
  stack: string
}

export function getCodeFontOptions(): CodeFontOption[] {
  return [
    {
      value: 'system',
      label: t('preset.font.system.label'),
      description: t('preset.font.system.desc'),
      stack: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace'
    },
    {
      value: 'sf-mono',
      label: 'SF Mono',
      description: t('preset.font.sfMono.desc'),
      stack: '"SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    },
    {
      value: 'jetbrains',
      label: 'JetBrains Mono',
      description: t('preset.font.jetbrains.desc'),
      stack: '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, monospace'
    },
    {
      value: 'menlo',
      label: 'Menlo',
      description: t('preset.font.menlo.desc'),
      stack: 'Menlo, Monaco, "SF Mono", ui-monospace, SFMono-Regular, Consolas, monospace'
    },
    {
      value: 'fira',
      label: 'Fira Code',
      description: t('preset.font.fira.desc'),
      stack: '"Fira Code", "SF Mono", ui-monospace, SFMono-Regular, Menlo, monospace'
    }
  ]
}

export const CODE_FONT_OPTIONS: CodeFontOption[] = [
  {
    value: 'system',
    get label() {
      return t('preset.font.system.label')
    },
    get description() {
      return t('preset.font.system.desc')
    },
    stack: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace'
  },
  {
    value: 'sf-mono',
    label: 'SF Mono',
    get description() {
      return t('preset.font.sfMono.desc')
    },
    stack: '"SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
  },
  {
    value: 'jetbrains',
    label: 'JetBrains Mono',
    get description() {
      return t('preset.font.jetbrains.desc')
    },
    stack: '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, monospace'
  },
  {
    value: 'menlo',
    label: 'Menlo',
    get description() {
      return t('preset.font.menlo.desc')
    },
    stack: 'Menlo, Monaco, "SF Mono", ui-monospace, SFMono-Regular, Consolas, monospace'
  },
  {
    value: 'fira',
    label: 'Fira Code',
    get description() {
      return t('preset.font.fira.desc')
    },
    stack: '"Fira Code", "SF Mono", ui-monospace, SFMono-Regular, Menlo, monospace'
  }
]

export function getCodeFontStack(pref?: CodeFontPreference | null): string {
  return (
    CODE_FONT_OPTIONS.find((opt) => opt.value === pref)?.stack || CODE_FONT_OPTIONS[0].stack
  )
}

const NERD_FONT_FALLBACKS =
  '"MesloLGS NF", "JetBrainsMono Nerd Font", "Hack Nerd Font", "Symbols Nerd Font Mono", "Meslo LG M for Powerline", "Fira Mono for Powerline", "DejaVu Sans Mono for Powerline", "Droid Sans Mono for Powerline"'

/**
 * Resolve terminal font stack with Nerd-Font fallbacks included cleanly
 * so zsh/starship/p10k prompt icons render without missing-glyph tofu boxes.
 */
export function resolveTerminalFontFamily(pref?: CodeFontPreference | null): string {
  const base = getCodeFontStack(pref)
  const parts = base.split(',').map((p) => p.trim())
  const primary = parts[0] || '"SF Mono"'
  const rest = parts.slice(1).join(', ')
  return `${primary}, ${NERD_FONT_FALLBACKS}${rest ? `, ${rest}` : ''}`
}

export interface TerminalThemePreset {
  id: TerminalThemePreference
  label: string
  subtitle: string
  surfaceBg: string
  barBg: string
  accentDot: string
  xterm: ITheme
}

// All 3 studio terminal themes intentionally use deep dark surfaces so zsh/starship/p10k prompts stay crisp in Light Mode too.
export const TERMINAL_THEME_PRESETS: Record<TerminalThemePreference, TerminalThemePreset> = {
  obsidian: {
    id: 'obsidian',
    label: 'Obsidian Studio',
    get subtitle() {
      return t('preset.terminalTheme.obsidian.subtitle')
    },
    surfaceBg: '#111317',
    barBg: '#16191f',
    accentDot: '#4ade80',
    xterm: {
      background: '#111317',
      foreground: '#e4e4e7',
      cursor: '#e4e4e7',
      cursorAccent: '#111317',
      selectionBackground: 'rgba(255, 255, 255, 0.16)',
      black: '#27272a',
      red: '#f87171',
      green: '#4ade80',
      yellow: '#facc15',
      blue: '#3d6fe2',
      magenta: '#c084fc',
      cyan: '#22d3ee',
      white: '#e4e4e7',
      brightBlack: '#52525b',
      brightRed: '#fca5a5',
      brightGreen: '#86efac',
      brightYellow: '#fde047',
      brightBlue: '#7aa2f7',
      brightMagenta: '#d8b4fe',
      brightCyan: '#67e8f9',
      brightWhite: '#fafafa'
    }
  },
  midnight: {
    id: 'midnight',
    label: 'Midnight Dark',
    get subtitle() {
      return t('preset.terminalTheme.midnight.subtitle')
    },
    surfaceBg: '#0d1117',
    barBg: '#131922',
    accentDot: '#58a6ff',
    xterm: {
      background: '#0d1117',
      foreground: '#e6edf3',
      cursor: '#58a6ff',
      cursorAccent: '#0d1117',
      selectionBackground: 'rgba(88, 166, 255, 0.24)',
      black: '#484f58',
      red: '#ff7b72',
      green: '#3fb950',
      yellow: '#d29922',
      blue: '#58a6ff',
      magenta: '#bc8cff',
      cyan: '#39c5cf',
      white: '#b1bac4',
      brightBlack: '#6e7681',
      brightRed: '#ffa198',
      brightGreen: '#56d364',
      brightYellow: '#e3b341',
      brightBlue: '#79c0ff',
      brightMagenta: '#d2a8ff',
      brightCyan: '#56d4dd',
      brightWhite: '#f0f6fc'
    }
  },
  'solarized-dark': {
    id: 'solarized-dark',
    label: 'Solarized Dark',
    get subtitle() {
      return t('preset.terminalTheme.solarized.subtitle')
    },
    surfaceBg: '#002b36',
    barBg: '#073642',
    accentDot: '#2aa198',
    xterm: {
      background: '#002b36',
      foreground: '#93a1a1',
      cursor: '#93a1a1',
      cursorAccent: '#002b36',
      selectionBackground: 'rgba(147, 161, 161, 0.22)',
      black: '#073642',
      red: '#dc322f',
      green: '#859900',
      yellow: '#b58900',
      blue: '#268bd2',
      magenta: '#d33682',
      cyan: '#2aa198',
      white: '#eee8d5',
      brightBlack: '#586e75',
      brightRed: '#cb4b16',
      brightGreen: '#586e75',
      brightYellow: '#657b83',
      brightBlue: '#839496',
      brightMagenta: '#6c71c4',
      brightCyan: '#93a1a1',
      brightWhite: '#fdf6e3'
    }
  }
}

export function getTerminalThemePreset(pref?: TerminalThemePreference | null): TerminalThemePreset {
  if (pref && pref in TERMINAL_THEME_PRESETS) {
    return TERMINAL_THEME_PRESETS[pref]
  }
  return TERMINAL_THEME_PRESETS.obsidian
}
