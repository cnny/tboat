import { agentEnabled } from '../../shared/agents.js'
import type {
  AgentKind,
  AgentModelCatalog,
  AiProviderStatus,
  AppSettings,
  ModelOption,
  ReasoningEffort,
  ServiceTier
} from '../../shared/types.js'

export interface FastModelSelection {
  agentType: AgentKind
  modelId: string | null
  reasoningEffort: ReasoningEffort | null
  serviceTier: ServiceTier
}

const LOWEST_EFFORT_ORDER: readonly ReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
]

function pickLowestEffort(model: ModelOption): ReasoningEffort | null {
  if (!model.efforts.length) {
    return null
  }
  for (const eff of LOWEST_EFFORT_ORDER) {
    if (model.efforts.includes(eff)) return eff
  }
  return model.efforts[0] ?? null
}

/** Utility turns retain the selected model. Only the effort is reduced. */
export function pickFastModelForAgent(
  agentType: AgentKind,
  catalog: AgentModelCatalog | null | undefined,
  settings?: Pick<AppSettings, 'defaultModelByAgent'> | null,
  selectedModelId?: string | null
): FastModelSelection {
  const requested = selectedModelId === undefined ? settings?.defaultModelByAgent[agentType] : selectedModelId
  const modelId = requested ?? catalog?.defaultModelId ?? null
  const model = catalog?.models.find(option => option.id === modelId)
  const reasoningEffort = model ? pickLowestEffort(model) : 'low'
  return {
    agentType,
    modelId,
    reasoningEffort,
    serviceTier: 'default'
  }
}

export function isProviderReadyForFastTurn(
  kind: AgentKind,
  providers: readonly AiProviderStatus[] | null | undefined,
  settings: Pick<AppSettings, 'enabledAgents'>
): boolean {
  if (!agentEnabled(settings.enabledAgents, kind)) return false
  if (!providers || providers.length === 0) return true
  const status = providers.find((p) => p.id === kind)
  if (!status) return true
  if (!status.enabled || !status.installed) return false
  return status.authStatus !== 'unauthenticated' && status.authStatus !== 'not_installed'
}

export function selectFastUtilityTarget(options: {
  preferredAgentType?: AgentKind | null
  modelId?: string | null
  providers?: readonly AiProviderStatus[] | null
  catalogs?: Partial<Record<AgentKind, AgentModelCatalog>> | null
  settings: Pick<AppSettings, 'enabledAgents' | 'defaultAgentType' | 'defaultModelByAgent'>
}): FastModelSelection | null {
  const { preferredAgentType, providers, catalogs, settings, modelId } = options
  const agentType = preferredAgentType ?? settings.defaultAgentType
  if (!isProviderReadyForFastTurn(agentType, providers, settings)) return null
  return pickFastModelForAgent(agentType, catalogs?.[agentType], settings, modelId)
}
