import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import {
  getOpenStageRequests,
  getStageAssigneeIds,
  isStageAssignedToUser,
  scanForSecrets,
  type Requirement,
  type RequirementStage
} from '@tboat/protocol'
import type { LocalSession } from '../../shared/types.js'
import {
  getWorkflowSuggestionTargets,
  WorkflowSuggestionSchema,
  type WorkflowSuggestion,
  type WorkflowSuggestionInput,
  type WorkflowSuggestionItem
} from '../../shared/workflow-suggestions.js'
import type { SpaceManager } from '../spaces/manager.js'

interface Options {
  spaceManager: SpaceManager
  getCurrentUserId: () => string | null
  onUpdated: () => void
}

const dataSchema = z.object({
  pending: z.array(WorkflowSuggestionSchema),
  closed: z.array(z.string())
})
type Data = z.infer<typeof dataSchema>
type Proposal = NonNullable<WorkflowSuggestionInput['proposal']>
type Scope = { file: string; spaceKey: string; teamId: string; userId: string }
type Turn = {
  turnId: string
  session: LocalSession
  messageId: string
  scope: Scope
  requirementId: string
  sourceStageId: string | null
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

// A dismissed or processed finding must not resurface just because its wording changed.
function fingerprint(requirementId: string, sourceStageId: string, item: Proposal['items'][number]): string {
  return hash(JSON.stringify([requirementId, sourceStageId, item.targetStageId, item.id, item.verified, item.evidence]))
}

function getPending(data: Data, id: string, revision: number): WorkflowSuggestion {
  const card = data.pending.find((entry) => entry.id === id)
  if (!card || card.revision !== revision) throw new Error('建议已更新或处理，请查看最新内容。')
  return card
}

function snapshot(stage?: RequirementStage) {
  const assigneeUserIds = getStageAssigneeIds(stage)
  return {
    targetStageName: stage?.name ?? null,
    targetStageStatus: stage?.status ?? null,
    assigneeUserIds,
    assigneeNames: assigneeUserIds.map((id) => stage?.assignees?.find((a) => a.userId === id)?.displayName ||
      (stage?.assigneeUserId === id && stage.assigneeDisplayName) || id)
  }
}

function advanceAfterDispatch(card: WorkflowSuggestion, req: Requirement): void {
  if (req.id !== card.requirementId || req.teamId !== card.teamId || req.archivedAt || req.canceledAt) return
  const source = req.stages.find((stage) => stage.id === card.sourceStageId)
  if (!source || !isStageAssignedToUser(source, card.userId) || source.name !== card.sourceStageName) return
  // Dispatching the first batch starts a pending source. Keep unsent findings actionable.
  if (card.sourceStageStatus === 'pending' && source.status === 'active') card.sourceStageStatus = 'active'
  if (source.status !== card.sourceStageStatus) return
  const unchanged = card.items.every((item) => {
    if (!item.targetStageId) return true
    const target = req.stages.find((stage) => stage.id === item.targetStageId)
    return target?.status === item.targetStageStatus && target?.name === item.targetStageName &&
      JSON.stringify(getStageAssigneeIds(target)) === JSON.stringify(item.assigneeUserIds)
  })
  if (unchanged) card.requirementUpdatedAt = req.updatedAt
}

function closeItems(data: Data, card: WorkflowSuggestion, itemIds?: string[], nextRequirement?: Requirement): void {
  const ids = itemIds ?? card.items.map((item) => item.id)
  if (!ids.length || ids.some((id) => !card.items.some((item) => item.id === id))) {
    throw new Error('建议条目已变化，请重新核对。')
  }
  for (const item of card.items) {
    if (ids.includes(item.id)) data.closed.push(fingerprint(card.requirementId, card.sourceStageId, item))
  }
  card.items = card.items.filter((item) => !ids.includes(item.id))
  if (!card.items.length) {
    data.pending.splice(data.pending.indexOf(card), 1)
    return
  }
  if (nextRequirement) advanceAfterDispatch(card, nextRequirement)
  card.partial = true
  card.revision++
  card.updatedAt = new Date().toISOString()
}

function validateProposal(proposal: Proposal, source: RequirementStage, req: Requirement, userId: string): WorkflowSuggestionItem[] {
  const { topicKey, kind, title, reason, items, replyToHandoffIds } = proposal
  const text = [topicKey, title, reason, ...items.flatMap((i) => [i.id, i.title, i.evidence, i.markdownContent])]
  if (scanForSecrets(text.join('\n')).length) throw new Error('建议中包含敏感凭据，请先脱敏。')
  if (new Set(items.map((item) => item.id)).size !== items.length) throw new Error('建议条目 ID 重复。')
  const open = getOpenStageRequests(req.latestHandoffs, source.id)
  if (replyToHandoffIds.length && (kind !== 'handoff' ||
    new Set(replyToHandoffIds).size !== replyToHandoffIds.length ||
    replyToHandoffIds.some((id) => !open.some((h) => h.id === id)))) {
    throw new Error('只能在交接时回复当前阶段已处理的待办。')
  }
  const targets = getWorkflowSuggestionTargets(req, source.id, kind, userId)
  if ((kind === 'handoff' || kind === 'continue') && (source.status !== 'active' || !targets.length)) {
    throw new Error('当前阶段无法交接或继续，请核对需求进度。')
  }
  return items.map((item) => {
    const stage = targets.find((s) => s.id === item.targetStageId)
    if (item.targetStageId && !stage) throw new Error('建议的目标阶段不可用，请核对需求概览。')
    if (kind === 'continue' && !stage) throw new Error('只能继续本人负责的下一阶段。')
    return { ...item, ...snapshot(stage) }
  })
}

export class WorkflowSuggestionStore {
  readonly reviewing = new Set<string>()
  private readonly sessionSalt = randomUUID()
  private readonly turns = new Map<string, Turn>()
  private pendingWrite: Promise<void> = Promise.resolve()

  constructor(private readonly options: Options) {}

  private scope(): Scope | null {
    const state = this.options.spaceManager.getStateSnapshot({ personalProjectCount: 0, personalSessionCount: 0 })
    const userId = this.options.getCurrentUserId()
    if (!userId || state.activeKind !== 'enterprise' || !state.enterpriseTeamId) return null
    const file = path.join(state.workspaceRoot, `workflow-suggestions-${hash(userId)}.json`)
    return { userId, teamId: state.enterpriseTeamId, spaceKey: state.activeSpaceKey, file }
  }

  private assertCurrent(scope: Scope): void {
    if (this.scope()?.file !== scope.file) throw new Error('工作空间或账号已切换。')
  }

  private async read(scope: Scope): Promise<Data> {
    const raw = await readFile(scope.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    this.assertCurrent(scope)
    const data = raw === null ? { pending: [], closed: [] } : dataSchema.parse(JSON.parse(raw))
    if (data.pending.some((card) => card.teamId !== scope.teamId || card.userId !== scope.userId)) {
      throw new Error('建议与当前账号不匹配。')
    }
    return data
  }

  private update<T>(scope: Scope, change: (data: Data) => T): Promise<T> {
    const operation = this.pendingWrite.then(async () => {
      const data = await this.read(scope)
      const before = JSON.stringify(data)
      const result = change(data)
      const after = JSON.stringify(data)
      if (after !== before) {
        const temp = `${scope.file}.${randomUUID()}.tmp`
        await mkdir(path.dirname(scope.file), { recursive: true })
        await writeFile(temp, after, { mode: 0o600 })
        await rename(temp, scope.file)
        this.options.onUpdated()
      }
      return result
    })
    this.pendingWrite = operation.then(() => {}, () => {})
    return operation
  }

  async list(requirementId: string): Promise<WorkflowSuggestion[]> {
    const scope = this.scope()
    if (!scope) return []
    await this.pendingWrite
    return (await this.read(scope)).pending.filter((card) => card.requirementId === requirementId)
  }

  async get(id: string, revision: number): Promise<WorkflowSuggestion> {
    const scope = this.scope()
    if (!scope) throw new Error('请先登录企业工作空间。')
    await this.pendingWrite
    return getPending(await this.read(scope), id, revision)
  }

  async resolve(id: string, revision: number, action: 'dismiss' | 'applied', itemIds?: string[], nextRequirement?: Requirement): Promise<void> {
    const scope = this.scope()
    if (!scope) throw new Error('请先登录企业工作空间。')
    return this.update(scope, (data) => closeItems(data, getPending(data, id, revision), itemIds,
      action === 'applied' ? nextRequirement : undefined))
  }

  // Stable for this desktop process so a new turn doesn't restart the agent's MCP client.
  devSessionKey(sessionId: string): string {
    return hash(`${this.sessionSalt}:${sessionId}`)
  }

  beginTurn(session: LocalSession, messageId: string): void {
    this.endTurn(session.id)
    const scope = this.scope()
    const { requirementId, requirementStageId: sourceStageId } = session
    if (!scope || scope.spaceKey !== session.spaceKey || !requirementId) return
    this.turns.set(this.devSessionKey(session.id), {
      turnId: randomUUID(), session, messageId, scope, requirementId, sourceStageId: sourceStageId ?? null
    })
  }

  endTurn(sessionId: string, messageId?: string): void {
    const key = this.devSessionKey(sessionId)
    if (!messageId || this.turns.get(key)?.messageId === messageId) this.turns.delete(key)
  }

  currentTurn(key: string, requirementId: string): Turn | null {
    const turn = this.turns.get(key)
    if (!turn || turn.requirementId !== requirementId || turn.session.requirementId !== turn.requirementId ||
      (turn.session.requirementStageId ?? null) !== turn.sourceStageId || turn.session.spaceKey !== turn.scope.spaceKey ||
      turn.session.sessionRole === 'requirement_bot' || turn.session.permissionMode === 'plan' ||
      turn.session.requirementContextEnabled === false || turn.session.status !== 'running' ||
      this.scope()?.file !== turn.scope.file) return null
    return turn
  }

  async overview(turn: Turn, req: Requirement) {
    const { session, scope, sourceStageId, requirementId, turnId } = turn
    const key = this.devSessionKey(session.id)
    const source = req.stages.find((stage) => stage.id === sourceStageId)
    if (this.currentTurn(key, req.id) !== turn || req.teamId !== scope.teamId || req.archivedAt || req.canceledAt ||
        !source || source.status === 'skipped' || !isStageAssignedToUser(source, scope.userId)) return null
    const cards = await this.list(requirementId)
    if (this.currentTurn(key, req.id) !== turn) return null
    return {
      turnId, requirementId, sourceStageId, userId: scope.userId,
      pending: cards.filter((card) => card.sourceStageId === sourceStageId && card.sessionId === session.id)
        .slice(0, 8).map(({ id, revision, topicKey, items }) => ({
          id, revision, topicKey, itemIds: items.map((i) => i.id)
        })),
      guidance: 'Use workbench_suggest_workflow only for actionable private recommendations awaiting review. ' +
        'For contract_change give the old and new API, compatibility and verification. For rework or task_dispatch give one finding per cause and stage, with evidence. Distinguish suspected from verified. ' +
        'Use handoff or continue only after completion. Reply only to addressed open requests. Reuse stable topicKey and item IDs, give the full set on edits and resolve fixed items. Omit secrets and personal data.'
    }
  }

  async suggest(key: string, input: WorkflowSuggestionInput, fetchRequirement: (id: string) => Promise<Requirement | undefined>) {
    const turn = this.currentTurn(key, input.requirementId)
    if (!turn?.sourceStageId || turn.turnId !== input.turnId) throw new Error('建议仅限当前工作轮绑定的需求和阶段。')
    const { requirementId, sourceStageId, session, scope } = turn
    const { suggestionId, revision, operation, proposal, resolvedItemIds } = input
    if (!!suggestionId !== !!revision || (operation === 'resolve' ? !suggestionId || !!proposal : !proposal || !!resolvedItemIds)) {
      throw new Error('更新或撤销需同时提供 suggestionId 与 revision，新增或更新需提供完整 proposal。')
    }
    const req = await fetchRequirement(requirementId)
    const source = req?.stages.find((stage) => stage.id === sourceStageId)
    if (!req || req.id !== requirementId || req.teamId !== scope.teamId || req.archivedAt || req.canceledAt ||
      !source || source.status === 'skipped' || !isStageAssignedToUser(source, scope.userId)) {
      throw new Error('当前需求不可用或当前账号不负责该阶段。')
    }
    return this.update(scope, (data) => {
      if (this.currentTurn(key, requirementId) !== turn) throw new Error('当前工作轮已结束。')
      const current = suggestionId && revision ? getPending(data, suggestionId, revision) : null
      if (current && (current.requirementId !== requirementId || current.sourceStageId !== sourceStageId ||
        current.sessionId !== session.id || this.reviewing.has(current.id))) {
        throw new Error('不能修改其他会话或用户正在处理的建议。')
      }
      if (operation === 'resolve' && current) {
        closeItems(data, current, resolvedItemIds)
        return { ok: true, status: 'resolved', sent: false }
      }
      if (!proposal) throw new Error('缺少建议。')
      const previous = data.pending.find((card) => card.requirementId === requirementId &&
        card.sourceStageId === sourceStageId && card.topicKey === proposal.topicKey)
      if (current && current !== previous) throw new Error('更新须沿用原 topicKey。')
      if (previous && !current) {
        if (previous.sessionId !== session.id) return { ok: false, status: 'pending_elsewhere', sent: false }
        return { ok: false, status: 'already_pending', suggestionId: previous.id, revision: previous.revision, sent: false }
      }
      const items = validateProposal(proposal, source, req, scope.userId).filter((item) =>
        !data.closed.includes(fingerprint(requirementId, sourceStageId, item)))
      if (!items.length) return { ok: true, status: 'already_handled', sent: false }
      const card = WorkflowSuggestionSchema.parse({
        ...proposal, items, partial: items.length < proposal.items.length || undefined,
        id: current?.id ?? randomUUID(), requirementId, sourceStageId,
        sourceStageName: source.name, sourceStageStatus: source.status, sessionId: session.id,
        teamId: scope.teamId, userId: scope.userId, requirementUpdatedAt: req.updatedAt,
        revision: current?.revision ?? 1, updatedAt: current?.updatedAt ?? new Date().toISOString()
      })
      if (current) {
        if (JSON.stringify(current) === JSON.stringify(card)) {
          return { ok: true, status: 'unchanged', suggestionId: card.id, revision: card.revision, sent: false }
        }
        card.revision++
        card.updatedAt = new Date().toISOString()
        data.pending.splice(data.pending.indexOf(current), 1)
      }
      data.pending.unshift(card)
      return { ok: true, status: 'awaiting_review', suggestionId: card.id, revision: card.revision, sent: false }
    })
  }
}
