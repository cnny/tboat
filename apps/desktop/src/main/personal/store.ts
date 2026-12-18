import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  generateShortMemoryId,
  MEMORY_GET_BATCH_MAX,
  MEMORY_SUMMARIES_MAX_LIMIT,
  normalizeMemorySummary,
  PERSONAL_MEMORY_ID_PREFIX,
  type MemoryNetworkTagEntry,
  type MemorySummaryItem
} from '@tboat/protocol'

function allocateShortPersonalId(existingIds: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = generateShortMemoryId(PERSONAL_MEMORY_ID_PREFIX)
    if (!existingIds.has(candidate)) return candidate
  }
  return generateShortMemoryId(PERSONAL_MEMORY_ID_PREFIX)
}

export interface PersonalTagNetwork {
  totalCount: number
  tags: MemoryNetworkTagEntry[]
}

export interface PersonalMemoryItem {
  id: string
  title: string
  summary?: string
  content: string
  tags: string[]
  version?: number
  createdAt: string
  updatedAt: string
}

export interface PersonalSkillItem {
  slug: string
  name: string
  description: string
  content: string
  version?: number
  createdAt: string
  updatedAt: string
}

export interface PersonalSkillMirrorTarget {
  spaceKey: string
  codexHomeDir: string
  agyGeminiDir: string
}

export interface PersonalKnowledgeStoreOptions {
  userDataPath: string
  getMirrorTargets?: () => PersonalSkillMirrorTarget[]
  canFlushAgySkills?: (spaceKey: string) => boolean
  onSkillsChanged?: (spaceKey: string) => void
  onDeferredAgyMirror?: (spaceKey: string) => void
}

interface MigrationStateFile {
  legacyServerPrivateMigrated: Record<string, { migratedAt: string; importedCount: number }>
}

interface PersonalMemoryRevision {
  version: number
  title: string
  summary?: string
  content: string
  tags: string[]
  savedAt: string
}

interface PersonalSkillRevision {
  version: number
  name: string
  description: string
  content: string
  savedAt: string
}

interface PersonalRevisionsFile {
  memories: Record<string, PersonalMemoryRevision[]>
  skills: Record<string, PersonalSkillRevision[]>
}

const MEMORIES_FILENAME = 'personal-memories.json'
const REVISIONS_FILENAME = 'personal-revisions.json'
const MIGRATIONS_FILENAME = 'migrations.json'
const MAX_LOCAL_REVISIONS = 10
const SKILLS_DIRNAME = 'personal-skills'
const SKILL_FILENAME = 'SKILL.md'
const TEAM_MANAGED_MARKER = '.tboat-managed.json'
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-_]{0,79}$/

function normalizeTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tags) {
    if (typeof raw !== 'string') continue
    const cleaned = raw.trim().slice(0, 64)
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
    if (out.length >= 24) break
  }
  return out
}

export function sanitizePersonalSkillSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  if (cleaned && SAFE_SLUG_RE.test(cleaned)) return cleaned
  return `skill-${randomBytes(3).toString('hex')}`
}

function assertValidSlug(slug: string): string {
  const trimmed = slug.trim().toLowerCase()
  if (!SAFE_SLUG_RE.test(trimmed) || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(`Invalid personal skill slug: ${slug}`)
  }
  return trimmed
}

function yamlScalar(value: string): string {
  const singleLine = value.replace(/\r?\n+/g, ' ').trim()
  if (!singleLine) return '""'
  if (/^[a-zA-Z0-9._/ -]+$/.test(singleLine) && !/^[-?:,[\]{}#&*!|>'"%@`]/.test(singleLine)) {
    return singleLine
  }
  return JSON.stringify(singleLine)
}

function parseSkillMarkdown(slug: string, raw: string): { name: string; description: string; content: string } {
  const normalized = raw.replace(/\r\n/g, '\n')
  const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (!fmMatch) {
    return {
      name: slug,
      description: '',
      content: normalized.trim()
    }
  }
  const fmBlock = fmMatch[1] ?? ''
  let name = slug
  let description = ''
  for (const line of fmBlock.split('\n')) {
    const m = /^(name|description)\s*:\s*(.+)$/.exec(line.trim())
    if (!m) continue
    const key = m[1]!
    let val = m[2]!.trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      try {
        val = JSON.parse(val)
      } catch {
        val = val.slice(1, -1)
      }
    }
    if (key === 'name' && val.trim()) name = val.trim()
    if (key === 'description') description = val.trim()
  }
  return {
    name,
    description,
    content: normalized.trim()
  }
}

function formatSkillMarkdown(slug: string, name: string, description: string, rawContent: string): string {
  const trimmed = rawContent.replace(/\r\n/g, '\n').trim()
  const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(trimmed)
  const body = (fmMatch ? fmMatch[2] ?? '' : trimmed).trim()
  const safeName = (name.trim() || slug).slice(0, 160)
  const safeDesc = (description.trim() || safeName).slice(0, 500)
  return `---\nname: ${yamlScalar(safeName)}\ndescription: ${yamlScalar(safeDesc)}\n---\n\n${body}\n`
}

async function atomicWriteFile(filePath: string, data: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  await writeFile(tmp, data, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(tmp, filePath)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return true
  } catch {
    return false
  }
}

/**
 * 100% local personal memory & personal skill store under `<userData>/personal/`.
 * Zero bytes are ever uploaded to enterprise servers.
 */
export class PersonalKnowledgeStore {
  public readonly rootDir: string
  public readonly memoriesFilePath: string
  public readonly skillsRootDir: string
  private readonly revisionsFilePath: string
  private readonly migrationsFilePath: string
  private readonly getMirrorTargets?: () => PersonalSkillMirrorTarget[]
  private readonly canFlushAgySkills?: (spaceKey: string) => boolean
  private readonly onSkillsChanged?: (spaceKey: string) => void
  private readonly onDeferredAgyMirror?: (spaceKey: string) => void
  private readonly deferredAgySlugsBySpace = new Map<string, Set<string>>()
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(options: PersonalKnowledgeStoreOptions) {
    this.rootDir = path.join(path.resolve(options.userDataPath), 'personal')
    this.memoriesFilePath = path.join(this.rootDir, MEMORIES_FILENAME)
    this.skillsRootDir = path.join(this.rootDir, SKILLS_DIRNAME)
    this.revisionsFilePath = path.join(this.rootDir, REVISIONS_FILENAME)
    this.migrationsFilePath = path.join(this.rootDir, MIGRATIONS_FILENAME)
    this.getMirrorTargets = options.getMirrorTargets
    this.canFlushAgySkills = options.canFlushAgySkills
    this.onSkillsChanged = options.onSkillsChanged
    this.onDeferredAgyMirror = options.onDeferredAgyMirror
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async readMemoriesUnlocked(): Promise<PersonalMemoryItem[]> {
    try {
      const raw = await readFile(this.memoriesFilePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return []
      const out: PersonalMemoryItem[] = []
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        if (typeof rec.id !== 'string' || typeof rec.title !== 'string' || typeof rec.content !== 'string') {
          continue
        }
        const now = new Date().toISOString()
        out.push({
          id: rec.id,
          title: rec.title,
          summary: normalizeMemorySummary(typeof rec.summary === 'string' ? rec.summary : undefined, rec.title),
          content: rec.content,
          tags: normalizeTags(rec.tags as string[] | undefined),
          version: typeof rec.version === 'number' && Number.isFinite(rec.version) && rec.version >= 1 ? Math.floor(rec.version) : 1,
          createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : now,
          updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : now
        })
      }
      return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    } catch {
      return []
    }
  }

  private async writeMemoriesUnlocked(items: PersonalMemoryItem[]): Promise<void> {
    await atomicWriteFile(this.memoriesFilePath, `${JSON.stringify(items, null, 2)}\n`)
  }

  private async readRevisionsUnlocked(): Promise<PersonalRevisionsFile> {
    try {
      const raw = await readFile(this.revisionsFilePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersonalRevisionsFile>
      return {
        memories: parsed.memories && typeof parsed.memories === 'object' ? parsed.memories : {},
        skills: parsed.skills && typeof parsed.skills === 'object' ? parsed.skills : {}
      }
    } catch {
      return { memories: {}, skills: {} }
    }
  }

  private async writeRevisionsUnlocked(data: PersonalRevisionsFile): Promise<void> {
    await atomicWriteFile(this.revisionsFilePath, `${JSON.stringify(data, null, 2)}\n`)
  }

  public async listMemories(query?: string): Promise<PersonalMemoryItem[]> {
    await this.writeChain
    const items = await this.readMemoriesUnlocked()
    const q = query?.trim().toLowerCase()
    if (!q) return items
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.summary ? item.summary.toLowerCase().includes(q) : false) ||
        item.content.toLowerCase().includes(q) ||
        item.tags.some((t) => t.toLowerCase().includes(q))
    )
  }

  public async getMemory(id: string): Promise<PersonalMemoryItem | null> {
    await this.writeChain
    const items = await this.readMemoriesUnlocked()
    return items.find((item) => item.id === id) ?? null
  }

  public async getPersonalTagNetwork(): Promise<PersonalTagNetwork> {
    const items = await this.listMemories()
    const counts = new Map<string, { tag: string; count: number }>()
    for (const item of items) {
      const seenInItem = new Set<string>()
      for (const raw of item.tags) {
        const cleaned = raw.trim()
        if (!cleaned) continue
        const key = cleaned.toLowerCase()
        if (seenInItem.has(key)) continue
        seenInItem.add(key)
        const existing = counts.get(key)
        if (existing) {
          existing.count += 1
        } else {
          counts.set(key, { tag: cleaned, count: 1 })
        }
      }
    }
    const tags = [...counts.values()].sort(
      (a, b) => b.count - a.count || a.tag.localeCompare(b.tag)
    )
    return { totalCount: items.length, tags }
  }

  public async listMemorySummaries(options?: {
    tags?: readonly string[]
    matchMode?: 'any' | 'all'
    limit?: number
  }): Promise<{ total: number; truncated: boolean; items: MemorySummaryItem[] }> {
    const allItems = await this.listMemories()
    const rawLimit = typeof options?.limit === 'number' && Number.isFinite(options.limit)
      ? Math.floor(options.limit)
      : MEMORY_SUMMARIES_MAX_LIMIT
    const limit = Math.max(1, Math.min(MEMORY_SUMMARIES_MAX_LIMIT, rawLimit))
    const matchMode = options?.matchMode === 'all' ? 'all' : 'any'
    const filterTags = Array.from(
      new Set(
        (options?.tags ?? [])
          .filter((t): t is string => typeof t === 'string')
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean)
      )
    )

    if (filterTags.length === 0) {
      return { total: 0, truncated: false, items: [] }
    }

    const ranked: Array<{ item: PersonalMemoryItem; matchedCount: number }> = []
    for (const item of allItems) {
      const itemTagSet = new Set(item.tags.map((t) => t.trim().toLowerCase()).filter(Boolean))
      let matchedCount = 0
      for (const ft of filterTags) {
        if (itemTagSet.has(ft)) matchedCount += 1
      }
      const passes = matchMode === 'all' ? matchedCount === filterTags.length : matchedCount > 0
      if (passes) ranked.push({ item, matchedCount })
    }

    ranked.sort(
      (a, b) =>
        b.matchedCount - a.matchedCount ||
        b.item.updatedAt.localeCompare(a.item.updatedAt) ||
        a.item.id.localeCompare(b.item.id)
    )

    const total = ranked.length
    const sliced = ranked.slice(0, limit)
    return {
      total,
      truncated: total > sliced.length,
      items: sliced.map(({ item }) => ({
        id: item.id,
        summary: normalizeMemorySummary(item.summary, item.title),
        ...(item.tags.length > 0 ? { tags: item.tags } : {})
      }))
    }
  }

  public async getMemoriesByIds(
    ids: readonly string[]
  ): Promise<{ memories: PersonalMemoryItem[]; notFoundIds: string[] }> {
    const allItems = await this.listMemories()
    const byId = new Map(allItems.map((item) => [item.id, item]))
    const requested: string[] = []
    const seen = new Set<string>()
    for (const raw of ids) {
      if (typeof raw !== 'string') continue
      const cleaned = raw.trim()
      if (!cleaned || seen.has(cleaned)) continue
      seen.add(cleaned)
      requested.push(cleaned)
      if (requested.length >= MEMORY_GET_BATCH_MAX) break
    }
    const memories: PersonalMemoryItem[] = []
    const notFoundIds: string[] = []
    for (const id of requested) {
      const found = byId.get(id)
      if (found) memories.push(found)
      else notFoundIds.push(id)
    }
    return { memories, notFoundIds }
  }

  public async addMemory(input: {
    id?: string
    title: string
    summary?: string
    content: string
    tags?: string[]
    createdAt?: string
    updatedAt?: string
  }): Promise<PersonalMemoryItem> {
    const title = input.title.trim().slice(0, 200)
    const content = input.content.trim().slice(0, 8000)
    if (!title) throw new Error('Personal memory title is required')
    if (!content) throw new Error('Personal memory content is required')

    return this.enqueue(async () => {
      const items = await this.readMemoriesUnlocked()
      const existingIds = new Set(items.map((x) => x.id))
      const now = new Date().toISOString()
      const created: PersonalMemoryItem = {
        id: input.id?.trim() || allocateShortPersonalId(existingIds),
        title,
        summary: normalizeMemorySummary(input.summary, title),
        content,
        tags: normalizeTags(input.tags),
        version: 1,
        createdAt: input.createdAt || now,
        updatedAt: input.updatedAt || now
      }
      const next = [created, ...items.filter((x) => x.id !== created.id)]
      await this.writeMemoriesUnlocked(next)
      return created
    })
  }

  public async patchMemory(
    id: string,
    patch: { title?: string; summary?: string; content?: string; tags?: string[] }
  ): Promise<PersonalMemoryItem | null> {
    return this.enqueue(async () => {
      const items = await this.readMemoriesUnlocked()
      const idx = items.findIndex((x) => x.id === id)
      if (idx === -1) return null
      const prev = items[idx]!
      const nextTitle = patch.title !== undefined ? patch.title.trim().slice(0, 200) : prev.title
      const nextContent = patch.content !== undefined ? patch.content.trim().slice(0, 8000) : prev.content
      if (!nextTitle || !nextContent) {
        throw new Error('Personal memory title and content cannot be empty')
      }
      const prevAutoSummary = normalizeMemorySummary(undefined, prev.title)
      const nextSummary =
        patch.summary !== undefined
          ? normalizeMemorySummary(patch.summary, nextTitle)
          : patch.title !== undefined && (!prev.summary || prev.summary === prevAutoSummary)
            ? normalizeMemorySummary(undefined, nextTitle)
            : normalizeMemorySummary(prev.summary, nextTitle)
      const prevVersion = typeof prev.version === 'number' && prev.version >= 1 ? prev.version : 1
      const revs = await this.readRevisionsUnlocked()
      const list = Array.isArray(revs.memories[id]) ? [...revs.memories[id]!] : []
      list.push({
        version: prevVersion,
        title: prev.title,
        summary: prev.summary,
        content: prev.content,
        tags: [...prev.tags],
        savedAt: prev.updatedAt
      })
      revs.memories[id] = list.slice(-MAX_LOCAL_REVISIONS)
      await this.writeRevisionsUnlocked(revs)

      const updated: PersonalMemoryItem = {
        ...prev,
        title: nextTitle,
        summary: nextSummary,
        content: nextContent,
        tags: patch.tags !== undefined ? normalizeTags(patch.tags) : prev.tags,
        version: prevVersion + 1,
        updatedAt: new Date().toISOString()
      }
      items[idx] = updated
      items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      await this.writeMemoriesUnlocked(items)
      return updated
    })
  }

  public async rollbackMemory(id: string, targetVersion?: number): Promise<PersonalMemoryItem | null> {
    return this.enqueue(async () => {
      const items = await this.readMemoriesUnlocked()
      const idx = items.findIndex((x) => x.id === id)
      if (idx === -1) return null
      const prev = items[idx]!
      const revs = await this.readRevisionsUnlocked()
      const history = Array.isArray(revs.memories[id]) ? revs.memories[id]! : []
      if (history.length === 0) return null
      const match =
        typeof targetVersion === 'number' && Number.isFinite(targetVersion)
          ? [...history].reverse().find((r) => r.version === targetVersion) ?? history.at(-1)!
          : history.at(-1)!
      const prevVersion = typeof prev.version === 'number' && prev.version >= 1 ? prev.version : 1
      const restored: PersonalMemoryItem = {
        ...prev,
        title: match.title,
        summary: normalizeMemorySummary(match.summary, match.title),
        content: match.content,
        tags: normalizeTags(match.tags),
        version: prevVersion + 1,
        updatedAt: new Date().toISOString()
      }
      items[idx] = restored
      items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      await this.writeMemoriesUnlocked(items)
      return restored
    })
  }

  public async removeMemory(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const items = await this.readMemoriesUnlocked()
      const next = items.filter((x) => x.id !== id)
      if (next.length === items.length) return false
      await this.writeMemoriesUnlocked(next)
      const revs = await this.readRevisionsUnlocked()
      if (id in revs.memories) {
        delete revs.memories[id]
        await this.writeRevisionsUnlocked(revs)
      }
      return true
    })
  }

  /**
   * Formats compact `<personal_preferences>` block (`<= maxChars`, default 500 chars)
   * for Enterprise direct chats Turn-1 Frozen Snapshot ONLY (NEVER group chats or bots).
   */
  public async formatPersonalPreferencesSnapshot(maxChars = 500): Promise<string | null> {
    const items = await this.listMemories()
    if (items.length === 0) return null
    const header = '<personal_preferences>\n'
    const footer = '\n</personal_preferences>'
    const note = 'Local preferences (team rules & mandatory skills take precedence):'
    const budget = maxChars - header.length - footer.length
    if (budget <= note.length + 12) return null

    const lines: string[] = [note]
    let used = note.length
    for (const item of items) {
      const cleanTitle = item.title.replace(/\s+/g, ' ').trim()
      const cleanContent = item.content.replace(/\s+/g, ' ').trim()
      let line = `- ${cleanTitle}: ${cleanContent}`
      if (line.length > 140) line = `${line.slice(0, 137)}...`
      const needed = 1 + line.length
      if (used + needed > budget) {
        const remaining = budget - used - 1
        if (lines.length === 1 && remaining >= 20) {
          lines.push(`${line.slice(0, remaining - 3)}...`)
        }
        break
      }
      lines.push(line)
      used += needed
    }
    if (lines.length <= 1) return null
    const result = `${header}${lines.join('\n')}${footer}`
    return result.length <= maxChars ? result : `${result.slice(0, maxChars - footer.length)}${footer}`
  }

  // ─── Personal Skills (100% local + mirror WITHOUT .tboat-managed.json) ───

  public async listSkills(): Promise<PersonalSkillItem[]> {
    await this.writeChain
    return this.readSkillsUnlocked()
  }

  private async readSkillsUnlocked(): Promise<PersonalSkillItem[]> {
    const dirs = await readdir(this.skillsRootDir, { withFileTypes: true }).catch(() => [])
    const revs = await this.readRevisionsUnlocked()
    const out: PersonalSkillItem[] = []
    for (const entry of dirs) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      if (!SAFE_SLUG_RE.test(entry.name)) continue
      const skillFile = path.join(this.skillsRootDir, entry.name, SKILL_FILENAME)
      try {
        const [raw, st] = await Promise.all([readFile(skillFile, 'utf8'), stat(skillFile)])
        const parsed = parseSkillMarkdown(entry.name, raw)
        const history = Array.isArray(revs.skills[entry.name]) ? revs.skills[entry.name]! : []
        const version = history.length > 0 ? history.at(-1)!.version + 1 : 1
        out.push({
          slug: entry.name,
          name: parsed.name,
          description: parsed.description,
          content: parsed.content,
          version,
          createdAt: st.birthtime.toISOString(),
          updatedAt: st.mtime.toISOString()
        })
      } catch {
        // skip unreadable skill dir
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.slug.localeCompare(b.slug))
  }

  public async getSkill(slug: string): Promise<PersonalSkillItem | null> {
    const safe = assertValidSlug(slug)
    const items = await this.listSkills()
    return items.find((s) => s.slug === safe) ?? null
  }

  public async upsertSkill(
    input: { slug?: string; name: string; description?: string; content: string },
    options?: { forceFlushAgy?: boolean }
  ): Promise<PersonalSkillItem> {
    const name = input.name.trim().slice(0, 160)
    if (!name) throw new Error('Personal skill name is required')
    const rawContent = input.content.trim()
    if (!rawContent) throw new Error('Personal skill content is required')
    const slug = input.slug?.trim() ? assertValidSlug(input.slug) : sanitizePersonalSkillSlug(name)
    const description = (input.description ?? '').trim().slice(0, 500)
    const formatted = formatSkillMarkdown(slug, name, description, rawContent)

    return this.enqueue(async () => {
      const skillPath = path.join(this.skillsRootDir, slug, SKILL_FILENAME)
      const revs = await this.readRevisionsUnlocked()
      const existingHistory = Array.isArray(revs.skills[slug]) ? [...revs.skills[slug]!] : []
      let nextVersion = existingHistory.length + 1
      if (await exists(skillPath)) {
        try {
          const prevRaw = await readFile(skillPath, 'utf8')
          const prevParsed = parseSkillMarkdown(slug, prevRaw)
          const prevVersion = existingHistory.length > 0 ? existingHistory.at(-1)!.version + 1 : 1
          existingHistory.push({
            version: prevVersion,
            name: prevParsed.name,
            description: prevParsed.description,
            content: prevParsed.content,
            savedAt: new Date().toISOString()
          })
          revs.skills[slug] = existingHistory.slice(-MAX_LOCAL_REVISIONS)
          await this.writeRevisionsUnlocked(revs)
          nextVersion = prevVersion + 1
        } catch {
          // best-effort revision snapshot
        }
      }
      await atomicWriteFile(skillPath, formatted)
      const st = await stat(skillPath)
      const parsed = parseSkillMarkdown(slug, formatted)
      const item: PersonalSkillItem = {
        slug,
        name: parsed.name,
        description: parsed.description,
        content: parsed.content,
        version: nextVersion,
        createdAt: st.birthtime.toISOString(),
        updatedAt: st.mtime.toISOString()
      }
      await this.mirrorSkillToTargetsUnlocked(slug, formatted, options?.forceFlushAgy === true)
      return item
    })
  }

  public async rollbackSkill(
    slug: string,
    targetVersion?: number,
    options?: { forceFlushAgy?: boolean }
  ): Promise<PersonalSkillItem | null> {
    const safe = assertValidSlug(slug)
    return this.enqueue(async () => {
      const revs = await this.readRevisionsUnlocked()
      const history = Array.isArray(revs.skills[safe]) ? [...revs.skills[safe]!] : []
      if (history.length === 0) return null
      const match =
        typeof targetVersion === 'number' && Number.isFinite(targetVersion)
          ? [...history].reverse().find((r) => r.version === targetVersion) ?? history.at(-1)!
          : history.at(-1)!
      const skillPath = path.join(this.skillsRootDir, safe, SKILL_FILENAME)
      const currentVersion = history.at(-1)!.version + 1
      if (await exists(skillPath)) {
        try {
          const curRaw = await readFile(skillPath, 'utf8')
          const curParsed = parseSkillMarkdown(safe, curRaw)
          history.push({
            version: currentVersion,
            name: curParsed.name,
            description: curParsed.description,
            content: curParsed.content,
            savedAt: new Date().toISOString()
          })
          revs.skills[safe] = history.slice(-MAX_LOCAL_REVISIONS)
          await this.writeRevisionsUnlocked(revs)
        } catch {
          // best-effort snapshot before rollback
        }
      }
      const formatted = formatSkillMarkdown(safe, match.name, match.description, match.content)
      await atomicWriteFile(skillPath, formatted)
      const st = await stat(skillPath)
      const parsed = parseSkillMarkdown(safe, formatted)
      const nextVersion = history.at(-1)!.version + 1
      await this.mirrorSkillToTargetsUnlocked(safe, formatted, options?.forceFlushAgy === true)
      return {
        slug: safe,
        name: parsed.name,
        description: parsed.description,
        content: parsed.content,
        version: nextVersion,
        createdAt: st.birthtime.toISOString(),
        updatedAt: st.mtime.toISOString()
      }
    })
  }

  public async removeSkill(slug: string): Promise<boolean> {
    const safe = assertValidSlug(slug)
    return this.enqueue(async () => {
      const skillDir = path.join(this.skillsRootDir, safe)
      if (!(await exists(skillDir))) return false
      await rm(skillDir, { recursive: true, force: true })
      const revs = await this.readRevisionsUnlocked()
      if (safe in revs.skills) {
        delete revs.skills[safe]
        await this.writeRevisionsUnlocked(revs)
      }
      await this.removeMirroredSkillFromTargetsUnlocked(safe)
      return true
    })
  }

  public hasDeferredAgyMirror(spaceKey?: string): boolean {
    if (spaceKey) return (this.deferredAgySlugsBySpace.get(spaceKey)?.size ?? 0) > 0
    return this.deferredAgySlugsBySpace.size > 0
  }

  public getDeferredAgySpaces(): string[] {
    return Array.from(this.deferredAgySlugsBySpace.keys())
  }

  private markDeferredAgySlug(spaceKey: string, slug: string): void {
    let set = this.deferredAgySlugsBySpace.get(spaceKey)
    if (!set) {
      set = new Set<string>()
      this.deferredAgySlugsBySpace.set(spaceKey, set)
    }
    set.add(slug)
  }

  private clearDeferredAgySlug(spaceKey: string, slug: string): void {
    const set = this.deferredAgySlugsBySpace.get(spaceKey)
    if (!set) return
    set.delete(slug)
    if (set.size === 0) {
      this.deferredAgySlugsBySpace.delete(spaceKey)
    }
  }

  public async syncSkillMirrors(options?: { forceFlushAgy?: boolean; spaceKey?: string }): Promise<boolean> {
    return this.enqueue(async () => {
      const skills = await this.readSkillsUnlocked()
      const targets = (this.getMirrorTargets?.() ?? []).filter(
        (t) => !options?.spaceKey || t.spaceKey === options.spaceKey
      )
      let flushedAgy = false
      for (const target of targets) {
        const allowAgy =
          options?.forceFlushAgy === true ||
          !this.canFlushAgySkills ||
          this.canFlushAgySkills(target.spaceKey)
        let changedTarget = false
        for (const skill of skills) {
          const formatted = formatSkillMarkdown(skill.slug, skill.name, skill.description, skill.content)
          const codexWritten = await this.writeUnmanagedMirrorFile(
            path.join(target.codexHomeDir, 'skills', skill.slug),
            formatted
          )
          if (codexWritten) changedTarget = true
          if (allowAgy) {
            const agyWritten = await this.writeUnmanagedMirrorFile(
              path.join(target.agyGeminiDir, 'config', 'skills', skill.slug),
              formatted
            )
            if (agyWritten) {
              changedTarget = true
              flushedAgy = true
            }
          } else {
            this.markDeferredAgySlug(target.spaceKey, skill.slug)
          }
        }
        if (allowAgy) {
          this.deferredAgySlugsBySpace.delete(target.spaceKey)
        } else if (skills.length > 0) {
          this.onDeferredAgyMirror?.(target.spaceKey)
        }
        if (changedTarget) {
          this.onSkillsChanged?.(target.spaceKey)
        }
      }
      return flushedAgy
    })
  }

  public async flushDeferredAgyMirrors(options?: { forceFlushAgy?: boolean; spaceKey?: string }): Promise<boolean> {
    if (!options?.forceFlushAgy && !this.hasDeferredAgyMirror(options?.spaceKey)) return false
    return this.syncSkillMirrors(options)
  }

  private async writeUnmanagedMirrorFile(skillDir: string, content: string): Promise<boolean> {
    // NEVER touch team-managed skill directories (which contain .tboat-managed.json)
    if (await exists(path.join(skillDir, TEAM_MANAGED_MARKER))) {
      return false
    }
    const targetFile = path.join(skillDir, SKILL_FILENAME)
    const prev = await readFile(targetFile, 'utf8').catch(() => null)
    if (prev === content) return false
    await atomicWriteFile(targetFile, content)
    return true
  }

  private async removeUnmanagedMirrorDir(skillDir: string): Promise<boolean> {
    if (!(await exists(skillDir))) return false
    if (await exists(path.join(skillDir, TEAM_MANAGED_MARKER))) {
      return false
    }
    await rm(skillDir, { recursive: true, force: true })
    return true
  }

  private async mirrorSkillToTargetsUnlocked(
    slug: string,
    formattedContent: string,
    forceFlushAgy: boolean
  ): Promise<void> {
    const targets = this.getMirrorTargets?.() ?? []
    for (const target of targets) {
      let changed = false
      const codexWritten = await this.writeUnmanagedMirrorFile(
        path.join(target.codexHomeDir, 'skills', slug),
        formattedContent
      )
      if (codexWritten) changed = true

      const allowAgy =
        forceFlushAgy || !this.canFlushAgySkills || this.canFlushAgySkills(target.spaceKey)
      if (allowAgy) {
        const agyWritten = await this.writeUnmanagedMirrorFile(
          path.join(target.agyGeminiDir, 'config', 'skills', slug),
          formattedContent
        )
        if (agyWritten) changed = true
        // Only clear THIS slug from deferred set (never drop other previously deferred skills on this space!)
        this.clearDeferredAgySlug(target.spaceKey, slug)
      } else {
        this.markDeferredAgySlug(target.spaceKey, slug)
        this.onDeferredAgyMirror?.(target.spaceKey)
      }
      if (changed) {
        this.onSkillsChanged?.(target.spaceKey)
      }
    }
  }

  private async removeMirroredSkillFromTargetsUnlocked(slug: string): Promise<void> {
    const targets = this.getMirrorTargets?.() ?? []
    for (const target of targets) {
      let changed = false
      if (await this.removeUnmanagedMirrorDir(path.join(target.codexHomeDir, 'skills', slug))) {
        changed = true
      }
      // Deletion/revocation of a personal skill flushes immediately on AGY too
      if (await this.removeUnmanagedMirrorDir(path.join(target.agyGeminiDir, 'config', 'skills', slug))) {
        changed = true
      }
      this.clearDeferredAgySlug(target.spaceKey, slug)
      if (changed) {
        this.onSkillsChanged?.(target.spaceKey)
      }
    }
    for (const spaceKey of Array.from(this.deferredAgySlugsBySpace.keys())) {
      this.clearDeferredAgySlug(spaceKey, slug)
    }
  }

  // ─── One-time legacy server private memory migration ──────────────────────

  private async readMigrationStateUnlocked(): Promise<MigrationStateFile> {
    try {
      const raw = await readFile(this.migrationsFilePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<MigrationStateFile> | null
      return {
        legacyServerPrivateMigrated:
          parsed?.legacyServerPrivateMigrated && typeof parsed.legacyServerPrivateMigrated === 'object'
            ? parsed.legacyServerPrivateMigrated
            : {}
      }
    } catch {
      return { legacyServerPrivateMigrated: {} }
    }
  }

  public async isLegacyServerPrivateMigrated(accountKey: string): Promise<boolean> {
    await this.writeChain
    const state = await this.readMigrationStateUnlocked()
    return Boolean(state.legacyServerPrivateMigrated[accountKey])
  }

  public async markLegacyServerPrivateMigrated(accountKey: string, importedCount: number): Promise<void> {
    await this.enqueue(async () => {
      const state = await this.readMigrationStateUnlocked()
      state.legacyServerPrivateMigrated[accountKey] = {
        migratedAt: new Date().toISOString(),
        importedCount
      }
      await atomicWriteFile(this.migrationsFilePath, `${JSON.stringify(state, null, 2)}\n`)
    })
  }

  public async importLegacyPrivateMemories(
    rows: Array<{
      id?: string
      title: string
      summary?: string
      content: string
      tags?: string[]
      createdAt?: string
      updatedAt?: string
    }>
  ): Promise<number> {
    if (!Array.isArray(rows) || rows.length === 0) return 0
    return this.enqueue(async () => {
      const existing = await this.readMemoriesUnlocked()
      const existingIds = new Set(existing.map((m) => m.id))
      const existingSignatures = new Set(
        existing.map((m) => `${m.title.trim().toLowerCase()}\0${m.content.trim().toLowerCase()}`)
      )
      let imported = 0
      const now = new Date().toISOString()
      for (const row of rows) {
        const title = (row.title || '').trim().slice(0, 200)
        const content = (row.content || '').trim().slice(0, 8000)
        if (!title || !content) continue
        const id = row.id?.trim() || allocateShortPersonalId(existingIds)
        const sig = `${title.toLowerCase()}\0${content.toLowerCase()}`
        if (existingIds.has(id) || existingSignatures.has(sig)) continue
        existingIds.add(id)
        existingSignatures.add(sig)
        existing.push({
          id,
          title,
          summary: normalizeMemorySummary(row.summary, title),
          content,
          tags: normalizeTags(row.tags),
          createdAt: row.createdAt || now,
          updatedAt: row.updatedAt || now
        })
        imported += 1
      }
      if (imported > 0) {
        existing.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
        await this.writeMemoriesUnlocked(existing)
      }
      return imported
    })
  }
}
