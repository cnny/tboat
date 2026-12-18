import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  File,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  GitCompareArrows,
  Image as ImageIcon,
  Layers,
  Link2,
  Loader2,
  ShieldCheck,
  Terminal,
  X
} from 'lucide-react'
import {
  isEmbeddedSubSkillPath,
  isScriptBundleFile,
  normalizeBundleFilePath,
  type SkillBundleFile,
  type SkillBundleFileDiff,
  type SkillDependencySpec,
  type SkillSubSkillInfo
} from '@tboat/protocol'
import type {
  TboatRequestResult,
  TboatSkillBundleDiffResponse,
  TboatSkillVersionFileContentResponse,
  TboatSkillVersionFilesResponse
} from '../../shared/types'
import { computeLineDiff } from '../lib/utils'
import { useI18n } from '../i18n'
import { RichMarkdown } from './RichMarkdown'

export function formatBundleBytes(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function formatOctalMode(mode?: number | null): string {
  if (mode === 493 || mode === 0o755) return '0755'
  if (mode === 420 || mode === 0o644) return '0644'
  if (typeof mode === 'number' && Number.isFinite(mode) && mode > 0) {
    return `0${mode.toString(8)}`
  }
  return '0644'
}

export function encodeBundlePathForApi(filePath: string): string {
  const normalized = normalizeBundleFilePath(filePath)
  if (!normalized.ok) {
    throw new Error(normalized.message)
  }
  return normalized.path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

export function resolveVersionDiffFromVersion(
  visibleVersions: ReadonlyArray<{ version: number }>,
  index: number
): number {
  return visibleVersions[index + 1]?.version ?? 0
}

function extractResultErrorCode(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  const code = (data as Record<string, unknown>).error
  return typeof code === 'string' && code.trim() ? code.trim() : undefined
}

function isLegacyBundleEndpointMissing(res: TboatRequestResult<unknown>): boolean {
  if (res.status !== 404) return false
  const code = extractResultErrorCode(res.data)
  return (
    code !== 'skill_version_not_found' &&
    code !== 'skill_not_found' &&
    code !== 'file_not_found'
  )
}

export interface BundleTreeNode {
  kind: 'dir' | 'file'
  name: string
  path: string
  file?: SkillBundleFile
  isScript?: boolean
  isSubSkill?: boolean
  isEntry?: boolean
  children?: BundleTreeNode[]
}

export function buildBundleFileTree(files: readonly SkillBundleFile[]): BundleTreeNode[] {
  const root: BundleTreeNode[] = []
  const dirMap = new Map<string, BundleTreeNode>()

  const getOrCreateDir = (dirPath: string): BundleTreeNode => {
    const existing = dirMap.get(dirPath)
    if (existing) return existing
    const segments = dirPath.split('/')
    const name = segments[segments.length - 1] || dirPath
    const node: BundleTreeNode = {
      kind: 'dir',
      name,
      path: dirPath,
      children: []
    }
    dirMap.set(dirPath, node)
    if (segments.length === 1) {
      root.push(node)
    } else {
      const parentPath = segments.slice(0, -1).join('/')
      const parent = getOrCreateDir(parentPath)
      parent.children!.push(node)
    }
    return node
  }

  for (const file of files) {
    const cleanPath = file.path.replace(/^\/+/, '')
    const segments = cleanPath.split('/').filter(Boolean)
    if (segments.length === 0) continue
    const fileName = segments[segments.length - 1]!
    const fileNode: BundleTreeNode = {
      kind: 'file',
      name: fileName,
      path: cleanPath,
      file,
      isEntry: cleanPath === 'SKILL.md',
      isSubSkill: isEmbeddedSubSkillPath(cleanPath),
      isScript: Boolean(file.isScript || isScriptBundleFile(file))
    }
    if (segments.length === 1) {
      root.push(fileNode)
    } else {
      const parentPath = segments.slice(0, -1).join('/')
      const parent = getOrCreateDir(parentPath)
      parent.children!.push(fileNode)
    }
  }

  const sortNodes = (nodes: BundleTreeNode[]): BundleTreeNode[] => {
    nodes.sort((a, b) => {
      if (a.isEntry && !b.isEntry) return -1
      if (!a.isEntry && b.isEntry) return 1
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

function isMarkdownPath(filePath: string): boolean {
  const lower = filePath.toLowerCase()
  return lower.endsWith('.md') || lower.endsWith('.mdx')
}

const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/x-icon'
])

export interface SkillBundleBadgesProps {
  fileCount?: number
  totalSize?: number
  containsScripts?: boolean
  scriptCount?: number
  effectiveDocsOnly?: boolean
  subSkills?: SkillSubSkillInfo[]
  requires?: SkillDependencySpec[]
  bundleHash?: string | null
}

export function SkillBundleBadges({
  fileCount,
  totalSize,
  containsScripts,
  scriptCount,
  effectiveDocsOnly,
  subSkills,
  requires,
  bundleHash
}: SkillBundleBadgesProps): React.JSX.Element | null {
  const { t } = useI18n()
  const count = typeof fileCount === 'number' && fileCount > 0 ? fileCount : 1
  const scripts = typeof scriptCount === 'number' && scriptCount > 0 ? scriptCount : containsScripts ? 1 : 0
  const subCount = subSkills?.length ?? 0
  const reqCount = requires?.length ?? 0
  const hasBundleIndicators =
    count > 1 || scripts > 0 || Boolean(effectiveDocsOnly) || subCount > 0 || reqCount > 0

  if (!hasBundleIndicators) return null

  const fileTooltipParts: string[] = []
  if (typeof totalSize === 'number' && totalSize > 0) {
    fileTooltipParts.push(t('skills.bundle.totalSize', { size: formatBundleBytes(totalSize) }))
  }
  if (bundleHash) {
    fileTooltipParts.push(`#${bundleHash.slice(0, 12)}`)
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {count > 1 && (
        <span
          title={fileTooltipParts.join(' · ') || undefined}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-micro font-medium text-[var(--ink-secondary)] tabular-nums"
        >
          <FolderTree strokeWidth={1.5} className="size-3 shrink-0 text-[var(--accent-ink)]" />
          {t('skills.bundle.filesCount', { count })}
        </span>
      )}
      {scripts > 0 && (
        <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-micro font-medium text-amber-700 dark:text-amber-300 tabular-nums">
          <Terminal strokeWidth={1.5} className="size-3 shrink-0" />
          {t('skills.bundle.scriptsBadge', { count: scripts })}
        </span>
      )}
      {effectiveDocsOnly && (
        <span
          title={t('skills.bundle.docsOnlyNotice')}
          className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-micro font-medium text-sky-700 dark:text-sky-300"
        >
          <ShieldCheck strokeWidth={1.5} className="size-3 shrink-0" />
          {t('skills.bundle.docsOnlyBadge')}
        </span>
      )}
      {subCount > 0 && (
        <span
          title={subSkills!.map((s) => `${s.name} (${s.path})`).join('\n')}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-micro font-medium text-[var(--ink-secondary)] tabular-nums"
        >
          <Layers strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
          {t('skills.bundle.subSkillsCount', { count: subCount })}
        </span>
      )}
      {reqCount > 0 && (
        <span
          title={requires!.map((r) => r.raw).join(', ')}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-micro font-medium text-[var(--ink-secondary)] tabular-nums"
        >
          <Link2 strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
          {t('skills.bundle.requiresCount', { count: reqCount })}
        </span>
      )}
    </span>
  )
}

export interface SkillBundleMetaListProps {
  subSkills?: SkillSubSkillInfo[]
  requires?: SkillDependencySpec[]
  onSelectSubSkill?: (subSkillPath: string) => void
  maxInline?: number
}

export function SkillBundleMetaList({
  subSkills,
  requires,
  onSelectSubSkill,
  maxInline = 4
}: SkillBundleMetaListProps): React.JSX.Element | null {
  const { t } = useI18n()
  const hasSubs = Boolean(subSkills && subSkills.length > 0)
  const hasReqs = Boolean(requires && requires.length > 0)
  if (!hasSubs && !hasReqs) return null

  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-[var(--ink-muted)]">
      {hasSubs && (
        <span className="inline-flex flex-wrap items-center gap-1">
          <Layers strokeWidth={1.5} className="size-3 shrink-0" />
          <span>{t('skills.bundle.subSkillsHeading')}:</span>
          {subSkills!.slice(0, maxInline).map((sub) =>
            onSelectSubSkill ? (
              <button
                key={sub.path}
                type="button"
                onClick={() => onSelectSubSkill(sub.path)}
                title={sub.description || sub.path}
                className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[var(--accent-ink)] hover:underline"
              >
                {sub.slug}
              </button>
            ) : (
              <code
                key={sub.path}
                title={sub.description || sub.path}
                className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[var(--ink-secondary)]"
              >
                {sub.slug}
              </code>
            )
          )}
          {subSkills!.length > maxInline && <span>+{subSkills!.length - maxInline}</span>}
        </span>
      )}
      {hasReqs && (
        <span className="inline-flex flex-wrap items-center gap-1">
          <Link2 strokeWidth={1.5} className="size-3 shrink-0" />
          <span>{t('skills.bundle.requiresHeading')}:</span>
          {requires!.slice(0, maxInline).map((dep) => (
            <code
              key={dep.raw}
              className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[var(--ink-secondary)]"
            >
              {dep.raw}
            </code>
          ))}
          {requires!.length > maxInline && <span>+{requires!.length - maxInline}</span>}
        </span>
      )}
    </div>
  )
}

export interface SkillBundleFileExplorerProps {
  skillId: string
  version: number
  teamId: string
  fallbackContent?: string | null
  initialFiles?: SkillBundleFile[] | null
  subSkills?: SkillSubSkillInfo[]
  requires?: SkillDependencySpec[]
  containsScripts?: boolean
  scriptCount?: number
  effectiveDocsOnly?: boolean
  totalSize?: number
  bundleHash?: string | null
  selectedPath?: string
  onSelectPath?: (filePath: string) => void
  compact?: boolean
}

export function SkillBundleFileExplorer({
  skillId,
  version,
  teamId,
  fallbackContent,
  initialFiles,
  subSkills: initialSubSkills,
  requires: initialRequires,
  containsScripts: initialContainsScripts,
  scriptCount: initialScriptCount,
  effectiveDocsOnly,
  totalSize: initialTotalSize,
  bundleHash: initialBundleHash,
  selectedPath: controlledPath,
  onSelectPath,
  compact = false
}: SkillBundleFileExplorerProps): React.JSX.Element {
  const { t } = useI18n()
  const [manifest, setManifest] = useState<TboatSkillVersionFilesResponse | null>(null)
  const [loadingManifest, setLoadingManifest] = useState(false)
  const [internalSelectedPath, setInternalSelectedPath] = useState<string>('SKILL.md')
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({})
  const [markdownMode, setMarkdownMode] = useState<'rendered' | 'raw'>('rendered')
  const [fileContent, setFileContent] = useState<TboatSkillVersionFileContentResponse | null>(null)
  const [loadingFile, setLoadingFile] = useState(false)
  const [fileError, setFileError] = useState<string | null>(null)
  const [copiedPath, setCopiedPath] = useState<string | null>(null)

  const contentCacheRef = useRef<Map<string, TboatSkillVersionFileContentResponse>>(new Map())

  const selectedPath = controlledPath ?? internalSelectedPath
  const selectFilePath = useCallback(
    (nextPath: string) => {
      setInternalSelectedPath(nextPath)
      onSelectPath?.(nextPath)
    },
    [onSelectPath]
  )

  useEffect(() => {
    let active = true
    setLoadingManifest(true)
    setManifest(null)
    setInternalSelectedPath('SKILL.md')
    setFileContent(null)
    setFileError(null)

    const api = window.tboat?.enterprise
    if (!api?.getSkillVersionFiles) {
      setLoadingManifest(false)
      return () => {
        active = false
      }
    }
    void api
      .getSkillVersionFiles(skillId, version, teamId ? { teamId } : undefined)
      .then((res) => {
        if (!active) return
        if (!res.ok || !res.data) {
          // Graceful fallback for older servers without bundle file endpoints
          setManifest(null)
          return
        }
        setManifest(res.data)
        if (res.data.files.length > 0 && !res.data.files.some((f) => f.path === 'SKILL.md')) {
          selectFilePath(res.data.files[0]!.path)
        }
      })
      .catch(() => {
        if (!active) return
        setManifest(null)
      })
      .finally(() => {
        if (active) setLoadingManifest(false)
      })

    return () => {
      active = false
    }
  }, [skillId, version, teamId, selectFilePath])

  const files: SkillBundleFile[] = useMemo(() => {
    if (manifest?.files?.length) return manifest.files
    if (initialFiles && initialFiles.length > 0) return initialFiles
    const fallbackBytes = fallbackContent ? new TextEncoder().encode(fallbackContent).byteLength : 0
    return [
      {
        path: 'SKILL.md',
        sha256: '0'.repeat(64),
        size: fallbackBytes,
        mode: 420,
        isExecutable: false,
        mimeType: 'text/markdown'
      }
    ]
  }, [manifest, initialFiles, fallbackContent])

  const treeNodes = useMemo(() => buildBundleFileTree(files), [files])
  const effectiveSubSkills = manifest?.subSkills ?? initialSubSkills ?? []
  const effectiveRequires = manifest?.requires ?? initialRequires ?? []
  const effectiveContainsScripts = manifest?.containsScripts ?? initialContainsScripts ?? false
  const effectiveScriptCount = manifest?.scriptCount ?? initialScriptCount ?? (effectiveContainsScripts ? 1 : 0)
  const effectiveTotalSize = manifest?.totalSize ?? initialTotalSize
  const effectiveBundleHash = manifest?.bundleHash ?? initialBundleHash
  const activeFileMeta = useMemo(
    () => files.find((f) => f.path === selectedPath) ?? files[0] ?? null,
    [files, selectedPath]
  )
  const activePath = activeFileMeta?.path ?? 'SKILL.md'

  useEffect(() => {
    let active = true
    const cacheKey = `${skillId}:${version}:${activePath}`
    const cached = contentCacheRef.current.get(cacheKey)
    if (cached) {
      setFileContent(cached)
      setFileError(null)
      setLoadingFile(false)
      return
    }

    // Fast path for legacy single-file server when manifest endpoint was unavailable
    if (!manifest && activePath === 'SKILL.md' && typeof fallbackContent === 'string') {
      const synthetic: TboatSkillVersionFileContentResponse = {
        path: 'SKILL.md',
        sha256: activeFileMeta?.sha256 ?? '0'.repeat(64),
        size: activeFileMeta?.size ?? new TextEncoder().encode(fallbackContent).byteLength,
        mode: 420,
        isExecutable: false,
        isScript: false,
        mimeType: 'text/markdown',
        isBinary: false,
        contentText: fallbackContent
      }
      setFileContent(synthetic)
      setFileError(null)
      setLoadingFile(false)
      return
    }

    setLoadingFile(true)
    setFileError(null)
    const api = window.tboat?.enterprise
    if (!api?.getSkillVersionFileContent) {
      setFileContent(null)
      setFileError(t('skills.bundle.loadFileFailed'))
      setLoadingFile(false)
      return () => {
        active = false
      }
    }
    void api
      .getSkillVersionFileContent(
        skillId,
        version,
        activePath,
        teamId ? { teamId } : undefined
      )
      .then((res) => {
        if (!active) return
        if (!res.ok || !res.data) {
          if (
            isLegacyBundleEndpointMissing(res) &&
            activePath === 'SKILL.md' &&
            typeof fallbackContent === 'string'
          ) {
            setFileContent({
              path: 'SKILL.md',
              sha256: activeFileMeta?.sha256 ?? '0'.repeat(64),
              size: activeFileMeta?.size ?? new TextEncoder().encode(fallbackContent).byteLength,
              mode: 420,
              isExecutable: false,
              isScript: false,
              mimeType: 'text/markdown',
              isBinary: false,
              contentText: fallbackContent
            })
            return
          }
          setFileContent(null)
          setFileError(res.error || t('skills.bundle.loadFileFailed'))
          return
        }
        contentCacheRef.current.set(cacheKey, res.data)
        setFileContent(res.data)
      })
      .catch((err) => {
        if (!active) return
        setFileContent(null)
        setFileError(err instanceof Error ? err.message : t('skills.bundle.loadFileFailed'))
      })
      .finally(() => {
        if (active) setLoadingFile(false)
      })

    return () => {
      active = false
    }
  }, [skillId, version, teamId, activePath, manifest, fallbackContent, activeFileMeta, t])

  const handleCopyText = async () => {
    if (!fileContent?.contentText) return
    try {
      await navigator.clipboard.writeText(fileContent.contentText)
      setCopiedPath(activePath)
      setTimeout(() => {
        setCopiedPath((prev) => (prev === activePath ? null : prev))
      }, 1500)
    } catch {
      // Clipboard may be unavailable in headless tests
    }
  }

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }))
  }

  const renderTreeNodes = (nodes: BundleTreeNode[], depth = 0): React.ReactNode =>
    nodes.map((node) => {
      if (node.kind === 'dir') {
        const collapsed = Boolean(collapsedDirs[node.path])
        return (
          <div key={`dir:${node.path}`}>
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              style={{ paddingInlineStart: `${8 + depth * 12}px` }}
              className="flex w-full items-center gap-1.5 rounded-md py-1 pe-2 text-start text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              {collapsed ? (
                <ChevronRight strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
              ) : (
                <ChevronDown strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
              )}
              {collapsed ? (
                <Folder strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
              ) : (
                <FolderOpen strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
              )}
              <span className="truncate font-mono">{node.name}</span>
            </button>
            {!collapsed && node.children && renderTreeNodes(node.children, depth + 1)}
          </div>
        )
      }

      const isSelected = node.path === activePath
      const isImg = Boolean(node.file?.mimeType && SAFE_RASTER_IMAGE_MIMES.has(node.file.mimeType))
      return (
        <button
          key={`file:${node.path}`}
          type="button"
          onClick={() => selectFilePath(node.path)}
          style={{ paddingInlineStart: `${20 + depth * 12}px` }}
          className={`flex w-full items-center justify-between gap-2 rounded-md py-1 pe-2 text-start text-caption transition-colors ${
            isSelected
              ? 'bg-[var(--accent-soft)] text-[var(--ink-primary)] font-medium'
              : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
          }`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {node.isScript ? (
              <Terminal strokeWidth={1.5} className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            ) : node.isSubSkill ? (
              <Layers strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
            ) : isImg ? (
              <ImageIcon strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
            ) : isMarkdownPath(node.path) ? (
              <FileText strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
            ) : (
              <FileCode2 strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
            )}
            <span className="truncate font-mono">{node.name}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-micro tabular-nums text-[var(--ink-muted)]">
            {node.file?.isExecutable && (
              <span className="rounded bg-amber-500/15 px-1 font-mono text-[10px] text-amber-700 dark:text-amber-300">
                +x
              </span>
            )}
            <span>{formatBundleBytes(node.file?.size)}</span>
          </span>
        </button>
      )
    })

  const showTreeSidebar = files.length > 1
  const activeIsMarkdown = isMarkdownPath(activePath)
  const activeIsScript = Boolean(
    fileContent?.isScript || activeFileMeta?.isScript || (activeFileMeta && isScriptBundleFile(activeFileMeta))
  )
  const activeIsSubSkill = isEmbeddedSubSkillPath(activePath)

  return (
    <div className="space-y-2.5">
      {effectiveDocsOnly && (
        <div className="flex items-start gap-2 rounded-lg border border-sky-500/25 bg-sky-500/8 px-3 py-2 text-caption text-sky-800 dark:text-sky-300">
          <ShieldCheck strokeWidth={1.5} className="mt-0.5 size-4 shrink-0" />
          <span>{t('skills.bundle.docsOnlyNotice')}</span>
        </div>
      )}
      {effectiveContainsScripts && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-caption text-amber-800 dark:text-amber-300">
          <AlertTriangle strokeWidth={1.5} className="mt-0.5 size-4 shrink-0" />
          <span>{t('skills.bundle.scriptWarningBanner', { count: effectiveScriptCount })}</span>
        </div>
      )}

      <SkillBundleMetaList
        subSkills={effectiveSubSkills}
        requires={effectiveRequires}
        onSelectSubSkill={showTreeSidebar ? selectFilePath : undefined}
        maxInline={8}
      />

      <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
        {/* Bundle bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2">
          <div className="flex min-w-0 items-center gap-2 text-caption">
            <FolderTree strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
            <span className="font-medium text-[var(--ink-primary)]">
              {t('skills.bundle.filesHeading', { count: files.length })}
            </span>
            {typeof effectiveTotalSize === 'number' && effectiveTotalSize > 0 && (
              <span className="text-micro tabular-nums text-[var(--ink-muted)]">
                · {t('skills.bundle.totalSize', { size: formatBundleBytes(effectiveTotalSize) })}
              </span>
            )}
            {effectiveBundleHash && (
              <code className="hidden text-micro text-[var(--ink-muted)] sm:inline">
                #{effectiveBundleHash.slice(0, 10)}
              </code>
            )}
          </div>
          {loadingManifest && (
            <span className="inline-flex items-center gap-1 text-micro text-[var(--ink-muted)]">
              <Loader2 className="size-3 animate-spin" />
              {t('skills.bundle.loadingFiles')}
            </span>
          )}
        </div>

        <div className={showTreeSidebar ? 'grid grid-cols-1 md:grid-cols-[200px_minmax(0,1fr)]' : ''}>
          {showTreeSidebar && (
            <div
              className={`border-b border-[var(--border-hairline)] bg-[var(--bg-recessed)]/40 p-2 md:border-b-0 md:border-e ${
                compact ? 'max-h-[300px]' : 'max-h-[420px]'
              } overflow-y-auto`}
            >
              {renderTreeNodes(treeNodes)}
            </div>
          )}

          {/* Selected file preview */}
          <div className="flex min-w-0 flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-1.5 text-micro">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <code className="truncate font-mono text-caption text-[var(--ink-primary)]">{activePath}</code>
                {activePath === 'SKILL.md' && (
                  <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[var(--ink-secondary)]">
                    {t('skills.bundle.entryTag')}
                  </span>
                )}
                {activeIsSubSkill && (
                  <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[var(--accent-ink)]">
                    {t('skills.bundle.subSkillTag')}
                  </span>
                )}
                {activeIsScript && (
                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                    {t('skills.bundle.scriptTag')}
                  </span>
                )}
                {(fileContent?.isExecutable || activeFileMeta?.isExecutable) && (
                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-700 dark:text-amber-300">
                    {t('skills.bundle.executableTag')} · {formatOctalMode(fileContent?.mode ?? activeFileMeta?.mode)}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {activeIsMarkdown && !fileContent?.isBinary && (
                  <div className="flex items-center rounded-md bg-[var(--bg-subtle)] p-0.5">
                    <button
                      type="button"
                      onClick={() => setMarkdownMode('rendered')}
                      className={`rounded px-2 py-0.5 text-micro transition-colors ${
                        markdownMode === 'rendered'
                          ? 'bg-[var(--bg-elevated)] font-medium text-[var(--ink-primary)]'
                          : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                      }`}
                    >
                      {t('skills.bundle.renderedView')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setMarkdownMode('raw')}
                      className={`rounded px-2 py-0.5 text-micro transition-colors ${
                        markdownMode === 'raw'
                          ? 'bg-[var(--bg-elevated)] font-medium text-[var(--ink-primary)]'
                          : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                      }`}
                    >
                      {t('skills.bundle.rawView')}
                    </button>
                  </div>
                )}
                {fileContent?.contentText !== undefined && (
                  <button
                    type="button"
                    onClick={() => void handleCopyText()}
                    title={t('common.copy')}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    {copiedPath === activePath ? (
                      <Check strokeWidth={1.5} className="size-3 text-emerald-500" />
                    ) : (
                      <Copy strokeWidth={1.5} className="size-3" />
                    )}
                    <span>{copiedPath === activePath ? t('common.copied') : t('common.copy')}</span>
                  </button>
                )}
              </div>
            </div>

            <div className={`${compact ? 'max-h-[300px]' : 'max-h-[420px]'} overflow-auto p-3`}>
              {loadingFile ? (
                <div className="flex items-center justify-center gap-2 py-10 text-caption text-[var(--ink-muted)]">
                  <Loader2 className="size-4 animate-spin" />
                  <span>{t('skills.bundle.loadingFileContent')}</span>
                </div>
              ) : fileError ? (
                <div className="py-6 text-center text-caption text-rose-600 dark:text-rose-400">
                  {fileError}
                </div>
              ) : fileContent?.isBinary ? (
                fileContent.contentBase64 &&
                fileContent.mimeType &&
                SAFE_RASTER_IMAGE_MIMES.has(fileContent.mimeType) ? (
                  <div className="flex flex-col items-center gap-2 py-2">
                    <img
                      src={`data:${fileContent.mimeType};base64,${fileContent.contentBase64}`}
                      alt={activePath}
                      className="max-h-[260px] max-w-full rounded-lg border border-[var(--border-hairline)] object-contain"
                    />
                    <span className="text-micro text-[var(--ink-muted)]">
                      {t('skills.bundle.binaryFileNotice', {
                        size: formatBundleBytes(fileContent.size),
                        mime: fileContent.mimeType
                      })}
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center gap-2 py-10 text-caption text-[var(--ink-muted)]">
                    <File strokeWidth={1.5} className="size-5" />
                    <span>
                      {t('skills.bundle.binaryFileNotice', {
                        size: formatBundleBytes(fileContent.size),
                        mime: fileContent.mimeType || 'application/octet-stream'
                      })}
                    </span>
                  </div>
                )
              ) : activeIsMarkdown && markdownMode === 'rendered' ? (
                <RichMarkdown content={fileContent?.contentText || ''} compact />
              ) : (
                <pre className="overflow-x-auto font-mono text-caption leading-relaxed text-[var(--ink-primary)] whitespace-pre">
                  {(fileContent?.contentText ?? '').split('\n').map((line, index) => (
                    <div key={index} className="flex gap-3 hover:bg-[var(--bg-hover)]/40">
                      <span className="w-8 shrink-0 select-none text-end text-micro tabular-nums text-[var(--ink-muted)]">
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{line || ' '}</span>
                    </div>
                  ))}
                </pre>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export interface SkillBundleDiffViewerProps {
  skillId: string
  teamId: string
  fromVersion: number
  toVersion: number
  fallbackOldContent?: string | null
  fallbackNewContent?: string | null
  onClose?: () => void
  compact?: boolean
}

export function SkillBundleDiffViewer({
  skillId,
  teamId,
  fromVersion,
  toVersion,
  fallbackOldContent,
  fallbackNewContent,
  onClose,
  compact = false
}: SkillBundleDiffViewerProps): React.JSX.Element {
  const { t } = useI18n()
  const [diffData, setDiffData] = useState<TboatSkillBundleDiffResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [fallbackOnly, setFallbackOnly] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showAllFiles, setShowAllFiles] = useState(false)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)
    setFallbackOnly(false)
    setDiffData(null)

    const api = window.tboat?.enterprise
    if (!api?.getSkillDiff) {
      setError(t('skills.bundle.diffFailed'))
      setLoading(false)
      return () => {
        active = false
      }
    }
    void api
      .getSkillDiff(skillId, {
        from: Math.max(0, Math.floor(fromVersion)),
        to: Math.max(1, Math.floor(toVersion)),
        ...(teamId ? { teamId } : {})
      })
      .then((res) => {
        if (!active) return
        if (!res.ok || !res.data) {
          if (
            isLegacyBundleEndpointMissing(res) &&
            typeof fallbackOldContent === 'string' &&
            typeof fallbackNewContent === 'string'
          ) {
            setFallbackOnly(true)
          } else {
            setError(res.error || t('skills.bundle.diffFailed'))
          }
          return
        }
        setDiffData(res.data)
        const firstScriptChange = res.data.files.find(
          (f) => f.isScript && (f.status !== 'unchanged' || f.modeChanged)
        )
        const firstChange = res.data.files.find((f) => f.status !== 'unchanged' || f.modeChanged)
        setSelectedPath(firstScriptChange?.path ?? firstChange?.path ?? res.data.files[0]?.path ?? null)
      })
      .catch((err) => {
        if (!active) return
        setError(err instanceof Error ? err.message : t('skills.bundle.diffFailed'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [skillId, teamId, fromVersion, toVersion, fallbackOldContent, fallbackNewContent, t])

  const visibleFiles = useMemo(() => {
    if (!diffData) return []
    if (showAllFiles) return diffData.files
    return diffData.files.filter((f) => f.status !== 'unchanged' || f.modeChanged)
  }, [diffData, showAllFiles])

  const activeDiffFile: SkillBundleFileDiff | null = useMemo(() => {
    if (!diffData) return null
    const pool = visibleFiles.length > 0 ? visibleFiles : diffData.files
    return pool.find((f) => f.path === selectedPath) ?? pool[0] ?? null
  }, [diffData, visibleFiles, selectedPath])

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] py-8 text-caption text-[var(--ink-muted)]">
        <Loader2 className="size-4 animate-spin" />
        <span>{t('skills.bundle.diffLoading')}</span>
      </div>
    )
  }

  if (fallbackOnly && typeof fallbackOldContent === 'string' && typeof fallbackNewContent === 'string') {
    const rows = computeLineDiff(fallbackOldContent, fallbackNewContent)
    return (
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-3 font-mono text-caption leading-relaxed">
        {rows.map((row, idx) => (
          <div
            key={idx}
            className={`px-2 whitespace-pre-wrap ${
              row.type === 'added'
                ? 'bg-emerald-500/12 text-emerald-800 dark:text-emerald-300'
                : row.type === 'removed'
                  ? 'bg-rose-500/12 text-rose-800 dark:text-rose-300'
                  : 'text-[var(--ink-secondary)]'
            }`}
          >
            {row.type === 'added' ? '+ ' : row.type === 'removed' ? '- ' : '  '}
            {row.text}
          </div>
        ))}
      </div>
    )
  }

  if (error || !diffData) {
    return (
      <div className="rounded-xl border border-rose-500/25 bg-rose-500/8 px-3 py-4 text-center text-caption text-rose-700 dark:text-rose-300">
        {error || t('skills.bundle.diffFailed')}
      </div>
    )
  }

  const statusMeta = (status: SkillBundleFileDiff['status']) => {
    switch (status) {
      case 'added':
        return {
          label: t('skills.bundle.diffStatusAdded'),
          cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
        }
      case 'removed':
        return {
          label: t('skills.bundle.diffStatusRemoved'),
          cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
        }
      case 'modified':
        return {
          label: t('skills.bundle.diffStatusModified'),
          cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
        }
      default:
        return {
          label: t('skills.bundle.diffStatusUnchanged'),
          cls: 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]'
        }
    }
  }

  const hasAnyChange =
    diffData.addedCount > 0 ||
    diffData.removedCount > 0 ||
    diffData.modifiedCount > 0 ||
    diffData.modeChangedCount > 0

  return (
    <div className="space-y-2.5">
      {diffData.scriptsChanged && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/12 px-3 py-2 text-caption font-medium text-amber-800 dark:text-amber-200">
          <AlertTriangle strokeWidth={1.6} className="mt-0.5 size-4 shrink-0" />
          <span>{t('skills.bundle.scriptsChangedWarning')}</span>
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
        {/* Diff header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2">
          <div className="flex flex-wrap items-center gap-2 text-caption">
            <GitCompareArrows strokeWidth={1.5} className="size-3.5 text-[var(--accent-ink)]" />
            <span className="font-medium text-[var(--ink-primary)]">
              {diffData.fromVersion > 0
                ? t('skills.bundle.diffHeading', { from: diffData.fromVersion, to: diffData.toVersion })
                : t('skills.bundle.diffInitialVersion', { to: diffData.toVersion })}
            </span>
            <span className="text-micro tabular-nums text-[var(--ink-muted)]">
              {t('skills.bundle.diffSummary', {
                added: diffData.addedCount,
                modified: diffData.modifiedCount,
                removed: diffData.removedCount
              })}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {diffData.unchangedCount > 0 && (
              <button
                type="button"
                onClick={() => setShowAllFiles((prev) => !prev)}
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2 py-0.5 text-micro text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              >
                {showAllFiles
                  ? t('skills.bundle.diffChangedOnly')
                  : t('skills.bundle.diffShowAll', { count: diffData.files.length })}
              </button>
            )}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                title={t('skills.bundle.closeDiff')}
                className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                <X strokeWidth={1.5} className="size-3.5" />
              </button>
            )}
          </div>
        </div>

        {!hasAnyChange && !showAllFiles ? (
          <div className="px-4 py-8 text-center text-caption text-[var(--ink-muted)]">
            {t('skills.bundle.diffNoChanges')}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-[215px_minmax(0,1fr)]">
            {/* File change list */}
            <div
              className={`border-b border-[var(--border-hairline)] bg-[var(--bg-recessed)]/40 p-2 md:border-b-0 md:border-e ${
                compact ? 'max-h-[300px]' : 'max-h-[420px]'
              } overflow-y-auto space-y-1`}
            >
              {visibleFiles.map((file) => {
                const selected = activeDiffFile?.path === file.path
                const badge = statusMeta(file.status)
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedPath(file.path)}
                    className={`flex w-full flex-col gap-1 rounded-lg px-2 py-1.5 text-start transition-colors ${
                      selected
                        ? 'bg-[var(--accent-soft)] text-[var(--ink-primary)]'
                        : file.isScript && (file.status !== 'unchanged' || file.modeChanged)
                          ? 'border border-amber-500/25 bg-amber-500/5 text-[var(--ink-primary)] hover:bg-amber-500/10'
                          : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      {file.isScript ? (
                        <Terminal strokeWidth={1.5} className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      ) : file.isSubSkill ? (
                        <Layers strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
                      ) : (
                        <FileText strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
                      )}
                      <span className="truncate font-mono text-caption">{file.path}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1 ps-5 text-[10px]">
                      <span className={`rounded px-1.5 py-0.5 font-medium ${badge.cls}`}>{badge.label}</span>
                      {file.isScript && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-300">
                          {t('skills.bundle.scriptTag')}
                        </span>
                      )}
                      {file.isSubSkill && (
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[var(--accent-ink)]">
                          {t('skills.bundle.subSkillTag')}
                        </span>
                      )}
                      {file.modeChanged && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-700 dark:text-amber-300">
                          {t('skills.bundle.diffModeChanged', {
                            from: formatOctalMode(file.oldMode),
                            to: formatOctalMode(file.newMode)
                          })}
                        </span>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>

            {/* Selected file diff body */}
            <div className="flex min-w-0 flex-col">
              {activeDiffFile && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-1.5 text-micro">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <code className="truncate font-mono text-caption text-[var(--ink-primary)]">
                        {activeDiffFile.path}
                      </code>
                      <span className={`rounded px-1.5 py-0.5 font-medium ${statusMeta(activeDiffFile.status).cls}`}>
                        {statusMeta(activeDiffFile.status).label}
                      </span>
                      {activeDiffFile.isScript && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-300">
                          {t('skills.bundle.scriptTag')}
                        </span>
                      )}
                      {activeDiffFile.modeChanged && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-700 dark:text-amber-300">
                          {t('skills.bundle.diffModeChanged', {
                            from: formatOctalMode(activeDiffFile.oldMode),
                            to: formatOctalMode(activeDiffFile.newMode)
                          })}
                        </span>
                      )}
                    </div>
                    <span className="tabular-nums text-[var(--ink-muted)]">
                      {activeDiffFile.oldSize != null ? formatBundleBytes(activeDiffFile.oldSize) : '—'} →{' '}
                      {activeDiffFile.newSize != null ? formatBundleBytes(activeDiffFile.newSize) : '—'}
                    </span>
                  </div>

                  {activeDiffFile.truncated && (
                    <div className="border-b border-amber-500/20 bg-amber-500/8 px-3 py-1.5 text-micro text-amber-700 dark:text-amber-300">
                      {t('skills.bundle.diffTruncated')}
                    </div>
                  )}

                  <div className={`${compact ? 'max-h-[300px]' : 'max-h-[420px]'} overflow-auto p-3`}>
                    {activeDiffFile.isBinary ? (
                      <div className="space-y-1.5 py-6 text-center text-caption text-[var(--ink-secondary)]">
                        <div>
                          {t('skills.bundle.diffBinaryChanged', {
                            oldSize: formatBundleBytes(activeDiffFile.oldSize),
                            newSize: formatBundleBytes(activeDiffFile.newSize)
                          })}
                        </div>
                        <div className="font-mono text-micro text-[var(--ink-muted)]">
                          {activeDiffFile.oldSha256 ? `#${activeDiffFile.oldSha256.slice(0, 12)}` : '—'} →{' '}
                          {activeDiffFile.newSha256 ? `#${activeDiffFile.newSha256.slice(0, 12)}` : '—'}
                        </div>
                      </div>
                    ) : activeDiffFile.unifiedDiff ? (
                      <div className="font-mono text-caption leading-relaxed">
                        {activeDiffFile.unifiedDiff.split('\n').map((line, idx) => {
                          const isHeader = line.startsWith('@@')
                          const isMeta = line.startsWith('--- ') || line.startsWith('+++ ')
                          const isAdd = !isMeta && line.startsWith('+')
                          const isDel = !isMeta && line.startsWith('-')
                          return (
                            <div
                              key={idx}
                              className={`px-2 whitespace-pre-wrap break-all ${
                                isHeader
                                  ? 'bg-[var(--accent-soft)]/50 text-[var(--accent-ink)] font-medium'
                                  : isMeta
                                    ? 'text-[var(--ink-muted)]'
                                    : isAdd
                                      ? 'bg-emerald-500/12 text-emerald-800 dark:text-emerald-300'
                                      : isDel
                                        ? 'bg-rose-500/12 text-rose-800 dark:text-rose-300'
                                        : 'text-[var(--ink-secondary)]'
                              }`}
                            >
                              {line || ' '}
                            </div>
                          )
                        })}
                      </div>
                    ) : (
                      <div className="py-6 text-center text-caption text-[var(--ink-muted)]">
                        {t('skills.bundle.diffNoChanges')}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
