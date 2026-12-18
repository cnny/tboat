import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isCustomAgentKind } from '@tboat/protocol'
import type { ExternalAgent } from '../../shared/agents.js'
import type { AgentModelCatalog, CustomAcpAgent, PermissionMode, ReasoningEffort } from '../../shared/types.js'
import type { JsonRpcStdioClient } from './jsonrpc-stdio.js'
import { getMainLocale } from '../i18n.js'

interface Choice {
  value: string
  name: string
  description?: string
}

interface ConfigOption {
  id: string
  category?: string
  currentValue: string
  options?: (Choice | { group: string; options: Choice[] })[]
}

/** ACP v1 agents may expose configOptions, the original models/modes fields, or both. */
export interface AcpSessionOptions {
  configOptions?: ConfigOption[]
  models?: {
    currentModelId: string
    availableModels: { modelId: string; name: string; description?: string }[]
  }
  modes?: { currentModeId: string; availableModes: { id: string }[] }
}

function option(session: AcpSessionOptions, category: string) {
  return session.configOptions?.find(item => (item.category ?? item.id) === category)
}

function choices(config?: ConfigOption): Choice[] {
  return config?.options?.flatMap(item => 'options' in item ? item.options : [item]) ?? []
}

function isEffort(value: string): value is ReasoningEffort {
  return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value)
}

function modelEffort(session: AcpSessionOptions) {
  const effort = option(session, 'thought_level')
  const effortValues = choices(effort).map(choice => choice.value)
  return {
    efforts: effortValues.filter(isEffort),
    supportsDefaultEffort: effortValues.includes('default'),
    defaultEffort: effort && isEffort(effort.currentValue) ? effort.currentValue : null
  }
}

const runCli = promisify(execFile)

// OpenCode 2 offers free models on a clean install. Only expose models from
// connected providers, even when the advertised default is a free model.
export async function checkAcpAccess(
  catalog: AgentModelCatalog,
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  auth: { state: string } | null,
  custom?: CustomAcpAgent
): Promise<void> {
  const kind = catalog.agentType
  const options = { cwd, env, timeout: 10_000, windowsHide: true }
  if (kind === 'opencode') {
    const { stdout } = await runCli(command, ['auth', 'list', '--format', 'json', '--standalone'], options)
    const rows: { id: string; connections: unknown[] }[] = JSON.parse(stdout)
    const connected = new Set(rows.filter(row => row.connections?.length).map(row => row.id))
    catalog.models = catalog.models.filter(model => connected.has(model.id.split('/')[0]))
    if (!catalog.models.some(model => model.id === catalog.defaultModelId)) {
      catalog.defaultModelId = catalog.models[0]?.id ?? null
      if (catalog.models[0]) catalog.models[0].isDefault = true
    }
    if (!connected.size) catalog.authStatus = 'unauthenticated'
    else if (catalog.models.length) catalog.authStatus = 'authenticated'
  } else if (isCustomAgentKind(kind)) {
    // The configured check must exit successfully only for a signed-in account.
    // Never run a shell or parse localized terminal messages.
    if (!auth && custom?.authCheckArgs?.length) {
      try {
        await runCli(command, custom.authCheckArgs, options)
        catalog.authStatus = 'authenticated'
      } catch (error) {
        if (typeof (error as { code?: unknown }).code === 'number') catalog.authStatus = 'unauthenticated'
      }
    }
  } else if (kind !== 'claude' && !auth) {
    // These CLIs reject session/new with ACP authRequired when signed out.
    catalog.authStatus = 'authenticated'
  }
  if (auth?.state === 'authenticated' && kind !== 'opencode') catalog.authStatus = auth.state
}

// Cursor retains sessions created by session/new. Its authenticated discovery
// method lists each model's parameters without creating a chat.
export async function cursorModelCatalog(client: JsonRpcStdioClient): Promise<AgentModelCatalog> {
  const { models } = await client.request<{
    models: Array<Choice & { configOptions?: ConfigOption[] }>
  }>('cursor/list_available_models', {}, 20_000)
  return {
    agentType: 'cursor',
    authStatus: 'authenticated',
    defaultModelId: null,
    fetchedAt: new Date().toISOString(),
    models: models.map(model => ({
      id: model.value,
      displayName: model.name || model.value,
      ...modelEffort(model)
    }))
  }
}

export function acpModelCatalog(kind: ExternalAgent, session: AcpSessionOptions): AgentModelCatalog {
  const config = option(session, 'model')
  const effort = modelEffort(session)
  const defaultModelId = config?.currentValue ?? session.models?.currentModelId ?? null
  const models = config ? choices(config) : session.models?.availableModels.map(model => ({
    value: model.modelId, name: model.name, description: model.description
  })) ?? []
  return {
    agentType: kind,
    defaultModelId,
    fetchedAt: new Date().toISOString(),
    models: models.map(({ value, name, description }) => ({
      id: value,
      displayName: name || value,
      description,
      isDefault: value === defaultModelId,
      ...effort
    }))
  }
}

export async function applyAcpOptions(
  kind: ExternalAgent,
  client: JsonRpcStdioClient,
  sessionId: string,
  session: AcpSessionOptions,
  permission: PermissionMode,
  modelId: string | null,
  effort: ReasoningEffort | null
): Promise<string | null> {
  const setConfig = async (config: ConfigOption, value: string) => {
    if (config.currentValue === value) return
    const result = await client.request<AcpSessionOptions>('session/set_config_option', {
      sessionId, configId: config.id, value
    }, 10_000)
    session.configOptions = result.configOptions
    if (session.configOptions?.find(item => item.id === config.id)?.currentValue !== value) {
      throw new Error(`ACP did not confirm ${config.id} = ${value}`)
    }
  }

  const mode = option(session, 'mode')
  const modes = mode ? choices(mode).map(choice => choice.value) : session.modes?.availableModes.map(m => m.id) ?? []
  // Cursor's "ask" is read-only Q&A. TBoat asks for approvals in normal agent mode.
  const desired = kind === 'cursor' && permission !== 'plan'
    ? 'agent'
    : { ask: 'default', plan: 'plan', accept_edits: 'acceptEdits', full_auto: 'bypassPermissions' }[permission]
  const modeId = modes.includes(desired) ? desired : modes.includes('default') ? 'default' : null
  if (permission === 'plan' && modeId !== 'plan') {
    throw new Error(getMainLocale().startsWith('zh')
      ? '该代理未提供计划模式。请切换权限模式或选择其他代理。'
      : 'This agent does not offer plan mode. Choose another permission mode or agent.')
  }
  if (modeId && mode) {
    await setConfig(mode, modeId)
  } else if (modeId && session.modes && session.modes.currentModeId !== modeId) {
    await client.request('session/set_mode', { sessionId, modeId }, 10_000)
    session.modes.currentModeId = modeId
  }

  const model = option(session, 'model')
  if (modelId && model) {
    await setConfig(model, modelId)
  } else if (modelId && session.models?.currentModelId !== modelId) {
    await client.request('session/set_model', { sessionId, modelId }, 10_000)
    if (session.models) session.models.currentModelId = modelId
  }
  // A model switch can change the allowable effort values.
  const thought = option(session, 'thought_level')
  const value = effort ?? 'default'
  if (thought && choices(thought).some(item => item.value === value)) {
    await setConfig(thought, value)
  }
  return modeId
}
