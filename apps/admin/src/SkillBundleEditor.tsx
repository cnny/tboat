import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react'
import {
  SKILL_BUNDLE_ENTRY_PATH,
  SKILL_BUNDLE_MAX_FILES,
  SKILL_BUNDLE_MODE_EXECUTABLE,
  SKILL_BUNDLE_MODE_REGULAR,
  computeBundleHash,
  extractEmbeddedSubSkills,
  isEmbeddedSubSkillPath,
  isExtensionAllowedForSkillBundle,
  isScriptBundleFile,
  normalizeBundleFilePath,
  parseSkillIgnore,
  parseSkillRequiresFromFrontmatter,
  sha256Hex,
  shouldIgnoreSkillPath,
  validateSkillBundleManifest,
  type SkillBundleFile,
  type SkillBundleFileInput,
  type SkillBundleFileMode,
  type SkillBundleValidationResult,
  type SkillDependencySpec,
  type SkillSubSkillInfo,
} from '@tboat/protocol'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FileCode,
  FileImage,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderUp,
  Layers,
  Link2,
  PackageOpen,
  Pencil,
  ShieldAlert,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  checkSkillBlobs,
  getSkillVersionFileContent,
  inspectSkillBundleZip,
  uploadSkillBlob,
} from './api'
import { number, tr } from './i18n'
import { ErrorMessage } from './ui'

const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false })

export interface DraftBundleFile {
  path: string
  /** Original path on server when hydrated from an existing SkillVersion (stable across local renames) */
  serverPath?: string
  contentText?: string
  bytes?: Uint8Array
  contentBase64?: string
  sha256: string
  size: number
  mode: SkillBundleFileMode
  isExecutable: boolean
  /** Server-reported script classification for unloaded files; dynamically recomputed once contentText is present */
  isScript?: boolean
  isBinary: boolean
  mimeType?: string
  unchangedFromServer?: boolean
  /** Set when a file's bytes could not be loaded (e.g. non-UTF-8 text file from zip inspection) */
  contentUnavailableReason?: string
}

export interface BundleContentIssue {
  path: string
  message: string
}

export interface SuggestedSkillMetadata {
  name?: string
  slug?: string
  description?: string
}

export interface DraftBundleSummary {
  manifestFiles: SkillBundleFile[]
  bundleHash: string
  validation: SkillBundleValidationResult
  contentIssues: BundleContentIssue[]
  canSubmit: boolean
  subSkills: SkillSubSkillInfo[]
  requires: SkillDependencySpec[]
  invalidRequires: string[]
  totalSize: number
  containsScripts: boolean
  scriptCount: number
}

export function formatBundleBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function hasNullByte(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 8192)
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true
  }
  return false
}

function defaultExecutableForNewPath(path: string, contentText?: string): boolean {
  if (path === SKILL_BUNDLE_ENTRY_PATH) return false
  if (contentText && contentText.startsWith('#!')) return true
  const lower = path.toLowerCase()
  return (
    lower.endsWith('.sh') ||
    lower.endsWith('.bash') ||
    lower.endsWith('.zsh') ||
    lower.endsWith('.fish')
  )
}

function starterContentForPath(path: string): string {
  const lower = path.toLowerCase()
  if (isEmbeddedSubSkillPath(path)) {
    const segs = path.split('/')
    const slug = segs[segs.length - 2] || 'sub-skill'
    return `---\nname: ${slug}\ndescription: Sub-skill workflow\n---\n\n# ${slug}\n\n## Steps\n\n1. Describe the steps for this sub-skill.\n`
  }
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) {
    return '#!/usr/bin/env bash\nset -euo pipefail\n\n'
  }
  if (lower.endsWith('.py')) {
    return '#!/usr/bin/env python3\n\n'
  }
  if (lower.endsWith('.mjs') || lower.endsWith('.js')) {
    return '#!/usr/bin/env node\n\n'
  }
  return ''
}

function parseRootFrontmatterMeta(markdown: string, fallbackFolder?: string): SuggestedSkillMetadata {
  const result: SuggestedSkillMetadata = {}
  const fmMatch = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)
  if (fmMatch) {
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const nameMatch = /^["']?name["']?[ \t]*:[ \t]*(.+)$/.exec(line)
      if (nameMatch && !result.name) {
        const val = nameMatch[1].trim().replace(/^['"]|['"]$/g, '').trim()
        if (val) result.name = val.slice(0, 200)
      }
      const descMatch = /^["']?description["']?[ \t]*:[ \t]*(.+)$/.exec(line)
      if (descMatch && !result.description) {
        const val = descMatch[1].trim().replace(/^['"]|['"]$/g, '').trim()
        if (val) result.description = val.slice(0, 600)
      }
    }
  }
  if (!result.name) {
    const heading = /^#[ \t]+(.+)$/m.exec(markdown)
    if (heading) result.name = heading[1].trim().slice(0, 200)
  }
  const slugCandidate = (fallbackFolder || result.name || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
    .slice(0, 100)
  if (/^[a-z0-9][a-z0-9_-]{1,99}$/.test(slugCandidate)) {
    result.slug = slugCandidate
  }
  return result
}

export function createDraftFileFromText(
  path: string,
  contentText: string,
  mode?: SkillBundleFileMode,
): DraftBundleFile {
  const bytes = UTF8_ENCODER.encode(contentText)
  const sha256 = sha256Hex(bytes)
  const cls = isExtensionAllowedForSkillBundle(path, {
    hasShebang: contentText.startsWith('#!'),
  })
  const resolvedMode: SkillBundleFileMode =
    path === SKILL_BUNDLE_ENTRY_PATH
      ? SKILL_BUNDLE_MODE_REGULAR
      : mode ??
        (defaultExecutableForNewPath(path, contentText)
          ? SKILL_BUNDLE_MODE_EXECUTABLE
          : SKILL_BUNDLE_MODE_REGULAR)
  return {
    path,
    contentText,
    bytes,
    sha256,
    size: bytes.byteLength,
    mode: resolvedMode,
    isExecutable: resolvedMode === SKILL_BUNDLE_MODE_EXECUTABLE,
    isBinary: false,
    mimeType: cls.mimeType ?? (path === SKILL_BUNDLE_ENTRY_PATH ? 'text/markdown' : 'text/plain'),
    unchangedFromServer: false,
  }
}

export function createInitialBundleFiles(
  rootContent: string,
  existingFiles?: SkillBundleFile[] | null,
): DraftBundleFile[] {
  if (!existingFiles || existingFiles.length === 0) {
    return [createDraftFileFromText(SKILL_BUNDLE_ENTRY_PATH, rootContent, SKILL_BUNDLE_MODE_REGULAR)]
  }
  const result: DraftBundleFile[] = []
  let hasRoot = false
  for (const file of existingFiles) {
    if (file.path === SKILL_BUNDLE_ENTRY_PATH) {
      hasRoot = true
      const bytes = UTF8_ENCODER.encode(rootContent)
      result.push({
        path: SKILL_BUNDLE_ENTRY_PATH,
        serverPath: SKILL_BUNDLE_ENTRY_PATH,
        contentText: rootContent,
        bytes,
        sha256: file.sha256 || sha256Hex(bytes),
        size: bytes.byteLength,
        mode: SKILL_BUNDLE_MODE_REGULAR,
        isExecutable: false,
        isScript: false,
        isBinary: false,
        mimeType: file.mimeType ?? 'text/markdown',
        unchangedFromServer: true,
      })
      continue
    }
    const cls = isExtensionAllowedForSkillBundle(file.path, {
      hasShebang: Boolean(file.isScript || file.isExecutable),
    })
    const isBinary =
      cls.kind === 'binary' ||
      Boolean(
        file.mimeType &&
          (file.mimeType.startsWith('image/') ||
            file.mimeType === 'application/pdf' ||
            file.mimeType.startsWith('font/')) &&
          file.mimeType !== 'image/svg+xml',
      )
    result.push({
      path: file.path,
      serverPath: file.path,
      sha256: file.sha256,
      size: file.size,
      mode: file.mode,
      isExecutable: file.isExecutable,
      isScript: file.isScript,
      isBinary,
      mimeType: file.mimeType ?? cls.mimeType,
      unchangedFromServer: true,
    })
  }
  if (!hasRoot) {
    result.unshift(createDraftFileFromText(SKILL_BUNDLE_ENTRY_PATH, rootContent, SKILL_BUNDLE_MODE_REGULAR))
  }
  return sortDraftFiles(result)
}

function sortDraftFiles(files: DraftBundleFile[]): DraftBundleFile[] {
  return [...files].sort((a, b) => {
    if (a.path === SKILL_BUNDLE_ENTRY_PATH) return -1
    if (b.path === SKILL_BUNDLE_ENTRY_PATH) return 1
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  })
}

function isDraftFileScript(file: DraftBundleFile): boolean {
  const prefix = file.contentText?.slice(0, 64)
  return isScriptBundleFile(
    {
      path: file.path,
      mode: file.mode,
      isExecutable: file.isExecutable,
      isScript: file.contentText === undefined ? file.isScript : undefined,
    },
    prefix,
  )
}

export function computeDraftBundleSummary(files: DraftBundleFile[]): DraftBundleSummary {
  const shebangPaths = new Set<string>()
  const manifestFiles: SkillBundleFile[] = files.map((file) => {
    const prefix = file.contentText?.slice(0, 64)
    if (prefix?.startsWith('#!')) {
      shebangPaths.add(file.path)
    }
    const scriptFlag = isDraftFileScript(file)
    return {
      path: file.path,
      sha256: file.sha256,
      size: file.size,
      mode: file.mode,
      isExecutable: file.isExecutable,
      isScript: scriptFlag,
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    }
  })

  const validation = validateSkillBundleManifest(manifestFiles, {
    requireRootSkillMd: true,
    shebangPaths,
  })
  const contentIssues: BundleContentIssue[] = []
  for (const file of files) {
    if (file.contentUnavailableReason) {
      contentIssues.push({ path: file.path, message: file.contentUnavailableReason })
    } else if (
      !file.unchangedFromServer &&
      file.bytes === undefined &&
      file.contentText === undefined &&
      file.contentBase64 === undefined
    ) {
      contentIssues.push({
        path: file.path,
        message: tr('bundleFileContentUnavailable', { path: file.path }),
      })
    }
  }

  const bundleHash = computeBundleHash(manifestFiles)
  const rootFile = files.find((f) => f.path === SKILL_BUNDLE_ENTRY_PATH)
  const { requires, invalid: invalidRequires } = parseSkillRequiresFromFrontmatter(
    rootFile?.contentText ?? '',
  )
  const subSkills = extractEmbeddedSubSkills(
    files.map((f) => ({ path: f.path, content: f.contentText })),
  )

  return {
    manifestFiles,
    bundleHash,
    validation,
    contentIssues,
    canSubmit: validation.valid && contentIssues.length === 0,
    subSkills,
    requires,
    invalidRequires,
    totalSize: validation.totalSize,
    containsScripts: validation.containsScripts,
    scriptCount: validation.scriptCount,
  }
}

export async function uploadMissingBundleBlobs(options: {
  teamId: string
  files: DraftBundleFile[]
  existingSkillId?: string
  existingVersion?: number
  onProgress?: (stage: 'checking' | 'uploading', done: number, total: number) => void
}): Promise<{
  bundleFiles: SkillBundleFileInput[]
  bundleHash: string
  content: string
  requires: SkillDependencySpec[]
}> {
  const { teamId, files, existingSkillId, existingVersion, onProgress } = options
  const summary = computeDraftBundleSummary(files)
  const rootFile = files.find((f) => f.path === SKILL_BUNDLE_ENTRY_PATH)
  const content = rootFile?.contentText ?? ''

  const fileByHash = new Map<string, DraftBundleFile>()
  for (const file of files) {
    if (!fileByHash.has(file.sha256)) {
      fileByHash.set(file.sha256, file)
    }
  }

  onProgress?.('checking', 0, fileByHash.size)
  const { missing } = await checkSkillBlobs(teamId, [...fileByHash.keys()])

  if (missing.length > 0) {
    let completed = 0
    onProgress?.('uploading', 0, missing.length)
    const queue = [...missing]
    const concurrency = Math.min(4, queue.length)
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (queue.length > 0) {
          const hash = queue.shift()
          if (!hash) break
          const file = fileByHash.get(hash)
          if (!file) continue
          let bytes = file.bytes
          if (!bytes) {
            if (file.contentBase64 !== undefined) {
              bytes = base64ToUint8Array(file.contentBase64)
            } else if (file.contentText !== undefined) {
              bytes = UTF8_ENCODER.encode(file.contentText)
            } else if (existingSkillId && existingVersion && file.unchangedFromServer) {
              const fetched = await getSkillVersionFileContent(
                existingSkillId,
                existingVersion,
                file.serverPath ?? file.path,
                teamId,
              )
              if (fetched.contentBase64 !== undefined) {
                bytes = base64ToUint8Array(fetched.contentBase64)
              } else if (fetched.contentText !== undefined) {
                bytes = UTF8_ENCODER.encode(fetched.contentText)
              }
            }
          }
          if (!bytes) {
            throw new Error(
              file.contentUnavailableReason || tr('bundleMissingFileContent', { path: file.path }),
            )
          }
          await uploadSkillBlob(teamId, hash, bytes)
          completed += 1
          onProgress?.('uploading', completed, missing.length)
        }
      }),
    )
  }

  const bundleFiles: SkillBundleFileInput[] = summary.manifestFiles.map((file) => ({
    path: file.path,
    sha256: file.sha256,
    mode: file.mode,
    isExecutable: file.isExecutable,
    ...(file.mimeType ? { mimeType: file.mimeType } : {}),
  }))

  return {
    bundleFiles,
    bundleHash: summary.bundleHash,
    content,
    requires: summary.requires,
  }
}

// ============================================================
// Recursive directory reading helpers (webkitGetAsEntry)
// ============================================================

interface DroppedFileEntry {
  relPath: string
  file: File
}

type FsEntry = {
  isFile: boolean
  isDirectory: boolean
  name: string
  file?: (cb: (f: File) => void, err?: (e: unknown) => void) => void
  createReader?: () => {
    readEntries: (cb: (entries: FsEntry[]) => void, err?: (e: unknown) => void) => void
  }
}

async function readFsEntryRecursive(entry: FsEntry, prefix = ''): Promise<DroppedFileEntry[]> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => {
      entry.file!(resolve, reject)
    })
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name
    return [{ relPath, file }]
  }
  if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader()
    const allEntries: FsEntry[] = []
    while (true) {
      const batch = await new Promise<FsEntry[]>((resolve, reject) => {
        reader.readEntries(resolve, reject)
      })
      if (!batch.length) break
      allEntries.push(...batch)
    }
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
    const nested = await Promise.all(allEntries.map((child) => readFsEntryRecursive(child, nextPrefix)))
    return nested.flat()
  }
  return []
}

function normalizeImportedEntries(entries: DroppedFileEntry[]): DroppedFileEntry[] {
  return entries.map((e) => ({
    relPath: e.relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''),
    file: e.file,
  }))
}

function stripSharedTopLevelDirectory(entries: DroppedFileEntry[]): {
  entries: DroppedFileEntry[]
  strippedDir?: string
} {
  if (entries.length === 0) return { entries }
  const normalized = normalizeImportedEntries(entries)
  const firstSlashSegments = normalized.map((e) => {
    const idx = e.relPath.indexOf('/')
    return idx > 0 ? e.relPath.slice(0, idx) : null
  })
  if (firstSlashSegments.some((seg) => seg === null)) {
    return { entries: normalized }
  }
  const uniqueTop = new Set(firstSlashSegments)
  if (uniqueTop.size !== 1) {
    return { entries: normalized }
  }
  const topDir = firstSlashSegments[0]!
  return {
    strippedDir: topDir,
    entries: normalized.map((e) => ({
      relPath: e.relPath.slice(topDir.length + 1),
      file: e.file,
    })),
  }
}

export function classifyBundleImport(
  rawEntries: DroppedFileEntry[],
  source: 'folder-picker' | 'file-picker' | 'drop',
  hasDroppedDirectory = false,
): {
  entries: DroppedFileEntry[]
  mode: 'replace' | 'merge'
  strippedDir?: string
} {
  const normalized = normalizeImportedEntries(rawEntries)
  if (normalized.length === 0) {
    return { entries: [], mode: 'merge' }
  }
  if (source === 'folder-picker') {
    const stripped = stripSharedTopLevelDirectory(normalized)
    return { entries: stripped.entries, mode: 'replace', strippedDir: stripped.strippedDir }
  }
  if (source === 'file-picker') {
    return { entries: normalized, mode: 'merge' }
  }
  // Drag-and-drop: only replace the entire bundle when a dropped folder's stripped root contains SKILL.md.
  // Loose files (including a single updated SKILL.md) and subdirectories without root SKILL.md (e.g. scripts/)
  // merge into the existing bundle and keep their directory prefix intact.
  if (hasDroppedDirectory) {
    const stripped = stripSharedTopLevelDirectory(normalized)
    const hasRootAtStrippedRoot =
      stripped.strippedDir !== undefined &&
      stripped.entries.some((item) => item.relPath === SKILL_BUNDLE_ENTRY_PATH)
    if (hasRootAtStrippedRoot) {
      return { entries: stripped.entries, mode: 'replace', strippedDir: stripped.strippedDir }
    }
  }
  return { entries: normalized, mode: 'merge' }
}

async function readFileAsDraft(relPath: string, file: File): Promise<DraftBundleFile> {
  const buf = await file.arrayBuffer()
  const bytes = new Uint8Array(buf)
  const sha256 = sha256Hex(bytes)
  const cls = isExtensionAllowedForSkillBundle(relPath)
  const binary = cls.kind === 'binary' || hasNullByte(bytes)
  if (binary) {
    return {
      path: relPath,
      bytes,
      contentBase64: uint8ArrayToBase64(bytes),
      sha256,
      size: bytes.byteLength,
      mode: SKILL_BUNDLE_MODE_REGULAR,
      isExecutable: false,
      isBinary: true,
      mimeType: cls.mimeType ?? (file.type || 'application/octet-stream'),
      unchangedFromServer: false,
    }
  }
  const contentText = UTF8_DECODER.decode(bytes)
  const refinedCls = isExtensionAllowedForSkillBundle(relPath, {
    hasShebang: contentText.startsWith('#!'),
  })
  const exec = defaultExecutableForNewPath(relPath, contentText)
  return {
    path: relPath,
    contentText,
    bytes,
    sha256,
    size: bytes.byteLength,
    mode: exec ? SKILL_BUNDLE_MODE_EXECUTABLE : SKILL_BUNDLE_MODE_REGULAR,
    isExecutable: exec,
    isBinary: false,
    mimeType: refinedCls.mimeType ?? 'text/plain',
    unchangedFromServer: false,
  }
}

// ============================================================
// Tree structure builder
// ============================================================

interface TreeNode {
  name: string
  path: string
  kind: 'dir' | 'file'
  file?: DraftBundleFile
  children?: TreeNode[]
}

function buildFileTree(files: DraftBundleFile[]): TreeNode[] {
  const root: TreeNode[] = []

  const getOrCreateDir = (list: TreeNode[], name: string, path: string): TreeNode => {
    let dir = list.find((item) => item.kind === 'dir' && item.name === name)
    if (!dir) {
      dir = { name, path, kind: 'dir', children: [] }
      list.push(dir)
    }
    return dir
  }

  for (const file of files) {
    const parts = file.path.split('/')
    let current = root
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!
      const dirPath = parts.slice(0, i + 1).join('/')
      const dir = getOrCreateDir(current, seg, dirPath)
      current = dir.children!
    }
    current.push({
      name: parts[parts.length - 1]!,
      path: file.path,
      kind: 'file',
      file,
    })
  }

  const sortNodes = (nodes: TreeNode[]): TreeNode[] => {
    nodes.sort((a, b) => {
      if (a.path === SKILL_BUNDLE_ENTRY_PATH) return -1
      if (b.path === SKILL_BUNDLE_ENTRY_PATH) return 1
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    })
    for (const node of nodes) {
      if (node.children) sortNodes(node.children)
    }
    return nodes
  }

  return sortNodes(root)
}

function isPreviewableImageMime(mimeType?: string): boolean {
  if (!mimeType) return false
  return (
    mimeType === 'image/png' ||
    mimeType === 'image/jpeg' ||
    mimeType === 'image/webp' ||
    mimeType === 'image/gif' ||
    mimeType === 'image/x-icon'
  )
}

// ============================================================
// SkillBundleEditor Component
// ============================================================

export function SkillBundleEditor({
  teamId,
  files,
  onChange,
  existingSkillId,
  existingVersion,
  onMetadataSuggested,
  disabled,
}: {
  teamId: string
  files: DraftBundleFile[]
  onChange: (next: DraftBundleFile[]) => void
  existingSkillId?: string
  existingVersion?: number
  onMetadataSuggested?: (meta: SuggestedSkillMetadata) => void
  disabled?: boolean
}) {
  const folderInputRef = useRef<HTMLInputElement>(null)
  const zipInputRef = useRef<HTMLInputElement>(null)
  const filesInputRef = useRef<HTMLInputElement>(null)
  const filesRef = useRef(files)
  filesRef.current = files
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const [selectedPath, setSelectedPath] = useState<string>(SKILL_BUNDLE_ENTRY_PATH)
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set())
  const [dragging, setDragging] = useState(false)
  const [busyMessage, setBusyMessage] = useState('')
  const [statusNotice, setStatusNotice] = useState('')
  const [editorError, setEditorError] = useState('')
  const [addingFile, setAddingFile] = useState(false)
  const [newFilePath, setNewFilePath] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(() => new Set())
  const inFlightRef = useRef<Set<string>>(new Set())
  const mountedRef = useRef(true)
  const versionKey = existingSkillId && existingVersion ? `${existingSkillId}:${existingVersion}` : ''
  const versionKeyRef = useRef(versionKey)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Reset in-flight lazy-load state cleanly whenever target skill/version changes
  useEffect(() => {
    versionKeyRef.current = versionKey
    inFlightRef.current.clear()
    setLoadingPaths(new Set())
  }, [versionKey])

  useEffect(() => {
    const input = folderInputRef.current
    if (input) {
      input.setAttribute('webkitdirectory', '')
      input.setAttribute('directory', '')
    }
  }, [])

  // Keep selectedPath valid when files list changes
  useEffect(() => {
    if (!files.some((f) => f.path === selectedPath)) {
      const root = files.find((f) => f.path === SKILL_BUNDLE_ENTRY_PATH)
      setSelectedPath(root?.path ?? files[0]?.path ?? SKILL_BUNDLE_ENTRY_PATH)
    }
  }, [files, selectedPath])

  const selectedFile = useMemo(
    () => files.find((f) => f.path === selectedPath) ?? null,
    [files, selectedPath],
  )

  // Lazily fetch content for untouched files loaded from an existing server version.
  // In-flight deduplication uses inFlightRef (never React state in effect deps) so
  // updating loadingPaths for UI display never cancels or stalls pending requests.
  useEffect(() => {
    if (
      !selectedFile ||
      !existingSkillId ||
      !existingVersion ||
      !selectedFile.unchangedFromServer ||
      selectedFile.contentText !== undefined ||
      selectedFile.contentBase64 !== undefined ||
      selectedFile.bytes !== undefined
    ) {
      return
    }
    const fetchPath = selectedFile.serverPath ?? selectedFile.path
    if (inFlightRef.current.has(fetchPath)) return

    const requestVersionKey = versionKey
    inFlightRef.current.add(fetchPath)
    setLoadingPaths((prev) => {
      if (prev.has(fetchPath)) return prev
      const next = new Set(prev)
      next.add(fetchPath)
      return next
    })

    getSkillVersionFileContent(existingSkillId, existingVersion, fetchPath, teamId)
      .then((res) => {
        if (!mountedRef.current || versionKeyRef.current !== requestVersionKey) return
        onChangeRef.current(
          filesRef.current.map((item) => {
            if ((item.serverPath ?? item.path) !== fetchPath || !item.unchangedFromServer) return item
            if (res.isBinary) {
              const bytes = res.contentBase64 ? base64ToUint8Array(res.contentBase64) : undefined
              return {
                ...item,
                isBinary: true,
                isScript: false,
                contentBase64: res.contentBase64,
                bytes,
                mimeType: res.mimeType ?? item.mimeType,
              }
            }
            const text = res.contentText ?? ''
            return {
              ...item,
              isBinary: false,
              isScript: undefined,
              contentText: text,
              bytes: UTF8_ENCODER.encode(text),
              mimeType: res.mimeType ?? item.mimeType,
            }
          }),
        )
      })
      .catch((err) => {
        if (mountedRef.current && versionKeyRef.current === requestVersionKey) {
          setEditorError(err instanceof Error ? err.message : tr('failed'))
        }
      })
      .finally(() => {
        if (versionKeyRef.current === requestVersionKey) {
          inFlightRef.current.delete(fetchPath)
        }
        if (mountedRef.current) {
          setLoadingPaths((prev) => {
            if (!prev.has(fetchPath)) return prev
            const next = new Set(prev)
            next.delete(fetchPath)
            return next
          })
        }
      })
  }, [selectedFile, existingSkillId, existingVersion, teamId, versionKey])

  const summary = useMemo(() => computeDraftBundleSummary(files), [files])
  const tree = useMemo(() => buildFileTree(files), [files])

  const allIssues = useMemo(
    () => [
      ...summary.validation.issues.map((issue) => ({
        key: `${issue.code}-${issue.path ?? ''}-${issue.message}`,
        path: issue.path,
        message: issue.message,
      })),
      ...summary.contentIssues.map((issue) => ({
        key: `content-${issue.path}-${issue.message}`,
        path: issue.path,
        message: issue.message,
      })),
    ],
    [summary.validation.issues, summary.contentIssues],
  )

  const issuesByPath = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const issue of allIssues) {
      if (!issue.path) continue
      const list = map.get(issue.path) ?? []
      list.push(issue.message)
      map.set(issue.path, list)
    }
    return map
  }, [allIssues])

  async function importEntries(
    rawEntries: DroppedFileEntry[],
    source: 'folder-picker' | 'file-picker' | 'drop',
    hasDroppedDirectory = false,
  ) {
    setEditorError('')
    setStatusNotice('')
    const { entries, mode, strippedDir } = classifyBundleImport(
      rawEntries,
      source,
      hasDroppedDirectory,
    )
    if (entries.length === 0) return

    // Read .skillignore from imported files, or hydrate existing server .skillignore when merging
    const ignoreEntry = entries.find((e) => e.relPath === '.skillignore')
    let ignoreText = ''
    let hydratedIgnoreFile: DraftBundleFile | null = null
    if (ignoreEntry) {
      ignoreText = await ignoreEntry.file.text()
    } else if (mode === 'merge') {
      const existingIgnoreFile = filesRef.current.find((f) => f.path === '.skillignore')
      if (existingIgnoreFile) {
        if (existingIgnoreFile.contentText !== undefined) {
          ignoreText = existingIgnoreFile.contentText
        } else if (existingIgnoreFile.unchangedFromServer && existingSkillId && existingVersion) {
          try {
            const fetched = await getSkillVersionFileContent(
              existingSkillId,
              existingVersion,
              existingIgnoreFile.serverPath ?? existingIgnoreFile.path,
              teamId,
            )
            ignoreText = fetched.contentText ?? ''
            hydratedIgnoreFile = {
              ...existingIgnoreFile,
              isBinary: false,
              isScript: undefined,
              contentText: ignoreText,
              bytes: UTF8_ENCODER.encode(ignoreText),
              mimeType: fetched.mimeType ?? existingIgnoreFile.mimeType,
            }
          } catch (err) {
            setEditorError(err instanceof Error ? err.message : tr('failed'))
            return
          }
        }
      }
    }

    const ignoreMatcher = parseSkillIgnore(ignoreText, {
      includeDefaults: true,
      protectRootSkillMd: true,
    })

    let ignoredCount = 0
    const nextMap = new Map<string, DraftBundleFile>()
    if (mode === 'merge') {
      for (const existing of filesRef.current) {
        if (hydratedIgnoreFile && existing.path === '.skillignore') {
          nextMap.set(existing.path, hydratedIgnoreFile)
        } else {
          nextMap.set(existing.path, existing)
        }
      }
    }

    for (const item of entries) {
      const candidatePath = item.relPath
      if (!candidatePath) continue
      if (ignoreMatcher.ignores(candidatePath, false)) {
        ignoredCount += 1
        continue
      }
      const normalized = normalizeBundleFilePath(candidatePath)
      const effectivePath = normalized.ok ? normalized.path : candidatePath
      const draftFile = await readFileAsDraft(effectivePath, item.file)
      nextMap.set(draftFile.path, draftFile)
    }

    // Ensure root SKILL.md stays present when merging
    if (!nextMap.has(SKILL_BUNDLE_ENTRY_PATH) && mode === 'merge') {
      const existingRoot = filesRef.current.find((f) => f.path === SKILL_BUNDLE_ENTRY_PATH)
      if (existingRoot) {
        nextMap.set(SKILL_BUNDLE_ENTRY_PATH, existingRoot)
      }
    }

    const nextFiles = sortDraftFiles([...nextMap.values()])
    onChange(nextFiles)
    if (nextFiles.some((f) => f.path === SKILL_BUNDLE_ENTRY_PATH)) {
      setSelectedPath(SKILL_BUNDLE_ENTRY_PATH)
      const rootContent = nextFiles.find((f) => f.path === SKILL_BUNDLE_ENTRY_PATH)?.contentText ?? ''
      if (rootContent && onMetadataSuggested) {
        onMetadataSuggested(parseRootFrontmatterMeta(rootContent, strippedDir))
      }
    } else if (nextFiles[0]) {
      setSelectedPath(nextFiles[0].path)
    }

    const notices: string[] = [tr('bundleFolderLoaded', { count: nextFiles.length })]
    if (ignoredCount > 0) {
      notices.push(tr('bundleIgnoredNotice', { count: ignoredCount }))
    }
    setStatusNotice(notices.join(' · '))
  }

  async function handleZipFile(zipFile: File) {
    setEditorError('')
    setStatusNotice('')
    setBusyMessage(tr('bundleInspectingZip'))
    try {
      const inspected = await inspectSkillBundleZip(teamId, zipFile)
      const serverIssuesByPath = new Map<string, string[]>()
      for (const issue of inspected.validation?.issues ?? []) {
        if (issue.path) {
          const list = serverIssuesByPath.get(issue.path) ?? []
          list.push(issue.message)
          serverIssuesByPath.set(issue.path, list)
        }
      }

      const nextFiles: DraftBundleFile[] = inspected.files.map((file) => {
        const textContent = inspected.fileContents[file.path]
        if (textContent !== undefined) {
          const bytes = UTF8_ENCODER.encode(textContent)
          return {
            path: file.path,
            contentText: textContent,
            bytes,
            sha256: file.sha256,
            size: file.size,
            mode: file.mode,
            isExecutable: file.isExecutable,
            isBinary: false,
            mimeType: file.mimeType,
            unchangedFromServer: false,
          }
        }
        const binaryB64 = inspected.binaryContentsBase64?.[file.path]
        if (binaryB64 !== undefined) {
          return {
            path: file.path,
            bytes: base64ToUint8Array(binaryB64),
            contentBase64: binaryB64,
            sha256: file.sha256,
            size: file.size,
            mode: file.mode,
            isExecutable: file.isExecutable,
            isBinary: true,
            mimeType: file.mimeType,
            unchangedFromServer: false,
          }
        }
        const serverReason = serverIssuesByPath.get(file.path)?.join('; ')
        return {
          path: file.path,
          sha256: file.sha256,
          size: file.size,
          mode: file.mode,
          isExecutable: file.isExecutable,
          isScript: file.isScript,
          isBinary: true,
          mimeType: file.mimeType,
          unchangedFromServer: false,
          contentUnavailableReason:
            serverReason || tr('bundleFileContentUnavailable', { path: file.path }),
        }
      })

      const sorted = sortDraftFiles(nextFiles)
      const nextSummary = computeDraftBundleSummary(sorted)
      const coveredMessages = new Set<string>([
        ...nextSummary.validation.issues.map((i) => `${i.path ?? ''}:${i.message}`),
        ...nextSummary.contentIssues.map((i) => `${i.path}:${i.message}`),
      ])
      const unmatchedServerIssues: string[] = []
      for (const issue of inspected.validation?.issues ?? []) {
        const key = `${issue.path ?? ''}:${issue.message}`
        if (!coveredMessages.has(key)) {
          unmatchedServerIssues.push(issue.path ? `${issue.path}: ${issue.message}` : issue.message)
        }
      }
      if (unmatchedServerIssues.length > 0) {
        setEditorError(unmatchedServerIssues.join(' · '))
      }

      onChange(sorted)
      setSelectedPath(
        sorted.some((f) => f.path === SKILL_BUNDLE_ENTRY_PATH)
          ? SKILL_BUNDLE_ENTRY_PATH
          : sorted[0]?.path ?? SKILL_BUNDLE_ENTRY_PATH,
      )
      const rootText = inspected.fileContents[SKILL_BUNDLE_ENTRY_PATH]
      if (rootText && onMetadataSuggested) {
        const zipStem = zipFile.name.replace(/\.zip$/i, '')
        onMetadataSuggested(parseRootFrontmatterMeta(rootText, zipStem))
      }
      setStatusNotice(tr('bundleZipLoaded', { count: sorted.length }))
    } catch (err) {
      setEditorError(err instanceof Error ? err.message : tr('failed'))
    } finally {
      setBusyMessage('')
    }
  }

  async function handleFolderSelect(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return
    const entries: DroppedFileEntry[] = Array.from(fileList).map((file) => ({
      relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
      file,
    }))
    await importEntries(entries, 'folder-picker', true)
  }

  async function handleLooseFilesSelect(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return
    const list = Array.from(fileList)
    if (list.length === 1 && list[0]!.name.toLowerCase().endsWith('.zip')) {
      await handleZipFile(list[0]!)
      return
    }
    const entries: DroppedFileEntry[] = list.map((file) => ({
      relPath: file.name,
      file,
    }))
    await importEntries(entries, 'file-picker', false)
  }

  async function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault()
    e.stopPropagation()
    setDragging(false)
    if (disabled) return

    const items = e.dataTransfer?.items
    const droppedFiles = e.dataTransfer?.files

    if (droppedFiles && droppedFiles.length === 1 && droppedFiles[0]!.name.toLowerCase().endsWith('.zip')) {
      await handleZipFile(droppedFiles[0]!)
      return
    }

    if (items && items.length > 0) {
      const entries: DroppedFileEntry[] = []
      let hasDirectory = false
      const fsEntries: FsEntry[] = []
      for (const item of Array.from(items)) {
        const webkitItem = item as DataTransferItem & { webkitGetAsEntry?: () => FsEntry | null }
        const entry = webkitItem.webkitGetAsEntry?.()
        if (entry) {
          if (entry.isDirectory) hasDirectory = true
          fsEntries.push(entry)
        }
      }
      if (fsEntries.length > 0) {
        for (const entry of fsEntries) {
          const collected = await readFsEntryRecursive(entry)
          entries.push(...collected)
        }
        if (entries.length > 0) {
          await importEntries(entries, 'drop', hasDirectory)
          return
        }
      }
    }

    if (droppedFiles && droppedFiles.length > 0) {
      const entries: DroppedFileEntry[] = Array.from(droppedFiles).map((file) => ({
        relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
        file,
      }))
      const hasDirectory = entries.some((item) => item.relPath.replace(/\\/g, '/').includes('/'))
      await importEntries(entries, 'drop', hasDirectory)
    }
  }

  function updateSelectedText(nextText: string) {
    if (!selectedFile) return
    const updated = createDraftFileFromText(selectedFile.path, nextText, selectedFile.mode)
    onChange(files.map((item) => (item.path === selectedFile.path ? updated : item)))
  }

  function toggleExecutable() {
    if (!selectedFile || selectedFile.isBinary || selectedFile.path === SKILL_BUNDLE_ENTRY_PATH) return
    const nextExec = !selectedFile.isExecutable
    const nextMode: SkillBundleFileMode = nextExec
      ? SKILL_BUNDLE_MODE_EXECUTABLE
      : SKILL_BUNDLE_MODE_REGULAR
    onChange(
      files.map((item) =>
        item.path === selectedFile.path
          ? { ...item, mode: nextMode, isExecutable: nextExec }
          : item,
      ),
    )
  }

  function commitAddFile() {
    const raw = newFilePath.trim().replace(/\\/g, '/')
    if (!raw) return
    const check = normalizeBundleFilePath(raw)
    if (!check.ok) {
      setEditorError(tr('bundleInvalidPath', { reason: check.message }))
      return
    }
    if (files.some((f) => f.path.toLowerCase() === check.path.toLowerCase())) {
      setEditorError(tr('bundleFileExists'))
      return
    }
    const starter = starterContentForPath(check.path)
    const created = createDraftFileFromText(check.path, starter)
    onChange(sortDraftFiles([...files, created]))
    setSelectedPath(created.path)
    setNewFilePath('')
    setAddingFile(false)
    setEditorError('')
    const ignoreText = files.find((f) => f.path === '.skillignore')?.contentText
    if (ignoreText) {
      const patterns = ignoreText.split(/\r?\n/)
      if (shouldIgnoreSkillPath(created.path, patterns, false)) {
        setStatusNotice(tr('bundleIgnoredNotice', { count: 1 }))
      }
    }
  }

  function commitRename() {
    if (!selectedFile || selectedFile.path === SKILL_BUNDLE_ENTRY_PATH) return
    const raw = renameValue.trim().replace(/\\/g, '/')
    if (!raw || raw === selectedFile.path) {
      setRenaming(false)
      return
    }
    const check = normalizeBundleFilePath(raw)
    if (!check.ok) {
      setEditorError(tr('bundleInvalidPath', { reason: check.message }))
      return
    }
    if (
      files.some(
        (f) => f.path !== selectedFile.path && f.path.toLowerCase() === check.path.toLowerCase(),
      )
    ) {
      setEditorError(tr('bundleFileExists'))
      return
    }
    const cls = isExtensionAllowedForSkillBundle(check.path, {
      hasShebang: Boolean(
        selectedFile.contentText !== undefined
          ? selectedFile.contentText.startsWith('#!')
          : selectedFile.isScript,
      ),
    })
    const renamed: DraftBundleFile = {
      ...selectedFile,
      path: check.path,
      isScript: selectedFile.contentText !== undefined ? undefined : selectedFile.isScript,
      mimeType: cls.mimeType ?? selectedFile.mimeType,
    }
    onChange(sortDraftFiles(files.map((item) => (item.path === selectedFile.path ? renamed : item))))
    setSelectedPath(check.path)
    setRenaming(false)
    setEditorError('')
  }

  function deleteSelectedFile() {
    if (!selectedFile || selectedFile.path === SKILL_BUNDLE_ENTRY_PATH) return
    const remaining = files.filter((item) => item.path !== selectedFile.path)
    onChange(remaining)
    setSelectedPath(SKILL_BUNDLE_ENTRY_PATH)
    setRenaming(false)
  }

  function handlePathInputKeyDown(e: KeyboardEvent<HTMLInputElement>, action: () => void, cancel: () => void) {
    if (e.key === 'Enter') {
      e.preventDefault()
      action()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      cancel()
    }
  }

  function toggleDir(dirPath: string) {
    setCollapsedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(dirPath)) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
  }

  function renderTreeNodes(nodes: TreeNode[], depth = 0) {
    return nodes.map((node) => {
      if (node.kind === 'dir') {
        const collapsed = collapsedDirs.has(node.path)
        return (
          <div key={`dir:${node.path}`}>
            <button
              type="button"
              className="bundle-tree-item bundle-tree-dir"
              style={{ paddingInlineStart: `${10 + depth * 14}px` }}
              onClick={() => toggleDir(node.path)}
            >
              {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              {collapsed ? <Folder size={14} /> : <FolderOpen size={14} />}
              <span className="bundle-tree-name">{node.name}</span>
            </button>
            {!collapsed && node.children && renderTreeNodes(node.children, depth + 1)}
          </div>
        )
      }

      const file = node.file!
      const isRoot = file.path === SKILL_BUNDLE_ENTRY_PATH
      const isSubSkill = isEmbeddedSubSkillPath(file.path)
      const isScript = isDraftFileScript(file)
      const hasIssue = issuesByPath.has(file.path)
      const active = file.path === selectedPath

      return (
        <button
          key={file.path}
          type="button"
          className={`bundle-tree-item${active ? ' is-active' : ''}${hasIssue ? ' has-issue' : ''}`}
          style={{ paddingInlineStart: `${10 + depth * 14}px` }}
          onClick={() => {
            setSelectedPath(file.path)
            setRenaming(false)
          }}
          title={file.path}
        >
          {file.isBinary ? (
            <FileImage size={14} />
          ) : isScript ? (
            <Terminal size={14} className="bundle-icon-script" />
          ) : isSubSkill ? (
            <Layers size={14} className="bundle-icon-subskill" />
          ) : isRoot ? (
            <FileText size={14} className="bundle-icon-entry" />
          ) : (
            <FileCode size={14} />
          )}
          <span className="bundle-tree-name">{node.name}</span>
          <span className="bundle-tree-tags">
            {isRoot && <span className="bundle-pill bundle-pill-entry">{tr('bundleEntryBadge')}</span>}
            {isSubSkill && <span className="bundle-pill bundle-pill-sub">{tr('bundleSubSkillTag')}</span>}
            {file.isExecutable && (
              <span className="bundle-pill bundle-pill-exec">{tr('bundleExecTag')}</span>
            )}
            {isScript && !file.isExecutable && (
              <span className="bundle-pill bundle-pill-script">{tr('bundleScriptTag')}</span>
            )}
            {file.isBinary && <span className="bundle-pill">{tr('bundleBinaryTag')}</span>}
            {hasIssue && <AlertTriangle size={12} className="bundle-icon-error" />}
          </span>
        </button>
      )
    })
  }

  const selectedIsRoot = selectedFile?.path === SKILL_BUNDLE_ENTRY_PATH
  const selectedIsLoading = Boolean(
    selectedFile && loadingPaths.has(selectedFile.serverPath ?? selectedFile.path),
  )
  const selectedIsScript = Boolean(selectedFile && isDraftFileScript(selectedFile))

  return (
    <div
      className={`bundle-editor${dragging ? ' is-dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        if (!disabled && !dragging) setDragging(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
      onDrop={handleDrop}
    >
      <input
        ref={folderInputRef}
        type="file"
        multiple
        hidden
        disabled={disabled}
        onChange={(e) => {
          void handleFolderSelect(e.target.files)
          e.target.value = ''
        }}
      />
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        hidden
        disabled={disabled}
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) void handleZipFile(f)
          e.target.value = ''
        }}
      />
      <input
        ref={filesInputRef}
        type="file"
        multiple
        hidden
        disabled={disabled}
        onChange={(e) => {
          void handleLooseFilesSelect(e.target.files)
          e.target.value = ''
        }}
      />

      <div className="bundle-editor-bar">
        <div className="row">
          <button
            type="button"
            disabled={disabled || Boolean(busyMessage)}
            onClick={() => folderInputRef.current?.click()}
          >
            <FolderUp size={14} />
            {tr('bundleUploadFolder')}
          </button>
          <button
            type="button"
            disabled={disabled || Boolean(busyMessage)}
            onClick={() => zipInputRef.current?.click()}
          >
            <PackageOpen size={14} />
            {tr('bundleUploadZip')}
          </button>
          <button
            type="button"
            disabled={disabled || Boolean(busyMessage)}
            onClick={() => filesInputRef.current?.click()}
          >
            <Upload size={14} />
            {tr('bundleAddFiles')}
          </button>
          <button
            type="button"
            disabled={disabled || Boolean(busyMessage)}
            onClick={() => {
              setAddingFile((v) => !v)
              setNewFilePath('')
              setEditorError('')
            }}
          >
            <FilePlus size={14} />
            {tr('bundleNewFile')}
          </button>
        </div>
        <div className="bundle-editor-stats muted">
          <span>
            {tr('bundleSizeSummary', {
              files: number(files.length),
              maxFiles: number(SKILL_BUNDLE_MAX_FILES),
              size: formatBundleBytes(summary.totalSize),
            })}
          </span>
          <code className="bundle-hash-chip" title={`${tr('bundleHashLabel')}: ${summary.bundleHash}`}>
            #{summary.bundleHash.slice(0, 10)}
          </code>
        </div>
      </div>

      <div className="bundle-drop-banner">
        {dragging ? tr('bundleDropActive') : busyMessage || statusNotice || tr('bundleDropHint')}
      </div>

      {addingFile && (
        <div className="bundle-inline-form">
          <input
            type="text"
            autoFocus
            value={newFilePath}
            placeholder={tr('bundleNewFilePlaceholder')}
            onChange={(e) => setNewFilePath(e.target.value)}
            onKeyDown={(e) =>
              handlePathInputKeyDown(e, commitAddFile, () => {
                setAddingFile(false)
                setNewFilePath('')
              })
            }
          />
          <button type="button" className="primary" onClick={commitAddFile}>
            {tr('bundleCreateFileAction')}
          </button>
          <button
            type="button"
            className="quiet"
            onClick={() => {
              setAddingFile(false)
              setNewFilePath('')
            }}
          >
            {tr('cancel')}
          </button>
        </div>
      )}

      {editorError && <ErrorMessage error={editorError} />}

      <div className="bundle-workspace">
        <aside className="bundle-sidebar" aria-label={tr('bundleFilesLabel')}>
          {renderTreeNodes(tree)}
        </aside>

        <section className="bundle-pane">
          {!selectedFile ? (
            <div className="bundle-empty-pane muted">{tr('bundleNoFileSelected')}</div>
          ) : (
            <>
              <div className="bundle-pane-header">
                <div className="bundle-pane-path">
                  {renaming ? (
                    <div className="bundle-inline-form compact">
                      <input
                        type="text"
                        autoFocus
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onKeyDown={(e) =>
                          handlePathInputKeyDown(e, commitRename, () => setRenaming(false))
                        }
                      />
                      <button type="button" className="primary" onClick={commitRename}>
                        {tr('save')}
                      </button>
                      <button type="button" className="quiet" onClick={() => setRenaming(false)}>
                        {tr('cancel')}
                      </button>
                    </div>
                  ) : (
                    <>
                      <code className="bundle-file-title">{selectedFile.path}</code>
                      <small className="muted">
                        {formatBundleBytes(selectedFile.size)} · {selectedFile.mode.toString(8).padStart(4, '0')}
                      </small>
                      {selectedIsScript && (
                        <span className="badge badge-warn">
                          <Terminal size={11} />
                          {tr('bundleScriptTag')}
                        </span>
                      )}
                    </>
                  )}
                </div>

                {!renaming && (
                  <div className="row bundle-pane-actions">
                    {!selectedIsRoot && !selectedFile.isBinary && (
                      <label
                        className="bundle-exec-toggle"
                        title={
                          selectedFile.isExecutable
                            ? tr('bundleExecutableToggle')
                            : tr('bundleRegularMode')
                        }
                      >
                        <input
                          type="checkbox"
                          checked={selectedFile.isExecutable}
                          disabled={disabled}
                          onChange={toggleExecutable}
                        />
                        <span>{tr('bundleExecutableToggle')}</span>
                      </label>
                    )}
                    {!selectedIsRoot && (
                      <>
                        <button
                          type="button"
                          className="quiet"
                          disabled={disabled}
                          title={tr('bundleRenameFile')}
                          onClick={() => {
                            setRenameValue(selectedFile.path)
                            setRenaming(true)
                          }}
                        >
                          <Pencil size={13} />
                          {tr('bundleRenameFile')}
                        </button>
                        <button
                          type="button"
                          className="danger"
                          disabled={disabled}
                          title={tr('bundleDeleteFile')}
                          onClick={deleteSelectedFile}
                        >
                          <Trash2 size={13} />
                          {tr('bundleDeleteFile')}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>

              {selectedIsLoading ? (
                <div className="bundle-empty-pane muted">{tr('bundleLoadingFile')}</div>
              ) : selectedFile.contentUnavailableReason ? (
                <div className="bundle-binary-view">
                  <AlertTriangle size={22} className="bundle-icon-error" />
                  <p className="error-message">{selectedFile.contentUnavailableReason}</p>
                  <small className="resource-id">SHA-256: {selectedFile.sha256}</small>
                </div>
              ) : selectedFile.isBinary ? (
                <div className="bundle-binary-view">
                  {selectedFile.contentBase64 && isPreviewableImageMime(selectedFile.mimeType) ? (
                    <img
                      className="bundle-binary-img"
                      src={`data:${selectedFile.mimeType};base64,${selectedFile.contentBase64}`}
                      alt={selectedFile.path}
                    />
                  ) : null}
                  <p className="muted">
                    {selectedFile.contentBase64
                      ? tr('bundleBinaryPreviewHint', {
                          mime: selectedFile.mimeType || 'application/octet-stream',
                          size: formatBundleBytes(selectedFile.size),
                        })
                      : tr('bundleBinaryNoPreview', {
                          size: formatBundleBytes(selectedFile.size),
                        })}
                  </p>
                  <small className="resource-id">SHA-256: {selectedFile.sha256}</small>
                </div>
              ) : (
                <textarea
                  className="bundle-code-editor mono-input"
                  value={selectedFile.contentText ?? ''}
                  disabled={disabled}
                  rows={12}
                  spellCheck={selectedIsRoot}
                  placeholder={selectedIsRoot ? tr('structure') : ''}
                  onChange={(e) => updateSelectedText(e.target.value)}
                />
              )}
            </>
          )}
        </section>
      </div>

      {(summary.containsScripts ||
        summary.subSkills.length > 0 ||
        summary.requires.length > 0 ||
        summary.invalidRequires.length > 0 ||
        allIssues.length > 0) && (
        <div className="bundle-footer stack">
          {summary.containsScripts && (
            <div className="auth-notice" data-tone="warn">
              <ShieldAlert size={16} />
              <span>{tr('bundleScriptSaveHint', { count: summary.scriptCount })}</span>
            </div>
          )}

          {summary.subSkills.length > 0 && (
            <div className="bundle-meta-row">
              <span className="bundle-meta-label">
                <Layers size={13} />
                {tr('bundleSubSkillsTitle')}
              </span>
              <div className="row">
                {summary.subSkills.map((sub) => (
                  <span key={sub.path} className="badge" title={sub.description || sub.path}>
                    {sub.slug} <small className="muted">({sub.path})</small>
                  </span>
                ))}
              </div>
            </div>
          )}

          {(summary.requires.length > 0 || summary.invalidRequires.length > 0) && (
            <div className="bundle-meta-row">
              <span className="bundle-meta-label">
                <Link2 size={13} />
                {tr('bundleRequiresTitle')}
              </span>
              <div className="row">
                {summary.requires.map((dep) => (
                  <span key={dep.slug} className="badge">
                    {dep.raw}
                  </span>
                ))}
                {summary.invalidRequires.length > 0 && (
                  <span className="badge badge-warn">
                    {tr('bundleRequiresInvalid', { items: summary.invalidRequires.join(', ') })}
                  </span>
                )}
              </div>
            </div>
          )}

          {allIssues.length > 0 && (
            <div className="auth-status-card" data-tone="danger">
              <div className="row">
                <AlertTriangle size={15} />
                <strong>{tr('bundleValidationIssues', { count: allIssues.length })}</strong>
              </div>
              <ul className="bundle-issue-list">
                {allIssues.map((issue) => (
                  <li key={issue.key}>
                    {issue.path ? <code>{issue.path}</code> : null}
                    {issue.path ? ' — ' : ''}
                    {issue.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
