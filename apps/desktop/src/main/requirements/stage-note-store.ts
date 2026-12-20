import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Requirement } from '@tboat/protocol'
import {
  getDefaultSectionTitle,
  insertOrUpdateSection,
  isStandardSectionKey,
  normalizeSectionKey,
  parseStageNoteMarkdown,
  renderStageNoteMarkdown,
  STAGE_NOTE_AGENT_MAX_TOTAL_CHARS,
  STAGE_NOTE_USER_MAX_TOTAL_CHARS
} from '../../shared/stage-note-utils.js'
import type {
  SaveStageNoteInput,
  StageNoteSection,
  StageNoteSnapshot,
  StageNoteUpdatedEvent,
  UpsertStageNoteInput
} from '../../shared/types.js'
import type { SpaceManager } from '../spaces/manager.js'

export const STAGE_NOTE_MAX_SECTION_CHARS = 5_000
export const STAGE_NOTE_MAX_TOTAL_CHARS = STAGE_NOTE_USER_MAX_TOTAL_CHARS
export const STAGE_NOTE_MAX_HISTORY = 5
export { STAGE_NOTE_AGENT_MAX_TOTAL_CHARS, STAGE_NOTE_USER_MAX_TOTAL_CHARS }

export type StageNoteOwner = 'agent' | 'user'

export interface StageNoteHistoryEntry {
  revision: number
  updatedAt: string
  updatedBy: StageNoteOwner
  markdown: string
  sectionOwners?: Record<string, StageNoteOwner>
}

export interface StageNoteSnapshotWithMeta extends StageNoteSnapshot {
  sectionOwners?: Record<string, StageNoteOwner>
  aiAutoUpdateLocked?: boolean
  historyCount?: number
}

export interface UpsertStageNoteSectionsInput {
  requirementId: string
  stageId: string
  sections: Record<string, string>
  sectionTitles?: Record<string, string | null | undefined>
  expectedRevision?: number
  updatedBy?: StageNoteOwner
  forceOverwriteUser?: boolean
  requirementCode?: string | null
  stageName?: string | null
}

export interface ReplaceStageNoteBriefInput {
  requirementId: string
  stageId: string
  markdown: string
  expectedRevision?: number
  updatedBy?: StageNoteOwner
  forceOverwriteUser?: boolean
  preserveUserSections?: boolean
  requirementCode?: string | null
  stageName?: string | null
}

export type StageNoteBlockReason = 'locked' | 'revision_conflict' | 'user_edited'

export interface UpsertStageNoteSectionsResult {
  ok: boolean
  blocked?: StageNoteBlockReason
  note: StageNoteSnapshotWithMeta | null
  updatedSections: string[]
  deletedSections: string[]
  skippedUserSections: string[]
  preservedUserSections?: string[]
  truncated?: boolean
  maxChars?: number
  droppedSections?: string[]
}

export class StageNoteStoreError extends Error {
  readonly code: StageNoteBlockReason

  constructor(code: StageNoteBlockReason, message: string) {
    super(message)
    this.name = 'StageNoteStoreError'
    this.code = code
  }
}

interface PersistedStageNoteMeta {
  version: 1
  requirementId: string
  stageId: string
  requirementCode?: string | null
  stageName?: string | null
  revision: number
  updatedAt: string
  updatedBy: StageNoteOwner
  markdownHash: string
  sections: StageNoteSection[]
  sectionOwners?: Record<string, StageNoteOwner>
  aiAutoUpdateLocked?: boolean
  history?: StageNoteHistoryEntry[]
}

interface LoadedNoteState {
  snapshot: StageNoteSnapshotWithMeta
  sectionOwners: Record<string, StageNoteOwner>
  aiAutoUpdateLocked: boolean
  history: StageNoteHistoryEntry[]
}

export interface StageNoteStoreOptions {
  spaceManager: SpaceManager
  onUpdated?: (event: StageNoteUpdatedEvent) => void
}

function safeId(raw: string, label: string): string {
  const normalized = typeof raw === 'string' ? raw.trim() : ''
  if (!normalized) {
    throw new Error(`Invalid stage note ${label}: must be a non-empty string`)
  }
  const slug =
    normalized
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'id'
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 12)
  return `${slug}_${hash}`
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function trimToMaxChars(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n/g, '\n').trim()
  if (maxChars <= 0) return ''
  if (clean.length <= maxChars) return clean

  const suffix = '\n…'
  if (maxChars <= suffix.length + 4) {
    return clean.slice(0, maxChars).trimEnd()
  }

  const budget = maxChars - suffix.length
  let cut = clean.slice(0, budget)
  const lastNewline = cut.lastIndexOf('\n')
  if (lastNewline >= Math.floor(budget * 0.7)) {
    cut = cut.slice(0, lastNewline)
  }
  return `${cut.trimEnd()}${suffix}`
}

function normalizeOwnersMap(
  sections: readonly StageNoteSection[],
  rawOwners: Record<string, StageNoteOwner> | undefined,
  fallbackOwner: StageNoteOwner
): Record<string, StageNoteOwner> {
  const map: Record<string, StageNoteOwner> = {}
  for (const sec of sections) {
    const candidate = rawOwners?.[sec.key]
    map[sec.key] = candidate === 'user' || candidate === 'agent' ? candidate : fallbackOwner
  }
  return map
}

function normalizeHistory(raw: unknown): StageNoteHistoryEntry[] {
  if (!Array.isArray(raw)) return []
  const valid: StageNoteHistoryEntry[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Partial<StageNoteHistoryEntry>
    if (
      typeof item.revision !== 'number' ||
      typeof item.updatedAt !== 'string' ||
      (item.updatedBy !== 'agent' && item.updatedBy !== 'user') ||
      typeof item.markdown !== 'string'
    ) {
      continue
    }
    const owners: Record<string, StageNoteOwner> | undefined =
      item.sectionOwners && typeof item.sectionOwners === 'object'
        ? Object.fromEntries(
            Object.entries(item.sectionOwners).filter(
              ([, v]) => v === 'agent' || v === 'user'
            ) as Array<[string, StageNoteOwner]>
          )
        : undefined
    valid.push({
      revision: item.revision,
      updatedAt: item.updatedAt,
      updatedBy: item.updatedBy,
      markdown: item.markdown,
      ...(owners ? { sectionOwners: owners } : {})
    })
  }
  return valid.slice(-STAGE_NOTE_MAX_HISTORY)
}

function pushHistory(
  prevHistory: readonly StageNoteHistoryEntry[],
  prevSnapshot: StageNoteSnapshotWithMeta | null,
  prevOwners: Record<string, StageNoteOwner>
): StageNoteHistoryEntry[] {
  if (!prevSnapshot || !prevSnapshot.markdown.trim()) {
    return prevHistory.slice(-STAGE_NOTE_MAX_HISTORY)
  }
  const entry: StageNoteHistoryEntry = {
    revision: prevSnapshot.revision,
    updatedAt: prevSnapshot.updatedAt,
    updatedBy: prevSnapshot.updatedBy,
    markdown: prevSnapshot.markdown,
    sectionOwners: { ...prevOwners }
  }
  return [...prevHistory, entry].slice(-STAGE_NOTE_MAX_HISTORY)
}

function capSectionsToBudget(
  inputSections: StageNoteSection[],
  maxTotalChars: number,
  maxSectionCap: number
): {
  sections: StageNoteSection[]
  markdown: string
  truncated: boolean
  droppedSections: string[]
} {
  let sections = inputSections.slice()
  let markdown = renderStageNoteMarkdown(sections)
  if (markdown.length <= maxTotalChars) {
    return { sections, markdown, truncated: false, droppedSections: [] }
  }

  const droppedSections: string[] = []
  if (maxTotalChars <= 0) {
    for (const s of sections) {
      droppedSections.push(s.title || s.key)
    }
    return { sections: [], markdown: '', truncated: sections.length > 0, droppedSections }
  }

  // Water-filling cap: preserve shorter sections while trimming the longest sections uniformly
  let totalContentLen = sections.reduce((acc, s) => acc + s.content.length, 0)
  let overhead = markdown.length - totalContentLen

  // If heading overhead alone leaves too little room, drop trailing sections first
  while (sections.length > 1 && overhead + sections.length * 16 > maxTotalChars) {
    const removed = sections.pop()!
    droppedSections.unshift(removed.title || removed.key)
    markdown = renderStageNoteMarkdown(sections)
    totalContentLen = sections.reduce((acc, s) => acc + s.content.length, 0)
    overhead = markdown.length - totalContentLen
  }

  const contentBudget = Math.max(0, maxTotalChars - overhead)
  if (totalContentLen > contentBudget && sections.length > 0) {
    // Binary search for max per-section cap T where sum(min(len_i, T)) <= contentBudget
    let lo = 0
    let hi = maxSectionCap
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2)
      let sum = 0
      for (const s of sections) {
        sum += Math.min(s.content.length, mid)
      }
      if (sum <= contentBudget) {
        lo = mid
      } else {
        hi = mid - 1
      }
    }

    const cap = lo
    const kept: StageNoteSection[] = []
    for (const s of sections) {
      const nextContent = s.content.length > cap ? trimToMaxChars(s.content, cap) : s.content
      if (nextContent.length > 0) {
        kept.push({ ...s, content: nextContent })
      } else {
        droppedSections.push(s.title || s.key)
      }
    }
    sections = kept
    markdown = renderStageNoteMarkdown(sections)
  }

  // Final safety guard in case trimming punctuation/newlines shifts rendered length by a few chars
  while (markdown.length > maxTotalChars && sections.length > 0) {
    const excess = markdown.length - maxTotalChars
    let longestIdx = 0
    for (let i = 1; i < sections.length; i += 1) {
      if (sections[i]!.content.length > sections[longestIdx]!.content.length) {
        longestIdx = i
      }
    }
    const target = sections[longestIdx]!
    const nextMax = target.content.length - excess - 2
    if (nextMax <= 0) {
      sections.splice(longestIdx, 1)
      droppedSections.push(target.title || target.key)
    } else {
      sections[longestIdx] = {
        ...target,
        content: trimToMaxChars(target.content, nextMax)
      }
    }
    markdown = renderStageNoteMarkdown(sections)
  }

  return { sections, markdown, truncated: true, droppedSections }
}

function enforceNoteLimits(
  rawSections: StageNoteSection[],
  limits: {
    maxSectionChars?: number
    maxTotalChars?: number
    sectionOwners?: Record<string, StageNoteOwner>
  } = {}
): {
  sections: StageNoteSection[]
  markdown: string
  truncated: boolean
  droppedSections: string[]
  maxChars: number
} {
  const defaultSectionCap = limits.maxSectionChars ?? STAGE_NOTE_MAX_SECTION_CHARS
  const baseTotalCap = limits.maxTotalChars ?? STAGE_NOTE_MAX_TOTAL_CHARS
  const owners = limits.sectionOwners

  let truncated = false
  const droppedSections: string[] = []
  let sections: StageNoteSection[] = []
  let hasUserSection = false
  for (const sec of rawSections) {
    const isUser = owners?.[sec.key] === 'user'
    if (isUser) hasUserSection = true
    const clean = sec.content.replace(/\r\n/g, '\n').trim()
    if (!clean) continue
    const perSecCap = isUser ? STAGE_NOTE_MAX_SECTION_CHARS : defaultSectionCap
    const content = trimToMaxChars(clean, perSecCap)
    if (content.length < clean.length) {
      truncated = true
    }
    if (!content) {
      droppedSections.push(sec.title || sec.key)
      truncated = true
      continue
    }
    sections.push({
      ...sec,
      content
    })
  }

  // If an agent updates a note containing existing user-owned sections, preserve user sections
  // verbatim without shrinking them down to the tighter agent cap, while still bounding
  // agent-owned sections to baseTotalCap (and yielding first if total approaches user cap).
  if (hasUserSection && baseTotalCap < STAGE_NOTE_MAX_TOTAL_CHARS) {
    const userSections = sections.filter((s) => owners?.[s.key] === 'user')
    const agentSections = sections.filter((s) => owners?.[s.key] !== 'user')
    if (agentSections.length > 0) {
      const userRenderedLen = renderStageNoteMarkdown(userSections).length
      const remainingUnderMax = Math.max(0, STAGE_NOTE_MAX_TOTAL_CHARS - userRenderedLen - 2)
      const agentBudget = Math.min(baseTotalCap, remainingUnderMax)
      const agentRendered = renderStageNoteMarkdown(agentSections)
      if (agentRendered.length > agentBudget) {
        const cappedAgent = capSectionsToBudget(agentSections, agentBudget, defaultSectionCap)
        if (cappedAgent.truncated) truncated = true
        droppedSections.push(...cappedAgent.droppedSections)
        const cappedByKey = new Map(cappedAgent.sections.map((s) => [s.key, s]))
        sections = sections.flatMap((s) => {
          if (owners?.[s.key] === 'user') return [s]
          const next = cappedByKey.get(s.key)
          return next ? [next] : []
        })
      }
    }
  }

  const effectiveTotalCap = hasUserSection
    ? Math.max(baseTotalCap, STAGE_NOTE_MAX_TOTAL_CHARS)
    : baseTotalCap

  const finalCapped = capSectionsToBudget(
    sections,
    effectiveTotalCap,
    Math.max(defaultSectionCap, STAGE_NOTE_MAX_SECTION_CHARS)
  )
  if (finalCapped.truncated) truncated = true
  droppedSections.push(...finalCapped.droppedSections)

  return {
    sections: finalCapped.sections,
    markdown: finalCapped.markdown,
    truncated,
    droppedSections,
    maxChars: hasUserSection && baseTotalCap < STAGE_NOTE_MAX_TOTAL_CHARS ? baseTotalCap : effectiveTotalCap
  }
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true })
  const base = path.basename(filePath)
  const tmpPath = path.join(dir, `.${base}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`)
  try {
    await writeFile(tmpPath, content, 'utf8')
    await rename(tmpPath, filePath)
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined)
    throw err
  }
}

async function unlinkIfExists(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err
    }
  }
}

function isValidMeta(raw: unknown): raw is PersistedStageNoteMeta {
  if (!raw || typeof raw !== 'object') return false
  const candidate = raw as Partial<PersistedStageNoteMeta>
  return (
    candidate.version === 1 &&
    typeof candidate.requirementId === 'string' &&
    typeof candidate.stageId === 'string' &&
    typeof candidate.revision === 'number' &&
    typeof candidate.updatedAt === 'string' &&
    (candidate.updatedBy === 'agent' || candidate.updatedBy === 'user') &&
    typeof candidate.markdownHash === 'string' &&
    Array.isArray(candidate.sections)
  )
}

function buildSnapshot(
  params: {
    requirementId: string
    stageId: string
    requirementCode: string | null
    stageName: string | null
    filePath: string
    markdown: string
    sections: StageNoteSection[]
    revision: number
    updatedAt: string
    updatedBy: StageNoteOwner
    sectionOwners: Record<string, StageNoteOwner>
    aiAutoUpdateLocked: boolean
    historyCount: number
  }
): StageNoteSnapshotWithMeta {
  return {
    requirementId: params.requirementId,
    stageId: params.stageId,
    requirementCode: params.requirementCode,
    stageName: params.stageName,
    filePath: params.filePath,
    markdown: params.markdown,
    sections: params.sections.map((s) => ({ ...s })),
    revision: params.revision,
    updatedAt: params.updatedAt,
    updatedBy: params.updatedBy,
    sectionOwners: { ...params.sectionOwners },
    aiAutoUpdateLocked: params.aiAutoUpdateLocked,
    historyCount: params.historyCount
  }
}

export class StageNoteStore {
  private readonly spaceManager: SpaceManager
  private readonly onUpdated?: (event: StageNoteUpdatedEvent) => void
  private readonly writeQueues = new Map<string, Promise<void>>()

  constructor(options: StageNoteStoreOptions) {
    this.spaceManager = options.spaceManager
    this.onUpdated = options.onUpdated
  }

  private resolvePaths(
    spaceKey: string,
    requirementId: string,
    stageId: string
  ): {
    notesRootDir: string
    requirementDir: string
    mdPath: string
    metaPath: string
  } {
    const spacePaths = this.spaceManager.getPaths(spaceKey)
    const notesRootDir = path.resolve(spacePaths.requirementNotesDir)
    const safeReq = safeId(requirementId, 'requirementId')
    const safeStage = safeId(stageId, 'stageId')
    const requirementDir = path.resolve(notesRootDir, safeReq)
    const mdPath = path.resolve(requirementDir, `${safeStage}.md`)
    const metaPath = path.resolve(requirementDir, `${safeStage}.meta.json`)

    const rootPrefix = `${notesRootDir}${path.sep}`
    if (!requirementDir.startsWith(rootPrefix) || !mdPath.startsWith(rootPrefix)) {
      throw new Error('Resolved stage note path escapes space requirementNotesDir')
    }

    return { notesRootDir, requirementDir, mdPath, metaPath }
  }

  private async runSerialized<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeQueues.get(lockKey) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => next)
    this.writeQueues.set(lockKey, tail)

    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.writeQueues.get(lockKey) === tail) {
        this.writeQueues.delete(lockKey)
      }
    }
  }

  private emitUpdated(event: StageNoteUpdatedEvent): void {
    if (!this.onUpdated) return
    try {
      this.onUpdated(event)
    } catch {
      // ignore listener errors
    }
  }

  private async loadStateUnsafe(
    spaceKey: string,
    requirementId: string,
    stageId: string
  ): Promise<LoadedNoteState | null> {
    const { mdPath, metaPath } = this.resolvePaths(spaceKey, requirementId, stageId)

    let rawMd: string
    let mdMtimeIso: string
    try {
      const [content, st] = await Promise.all([readFile(mdPath, 'utf8'), stat(mdPath)])
      rawMd = content
      mdMtimeIso = st.mtime.toISOString()
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null
      }
      throw err
    }

    const normalizedMd = rawMd.replace(/\r\n/g, '\n').trim()
    const currentHash = hashText(normalizedMd)

    let meta: PersistedStageNoteMeta | null = null
    try {
      const rawMeta = await readFile(metaPath, 'utf8')
      const parsed: unknown = JSON.parse(rawMeta)
      if (isValidMeta(parsed)) {
        meta = parsed
      }
    } catch {
      meta = null
    }

    if (meta && meta.markdownHash === currentHash) {
      const sectionOwners = normalizeOwnersMap(meta.sections, meta.sectionOwners, meta.updatedBy)
      const aiAutoUpdateLocked = Boolean(meta.aiAutoUpdateLocked)
      const history = normalizeHistory(meta.history)
      return {
        snapshot: buildSnapshot({
          requirementId,
          stageId,
          requirementCode: meta.requirementCode ?? null,
          stageName: meta.stageName ?? null,
          filePath: mdPath,
          markdown: normalizedMd,
          sections: meta.sections,
          revision: meta.revision,
          updatedAt: meta.updatedAt,
          updatedBy: meta.updatedBy,
          sectionOwners,
          aiAutoUpdateLocked,
          historyCount: history.length
        }),
        sectionOwners,
        aiAutoUpdateLocked,
        history
      }
    }

    // External/manual .md edit or missing/corrupted .meta.json
    if (!normalizedMd && !meta) {
      return null
    }

    const parsedSections = parseStageNoteMarkdown(normalizedMd, meta?.sections ?? [], mdMtimeIso)
    const prevByKey = new Map((meta?.sections ?? []).map((s) => [s.key, s]))
    const prevOwners = meta
      ? normalizeOwnersMap(meta.sections, meta.sectionOwners, meta.updatedBy)
      : {}
    const sectionOwners: Record<string, StageNoteOwner> = {}
    for (const sec of parsedSections) {
      const prev = prevByKey.get(sec.key)
      const unchanged =
        Boolean(prev) &&
        prev!.title === sec.title &&
        prev!.content.replace(/\r\n/g, '\n').trim() === sec.content.replace(/\r\n/g, '\n').trim()
      sectionOwners[sec.key] = unchanged ? (prevOwners[sec.key] ?? meta?.updatedBy ?? 'user') : 'user'
    }
    const aiAutoUpdateLocked = Boolean(meta?.aiAutoUpdateLocked)
    const history = normalizeHistory(meta?.history)
    return {
      snapshot: buildSnapshot({
        requirementId,
        stageId,
        requirementCode: meta?.requirementCode ?? null,
        stageName: meta?.stageName ?? null,
        filePath: mdPath,
        markdown: normalizedMd,
        sections: parsedSections,
        revision: meta ? meta.revision + 1 : 1,
        updatedAt: mdMtimeIso,
        updatedBy: 'user',
        sectionOwners,
        aiAutoUpdateLocked,
        historyCount: history.length
      }),
      sectionOwners,
      aiAutoUpdateLocked,
      history
    }
  }

  public async getNote(
    spaceKey: string,
    requirementId: string,
    stageId: string
  ): Promise<StageNoteSnapshotWithMeta | null> {
    const loaded = await this.loadStateUnsafe(spaceKey, requirementId, stageId)
    return loaded ? loaded.snapshot : null
  }

  public async getHistory(
    spaceKey: string,
    requirementId: string,
    stageId: string
  ): Promise<StageNoteHistoryEntry[]> {
    const loaded = await this.loadStateUnsafe(spaceKey, requirementId, stageId)
    return loaded ? loaded.history.map((entry) => ({ ...entry })) : []
  }

  /**
   * Confirmed deliveries already live in `stage_handoffs` and Inspector Documents.
   * Mirroring them into local stage notes as `> ` blockquotes produced noisy
   * `AI 维护 v1` notes (including 1-line receipts), so this hook is now an intentional no-op.
   */
  public async recordDelivery(
    _spaceKey: string,
    _requirement: Requirement,
    _handoffId: string,
    _userId: string
  ): Promise<undefined> {
    return undefined
  }

  /**
   * Replace the entire stage note with a complete role-adaptive Markdown working memory in 1 atomic revision.
   * Preserves arbitrary `##` headings while enforcing objective engineering guardrails:
   * - `aiAutoUpdateLocked` check (`blocked: 'locked'`; never bypassed when `preserveUserSections` is true)
   * - `expectedRevision` optimistic concurrency (`blocked: 'revision_conflict'`)
   * - user-edit protection (`blocked: 'user_edited'` unless `preserveUserSections` or `forceOverwriteUser`)
   * - total length hard cap (8,000 chars for agent, 16,000 chars for user) with explicit truncation reporting
   * - 5-revision history ring buffer
   */
  public async replaceBrief(
    spaceKey: string,
    input: ReplaceStageNoteBriefInput
  ): Promise<UpsertStageNoteSectionsResult> {
    const { requirementId, stageId } = input
    const { mdPath, metaPath } = this.resolvePaths(spaceKey, requirementId, stageId)

    return this.runSerialized(mdPath, async () => {
      const loaded = await this.loadStateUnsafe(spaceKey, requirementId, stageId)
      const existing = loaded?.snapshot ?? null
      const existingOwners = loaded?.sectionOwners ?? {}
      const existingLocked = loaded?.aiAutoUpdateLocked ?? false
      const existingHistory = loaded?.history ?? []
      const actor: StageNoteOwner = input.updatedBy === 'user' ? 'user' : 'agent'
      const preserveUser = Boolean(input.preserveUserSections)

      if (actor === 'agent' && existingLocked && (preserveUser || !input.forceOverwriteUser)) {
        return {
          ok: false,
          blocked: 'locked',
          note: existing,
          updatedSections: [],
          deletedSections: [],
          skippedUserSections: []
        }
      }

      if (
        input.expectedRevision !== undefined &&
        input.expectedRevision !== (existing?.revision ?? 0)
      ) {
        return {
          ok: false,
          blocked: 'revision_conflict',
          note: existing,
          updatedSections: [],
          deletedSections: [],
          skippedUserSections: []
        }
      }

      const existingSections = existing?.sections ?? []
      const userOwnedSections = existingSections.filter((s) => existingOwners[s.key] === 'user')
      const userOwnedKeys = userOwnedSections.map((s) => s.key)
      if (actor === 'agent' && !preserveUser && !input.forceOverwriteUser && userOwnedKeys.length > 0) {
        return {
          ok: false,
          blocked: 'user_edited',
          note: existing,
          updatedSections: [],
          deletedSections: [],
          skippedUserSections: userOwnedKeys
        }
      }

      const nowIso = new Date().toISOString()
      const parsed = parseStageNoteMarkdown(input.markdown ?? '', existingSections, nowIso)

      let candidateSections: StageNoteSection[] = parsed
      let candidateOwners: Record<string, StageNoteOwner> | undefined
      const skippedUserSections: string[] = []
      const preservedUserTitles: string[] = []

      if (actor === 'agent' && preserveUser) {
        for (const u of userOwnedSections) {
          preservedUserTitles.push(u.title)
        }

        const userByKey = new Map<string, StageNoteSection>()
        const userByNormKey = new Map<string, StageNoteSection>()
        const userByTitleLower = new Map<string, StageNoteSection>()
        for (const u of userOwnedSections) {
          userByKey.set(u.key, u)
          const normKey = normalizeSectionKey(u.key)
          const normTitle = normalizeSectionKey(u.title)
          if (!userByNormKey.has(normKey)) userByNormKey.set(normKey, u)
          if (!userByNormKey.has(normTitle)) userByNormKey.set(normTitle, u)
          const titleLower = u.title.trim().toLowerCase()
          if (titleLower && !userByTitleLower.has(titleLower)) {
            userByTitleLower.set(titleLower, u)
          }
        }

        const findCollidingUserSection = (sec: StageNoteSection): StageNoteSection | undefined =>
          userByKey.get(sec.key) ??
          userByNormKey.get(normalizeSectionKey(sec.key)) ??
          userByNormKey.get(normalizeSectionKey(sec.title)) ??
          userByTitleLower.get(sec.title.trim().toLowerCase())

        const incomingAgentSections: StageNoteSection[] = []
        for (const inc of parsed) {
          const collided = findCollidingUserSection(inc)
          if (collided) {
            if (!skippedUserSections.includes(collided.key)) {
              skippedUserSections.push(collided.key)
            }
            continue
          }
          incomingAgentSections.push(inc)
        }

        const firstAgentIdx = existingSections.findIndex((s) => existingOwners[s.key] !== 'user')
        const leadingUser: StageNoteSection[] = []
        const trailingUser: StageNoteSection[] = []
        for (let idx = 0; idx < existingSections.length; idx += 1) {
          const sec = existingSections[idx]!
          if (existingOwners[sec.key] !== 'user') continue
          if (firstAgentIdx > 0 && idx < firstAgentIdx) {
            leadingUser.push({ ...sec })
          } else {
            trailingUser.push({ ...sec })
          }
        }

        candidateSections = [...leadingUser, ...incomingAgentSections, ...trailingUser]
        const preservedKeySet = new Set(userOwnedKeys)
        candidateOwners = {}
        for (const sec of candidateSections) {
          candidateOwners[sec.key] = preservedKeySet.has(sec.key) ? 'user' : 'agent'
        }
      }

      const enforced = enforceNoteLimits(candidateSections, {
        maxSectionChars: STAGE_NOTE_MAX_SECTION_CHARS,
        maxTotalChars:
          actor === 'agent' ? STAGE_NOTE_AGENT_MAX_TOTAL_CHARS : STAGE_NOTE_MAX_TOTAL_CHARS,
        ...(candidateOwners ? { sectionOwners: candidateOwners } : {})
      })
      const { sections, markdown, truncated, droppedSections, maxChars } = enforced

      const finalOwners: Record<string, StageNoteOwner> = {}
      for (const sec of sections) {
        finalOwners[sec.key] = candidateOwners?.[sec.key] ?? actor
      }

      if (existing && existing.markdown === markdown) {
        return {
          ok: true,
          note: existing,
          updatedSections: [],
          deletedSections: [],
          skippedUserSections,
          ...(preserveUser ? { preservedUserSections: preservedUserTitles } : {}),
          truncated,
          maxChars,
          droppedSections
        }
      }

      const nextKeys = new Set(sections.map((s) => s.key))
      const deletedSections = existingSections
        .map((s) => s.key)
        .filter((k) => !nextKeys.has(k))
      const updatedSections = sections
        .filter((s) => !preserveUser || finalOwners[s.key] !== 'user')
        .map((s) => s.key)

      const nextHistory = pushHistory(existingHistory, existing, existingOwners)
      const revision = (existing?.revision ?? 0) + 1
      const requirementCode =
        input.requirementCode !== undefined
          ? input.requirementCode
          : (existing?.requirementCode ?? null)
      const stageName =
        input.stageName !== undefined ? input.stageName : (existing?.stageName ?? null)

      const snapshot = buildSnapshot({
        requirementId,
        stageId,
        requirementCode,
        stageName,
        filePath: mdPath,
        markdown,
        sections,
        revision,
        updatedAt: nowIso,
        updatedBy: actor,
        sectionOwners: finalOwners,
        aiAutoUpdateLocked: existingLocked,
        historyCount: nextHistory.length
      })

      const meta: PersistedStageNoteMeta = {
        version: 1,
        requirementId,
        stageId,
        requirementCode,
        stageName,
        revision,
        updatedAt: nowIso,
        updatedBy: actor,
        markdownHash: hashText(markdown),
        sections,
        sectionOwners: finalOwners,
        aiAutoUpdateLocked: existingLocked,
        history: nextHistory
      }

      await atomicWriteFile(mdPath, markdown ? `${markdown}\n` : '')
      await atomicWriteFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`)

      this.emitUpdated({
        requirementId,
        stageId,
        note: snapshot
      })

      return {
        ok: true,
        note: snapshot,
        updatedSections,
        deletedSections,
        skippedUserSections,
        ...(preserveUser ? { preservedUserSections: preservedUserTitles } : {}),
        truncated,
        maxChars,
        droppedSections
      }
    })
  }

  public async upsertSections(
    spaceKey: string,
    input: UpsertStageNoteSectionsInput & { appendSectionKeys?: readonly string[] }
  ): Promise<UpsertStageNoteSectionsResult> {
    const { requirementId, stageId } = input
    const { mdPath, metaPath } = this.resolvePaths(spaceKey, requirementId, stageId)

    return this.runSerialized(mdPath, async () => {
      const loaded = await this.loadStateUnsafe(spaceKey, requirementId, stageId)
      const existing = loaded?.snapshot ?? null
      const existingOwners = loaded?.sectionOwners ?? {}
      const existingLocked = loaded?.aiAutoUpdateLocked ?? false
      const existingHistory = loaded?.history ?? []
      const actor: StageNoteOwner = input.updatedBy === 'user' ? 'user' : 'agent'

      if (actor === 'agent' && existingLocked && !input.forceOverwriteUser) {
        return {
          ok: false,
          blocked: 'locked',
          note: existing,
          updatedSections: [],
          deletedSections: [],
          skippedUserSections: []
        }
      }

      if (
        input.expectedRevision !== undefined &&
        input.expectedRevision !== (existing?.revision ?? 0)
      ) {
        return {
          ok: false,
          blocked: 'revision_conflict',
          note: existing,
          updatedSections: [],
          deletedSections: [],
          skippedUserSections: []
        }
      }

      const existingSectionKeys = new Set((existing?.sections ?? []).map((s) => s.key))
      const resolvedEntries: Array<{ rawKey: string; key: string; content: string }> = []
      for (const [rawKey, rawContent] of Object.entries(input.sections ?? {})) {
        const text = rawContent ?? ''
        const resolvedKey = existingSectionKeys.has(rawKey)
          ? rawKey
          : normalizeSectionKey(rawKey)
        resolvedEntries.push({ rawKey, key: resolvedKey, content: text })
      }

      const nowIso = new Date().toISOString()
      let nextSections = (existing?.sections ?? []).map((s) => ({ ...s }))
      const nextOwners: Record<string, StageNoteOwner> = { ...existingOwners }
      const appendKeySet = new Set(
        (input.appendSectionKeys ?? []).map((k) =>
          existingSectionKeys.has(k) ? k : normalizeSectionKey(k)
        )
      )
      const updatedSections: string[] = []
      const deletedSections: string[] = []
      const skippedUserSections: string[] = []

      for (const entry of resolvedEntries) {
        const prevSection = nextSections.find((s) => s.key === entry.key)
        if (actor === 'agent' && !input.forceOverwriteUser && nextOwners[entry.key] === 'user') {
          if (!skippedUserSections.includes(entry.key)) {
            skippedUserSections.push(entry.key)
          }
          continue
        }

        const rawIncoming = entry.content.replace(/\r\n/g, '\n').trim()
        const isAppend = appendKeySet.has(entry.key)
        if (isAppend && rawIncoming.length === 0) {
          continue
        }
        const incoming =
          isAppend && prevSection?.content.trim()
            ? `${prevSection.content.trim()}\n${rawIncoming}`
            : rawIncoming
        if (incoming.length === 0) {
          if (prevSection) {
            nextSections = nextSections.filter((s) => s.key !== entry.key)
            delete nextOwners[entry.key]
            if (!deletedSections.includes(entry.key)) {
              deletedSections.push(entry.key)
            }
          }
          continue
        }

        const explicitTitle = input.sectionTitles?.[entry.rawKey]?.trim()
        const isAsciiStandardShorthand =
          /^[a-z0-9_-]+$/i.test(entry.rawKey.trim()) && isStandardSectionKey(entry.key)
        const title =
          explicitTitle ||
          prevSection?.title ||
          (isAsciiStandardShorthand
            ? getDefaultSectionTitle(entry.key)
            : entry.rawKey.trim() || getDefaultSectionTitle(entry.key))
        nextSections = insertOrUpdateSection(nextSections, {
          key: entry.key,
          title,
          content: incoming,
          updatedAt: nowIso
        })
        nextOwners[entry.key] = actor
        if (!updatedSections.includes(entry.key)) {
          updatedSections.push(entry.key)
        }
      }

      const enforced = enforceNoteLimits(nextSections, {
        maxSectionChars: STAGE_NOTE_MAX_SECTION_CHARS,
        maxTotalChars:
          actor === 'agent' ? STAGE_NOTE_AGENT_MAX_TOTAL_CHARS : STAGE_NOTE_MAX_TOTAL_CHARS,
        sectionOwners: nextOwners
      })
      const { sections, markdown, truncated, droppedSections, maxChars } = enforced

      const finalOwners = normalizeOwnersMap(sections, nextOwners, actor)

      if (existing && existing.markdown === markdown) {
        return {
          ok: true,
          note: existing,
          updatedSections: [],
          deletedSections: [],
          skippedUserSections,
          truncated,
          maxChars,
          droppedSections
        }
      }

      const nextHistory = pushHistory(existingHistory, existing, existingOwners)
      const revision = (existing?.revision ?? 0) + 1
      const requirementCode =
        input.requirementCode !== undefined
          ? input.requirementCode
          : (existing?.requirementCode ?? null)
      const stageName =
        input.stageName !== undefined ? input.stageName : (existing?.stageName ?? null)

      const snapshot = buildSnapshot({
        requirementId,
        stageId,
        requirementCode,
        stageName,
        filePath: mdPath,
        markdown,
        sections,
        revision,
        updatedAt: nowIso,
        updatedBy: actor,
        sectionOwners: finalOwners,
        aiAutoUpdateLocked: existingLocked,
        historyCount: nextHistory.length
      })

      const meta: PersistedStageNoteMeta = {
        version: 1,
        requirementId,
        stageId,
        requirementCode,
        stageName,
        revision,
        updatedAt: nowIso,
        updatedBy: actor,
        markdownHash: hashText(markdown),
        sections,
        sectionOwners: finalOwners,
        aiAutoUpdateLocked: existingLocked,
        history: nextHistory
      }

      await atomicWriteFile(mdPath, markdown ? `${markdown}\n` : '')
      await atomicWriteFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`)

      this.emitUpdated({
        requirementId,
        stageId,
        note: snapshot
      })

      return {
        ok: true,
        note: snapshot,
        updatedSections,
        deletedSections,
        skippedUserSections,
        truncated,
        maxChars,
        droppedSections
      }
    })
  }

  /**
   * Backward-compatible thin wrapper around `replaceBrief` / `upsertSections`.
   */
  public async upsertSection(
    spaceKey: string,
    input: UpsertStageNoteInput & {
      markdown?: string
      sections?: Record<string, string>
      expectedRevision?: number
      updatedBy?: StageNoteOwner
      forceOverwriteUser?: boolean
    }
  ): Promise<StageNoteSnapshotWithMeta> {
    if (typeof input.markdown === 'string') {
      const res = await this.replaceBrief(spaceKey, {
        requirementId: input.requirementId,
        stageId: input.stageId,
        markdown: input.markdown,
        expectedRevision: input.expectedRevision,
        updatedBy: input.updatedBy ?? 'agent',
        forceOverwriteUser: input.forceOverwriteUser,
        requirementCode: input.requirementCode,
        stageName: input.stageName
      })
      if (!res.ok) {
        throw new StageNoteStoreError(
          res.blocked ?? 'user_edited',
          res.blocked === 'locked'
            ? 'Stage note AI auto-update is locked by user.'
            : res.blocked === 'revision_conflict'
              ? 'Stage note revision conflict.'
              : `Stage note has user-edited section(s): ${res.skippedUserSections.join(', ')}`
        )
      }
      return res.note!
    }

    if (input.sections && typeof input.sections === 'object') {
      const res = await this.upsertSections(spaceKey, {
        requirementId: input.requirementId,
        stageId: input.stageId,
        sections: input.sections,
        expectedRevision: input.expectedRevision,
        updatedBy: input.updatedBy ?? 'agent',
        forceOverwriteUser: input.forceOverwriteUser,
        requirementCode: input.requirementCode,
        stageName: input.stageName
      })
      if (!res.ok) {
        throw new StageNoteStoreError(
          res.blocked ?? 'revision_conflict',
          res.blocked === 'locked'
            ? 'Stage note AI auto-update is locked by user.'
            : 'Stage note revision conflict.'
        )
      }
      return res.note!
    }

    const content = (input.content ?? '').replace(/\r\n/g, '\n').trim()
    const res = await this.upsertSections(spaceKey, {
      requirementId: input.requirementId,
      stageId: input.stageId,
      sections: { [input.section]: content },
      ...(input.mode === 'append' ? { appendSectionKeys: [input.section] } : {}),
      ...(input.sectionTitle ? { sectionTitles: { [input.section]: input.sectionTitle } } : {}),
      expectedRevision: input.expectedRevision,
      updatedBy: input.updatedBy ?? 'agent',
      forceOverwriteUser: input.forceOverwriteUser,
      requirementCode: input.requirementCode,
      stageName: input.stageName
    })

    if (!res.ok) {
      throw new StageNoteStoreError(
        res.blocked ?? 'revision_conflict',
        res.blocked === 'locked'
          ? 'Stage note AI auto-update is locked by user.'
          : 'Stage note revision conflict.'
      )
    }
    return res.note!
  }

  public async saveMarkdown(
    spaceKey: string,
    input: SaveStageNoteInput
  ): Promise<StageNoteSnapshotWithMeta> {
    const { requirementId, stageId } = input
    const { mdPath, metaPath } = this.resolvePaths(spaceKey, requirementId, stageId)

    return this.runSerialized(mdPath, async () => {
      const loaded = await this.loadStateUnsafe(spaceKey, requirementId, stageId)
      const existing = loaded?.snapshot ?? null
      const existingOwners = loaded?.sectionOwners ?? {}
      const existingLocked = loaded?.aiAutoUpdateLocked ?? false
      const existingHistory = loaded?.history ?? []
      const nowIso = new Date().toISOString()

      const parsed = parseStageNoteMarkdown(input.markdown ?? '', existing?.sections ?? [], nowIso)
      const prevByKey = new Map((existing?.sections ?? []).map((s) => [s.key, s]))
      const diffOwners: Record<string, StageNoteOwner> = {}
      for (const sec of parsed) {
        const prev = prevByKey.get(sec.key)
        const unchanged =
          Boolean(prev) &&
          prev!.title === sec.title &&
          prev!.content.replace(/\r\n/g, '\n').trim() === sec.content.replace(/\r\n/g, '\n').trim()
        diffOwners[sec.key] = unchanged
          ? (existingOwners[sec.key] ?? existing?.updatedBy ?? 'agent')
          : 'user'
      }

      const { sections, markdown } = enforceNoteLimits(parsed, {
        maxSectionChars: STAGE_NOTE_MAX_SECTION_CHARS,
        maxTotalChars: STAGE_NOTE_MAX_TOTAL_CHARS
      })
      const finalOwners = normalizeOwnersMap(sections, diffOwners, 'user')
      const nextHistory =
        existing && existing.markdown !== markdown
          ? pushHistory(existingHistory, existing, existingOwners)
          : existingHistory.slice(-STAGE_NOTE_MAX_HISTORY)

      const revision = (existing?.revision ?? 0) + 1
      const requirementCode =
        input.requirementCode !== undefined
          ? input.requirementCode
          : (existing?.requirementCode ?? null)
      const stageName =
        input.stageName !== undefined ? input.stageName : (existing?.stageName ?? null)

      const snapshot = buildSnapshot({
        requirementId,
        stageId,
        requirementCode,
        stageName,
        filePath: mdPath,
        markdown,
        sections,
        revision,
        updatedAt: nowIso,
        updatedBy: 'user',
        sectionOwners: finalOwners,
        aiAutoUpdateLocked: existingLocked,
        historyCount: nextHistory.length
      })

      const meta: PersistedStageNoteMeta = {
        version: 1,
        requirementId,
        stageId,
        requirementCode,
        stageName,
        revision,
        updatedAt: nowIso,
        updatedBy: 'user',
        markdownHash: hashText(markdown),
        sections,
        sectionOwners: finalOwners,
        aiAutoUpdateLocked: existingLocked,
        history: nextHistory
      }

      await atomicWriteFile(mdPath, markdown ? `${markdown}\n` : '')
      await atomicWriteFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`)

      this.emitUpdated({
        requirementId,
        stageId,
        note: snapshot
      })

      return snapshot
    })
  }

  public async saveFullNote(
    spaceKey: string,
    input: SaveStageNoteInput
  ): Promise<StageNoteSnapshotWithMeta> {
    return this.saveMarkdown(spaceKey, input)
  }

  public async setAiAutoUpdateLocked(
    spaceKey: string,
    requirementId: string,
    stageId: string,
    locked: boolean
  ): Promise<StageNoteSnapshotWithMeta | null> {
    const { mdPath, metaPath } = this.resolvePaths(spaceKey, requirementId, stageId)

    return this.runSerialized(mdPath, async () => {
      const loaded = await this.loadStateUnsafe(spaceKey, requirementId, stageId)
      if (!loaded && !locked) {
        return null
      }
      const nowIso = new Date().toISOString()
      const existing = loaded?.snapshot ?? null
      const sections = existing?.sections ?? []
      const markdown = existing?.markdown ?? ''
      const sectionOwners = loaded?.sectionOwners ?? {}
      const history = loaded?.history ?? []
      const revision = existing?.revision ?? 0
      const updatedBy: StageNoteOwner = existing?.updatedBy ?? 'user'

      const snapshot = buildSnapshot({
        requirementId,
        stageId,
        requirementCode: existing?.requirementCode ?? null,
        stageName: existing?.stageName ?? null,
        filePath: mdPath,
        markdown,
        sections,
        revision,
        updatedAt: existing?.updatedAt ?? nowIso,
        updatedBy,
        sectionOwners,
        aiAutoUpdateLocked: locked,
        historyCount: history.length
      })

      const meta: PersistedStageNoteMeta = {
        version: 1,
        requirementId,
        stageId,
        requirementCode: snapshot.requirementCode,
        stageName: snapshot.stageName,
        revision,
        updatedAt: snapshot.updatedAt,
        updatedBy,
        markdownHash: hashText(markdown),
        sections,
        sectionOwners,
        aiAutoUpdateLocked: locked,
        history
      }

      await atomicWriteFile(mdPath, markdown ? `${markdown}\n` : '')
      await atomicWriteFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`)

      this.emitUpdated({
        requirementId,
        stageId,
        note: snapshot
      })

      return snapshot
    })
  }

  public async revertToPreviousRevision(
    spaceKey: string,
    requirementId: string,
    stageId: string
  ): Promise<StageNoteSnapshotWithMeta | null> {
    const { mdPath, metaPath } = this.resolvePaths(spaceKey, requirementId, stageId)

    return this.runSerialized(mdPath, async () => {
      const loaded = await this.loadStateUnsafe(spaceKey, requirementId, stageId)
      if (!loaded || loaded.history.length === 0) {
        return null
      }

      const nextHistory = loaded.history.slice()
      const previous = nextHistory.pop()!
      const nowIso = new Date().toISOString()
      const parsed = parseStageNoteMarkdown(previous.markdown, loaded.snapshot.sections, nowIso)
      const { sections, markdown } = enforceNoteLimits(parsed, {
        maxSectionChars: STAGE_NOTE_MAX_SECTION_CHARS,
        maxTotalChars: STAGE_NOTE_MAX_TOTAL_CHARS
      })
      const restoredOwners = normalizeOwnersMap(sections, previous.sectionOwners, previous.updatedBy)
      const revision = loaded.snapshot.revision + 1

      const snapshot = buildSnapshot({
        requirementId,
        stageId,
        requirementCode: loaded.snapshot.requirementCode ?? null,
        stageName: loaded.snapshot.stageName ?? null,
        filePath: mdPath,
        markdown,
        sections,
        revision,
        updatedAt: nowIso,
        updatedBy: previous.updatedBy,
        sectionOwners: restoredOwners,
        aiAutoUpdateLocked: loaded.aiAutoUpdateLocked,
        historyCount: nextHistory.length
      })

      const meta: PersistedStageNoteMeta = {
        version: 1,
        requirementId,
        stageId,
        requirementCode: snapshot.requirementCode,
        stageName: snapshot.stageName,
        revision,
        updatedAt: nowIso,
        updatedBy: previous.updatedBy,
        markdownHash: hashText(markdown),
        sections,
        sectionOwners: restoredOwners,
        aiAutoUpdateLocked: loaded.aiAutoUpdateLocked,
        history: nextHistory
      }

      await atomicWriteFile(mdPath, markdown ? `${markdown}\n` : '')
      await atomicWriteFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`)

      this.emitUpdated({
        requirementId,
        stageId,
        note: snapshot
      })

      return snapshot
    })
  }

  public async clearNote(
    spaceKey: string,
    requirementId: string,
    stageId: string
  ): Promise<void> {
    const { mdPath, metaPath } = this.resolvePaths(spaceKey, requirementId, stageId)

    await this.runSerialized(mdPath, async () => {
      await Promise.all([unlinkIfExists(mdPath), unlinkIfExists(metaPath)])
      this.emitUpdated({
        requirementId,
        stageId,
        note: null
      })
    })
  }
}
