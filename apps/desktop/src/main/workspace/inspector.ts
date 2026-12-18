import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { BrowserWindow } from 'electron'
import type {
  FilePreviewResult,
  LocalAttachment,
  OpenInAppInfo,
  PickFilesResult,
  PickFolderResult,
  VisualizationPreview,
  WorkspaceFileEntry
} from '../../shared/types.js'
import { isFileLinkPath, type FileLinkAction } from '../../shared/file-link.js'
import type { SpacePaths } from '../spaces/manager.js'
import { getMainIntlLocale, tMain } from '../i18n.js'

const execFileAsync = promisify(execFile)

const IGNORED_NAMES = new Set([
  'node_modules',
  '.git',
  '.DS_Store',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'target'
])

export const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
}

const CODE_LANG: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.swift': 'swift',
  '.sql': 'sql',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.css': 'css',
  '.scss': 'scss',
  '.xml': 'xml',
  '.sh': 'bash',
  '.zsh': 'bash',
  '.php': 'php',
  '.rb': 'ruby',
  '.c': 'c',
  '.cpp': 'cpp',
  '.h': 'c'
}

const MARKDOWN_EXTS = new Set(['.md', '.mdx', '.markdown'])
const TEXT_EXTS = new Set(['.txt', '.csv', '.tsv', '.log', '.ini', '.conf', '.env', '.gitignore'])

const MAX_TEXT_PREVIEW_BYTES = 512 * 1024
const MAX_RICH_PREVIEW_BYTES = 5 * 1024 * 1024
const MAX_SEARCH_WALK_ENTRIES = 2200

function assertInsideRoot(rootPath: string, relPath = ''): string {
  const resolvedRoot = path.resolve(rootPath)
  const resolvedTarget = relPath ? path.resolve(resolvedRoot, relPath) : resolvedRoot
  const relative = path.relative(resolvedRoot, resolvedTarget)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(tMain('workspace.outsideRoot'))
  }
  return resolvedTarget
}

export async function pickWorkspaceFolder(
  win: BrowserWindow | null
): Promise<PickFolderResult> {
  const options: Electron.OpenDialogOptions = {
    title: tMain('workspace.pickFolderTitle'),
    buttonLabel: tMain('workspace.pickFolderButton'),
    properties: ['openDirectory', 'createDirectory']
  }
  const { dialog } = await import('electron')
  const result =
    win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)

  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, path: null, name: null }
  }
  const picked = path.resolve(result.filePaths[0]!)
  return {
    canceled: false,
    path: picked,
    name: path.basename(picked) || picked
  }
}

export async function pickAttachmentFiles(win: BrowserWindow | null): Promise<PickFilesResult> {
  const options: Electron.OpenDialogOptions = {
    title: tMain('workspace.pickFilesTitle'),
    buttonLabel: tMain('workspace.pickFilesButton'),
    properties: ['openFile', 'multiSelections']
  }
  const { dialog } = await import('electron')
  const result =
    win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)

  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, files: [] }
  }

  const files: LocalAttachment[] = []
  for (const rawPath of result.filePaths) {
    const resolved = path.resolve(rawPath)
    const ext = path.extname(resolved).toLowerCase()
    const mime = IMAGE_MIME[ext]
    const s = await stat(resolved).catch(() => null)
    let previewDataUrl: string | undefined
    if (mime && s && s.size <= 2 * 1024 * 1024) {
      const buf = await readFile(resolved).catch(() => null)
      if (buf) previewDataUrl = `data:${mime};base64,${buf.toString('base64')}`
    }
    files.push({
      id: randomUUID(),
      path: resolved,
      name: path.basename(resolved),
      kind: mime ? 'image' : 'file',
      mimeType: mime,
      size: s?.size,
      previewDataUrl
    })
  }
  return { canceled: false, files }
}

export async function listWorkspaceFiles(
  rootPath: string,
  relDir = ''
): Promise<WorkspaceFileEntry[]> {
  if (!rootPath?.trim()) return []
  const resolvedRoot = path.resolve(rootPath)
  const targetDir = assertInsideRoot(resolvedRoot, relDir)

  const dirents = await readdir(targetDir, { withFileTypes: true }).catch(() => [])
  const entries: WorkspaceFileEntry[] = []

  for (const dirent of dirents) {
    if (IGNORED_NAMES.has(dirent.name)) continue
    const fullPath = path.join(targetDir, dirent.name)
    const relPath = path.relative(resolvedRoot, fullPath)
    const s = await stat(fullPath).catch(() => null)
    if (!s) continue
    entries.push({
      name: dirent.name,
      path: fullPath,
      relPath,
      isDirectory: dirent.isDirectory(),
      size: dirent.isDirectory() ? 0 : s.size,
      modifiedAt: s.mtime.toISOString(),
      extension: dirent.isDirectory() ? undefined : path.extname(dirent.name).toLowerCase() || undefined
    })
  }

  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
    return a.name.localeCompare(b.name, getMainIntlLocale())
  })
  return entries
}

function scoreFileMatch(entry: WorkspaceFileEntry, queryLower: string): number {
  if (!queryLower) {
    return entry.isDirectory ? 1 : 2
  }
  const nameLower = entry.name.toLowerCase()
  const relLower = entry.relPath.toLowerCase()
  if (nameLower === queryLower) return 1000
  if (nameLower.startsWith(queryLower)) return 800 - entry.relPath.length
  if (nameLower.includes(queryLower)) return 600 - entry.relPath.length
  if (relLower.includes(queryLower)) return 400 - entry.relPath.length

  // Subsequence fuzzy score
  let qi = 0
  for (let i = 0; i < relLower.length && qi < queryLower.length; i++) {
    if (relLower[i] === queryLower[qi]) qi++
  }
  if (qi === queryLower.length) return 200 - entry.relPath.length
  return -1
}

export async function searchWorkspaceFiles(
  rootPath: string,
  query: string,
  limit = 30
): Promise<WorkspaceFileEntry[]> {
  if (!rootPath?.trim()) return []
  const resolvedRoot = path.resolve(rootPath)
  const queryLower = (query ?? '').trim().toLowerCase()
  const maxResults = Math.max(1, Math.min(100, limit))

  const scored: Array<{ entry: WorkspaceFileEntry; score: number }> = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: resolvedRoot, depth: 0 }]
  let visited = 0

  while (queue.length > 0 && visited < MAX_SEARCH_WALK_ENTRIES) {
    const current = queue.shift()!
    if (current.depth > 6) continue

    const dirents = await readdir(current.dir, { withFileTypes: true }).catch(() => [])
    for (const dirent of dirents) {
      if (visited >= MAX_SEARCH_WALK_ENTRIES) break
      if (IGNORED_NAMES.has(dirent.name)) continue
      if (dirent.name.startsWith('.') && dirent.name !== '.env.example') continue
      visited++

      const fullPath = path.join(current.dir, dirent.name)
      const relPath = path.relative(resolvedRoot, fullPath)
      const isDirectory = dirent.isDirectory()
      const entry: WorkspaceFileEntry = {
        name: dirent.name,
        path: fullPath,
        relPath,
        isDirectory,
        size: 0,
        modifiedAt: '',
        extension: isDirectory ? undefined : path.extname(dirent.name).toLowerCase() || undefined
      }

      const score = scoreFileMatch(entry, queryLower)
      if (score >= 0) {
        scored.push({ entry, score })
      }
      if (isDirectory) {
        queue.push({ dir: fullPath, depth: current.depth + 1 })
      }
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.entry.relPath.localeCompare(b.entry.relPath, getMainIntlLocale())
  })

  return scored.slice(0, maxResults).map((s) => s.entry)
}

export async function handleFileLinkAction(
  workspacePath: string | null,
  filePath: string,
  action: FileLinkAction,
  paths: Pick<SpacePaths, 'scratchDir'>
): Promise<FilePreviewResult | void> {
  if (!isFileLinkPath(filePath)) throw new Error(tMain('workspace.missingTargetPath'))

  // A clicked chat link names a file. The workspace only anchors relative paths.
  const target = path.resolve(workspacePath || paths.scratchDir, filePath)
  if (action === 'preview') return readFilePreview(target)

  const { clipboard, shell } = await import('electron')
  if (action === 'copy') {
    clipboard.writeText(target)
    return
  }
  if (action !== 'external') throw new Error(tMain('workspace.missingTargetPath'))

  // Check the actual file, including symlinks, before handing it to the OS.
  const actual = await realpath(target)
  if (!isFileLinkPath(path.basename(actual))) throw new Error(tMain('workspace.outsideRoot'))
  if (!(await stat(actual)).isFile()) throw new Error(tMain('workspace.pathIsDirectory'))
  const error = await shell.openPath(actual)
  if (error) throw new Error(error)
}

export async function readVisualizationPreview(
  rootPath: string,
  filePath: string,
  codexHomeDir: string
): Promise<VisualizationPreview | null> {
  // Unlike a clicked file link, a visualization loads automatically from assistant text.
  if (!path.isAbsolute(filePath) || path.extname(filePath) !== '.html') return null
  const preview = await readWorkspaceFilePreview(rootPath, filePath)
  if (!preview.ok || preview.kind !== 'html' || !preview.content || preview.truncated) return null

  // Codex writes a fragment. Its installed skill supplies the controls, theme and chart colors.
  const plugin = path.join(codexHomeDir, 'plugins', 'cache', 'openai-curated-remote', 'visualize')
  const versions = await readdir(plugin, { withFileTypes: true }).catch(() => [])
  const version = versions.filter(entry => entry.isDirectory()).map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1)
  const style = version && await readWorkspaceFilePreview(plugin, path.join(version, 'skills', 'visualize', 'assets', 'visualize.css'))
  return { html: preview.content, css: style && style.ok ? style.content ?? '' : '' }
}

export function readWorkspaceFilePreview(
  rootPath: string,
  relPath: string
): Promise<FilePreviewResult> {
  return readFilePreview(relPath, { rootPath })
}

async function readFilePreview(
  filePath: string,
  workspace?: { rootPath: string }
): Promise<FilePreviewResult> {
  try {
    const targetPath = workspace ? assertInsideRoot(workspace.rootPath, filePath) : filePath
    const actual = await realpath(targetPath)
    if (workspace) assertInsideRoot(await realpath(workspace.rootPath), actual)
    const name = path.basename(targetPath)
    const s = await stat(actual)
    if (!s.isFile()) {
      return {
        ok: false,
        path: targetPath,
        name,
        kind: 'binary',
        size: 0,
        error: tMain('workspace.pathIsDirectory')
      }
    }

    const ext = path.extname(name).toLowerCase()
    const imageMime = IMAGE_MIME[ext]
    if (imageMime) {
      if (s.size > MAX_RICH_PREVIEW_BYTES) {
        return {
          ok: true,
          path: targetPath,
          name,
          kind: 'binary',
          size: s.size,
          error: tMain('workspace.imageTooLarge')
        }
      }
      const buf = await readFile(actual)
      return {
        ok: true,
        path: targetPath,
        name,
        kind: 'image',
        dataUrl: `data:${imageMime};base64,${buf.toString('base64')}`,
        size: s.size
      }
    }

    const buf = await readFile(actual)
    // Self-contained HTML can include images and the scripts that switch between them.
    const isHtml = ext === '.html' || ext === '.htm'
    const limit = isHtml ? MAX_RICH_PREVIEW_BYTES : MAX_TEXT_PREVIEW_BYTES
    const truncated = buf.length > limit
    const slice = truncated ? buf.subarray(0, MAX_TEXT_PREVIEW_BYTES) : buf

    const probeLen = Math.min(slice.length, 4096)
    let isBinary = false
    for (let i = 0; i < probeLen; i++) {
      if (slice[i] === 0) {
        isBinary = true
        break
      }
    }
    if (isBinary) {
      return { ok: true, path: targetPath, name, kind: 'binary', size: s.size }
    }

    const content = slice.toString('utf8')
    if (isHtml) {
      return { ok: true, path: targetPath, name, kind: 'html', content, size: s.size, truncated }
    }
    if (MARKDOWN_EXTS.has(ext)) {
      return { ok: true, path: targetPath, name, kind: 'markdown', content, size: s.size, truncated }
    }
    const lang = CODE_LANG[ext]
    if (lang) {
      return {
        ok: true,
        path: targetPath,
        name,
        kind: 'code',
        language: lang,
        content,
        size: s.size,
        truncated
      }
    }
    if (TEXT_EXTS.has(ext) || !ext) {
      return { ok: true, path: targetPath, name, kind: 'text', content, size: s.size, truncated }
    }
    return { ok: true, path: targetPath, name, kind: 'text', content, size: s.size, truncated }
  } catch (err) {
    return {
      ok: false,
      path: filePath,
      name: path.basename(filePath),
      kind: 'binary',
      size: 0,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function openPathInFinder(targetPath: string): Promise<{ ok: boolean }> {
  if (!targetPath?.trim()) return { ok: false }
  const resolved = path.resolve(targetPath)
  try {
    const s = await stat(resolved)
    const { shell } = await import('electron')
    if (s.isDirectory()) {
      await shell.openPath(resolved)
    } else {
      shell.showItemInFolder(resolved)
    }
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

interface MacAppCandidate {
  id: string
  name: string
  macAppName: string
  bundlePaths: string[]
}

const MAC_OPEN_IN_CANDIDATES: MacAppCandidate[] = [
  {
    id: 'finder',
    name: 'Finder',
    macAppName: 'Finder',
    bundlePaths: ['/System/Library/CoreServices/Finder.app']
  },
  {
    id: 'cursor',
    name: 'Cursor',
    macAppName: 'Cursor',
    bundlePaths: ['/Applications/Cursor.app', path.join(os.homedir(), 'Applications/Cursor.app')]
  },
  {
    id: 'vscode',
    name: 'VS Code',
    macAppName: 'Visual Studio Code',
    bundlePaths: [
      '/Applications/Visual Studio Code.app',
      path.join(os.homedir(), 'Applications/Visual Studio Code.app')
    ]
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    macAppName: 'Antigravity',
    bundlePaths: [
      '/Applications/Antigravity.app',
      path.join(os.homedir(), 'Applications/Antigravity.app')
    ]
  },
  {
    id: 'zed',
    name: 'Zed',
    macAppName: 'Zed',
    bundlePaths: ['/Applications/Zed.app', path.join(os.homedir(), 'Applications/Zed.app')]
  },
  {
    id: 'terminal',
    name: 'Terminal',
    macAppName: 'Terminal',
    bundlePaths: ['/System/Applications/Utilities/Terminal.app']
  },
  {
    id: 'iterm',
    name: 'iTerm',
    macAppName: 'iTerm',
    bundlePaths: ['/Applications/iTerm.app', path.join(os.homedir(), 'Applications/iTerm.app')]
  },
  {
    id: 'ghostty',
    name: 'Ghostty',
    macAppName: 'Ghostty',
    bundlePaths: ['/Applications/Ghostty.app', path.join(os.homedir(), 'Applications/Ghostty.app')]
  }
]

export async function listOpenInApps(): Promise<OpenInAppInfo[]> {
  if (process.platform !== 'darwin') {
    return [{ id: 'finder', name: tMain('workspace.appFileManager'), available: true }]
  }
  return MAC_OPEN_IN_CANDIDATES.map((app) => ({
    id: app.id,
    name:
      app.id === 'finder'
        ? tMain('workspace.appFinder')
        : app.id === 'terminal'
          ? tMain('workspace.appTerminal')
          : app.name,
    available: app.id === 'finder' || app.bundlePaths.some((p) => existsSync(p))
  }))
}

export async function openPathInApp(
  targetPath: string,
  appId: string
): Promise<{ ok: boolean; error?: string }> {
  if (!targetPath?.trim()) return { ok: false, error: tMain('workspace.missingTargetPath') }
  const resolved = path.resolve(targetPath)
  if (!existsSync(resolved)) {
    return { ok: false, error: tMain('workspace.pathNotFound', { path: resolved }) }
  }

  if (appId === 'finder' || process.platform !== 'darwin') {
    return openPathInFinder(resolved)
  }

  const candidate = MAC_OPEN_IN_CANDIDATES.find((a) => a.id === appId)
  if (!candidate) {
    return { ok: false, error: tMain('workspace.unknownApp', { appId }) }
  }

  try {
    await execFileAsync('open', ['-a', candidate.macAppName, resolved], { timeout: 5000 })
    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}
