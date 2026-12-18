import type { ComputerSnapshotData, ComputerSnapshotTreeDiffMeta } from './types.js'

export const ELEMENT_LINE_RE = /^(\t*)(\d+)(?= |$)/u
export const TOP_LEVEL_TRUNCATION_RE = /^\.\.\. \d+ more not shown\b/u
export const DISABLED_TRAIT_RE =
  /^\t*\d+ (?:secure text field|search field|text field|text area|radio button|popup button|combo box|menu button|tab group|web area|scroll area|scroll bar|menu bar item|menu item|menu bar|disclosure triangle|static text|split group|layout area|layout item|color well|progress indicator|value indicator|[a-z][a-zA-Z0-9_-]*) \((?:(?:selected|expanded|settable), )*disabled(?:, (?:selected|expanded|settable))*\)(?= |$)/u

const FOOTER_START_RE =
  /^(?:Selected text: |The focused UI element is |No UI element (?:is currently|inside this one is) focused\.)/

export interface ParsedTreeElement {
  index: number
  depth: number
  parentIndex: number | null
  lines: string[]
}

export interface ParsedAccessibilityTree {
  header: string[]
  elements: ParsedTreeElement[]
  truncation: string[]
  footer: string[]
}

export interface TreeDiffResult {
  treeText: string
  treeDiff: ComputerSnapshotTreeDiffMeta
}

export interface TreeDiffCacheOptions {
  maxEntries?: number
  ttlMs?: number
  now?: () => number
}

interface TreeDiffCacheEntry {
  windowKey: string
  snapshotId: string
  treeText: string
  createdAtMs: number
}

export function parseAccessibilityTree(treeText: string): ParsedAccessibilityTree {
  const normalized = treeText.replace(/\r\n/g, '\n')
  const rawLines = normalized.split('\n')

  const firstElemIdx = rawLines.findIndex((line) => ELEMENT_LINE_RE.test(line))
  if (firstElemIdx === -1) {
    return {
      header: trimEdgeBlankLines(rawLines),
      elements: [],
      truncation: [],
      footer: []
    }
  }

  const header = trimTrailingBlankLines(rawLines.slice(0, firstElemIdx))

  // Locate the last line matching ELEMENT_LINE_RE so we can cleanly separate trailing truncation and footer blocks.
  let lastElemIdx = firstElemIdx
  for (let i = rawLines.length - 1; i >= firstElemIdx; i -= 1) {
    if (ELEMENT_LINE_RE.test(rawLines[i]!)) {
      lastElemIdx = i
      break
    }
  }

  let bodyEndIdx = rawLines.length
  let tailStartIdx = rawLines.length

  // Scan after the last element line for a top-level truncation notice, blank separator, or explicit footer marker.
  for (let i = lastElemIdx + 1; i < rawLines.length; i += 1) {
    const line = rawLines[i]!
    if (TOP_LEVEL_TRUNCATION_RE.test(line) || FOOTER_START_RE.test(line)) {
      bodyEndIdx = i
      tailStartIdx = i
      break
    }
    if (line.trim() === '') {
      const remaining = trimLeadingBlankLines(rawLines.slice(i + 1))
      if (remaining.length > 0) {
        bodyEndIdx = i
        tailStartIdx = i + 1
      } else {
        bodyEndIdx = i
      }
      break
    }
  }

  const bodyLines = rawLines.slice(firstElemIdx, bodyEndIdx)
  const tailLines = trimEdgeBlankLines(rawLines.slice(tailStartIdx))
  const truncation: string[] = []
  let footerOffset = 0
  while (footerOffset < tailLines.length && TOP_LEVEL_TRUNCATION_RE.test(tailLines[footerOffset]!)) {
    truncation.push(tailLines[footerOffset]!)
    footerOffset += 1
  }
  const footer = trimLeadingBlankLines(tailLines.slice(footerOffset))

  const elements: ParsedTreeElement[] = []
  let current: ParsedTreeElement | null = null

  for (const line of bodyLines) {
    const match = ELEMENT_LINE_RE.exec(line)
    if (match) {
      current = {
        index: Number(match[2]),
        depth: match[1]!.length,
        parentIndex: null,
        lines: [line]
      }
      elements.push(current)
    } else if (TOP_LEVEL_TRUNCATION_RE.test(line)) {
      truncation.push(line)
    } else if (current) {
      current.lines.push(line)
    }
  }

  // Trim trailing empty lines attached to each element block (keep intentional continuation/omission lines).
  for (const el of elements) {
    while (el.lines.length > 1 && el.lines[el.lines.length - 1]!.trim() === '') {
      el.lines.pop()
    }
  }

  // Compute parent chain from indentation depth.
  const stack: Array<{ index: number; depth: number }> = []
  for (const el of elements) {
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= el.depth) {
      stack.pop()
    }
    el.parentIndex = stack.length > 0 ? stack[stack.length - 1]!.index : null
    stack.push({ index: el.index, depth: el.depth })
  }

  return { header, elements, truncation, footer }
}

function trimLeadingBlankLines(lines: string[]): string[] {
  let start = 0
  while (start < lines.length && lines[start]!.trim() === '') start += 1
  return lines.slice(start)
}

function trimTrailingBlankLines(lines: string[]): string[] {
  let end = lines.length
  while (end > 0 && lines[end - 1]!.trim() === '') end -= 1
  return lines.slice(0, end)
}

function trimEdgeBlankLines(lines: string[]): string[] {
  return trimTrailingBlankLines(trimLeadingBlankLines(lines))
}

function assembleSections(header: string[], body: string[], footer: string[]): string {
  const sections: string[] = []
  if (header.length > 0) sections.push(header.join('\n'))
  if (body.length > 0) sections.push(body.join('\n'))
  if (footer.length > 0) sections.push(footer.join('\n'))
  return sections.join('\n\n')
}

export function formatIndexRanges(sortedIndices: number[]): string {
  if (sortedIndices.length === 0) return ''
  const parts: string[] = []
  let start = sortedIndices[0]!
  let prev = start
  for (let i = 1; i < sortedIndices.length; i += 1) {
    const val = sortedIndices[i]!
    if (val === prev + 1) {
      prev = val
    } else {
      parts.push(start === prev ? String(start) : `${start}-${prev}`)
      start = val
      prev = val
    }
  }
  parts.push(start === prev ? String(start) : `${start}-${prev}`)
  return parts.join(', ')
}

/**
 * Exact Orca treeDiff algorithm (#30 §2.5):
 * - Parses prev & next accessibility trees via `/^(\t*)(\d+)(?= |$)/u`
 * - Falls back to full tree (returns null) on empty trees, additions, reorders, moves, parent changes
 * - Emits `~ <line>` for changed elements and `- a, b-c` coalesced ranges for removed indexes
 * - Emits "No change in the accessibility tree since the previous snapshot." when unchanged
 * - Enforces >50% size guard against `nextText.length`
 */
export function computeTreeDiff(
  prevText: string,
  nextText: string,
  baseSnapshotId: string
): TreeDiffResult | null {
  const prev = parseAccessibilityTree(prevText)
  const next = parseAccessibilityTree(nextText)

  if (prev.elements.length === 0 || next.elements.length === 0) {
    return null
  }

  const nextIndexSet = new Set<number>()
  for (const el of next.elements) {
    if (nextIndexSet.has(el.index)) {
      return null
    }
    nextIndexSet.add(el.index)
  }

  const survivors: ParsedTreeElement[] = []
  const removedIndices: number[] = []
  for (const el of prev.elements) {
    if (nextIndexSet.has(el.index)) {
      survivors.push(el)
    } else {
      removedIndices.push(el.index)
    }
  }

  // Full-tree fallback on additions, reorders, moves, or parent-chain changes.
  if (survivors.length !== next.elements.length) {
    return null
  }
  for (let i = 0; i < next.elements.length; i += 1) {
    const a = survivors[i]!
    const b = next.elements[i]!
    if (a.index !== b.index || a.depth !== b.depth || a.parentIndex !== b.parentIndex) {
      return null
    }
  }

  let changedCount = 0
  const diffLines: string[] = []
  for (let i = 0; i < next.elements.length; i += 1) {
    const prevEl = survivors[i]!
    const nextEl = next.elements[i]!
    if (prevEl.lines.join('\n') !== nextEl.lines.join('\n')) {
      changedCount += 1
      for (const line of nextEl.lines) {
        diffLines.push(`~ ${line}`)
      }
    }
  }

  removedIndices.sort((a, b) => a - b)
  if (removedIndices.length > 0) {
    diffLines.push(`- ${formatIndexRanges(removedIndices)}`)
  }

  const bodyLines =
    changedCount === 0 && removedIndices.length === 0
      ? ['No change in the accessibility tree since the previous snapshot.']
      : [
          'Changes since the previous snapshot (~ changed, - removed). Unchanged elements are omitted and keep their indexes.',
          ...diffLines
        ]

  const rendered = assembleSections(next.header, [...bodyLines, ...next.truncation], next.footer)

  // Size guard: discard diff if larger than 50% of the full next tree.
  if (rendered.length > nextText.length * 0.5) {
    return null
  }

  return {
    treeText: rendered,
    treeDiff: {
      baseSnapshotId,
      changed: changedCount,
      added: 0,
      removed: removedIndices.length
    }
  }
}

export function elementSearchText(element: ParsedTreeElement): string {
  const first = element.lines[0]?.replace(/^\t*\d+(?: |$)/u, '') ?? ''
  if (element.lines.length <= 1) return first
  return [first, ...element.lines.slice(1)].join('\n')
}

export function findMatchingElements(
  treeText: string,
  query: string
): { parsed: ParsedAccessibilityTree; matches: ParsedTreeElement[] } {
  const parsed = parseAccessibilityTree(treeText)
  const needle = query.trim().toLowerCase()
  if (!needle) {
    return { parsed, matches: parsed.elements }
  }
  const matches = parsed.elements.filter((el) =>
    elementSearchText(el).toLowerCase().includes(needle)
  )
  return { parsed, matches }
}

export function isParsedElementDisabled(
  element: ParsedTreeElement,
  disabledIndexes?: ReadonlySet<number> | number[]
): boolean {
  if (disabledIndexes !== undefined) {
    return Array.isArray(disabledIndexes)
      ? disabledIndexes.includes(element.index)
      : disabledIndexes.has(element.index)
  }
  return DISABLED_TRAIT_RE.test(element.lines[0] ?? '')
}

export interface FilterTreeOptions {
  query?: string
  maxElements?: number
}

/**
 * Ancestor-preserving query / max-elements filter matching Orca's CLI `--query` / `--max-elements` (#30 §2.4).
 * - Case-insensitive substring match against element text minus leading `<tabs><index> `
 * - Retains full ancestor chain for each match, clipping non-matching ancestors to their first line
 * - Prepends match summary note
 */
export function filterTreeByQuery(treeText: string, options: FilterTreeOptions): string {
  const query = options.query?.trim() ?? ''
  const maxElements =
    typeof options.maxElements === 'number' && Number.isFinite(options.maxElements) && options.maxElements > 0
      ? Math.floor(options.maxElements)
      : undefined

  if (!query && maxElements === undefined) {
    return treeText
  }

  const parsed = parseAccessibilityTree(treeText)
  if (parsed.elements.length === 0) {
    if (query) {
      return assembleSections(parsed.header, [`No elements match "${query}".`], parsed.footer)
    }
    return treeText
  }

  if (!query && maxElements !== undefined) {
    if (parsed.elements.length <= maxElements) {
      return treeText
    }
    const kept = parsed.elements.slice(0, maxElements)
    const omitted = parsed.elements.length - maxElements
    const bodyLines: string[] = []
    for (const el of kept) {
      bodyLines.push(...el.lines)
    }
    bodyLines.push(`... ${omitted} more not shown (max-elements limit)`)
    if (parsed.truncation.length > 0) {
      bodyLines.push(...parsed.truncation)
    }
    return assembleSections(parsed.header, bodyLines, parsed.footer)
  }

  const needle = query.toLowerCase()
  const total = parsed.elements.length
  const allMatches = parsed.elements.filter((el) =>
    elementSearchText(el).toLowerCase().includes(needle)
  )

  if (allMatches.length === 0) {
    return assembleSections(
      parsed.header,
      [`No elements match "${query}".`, ...parsed.truncation],
      parsed.footer
    )
  }

  const shownMatches =
    maxElements !== undefined && allMatches.length > maxElements
      ? allMatches.slice(0, maxElements)
      : allMatches

  const byIndex = new Map<number, ParsedTreeElement>()
  for (const el of parsed.elements) {
    byIndex.set(el.index, el)
  }

  const matchedIndexSet = new Set<number>(shownMatches.map((el) => el.index))
  const includedIndexSet = new Set<number>()

  for (const match of shownMatches) {
    includedIndexSet.add(match.index)
    let parentIdx = match.parentIndex
    const seen = new Set<number>([match.index])
    while (parentIdx !== null && !seen.has(parentIdx)) {
      seen.add(parentIdx)
      includedIndexSet.add(parentIdx)
      parentIdx = byIndex.get(parentIdx)?.parentIndex ?? null
    }
  }

  const summaryNote =
    shownMatches.length < allMatches.length
      ? `${allMatches.length} of ${total} elements match "${query}"; showing first ${shownMatches.length} with their ancestors.`
      : `${allMatches.length} of ${total} elements match "${query}"; showing ${shownMatches.length} with their ancestors.`

  const bodyLines: string[] = [summaryNote]
  for (const el of parsed.elements) {
    if (!includedIndexSet.has(el.index)) continue
    if (matchedIndexSet.has(el.index)) {
      bodyLines.push(...el.lines)
    } else if (el.lines[0] !== undefined) {
      // Non-matching ancestors are clipped to their first line.
      bodyLines.push(el.lines[0])
    }
  }

  if (parsed.truncation.length > 0) {
    bodyLines.push(...parsed.truncation)
  }

  return assembleSections(parsed.header, bodyLines, parsed.footer)
}

export class TreeDiffCache {
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, TreeDiffCacheEntry>()

  constructor(options?: TreeDiffCacheOptions) {
    this.maxEntries = options?.maxEntries ?? 32
    this.ttlMs = options?.ttlMs ?? 120_000
    this.now = options?.now ?? (() => Date.now())
  }

  get size(): number {
    this.pruneExpired()
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
  }

  private buildNamespace(session?: string, worktree?: string): string {
    if (session && session.trim()) return `session:${session.trim()}`
    if (worktree && worktree.trim()) return `worktree:${worktree.trim()}`
    return 'default'
  }

  private buildKey(
    pid: number,
    session?: string,
    worktree?: string,
    rootElementIndex?: number
  ): string {
    const ns = this.buildNamespace(session, worktree)
    const scope = rootElementIndex !== undefined ? `\0root:${rootElementIndex}` : ''
    return `${ns}\0${pid}${scope}`
  }

  private buildWindowKey(snapshot: ComputerSnapshotData): string {
    if (snapshot.window.id !== null && snapshot.window.id !== undefined) {
      return `id:${snapshot.window.id}`
    }
    if (snapshot.window.index !== null && snapshot.window.index !== undefined) {
      return `index:${snapshot.window.index}`
    }
    return 'window'
  }

  private pruneExpired(): void {
    const currentNow = this.now()
    for (const [key, entry] of this.entries) {
      if (currentNow - entry.createdAtMs > this.ttlMs) {
        this.entries.delete(key)
      }
    }
  }

  private put(key: string, entry: TreeDiffCacheEntry): void {
    if (this.entries.has(key)) {
      this.entries.delete(key)
    }
    this.entries.set(key, entry)
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  /**
   * Records the full snapshot tree in the LRU cache and, when `enableDiff` is true and a valid
   * same-window baseline exists, returns a copy of `snapshot` with `treeText` replaced by the
   * compact diff and `treeDiff` populated.
   */
  applyAndRecord(
    snapshot: ComputerSnapshotData,
    options: {
      enableDiff: boolean
      session?: string
      worktree?: string
    }
  ): ComputerSnapshotData {
    this.pruneExpired()
    const currentNow = this.now()
    const key = this.buildKey(
      snapshot.app.pid,
      options.session,
      options.worktree,
      snapshot.rootElementIndex
    )
    const windowKey = this.buildWindowKey(snapshot)
    const previous = this.entries.get(key)
    const hasFreshPrevious =
      previous !== undefined && currentNow - previous.createdAtMs <= this.ttlMs

    // Always store the full next tree as the new baseline.
    this.put(key, {
      windowKey,
      snapshotId: snapshot.id,
      treeText: snapshot.treeText,
      createdAtMs: currentNow
    })

    if (!options.enableDiff || !hasFreshPrevious || previous.windowKey !== windowKey) {
      return snapshot
    }

    const diff = computeTreeDiff(previous.treeText, snapshot.treeText, previous.snapshotId)
    if (!diff) {
      return snapshot
    }

    return {
      ...snapshot,
      treeText: diff.treeText,
      treeDiff: diff.treeDiff
    }
  }
}
