import type { LocalAttachment } from './types.js'

export const MAX_ATTACHMENT_PREVIEW_BYTES = 2 * 1024 * 1024

export const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
}

export const PREVIEW_IMAGE_MIME_BY_EXT: Record<string, string> = {
  ...IMAGE_MIME_BY_EXT,
  '.bmp': 'image/bmp'
}

const PREVIEW_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/svg+xml'
])

const VISION_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif'
])

const VISION_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

function lowercaseExt(filePathOrName?: string): string {
  const raw = filePathOrName?.trim()
  if (!raw) return ''
  const base = raw.split(/[\\/]/).pop() ?? raw
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

function normalizeMime(mimeType?: string): string {
  return (mimeType ?? '').split(';')[0]!.trim().toLowerCase()
}

export function inferAttachmentImageMime(input: {
  name?: string
  path?: string
  mimeType?: string
}): string | undefined {
  const mime = normalizeMime(input.mimeType)
  if (mime) {
    if (!PREVIEW_IMAGE_MIMES.has(mime)) return undefined
    return mime === 'image/jpg' ? 'image/jpeg' : mime
  }
  const ext = lowercaseExt(input.path) || lowercaseExt(input.name)
  return ext ? PREVIEW_IMAGE_MIME_BY_EXT[ext] : undefined
}

export function classifyLocalAttachmentKind(input: {
  name?: string
  path?: string
  mimeType?: string
}): LocalAttachment['kind'] {
  return inferAttachmentImageMime(input) ? 'image' : 'file'
}

export function isVisionImageAttachment(
  att: Pick<LocalAttachment, 'kind' | 'name' | 'path' | 'mimeType'>
): boolean {
  const mime = normalizeMime(att.mimeType)
  if (mime) {
    return VISION_IMAGE_MIMES.has(mime)
  }
  const ext = lowercaseExt(att.path) || lowercaseExt(att.name)
  if (ext) {
    return VISION_IMAGE_EXTS.has(ext)
  }
  return att.kind === 'image'
}

export function resolveVisionImageMime(
  att: Pick<LocalAttachment, 'name' | 'path' | 'mimeType'>
): string {
  const inferred = inferAttachmentImageMime(att)
  if (inferred && VISION_IMAGE_MIMES.has(inferred)) {
    return inferred === 'image/jpg' ? 'image/jpeg' : inferred
  }
  return 'image/png'
}

export function normalizeImageDataUrl(dataUrl: string, mimeType?: string): string {
  if (!mimeType || !mimeType.startsWith('image/')) return dataUrl
  if (/^data:(?:application\/octet-stream)?;base64,/i.test(dataUrl)) {
    const commaIdx = dataUrl.indexOf(',')
    return commaIdx >= 0 ? `data:${mimeType};base64,${dataUrl.slice(commaIdx + 1)}` : dataUrl
  }
  return dataUrl
}
