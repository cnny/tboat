import {
  getOpenStageRequests,
  getSelfContinuation,
  getStageAssigneeIds,
  scanForSecrets,
  type Requirement
} from '@tboat/protocol'
import type { WorkflowSuggestionDecision, WorkflowSuggestionResult } from '../../shared/types.js'
import { getWorkflowSuggestionTargets } from '../../shared/workflow-suggestions.js'
import type { EnterpriseBridge } from '../enterprise/bridge.js'
import { getMainLocale } from '../i18n.js'
import type { WorkflowSuggestionStore } from './workflow-suggestions.js'

type Delivery = Pick<EnterpriseBridge, 'getAuthStateSnapshot' | 'request' | 'dispatchStageTasks' | 'submitStageHandoff'>

// This is an IPC-only action. The agent can maintain drafts but never call their approval path.
export function createSuggestionReviewer(
  store: Pick<WorkflowSuggestionStore, 'get' | 'resolve' | 'reviewing'>,
  bridge: Delivery
) {
  const pending = store.reviewing
  return async (decision: WorkflowSuggestionDecision): Promise<WorkflowSuggestionResult> => {
    const { id, revision, action } = decision
    const tr = (zh: string, en: string) => getMainLocale().startsWith('zh') ? zh : en
    if (pending.has(id)) return { ok: false, error: tr('正在处理这条建议', 'Already processing this suggestion') }
    pending.add(id)
    try {
      const card = await store.get(id, revision)
      const authorized = () => {
        const auth = bridge.getAuthStateSnapshot()
        return auth.authenticated && auth.user?.id === card.userId && auth.activeTeamId === card.teamId
      }
      if (!authorized()) return { ok: false, error: tr('请切回原团队和账号', 'Return to the original team and account') }
      if (action === 'dismiss') {
        await store.resolve(id, revision, 'dismiss')
        return { ok: true }
      }

      const { requirementId, sourceStageId, kind, userId, replyToHandoffIds } = card
      const latest = await bridge.request<{ requirement: Requirement }>({
        method: 'GET', path: '/api/v1/requirements/' + encodeURIComponent(requirementId)
      })
      const req = latest.data?.requirement
      if (!latest.ok || !req || req.id !== requirementId || req.teamId !== card.teamId || !authorized()) {
        return { ok: false, error: latest.error || tr('无法核对需求', 'Unable to verify the requirement') }
      }
      const invalid = (zh: string, en: string) => ({ ok: false, error: tr(zh, en), requirement: req })
      if (decision.expectedRequirementUpdatedAt !== req.updatedAt) {
        return invalid('需求已更新，请重新核对负责人和内容', 'Requirement updated. Review recipients and content again.')
      }
      const from = req.stages.find(s => s.id === sourceStageId)
      const completing = kind === 'handoff' || kind === 'continue'
      if (req.archivedAt || req.canceledAt || !from || !getStageAssigneeIds(from).includes(userId) ||
          from.status !== card.sourceStageStatus || from.status === 'skipped' ||
          (completing && from.status !== 'active')) {
        return invalid('当前阶段已变化，请按最新进度重新生成建议', 'Stage changed. Regenerate this suggestion.')
      }

      const { items } = decision
      const ids = new Set(card.items.map(item => item.id))
      if (!items.length || (completing && items.length !== ids.size) ||
          items.some(item => !ids.delete(item.id) || item.verified !== true || !item.markdownContent.trim())) {
        return invalid('请核实所选事项并补齐内容', 'Verify the selected items and complete their content.')
      }
      const candidates = getWorkflowSuggestionTargets(req, sourceStageId, kind, userId)
      const groups = new Map<string, string[]>()
      const recipientsChanged = () => invalid('请重新核对接收阶段和负责人', 'Check target stages and assignees again.')
      for (const item of items) {
        const stage = candidates.find(s => s.id === item.targetStageId)
        const owners = getStageAssigneeIds(stage)
        if (!stage || stage.id === sourceStageId || stage.status === 'skipped' || !owners.length ||
            owners.length !== item.assigneeUserIds.length || owners.some(owner => !item.assigneeUserIds.includes(owner))) {
          return recipientsChanged()
        }
        const personal = owners.length === 1 && owners[0] === userId
        if (!completing && personal !== (action === 'prepare')) return recipientsChanged()
        const body = item.markdownContent.trim()
        if (scanForSecrets(body).length) {
          return invalid('内容可能含有密钥，请移除后重试', 'Remove possible credentials before proceeding.')
        }
        const group = groups.get(stage.id) ?? []
        group.push(body)
        groups.set(stage.id, group)
      }
      const join = (parts: string[]) => parts.join('\n\n---\n\n')
      const targets = [...groups].map(([toStageId, parts]) => ({ toStageId, markdownContent: join(parts) }))
      if (action === 'prepare') {
        if (completing || targets.length !== 1) return recipientsChanged()
        // Opening an editable local draft does not complete the work or remove its evidence.
        return { ok: true, localTask: { stageId: targets[0].toStageId, text: targets[0].markdownContent } }
      }
      if (action !== 'send') return recipientsChanged()
      const toStageIds = targets.map(t => t.toStageId)
      const next = getSelfContinuation(req, sourceStageId, userId)
      const continueToStageId = kind === 'continue' ? next?.id : undefined
      if (kind === 'continue' && (!continueToStageId || targets.length !== 1 ||
          targets[0].toStageId !== continueToStageId || replyToHandoffIds.length)) {
        return invalid('下一阶段已变化，请重新核对', 'The next stage has changed.')
      }
      const open = getOpenStageRequests(req.latestHandoffs, sourceStageId)
      if (replyToHandoffIds.some(replyId => !open.some(h => h.id === replyId && toStageIds.includes(h.fromStageId)))) {
        return invalid('原请求已变化，请核对要回复的事项', 'Check which open requests to reply to.')
      }
      // Re-check the draft after the network read. The server checks the reviewed requirement
      // timestamp under its row lock, including for confirmations from another window.
      await store.get(id, revision)
      if (!authorized()) return recipientsChanged()
      const expectedRequirementUpdatedAt = req.updatedAt
      const response = completing
        ? await bridge.submitStageHandoff(requirementId, sourceStageId, {
            handoffKind: 'stage_complete', expectedRequirementUpdatedAt, replyToHandoffIds,
            ...(continueToStageId ? { targetMode: 'auto', continueToStageId } : { targetMode: 'selected', toStageIds }),
            markdownContent: continueToStageId ? from.name : join(items.map(i => i.markdownContent.trim()))
          })
        : await bridge.dispatchStageTasks(requirementId, sourceStageId, {
            kind, expectedRequirementUpdatedAt, items: targets
          })
      const updated = response.data?.requirement
      if (!response.ok || !updated) {
        return { ok: false, error: response.error || tr('操作未完成，请核对需求进度', 'Check the latest requirement status.') }
      }
      try {
        await store.resolve(id, revision, 'applied', items.map(item => item.id), updated)
      } catch {
        return { ok: true, requirement: updated, continuedToStageId: continueToStageId,
          error: tr('已提交，但本地建议已变化，请勿重复提交', 'Submitted. The local draft changed. Do not submit twice.') }
      }
      return { ok: true, requirement: updated, continuedToStageId: continueToStageId }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      pending.delete(id)
    }
  }
}
