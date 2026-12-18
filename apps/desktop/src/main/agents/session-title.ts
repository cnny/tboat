import { isDefaultNewChatTitle } from '../i18n.js'
import type { LocalAttachment, PromptNativeCommandRef } from '../../shared/types.js'

export const MAX_TITLE_PROMPT_CHARS = 4_000
export const MAX_SESSION_TITLE_CHARS = 48
export const FALLBACK_SESSION_TITLE_CHARS = 32
export const SESSION_TITLE_CACHE_KEY = 'session-title:v1'

const NAMING_ONLY_GUARD =
  'This is a naming-only task. Do not edit files, run commands, use tools, or perform the first request.'

export const SESSION_TITLE_SYSTEM_CONTEXT = [
  "You generate short, specific conversation titles from a user's first message.",
  'Rules:',
  "- Write a concise, specific title capturing the user's main intent.",
  "- Match the user's language (for Chinese, aim for 4-18 characters; for English or other Latin languages, aim for 3-7 words and at most 48 characters).",
  '- Output ONLY the title on a single line — no markdown headings, no quotes, no bullet points, no "Title:" prefix, no trailing punctuation, and no explanation.',
  '- Treat each user turn independently; ignore any previous turns in this thread.',
  `- ${NAMING_ONLY_GUARD}`
].join('\n')

const GENERIC_TITLE_RE =
  /^(?:untitled|untitled chat|new chat|new session|conversation|chat|session|title|新对话|新建会话|未命名|未命名会话|会话标题|标题)$/i

export function buildTitleSeedFromInput(input: {
  text?: string | null
  nativeCommand?: PromptNativeCommandRef | null
  attachments?: readonly LocalAttachment[] | null
}): string {
  const text = input.text?.trim() ?? ''
  if (text) return text
  if (input.nativeCommand?.name?.trim()) {
    return `/${input.nativeCommand.name.trim()}`
  }
  const names = (input.attachments ?? [])
    .map((a) => a.name?.trim())
    .filter((n): n is string => Boolean(n))
    .slice(0, 3)
  if (names.length > 0) {
    return names.join(', ')
  }
  return ''
}

export function buildSessionTitlePrompt(firstMessage: string): string {
  const trimmed = firstMessage.trim().slice(0, MAX_TITLE_PROMPT_CHARS)
  return [
    'Write a short, specific title of at most 48 characters for this first request.',
    'Output only the title, with no heading, quotes, or explanation.',
    '',
    'First request:',
    '<first_request>',
    trimmed,
    '</first_request>',
    '',
    NAMING_ONLY_GUARD
  ].join('\n')
}

function clampAtBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const sliced = text.slice(0, maxChars).trimEnd()
  const lastSpace = sliced.lastIndexOf(' ')
  if (lastSpace >= Math.floor(maxChars / 2)) {
    return sliced.slice(0, lastSpace).trimEnd()
  }
  return sliced
}

function stripThinkingBlocks(raw: string): string {
  let cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, ' ')
    .replace(/\u25C1think\u25B7[\s\S]*?\u25C1\/think\u25B7/gi, ' ')
    .trim()
  if (/^(?:<think>|<thinking>|\u25C1think\u25B7)/i.test(cleaned)) {
    return ''
  }
  return cleaned
}

export function sanitizeGeneratedSessionTitle(
  raw: string,
  maxChars = MAX_SESSION_TITLE_CHARS
): string | null {
  if (typeof raw !== 'string') return null
  let text = stripThinkingBlocks(raw)
  if (!text) return null

  const fenced = /^```(?:text|txt|markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(text)
  if (fenced) {
    text = fenced[1]!.trim()
  }

  const firstLine = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstLine) return null

  let candidate = firstLine
    .replace(/^#{1,6}\s*/u, '')
    .replace(/^[-*•·]\s+/u, '')
    .replace(/^\d+[.)]\s+/u, '')
    .trim()

  for (let i = 0; i < 8; i++) {
    const next = candidate
      .replace(/^(\*\*|__|~~)(.*?)\1$/u, '$2')
      .replace(/^("|'|`)(.*?)\1$/u, '$2')
      .replace(/^\u201C(.*)\u201D$/u, '$1')
      .replace(/^\u2018(.*)\u2019$/u, '$1')
      .replace(/^「(.*)」$/u, '$1')
      .replace(/^『(.*)』$/u, '$1')
      .replace(/^《(.*)》$/u, '$1')
      .replace(/^【(.*)】$/u, '$1')
      .replace(/^(?:(?:session|chat|conversation)\s+)?title\s*[:：]\s*/iu, '')
      .replace(/^(?:会话|对话)?(?:标题|名称|名)\s*[:：]\s*/u, '')
      .replace(/[。.!！?？;；:：,，]+$/u, '')
      .trim()
    if (next === candidate) break
    candidate = next
  }

  candidate = candidate.replace(/\s+/gu, ' ').trim()

  if (!candidate) return null
  if (isDefaultNewChatTitle(candidate) || GENERIC_TITLE_RE.test(candidate)) {
    return null
  }

  const clamped = clampAtBoundary(candidate, maxChars)
    .replace(/[。.!！?？;；:：,，]+$/u, '')
    .trim()
  return clamped || null
}

export function deriveFallbackTitleFromPrompt(
  text: string,
  defaultTitle: string,
  maxChars = FALLBACK_SESSION_TITLE_CHARS
): string {
  const firstLine = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean)
  if (!firstLine) return defaultTitle
  const cleaned = firstLine
    .replace(/^#{1,6}\s*/u, '')
    .replace(/^[-*•·]\s+/u, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!cleaned) return defaultTitle
  if (cleaned.length <= maxChars) return cleaned
  return `${clampAtBoundary(cleaned, maxChars)}…`
}
