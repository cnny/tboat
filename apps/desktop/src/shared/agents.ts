import { AGENT_KINDS, isCustomAgentKind, type BuiltinAgentKind } from '@tboat/protocol'
import type { AgentKind, AgentProvider, DedicatedProvider, EnabledAgents, ModelOption, ReasoningEffort } from './types.js'

export type ExternalAgent = Exclude<AgentKind, DedicatedProvider>
export type CliAccountProvider = Exclude<AgentProvider, DedicatedProvider>

export const LOCAL_CLI_ACCOUNT_ID = 'local-cli'

export const AGENT_BINARIES: Record<BuiltinAgentKind, string> = {
  codex: 'codex',
  antigravity: 'agy',
  claude: 'claude-agent-acp',
  hermes: 'hermes',
  workbuddy: 'codebuddy',
  qoder: 'qoder',
  cursor: 'cursor-agent',
  opencode: 'opencode',
  copilot: 'copilot',
  kimi: 'kimi',
  kiro: 'kiro-cli'
}

export function configuredAgents(enabled?: EnabledAgents): AgentKind[] {
  return [...AGENT_KINDS, ...Object.keys(enabled ?? {}).filter(isCustomAgentKind)]
}

export function agentEnabled(enabled: EnabledAgents | undefined, kind: AgentKind): boolean {
  return enabled?.[kind] ?? (!isCustomAgentKind(kind) && !['opencode', 'copilot', 'kimi', 'kiro'].includes(kind))
}

export function hasManagedAccounts(kind: AgentKind): kind is AgentProvider {
  return AGENT_KINDS.some(id => id === kind)
}

// Codex and Antigravity own distinct adapter, quota and native credential paths.
export function isDedicatedProvider(kind: AgentKind): kind is DedicatedProvider {
  return kind === 'codex' || kind === 'antigravity'
}

export function agentRecord<T>(value: (kind: AgentKind) => T, enabled?: EnabledAgents): Record<AgentKind, T> {
  return Object.fromEntries(configuredAgents(enabled).map(kind => [kind, value(kind)])) as Record<AgentKind, T>
}

export function defaultModelEffort(model?: ModelOption | null): ReasoningEffort | null {
  return model?.defaultEffort ?? (model?.supportsDefaultEffort ? null : model?.efforts[0] ?? null)
}

export function effortOptions(model: ModelOption): (ReasoningEffort | null)[] {
  return model.supportsDefaultEffort ? [null, ...model.efforts] : model.efforts
}
