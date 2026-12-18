import { constants, copyFileSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { LocalAttachment } from '../../shared/types.js'

const SCREENSHOT_DIR_NAME = 'tboat-computer-screenshots'
const SHOT_FILENAME_RE = /^shot-\d+-[0-9a-f]{8}\.(png|jpg)$/

interface ExtractedScreenshotMeta {
  path: string
  appName: string
  width: number
  height: number
  mimeType: 'image/png' | 'image/jpeg'
}

function extractScreenshotMeta(meta: unknown): ExtractedScreenshotMeta | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  const record = meta as Record<string, unknown>

  // Shape 1: Dedicated `computer_screenshot` tool response
  if (
    typeof record.path === 'string' &&
    typeof record.appName === 'string' &&
    record.appName.trim().length > 0 &&
    Number.isInteger(record.width) &&
    (record.width as number) > 0 &&
    Number.isInteger(record.height) &&
    (record.height as number) > 0 &&
    (record.mimeType === 'image/png' || record.mimeType === 'image/jpeg')
  ) {
    return {
      path: record.path,
      appName: record.appName,
      width: record.width as number,
      height: record.height as number,
      mimeType: record.mimeType
    }
  }

  // Shape 2: SnapshotResponse / ActionResponse (`computer_get_app_state`, `computer_click`, etc.)
  const shot =
    record.screenshot && typeof record.screenshot === 'object' && !Array.isArray(record.screenshot)
      ? (record.screenshot as Record<string, unknown>)
      : null
  const snap =
    record.snapshot && typeof record.snapshot === 'object' && !Array.isArray(record.snapshot)
      ? (record.snapshot as Record<string, unknown>)
      : null
  const app =
    snap?.app && typeof snap.app === 'object' && !Array.isArray(snap.app)
      ? (snap.app as Record<string, unknown>)
      : null

  if (!shot || !app) return null

  const mimeType =
    shot.mimeType === 'image/png' || shot.mimeType === 'image/jpeg'
      ? shot.mimeType
      : shot.format === 'jpeg'
        ? 'image/jpeg'
        : shot.format === 'png'
          ? 'image/png'
          : null

  if (
    typeof shot.path === 'string' &&
    typeof app.name === 'string' &&
    app.name.trim().length > 0 &&
    Number.isInteger(shot.width) &&
    (shot.width as number) > 0 &&
    Number.isInteger(shot.height) &&
    (shot.height as number) > 0 &&
    mimeType !== null
  ) {
    return {
      path: shot.path,
      appName: app.name,
      width: shot.width as number,
      height: shot.height as number,
      mimeType
    }
  }

  return null
}

/**
 * Extracts the leading balanced JSON object from tool output text, resilient to
 * single-newline (`\n`) or blank-line (`\n\n`) concatenation of multiple text blocks.
 */
function extractLeadingJsonObject(raw: string): string | null {
  let start = 0
  while (start < raw.length && /\s/.test(raw[start]!)) {
    start += 1
  }
  if (start >= raw.length || raw[start] !== '{') {
    return null
  }

  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return raw.slice(start, i + 1)
      }
    }
  }
  return null
}

/**
 * Mirrors `archiveSessionScreenshot` for Computer Use screenshots.
 * Parses the leading JSON metadata block of a tool output, validates that the file sits
 * strictly inside `os.tmpdir()/tboat-computer-screenshots` with `shot-<ts>-<hex8>.{png,jpg}`
 * naming and symlink/hardlink hardening, and copies it into `attachmentsDir` as `computer-<name>`.
 */
export function archiveComputerSessionScreenshot(
  output: string,
  attachmentsDir: string
): LocalAttachment | null {
  try {
    const firstChunk = extractLeadingJsonObject(output)
    if (!firstChunk) return null
    const parsed = JSON.parse(firstChunk) as unknown
    const meta = extractScreenshotMeta(parsed)
    if (!meta) return null

    const name = path.basename(meta.path)
    const directory = path.join(os.tmpdir(), SCREENSHOT_DIR_NAME)
    if (
      !SHOT_FILENAME_RE.test(name) ||
      path.join(directory, name) !== meta.path ||
      realpathSync(directory) !== path.join(realpathSync(os.tmpdir()), SCREENSHOT_DIR_NAME)
    ) {
      return null
    }

    const stat = lstatSync(meta.path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      return null
    }

    mkdirSync(attachmentsDir, { recursive: true })
    const archivedName = `computer-${name}`
    const destination = path.join(attachmentsDir, archivedName)
    copyFileSync(meta.path, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)

    return {
      id: randomUUID(),
      path: destination,
      name: archivedName,
      kind: 'image',
      size: stat.size,
      mimeType: meta.mimeType
    }
  } catch {
    return null
  }
}
