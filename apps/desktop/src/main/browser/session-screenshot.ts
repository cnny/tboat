import { constants, copyFileSync, lstatSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { LocalAttachment } from '../../shared/types.js'

// The browser MCP returns one JSON text block followed by an inline image.
// Keep a session-local copy at capture time rather than indexing arbitrary output paths.
export function archiveSessionScreenshot(output: string, attachmentsDir: string): LocalAttachment | undefined {
  try {
    const meta = JSON.parse(output.split('\n\n', 1)[0]!)
    if (typeof meta?.path !== 'string' || typeof meta.tabId !== 'string' ||
      typeof meta.url !== 'string' || typeof meta.title !== 'string' ||
      !Number.isInteger(meta.width) || !Number.isInteger(meta.height) ||
      !['image/png', 'image/jpeg'].includes(meta.mimeType)) return
    const name = path.basename(meta.path)
    const directory = path.join(os.tmpdir(), 'tboat-browser-screenshots')
    if (!/^shot-\d+-[0-9a-f]{8}\.(png|jpg)$/.test(name) || path.join(directory, name) !== meta.path ||
      realpathSync(directory) !== path.join(realpathSync(os.tmpdir()), 'tboat-browser-screenshots')) return
    const stat = lstatSync(meta.path)
    if (!stat.isFile() || stat.nlink !== 1) return
    const destination = path.join(attachmentsDir, name)
    copyFileSync(meta.path, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    return { id: randomUUID(), path: destination, name, kind: 'image', size: stat.size, mimeType: meta.mimeType }
  } catch {
    // A different tool payload, a cleared screenshot, or an already recorded capture.
    return undefined
  }
}
