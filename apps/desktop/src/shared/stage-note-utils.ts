import type {
  StageNoteSection,
  StageNoteStandardSectionKey,
  StageWorkRole
} from './types.js'

export interface StageNoteSectionDefault {
  key: StageNoteStandardSectionKey
  title: string
  order: number
}

export const STAGE_NOTE_AGENT_MAX_TOTAL_CHARS = 8_000
export const STAGE_NOTE_USER_MAX_TOTAL_CHARS = 16_000

export const STAGE_NOTE_SECTION_ORDER: readonly StageNoteStandardSectionKey[] = [
  'summary',
  'decisions',
  'changes',
  'contracts',
  'verification',
  'risks',
  'notes'
] as const

export const STAGE_NOTE_SECTION_DEFAULTS: Record<
  StageNoteStandardSectionKey,
  StageNoteSectionDefault
> = {
  summary: { key: 'summary', title: '当前结论与状态', order: 0 },
  decisions: { key: 'decisions', title: '最终方案与约束', order: 1 },
  changes: { key: 'changes', title: '代码与接口变更', order: 2 },
  contracts: { key: 'contracts', title: '接口与数据结构', order: 3 },
  verification: { key: 'verification', title: '验证结论', order: 4 },
  risks: { key: 'risks', title: '阻塞项与待办', order: 5 },
  notes: { key: 'notes', title: '补充说明', order: 6 }
}

const SECTION_ALIAS_MAP: Record<string, StageNoteStandardSectionKey> = {
  // summary
  summary: 'summary',
  overview: 'summary',
  conclusion: 'summary',
  conclusions: 'summary',
  progress: 'summary',
  status: 'summary',
  highlight: 'summary',
  highlights: 'summary',
  'stage-summary': 'summary',
  当前结论与状态: 'summary',
  当前结论: 'summary',
  状态与结论: 'summary',
  阶段进展与结论: 'summary',
  阶段进展: 'summary',
  阶段结论: 'summary',
  进展与结论: 'summary',
  总结: 'summary',
  结论: 'summary',
  进展: 'summary',
  概述: 'summary',

  // changes
  change: 'changes',
  changes: 'changes',
  diff: 'changes',
  diffs: 'changes',
  modification: 'changes',
  modifications: 'changes',
  implementation: 'changes',
  impl: 'changes',
  'key-changes': 'changes',
  'code-changes': 'changes',
  代码与接口变更: 'changes',
  交付变更: 'changes',
  代码与交付: 'changes',
  关键变更: 'changes',
  主要变更: 'changes',
  代码变更: 'changes',
  变更: 'changes',
  改动: 'changes',
  实现变更: 'changes',

  // contracts
  contract: 'contracts',
  contracts: 'contracts',
  api: 'contracts',
  apis: 'contracts',
  schema: 'contracts',
  schemas: 'contracts',
  interface: 'contracts',
  interfaces: 'contracts',
  protocol: 'contracts',
  protocols: 'contracts',
  endpoint: 'contracts',
  endpoints: 'contracts',
  'api-contract': 'contracts',
  'api-contracts': 'contracts',
  'data-model': 'contracts',
  接口与数据结构: 'contracts',
  接口与契约: 'contracts',
  数据结构: 'contracts',
  接口变更: 'contracts',
  接口定义: 'contracts',
  接口: 'contracts',
  契约: 'contracts',

  // verification
  verification: 'verification',
  verify: 'verification',
  verified: 'verification',
  test: 'verification',
  tests: 'verification',
  testing: 'verification',
  qa: 'verification',
  check: 'verification',
  checks: 'verification',
  validation: 'verification',
  regression: 'verification',
  acceptance: 'verification',
  'test-results': 'verification',
  'qa-verification': 'verification',
  验证结论: 'verification',
  验收结论: 'verification',
  测试与验证: 'verification',
  测试验证: 'verification',
  验证结果: 'verification',
  测试结果: 'verification',
  测试记录: 'verification',
  自测与验证: 'verification',
  测试: 'verification',
  验证: 'verification',
  验收: 'verification',
  回归: 'verification',

  // risks
  risk: 'risks',
  risks: 'risks',
  todo: 'risks',
  todos: 'risks',
  caveat: 'risks',
  caveats: 'risks',
  blocker: 'risks',
  blockers: 'risks',
  issue: 'risks',
  issues: 'risks',
  followup: 'risks',
  'follow-up': 'risks',
  'follow-ups': 'risks',
  'open-issues': 'risks',
  'known-issues': 'risks',
  'risks-and-todos': 'risks',
  阻塞项与待办: 'risks',
  阻塞与待办: 'risks',
  阻塞项: 'risks',
  风险与待办: 'risks',
  风险和待办: 'risks',
  风险与遗留: 'risks',
  遗留问题: 'risks',
  注意事项: 'risks',
  已知风险: 'risks',
  风险: 'risks',
  待办: 'risks',

  // decisions
  decision: 'decisions',
  decisions: 'decisions',
  design: 'decisions',
  architecture: 'decisions',
  arch: 'decisions',
  'key-decisions': 'decisions',
  'design-decisions': 'decisions',
  最终方案与约束: 'decisions',
  最终方案: 'decisions',
  方案与约束: 'decisions',
  关键决策: 'decisions',
  设计决策: 'decisions',
  技术决策: 'decisions',
  方案决策: 'decisions',
  决策: 'decisions',
  设计方案: 'decisions',

  // notes
  note: 'notes',
  notes: 'notes',
  misc: 'notes',
  other: 'notes',
  extra: 'notes',
  additional: 'notes',
  context: 'notes',
  补充说明: 'notes',
  补充信息: 'notes',
  补充: 'notes',
  备注: 'notes',
  说明: 'notes'
}

export function isStandardSectionKey(key: string): key is StageNoteStandardSectionKey {
  return Object.prototype.hasOwnProperty.call(STAGE_NOTE_SECTION_DEFAULTS, key)
}

export function getDefaultSectionTitle(key: string): string {
  const normalized = normalizeSectionKey(key)
  if (isStandardSectionKey(normalized)) {
    return STAGE_NOTE_SECTION_DEFAULTS[normalized].title
  }
  return key.trim() || STAGE_NOTE_SECTION_DEFAULTS.notes.title
}

function stripHeadingDecorations(raw: string): string {
  return raw
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .replace(/\s+#{1,6}$/, '')
    .replace(/^(?:\(\d+\)|\d+[.)、])\s*/, '')
    .trim()
}

export function normalizeSectionKey(raw: string): string {
  if (typeof raw !== 'string') return 'notes'
  const stripped = stripHeadingDecorations(raw).toLowerCase()
  if (!stripped) return 'notes'

  const exactDirect = SECTION_ALIAS_MAP[stripped]
  if (exactDirect) return exactDirect

  const compact = stripped
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/_+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')

  if (!compact) return 'notes'

  const aliasMatch = SECTION_ALIAS_MAP[compact]
  if (aliasMatch) return aliasMatch

  const underscoreCompact = compact.replace(/-/g, '')
  const compactMatch = SECTION_ALIAS_MAP[underscoreCompact]
  if (compactMatch) return compactMatch

  return compact.slice(0, 64) || 'notes'
}

// Explicit multi-word or unambiguous role patterns evaluated before broad single-keyword fallbacks
const EXPLICIT_CODE_DEV_RE =
  /(?:测试开发|测开|前端开发|后端开发|全栈开发|客户端开发|移动端开发|桌面端开发|服务端开发|鸿蒙开发|ios\s*开发|android\s*开发|小程序开发|代码修复|缺陷修复|bug\s*修复|\bsdet\b|\bbugfix\b|\bhotfix\b)/i

const EXPLICIT_DESIGN_REVIEW_RE =
  /(?:代码评审|code\s*review|pr\s*review|方案设计|技术方案|架构设计|接口设计|需求分析|需求评审|产品设计|交互设计|ui\s*设计|视觉设计|原型设计|排查定位|问题排查|故障排查|根因分析|故障调查|问题调查|\btech\s*spec\b|\bsystem\s*design\b)/i

const QA_ROLE_RE =
  /(?:联调测试|回归测试|功能测试|集成测试|冒烟测试|性能测试|压力测试|安全测试|自动化测试|测试验收|测试验证|回归验证|验收测试|质量验收|测试|验收|回归|质检|\bqa\b|\bqe\b|\be2e\b|\buat\b|\bverify\b|\bverification\b|\bregression\b|\bacceptance\b|\btest(?:ing|s)?\b)/i

const DESIGN_ROLE_RE =
  /(?:方案设计|方案|产品|\bprd\b|需求分析|规划|排查定位|排查|定位|调查|评审|调研|设计|原型|架构|\bdesign\b|\bplan(?:ning)?\b|\binvestigat(?:e|ion)\b|\breview\b|\bspec(?:ification)?\b|\barchitect(?:ure)?\b|\bproduct\b|\banalysis\b|\bresearch\b|\btriage\b)/i

const CODE_ROLE_RE =
  /(?:后端|前端|全栈|开发|代码修复|编码|实现|重构|修复|研发|鸿蒙|harmonyos|\bios\b|\bandroid\b|移动端|桌面端|客户端|服务端|小程序|\bbackend\b|\bfrontend\b|\bfullstack\b|\bfix(?:es|ing)?\b|\bbuild(?:ing)?\b|\bimplement(?:ation)?\b|\bdev(?:elop(?:ment)?)?\b|\bcode\b|\bcoding\b|\brefactor(?:ing)?\b|\bengineer(?:ing)?\b|\bmobile\b|\bdesktop\b)/i

function classifyRoleText(text: string): StageWorkRole {
  const trimmed = text.trim()
  if (!trimmed) return 'general'

  if (EXPLICIT_CODE_DEV_RE.test(trimmed)) return 'code'
  if (EXPLICIT_DESIGN_REVIEW_RE.test(trimmed)) return 'design'
  if (QA_ROLE_RE.test(trimmed)) return 'qa'
  if (DESIGN_ROLE_RE.test(trimmed)) return 'design'
  if (CODE_ROLE_RE.test(trimmed)) return 'code'
  return 'general'
}

export function inferStageWorkRole(
  stageName?: string | null,
  handoffPromptHint?: string | null
): StageWorkRole {
  if (stageName && stageName.trim()) {
    const byStageName = classifyRoleText(stageName)
    if (byStageName !== 'general') {
      return byStageName
    }
  }
  if (handoffPromptHint && handoffPromptHint.trim()) {
    const byHint = classifyRoleText(handoffPromptHint)
    if (byHint !== 'general') {
      return byHint
    }
  }
  return 'general'
}

export function shouldDefaultIncludeCodeDiff(role: StageWorkRole): boolean {
  return role === 'code' || role === 'general'
}

function sanitizeHeadingTitle(title: string, fallbackKey: string): string {
  const singleLine = title
    .replace(/\r?\n+/g, ' ')
    .replace(/^#{1,6}\s+/, '')
    .trim()
  return singleLine || getDefaultSectionTitle(fallbackKey)
}

export function insertOrUpdateSection(
  sections: StageNoteSection[],
  nextSection: StageNoteSection
): StageNoteSection[] {
  const existingIdx = sections.findIndex((s) => s.key === nextSection.key)
  if (existingIdx >= 0) {
    const updated = sections.slice()
    updated[existingIdx] = nextSection
    return updated
  }

  const updated = sections.slice()
  if (isStandardSectionKey(nextSection.key)) {
    const targetOrder = STAGE_NOTE_SECTION_DEFAULTS[nextSection.key].order
    const insertIdx = updated.findIndex(
      (s) => isStandardSectionKey(s.key) && STAGE_NOTE_SECTION_DEFAULTS[s.key].order > targetOrder
    )
    if (insertIdx >= 0) {
      updated.splice(insertIdx, 0, nextSection)
      return updated
    }
  }

  updated.push(nextSection)
  return updated
}

export function renderStageNoteMarkdown(sections: StageNoteSection[]): string {
  const blocks: string[] = []
  for (const section of sections) {
    const content = section.content.replace(/\r\n/g, '\n').trim()
    if (!content) continue
    const title = sanitizeHeadingTitle(section.title, section.key)
    blocks.push(`## ${title}\n\n${content}`)
  }
  return blocks.join('\n\n')
}

export function parseStageNoteMarkdown(
  markdown: string,
  existingSections: StageNoteSection[] = [],
  nowIso: string = new Date().toISOString()
): StageNoteSection[] {
  const normalized = markdown.replace(/\r\n/g, '\n')
  if (!normalized.trim()) return []

  const existingByKey = new Map<string, StageNoteSection>()
  const existingByTitleLower = new Map<string, StageNoteSection>()
  for (const sec of existingSections) {
    existingByKey.set(sec.key, sec)
    const lowerTitle = sec.title.trim().toLowerCase()
    if (lowerTitle && !existingByTitleLower.has(lowerTitle)) {
      existingByTitleLower.set(lowerTitle, sec)
    }
  }

  const lines = normalized.split('\n')
  const preambleLines: string[] = []
  const rawEntries: Array<{ title: string; lines: string[] }> = []

  let currentEntry: { title: string; lines: string[] } | null = null
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (const line of lines) {
    if (!inFence) {
      const openFenceMatch = line.match(/^\s*(`{3,}|~{3,})/)
      if (openFenceMatch) {
        const marker = openFenceMatch[1]!
        inFence = true
        fenceChar = marker[0]!
        fenceLen = marker.length
      }
    } else {
      const closeFenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/)
      if (
        closeFenceMatch &&
        closeFenceMatch[1]![0] === fenceChar &&
        closeFenceMatch[1]!.length >= fenceLen
      ) {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
    }

    if (!inFence) {
      const h2Match = line.match(/^##\s+(.+?)\s*(?:#+\s*)?$/)
      if (h2Match) {
        currentEntry = { title: h2Match[1].trim(), lines: [] }
        rawEntries.push(currentEntry)
        continue
      }
    }

    if (currentEntry) {
      currentEntry.lines.push(line)
    } else {
      preambleLines.push(line)
    }
  }

  const usedKeys = new Set<string>()
  const result: StageNoteSection[] = []

  const allocKey = (rawTitle: string): string => {
    const byTitle = existingByTitleLower.get(rawTitle.trim().toLowerCase())
    const baseKey = byTitle ? byTitle.key : normalizeSectionKey(rawTitle)
    if (!usedKeys.has(baseKey)) {
      usedKeys.add(baseKey)
      return baseKey
    }
    let suffix = 2
    while (usedKeys.has(`${baseKey}-${suffix}`)) {
      suffix += 1
    }
    const uniqueKey = `${baseKey}-${suffix}`
    usedKeys.add(uniqueKey)
    return uniqueKey
  }

  for (const entry of rawEntries) {
    const content = entry.lines.join('\n').trim()
    if (!content) continue
    const title = entry.title.trim()
    if (!title) continue
    const key = allocKey(title)
    const prev = existingByKey.get(key)
    const updatedAt =
      prev && prev.title === title && prev.content.replace(/\r\n/g, '\n').trim() === content
        ? prev.updatedAt
        : nowIso
    result.push({
      key,
      title,
      content,
      updatedAt
    })
  }

  const preambleContent = preambleLines.join('\n').trim()
  if (preambleContent) {
    const fallbackKey: StageNoteStandardSectionKey = !usedKeys.has('summary')
      ? 'summary'
      : !usedKeys.has('notes')
        ? 'notes'
        : 'summary'

    if (usedKeys.has(fallbackKey)) {
      const target = result.find((s) => s.key === fallbackKey)
      if (target) {
        const merged = `${preambleContent}\n\n${target.content}`
        const prev = existingByKey.get(fallbackKey)
        target.content = merged
        target.updatedAt =
          prev && prev.title === target.title && prev.content.trim() === merged
            ? prev.updatedAt
            : nowIso
      }
    } else {
      const prev = existingByKey.get(fallbackKey)
      const title = prev?.title || STAGE_NOTE_SECTION_DEFAULTS[fallbackKey].title
      const updatedAt =
        prev && prev.title === title && prev.content.replace(/\r\n/g, '\n').trim() === preambleContent
          ? prev.updatedAt
          : nowIso
      usedKeys.add(fallbackKey)
      result.unshift({
        key: fallbackKey,
        title,
        content: preambleContent,
        updatedAt
      })
    }
  }

  return result
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  for (const line of lines) {
    if (!inFence) {
      const openFenceMatch = line.match(/^\s*(`{3,}|~{3,})/)
      if (openFenceMatch) {
        const marker = openFenceMatch[1]!
        inFence = true
        fenceChar = marker[0]!
        fenceLen = marker.length
        out.push('')
        continue
      }
    } else {
      const closeFenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/)
      if (
        closeFenceMatch &&
        closeFenceMatch[1]![0] === fenceChar &&
        closeFenceMatch[1]!.length >= fenceLen
      ) {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
      out.push('')
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

export interface StageNotePreview {
  leadBullet: string
  sectionTags: string[]
}

const MAX_PREVIEW_SECTION_TAGS = 4
const MAX_PREVIEW_TAG_CHARS = 14

function cleanPreviewLine(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:>\s*)+/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatPreviewSectionTag(rawTitle: string): string {
  const cleaned = cleanPreviewLine(stripHeadingDecorations(rawTitle))
  if (!cleaned) return ''
  if (cleaned.length <= MAX_PREVIEW_TAG_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_PREVIEW_TAG_CHARS - 1).trimEnd()}…`
}

function isMarkdownTableSeparatorLine(line: string): boolean {
  return (
    /^\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(line) ||
    /^\|\s*:?-+:?\s*\|$/.test(line)
  )
}

function isMarkdownTableRow(line: string): boolean {
  if (isMarkdownTableSeparatorLine(line)) return false
  return /^\|.+\|$/.test(line) || (line.includes('|') && /^\S.*\|.*\S$/.test(line))
}

function cleanTableRowForPreview(line: string): string {
  const cells = line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cleanPreviewLine(cell))
    .filter(Boolean)
  return cells.join(' · ')
}

function extractLeadLineFromSectionContent(content: string): string {
  const rawLines = stripFencedCodeBlocks(content)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^[-*_]{3,}$/.test(l))

  const nonSepLines: string[] = []
  const tableHeaderIndices = new Set<number>()
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!
    if (isMarkdownTableSeparatorLine(line)) {
      if (nonSepLines.length > 0 && isMarkdownTableRow(nonSepLines[nonSepLines.length - 1]!)) {
        tableHeaderIndices.add(nonSepLines.length - 1)
      }
      continue
    }
    nonSepLines.push(line)
  }

  if (nonSepLines.length === 0) return ''

  const bulletLine = nonSepLines.find((l) => /^(?:[-*+]|\d+[.)])\s+/.test(l))
  if (bulletLine) {
    return cleanPreviewLine(bulletLine)
  }

  const proseLine = nonSepLines.find((l) => !isMarkdownTableRow(l) && !/^#{1,6}\s+/.test(l))
  if (proseLine) {
    return cleanPreviewLine(proseLine)
  }

  const tableDataRow = nonSepLines.find(
    (l, idx) => isMarkdownTableRow(l) && !tableHeaderIndices.has(idx)
  )
  if (tableDataRow) {
    return cleanTableRowForPreview(tableDataRow)
  }

  const fallback = nonSepLines[0]!
  return isMarkdownTableRow(fallback) ? cleanTableRowForPreview(fallback) : cleanPreviewLine(fallback)
}

/**
 * Role-agnostic preview extractor: returns the leading bullet/sentence and up to 4
 * concise tags derived directly from the note's actual `##` headings.
 */
export function extractStageNotePreview(markdown: string): StageNotePreview {
  const trimmed = (markdown ?? '').replace(/\r\n/g, '\n').trim()
  if (!trimmed) {
    return { leadBullet: '', sectionTags: [] }
  }

  const sections = parseStageNoteMarkdown(trimmed)
  const sectionTags: string[] = []
  const seenTags = new Set<string>()
  for (const sec of sections) {
    if (!sec.content.trim()) continue
    const tag = formatPreviewSectionTag(sec.title)
    const dedupeKey = tag.toLowerCase()
    if (tag && !seenTags.has(dedupeKey)) {
      seenTags.add(dedupeKey)
      sectionTags.push(tag)
      if (sectionTags.length >= MAX_PREVIEW_SECTION_TAGS) break
    }
  }

  let leadBullet = ''
  for (const sec of sections) {
    if (!sec.content.trim()) continue
    const candidate = extractLeadLineFromSectionContent(sec.content)
    if (candidate) {
      leadBullet = candidate
      break
    }
  }
  if (leadBullet.length > 140) {
    leadBullet = `${leadBullet.slice(0, 139).trimEnd()}…`
  }

  return { leadBullet, sectionTags }
}

export interface StageNoteStalenessMessageLike {
  role: string
  createdAt: string
  text?: string
  blocks?: Array<{ type: string; text?: string }>
}

export interface StageNoteStalenessResult {
  stale: boolean
  reason: 'none' | 'post_note_file_changes' | 'post_note_turns' | 'post_note_commit'
  postNoteTurns: number
  postNoteFileChanges: number
}

export function detectStageNoteStaleness(params: {
  noteUpdatedAt?: string | null
  sessions: ReadonlyArray<{ messages: readonly StageNoteStalenessMessageLike[] }>
  latestCommitAt?: string | null
}): StageNoteStalenessResult {
  const updatedAt = params.noteUpdatedAt?.trim()
  if (!updatedAt) {
    return { stale: false, reason: 'none', postNoteTurns: 0, postNoteFileChanges: 0 }
  }
  const noteMs = Date.parse(updatedAt)
  const isAfter = (ts?: string | null): boolean => {
    if (!ts) return false
    const ms = Date.parse(ts)
    if (Number.isFinite(noteMs) && Number.isFinite(ms)) return ms > noteMs
    return ts > updatedAt
  }

  if (params.latestCommitAt && isAfter(params.latestCommitAt)) {
    return { stale: true, reason: 'post_note_commit', postNoteTurns: 0, postNoteFileChanges: 0 }
  }

  let postNoteUserTurns = 0
  let postNoteAssistantTurns = 0
  let postNoteFileChanges = 0
  let postNoteChars = 0

  for (const session of params.sessions) {
    for (const msg of session.messages) {
      if (msg.role !== 'user' && msg.role !== 'assistant') continue
      if (!isAfter(msg.createdAt)) continue
      const textParts: string[] = []
      if (msg.text?.trim()) textParts.push(msg.text.trim())
      for (const blk of msg.blocks ?? []) {
        if (blk.type === 'file_change') {
          postNoteFileChanges += 1
        } else if (blk.type === 'text' && blk.text?.trim()) {
          textParts.push(blk.text.trim())
        }
      }
      const combined = textParts.join('\n').trim()
      if (combined) {
        postNoteChars += combined.length
        if (msg.role === 'user') postNoteUserTurns += 1
        else postNoteAssistantTurns += 1
      }
    }
  }

  const postNoteTurns = postNoteUserTurns + postNoteAssistantTurns
  if (postNoteFileChanges > 0) {
    return { stale: true, reason: 'post_note_file_changes', postNoteTurns, postNoteFileChanges }
  }
  if (postNoteUserTurns >= 2 || postNoteAssistantTurns >= 2 || postNoteChars >= 1_200) {
    return { stale: true, reason: 'post_note_turns', postNoteTurns, postNoteFileChanges }
  }
  return { stale: false, reason: 'none', postNoteTurns, postNoteFileChanges }
}
