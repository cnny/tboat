import { AGENT_KINDS, agentName } from '@tboat/protocol'
import { AGENT_BINARIES, agentEnabled, configuredAgents, agentRecord, defaultModelEffort, effortOptions } from '../../../shared/agents'
import React, { useEffect, useMemo, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2
} from 'lucide-react'
import type {
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentMcpServer,
  AgentModelCatalog,
  AppSettings,
  AvailableSkillItem,
  PermissionMode,
  ReasoningEffort,
  SendKeyPreference,
  TboatConnectorStatus,
  TboatInstalledAgentInfo,
  TboatMcpEnv,
  UpdateAppSettingsPatch
} from '../../../shared/types'
import { useI18n } from '../../i18n'
import {
  copyText,
  getEffortMeta,
  getPermissionModeMeta,
  PERMISSION_MODE_ORDER
} from '../../lib/utils'
import {
  StudioGroupCard,
  StudioSectionHeader,
  StudioSegmented,
  StudioSelect,
  StudioSettingRow,
  StudioSwitch
} from '../StudioControls'
import { useToast } from '../Toast'
import { NativeExtensions } from './NativeExtensions'

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const AUTO_COMPACT_PRESETS = [60, 70, 80, 85, 90] as const

export function ChatTab({
  settings,
  onUpdateSettings
}: {
  settings: AppSettings
  onUpdateSettings: (patch: UpdateAppSettingsPatch) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const [instructionsDraft, setInstructionsDraft] = useState(settings.globalInstructions || '')
  const [savingInstructions, setSavingInstructions] = useState(false)
  const autoCompactEnabled = settings.autoCompactEnabled !== false
  const persistedThreshold =
    typeof settings.autoCompactThresholdPercent === 'number' &&
    Number.isFinite(settings.autoCompactThresholdPercent)
      ? Math.max(50, Math.min(95, Math.round(settings.autoCompactThresholdPercent)))
      : 85
  const [thresholdDraft, setThresholdDraft] = useState(persistedThreshold)

  useEffect(() => {
    setInstructionsDraft(settings.globalInstructions || '')
  }, [settings.globalInstructions])

  useEffect(() => {
    setThresholdDraft(persistedThreshold)
  }, [persistedThreshold])

  const commitThreshold = (raw: number): void => {
    const clamped = Math.max(50, Math.min(95, Math.round(raw)))
    setThresholdDraft(clamped)
    if (clamped !== persistedThreshold) {
      void onUpdateSettings({ autoCompactThresholdPercent: clamped })
    }
  }

  const instructionsDirty = instructionsDraft.trim() !== (settings.globalInstructions || '').trim()

  const handleSaveInstructions = async (): Promise<void> => {
    setSavingInstructions(true)
    try {
      await onUpdateSettings({ globalInstructions: instructionsDraft.slice(0, 8000) })
      toast.push({ kind: 'success', title: t('settings.chat.toastSaved') })
    } finally {
      setSavingInstructions(false)
    }
  }

  return (
    <div>
      <StudioSectionHeader title={t('settings.chat.sectionBehavior')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.chat.sendKey.title')}
          description={
            settings.sendKey === 'cmd_enter'
              ? t('settings.chat.sendKey.descCmdEnter')
              : t('settings.chat.sendKey.descEnter')
          }
          control={
            <StudioSegmented<SendKeyPreference>
              value={settings.sendKey}
              options={[
                { value: 'enter', label: t('settings.chat.sendKey.enter') },
                { value: 'cmd_enter', label: t('settings.chat.sendKey.cmdEnter') }
              ]}
              onChange={(sendKey) => void onUpdateSettings({ sendKey })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.chat.autoTitle.title')}
          description={t('settings.chat.autoTitle.desc')}
          control={
            <StudioSwitch
              checked={settings.autoTitleSessions}
              ariaLabel={t('settings.chat.autoTitle.title')}
              onChange={(autoTitleSessions) => void onUpdateSettings({ autoTitleSessions })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.chat.expandThinking.title')}
          description={t('settings.chat.expandThinking.desc')}
          control={
            <StudioSwitch
              checked={settings.expandThinkingByDefault}
              ariaLabel={t('settings.chat.expandThinking.title')}
              onChange={(expandThinkingByDefault) =>
                void onUpdateSettings({ expandThinkingByDefault })
              }
            />
          }
        />

        <StudioSettingRow
          title={t('settings.chat.expandTools.title')}
          description={t('settings.chat.expandTools.desc')}
          control={
            <StudioSwitch
              checked={settings.expandToolsByDefault}
              ariaLabel={t('settings.chat.expandTools.title')}
              onChange={(expandToolsByDefault) => void onUpdateSettings({ expandToolsByDefault })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.chat.showUsage.title')}
          description={t('settings.chat.showUsage.desc')}
          control={
            <StudioSwitch
              checked={settings.showUsageMetrics}
              ariaLabel={t('settings.chat.showUsage.title')}
              onChange={(showUsageMetrics) => void onUpdateSettings({ showUsageMetrics })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.chat.autoScroll.title')}
          description={t('settings.chat.autoScroll.desc')}
          control={
            <StudioSwitch
              checked={settings.autoScrollToBottom}
              ariaLabel={t('settings.chat.autoScroll.title')}
              onChange={(autoScrollToBottom) => void onUpdateSettings({ autoScrollToBottom })}
            />
          }
        />
      </StudioGroupCard>

      <StudioSectionHeader title={t('settings.chat.sectionContext')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.chat.autoCompact.title')}
          description={t('settings.chat.autoCompact.desc')}
          control={
            <StudioSwitch
              checked={autoCompactEnabled}
              ariaLabel={t('settings.chat.autoCompact.title')}
              onChange={(next) => void onUpdateSettings({ autoCompactEnabled: next })}
            />
          }
        />

        <div
          className={`space-y-2.5 px-4 py-3 transition-opacity ${
            autoCompactEnabled ? '' : 'opacity-50'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-body-sm font-medium text-[var(--ink-primary)]">
                {t('settings.chat.autoCompactThreshold.title')}
              </div>
              <p className="mt-0.5 text-caption leading-relaxed text-[var(--ink-muted)]">
                {t('settings.chat.autoCompactThreshold.desc')}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-recessed)] p-0.5">
              {AUTO_COMPACT_PRESETS.map((preset) => {
                const active = thresholdDraft === preset
                return (
                  <button
                    key={preset}
                    type="button"
                    disabled={!autoCompactEnabled}
                    onClick={() => commitThreshold(preset)}
                    className={`studio-press rounded-md px-2 py-1 text-micro font-medium tabular-nums transition-colors disabled:cursor-not-allowed ${
                      active
                        ? 'bg-[var(--accent)] text-[var(--accent-fg)] shadow-xs'
                        : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    {preset}%
                  </button>
                )
              })}
            </div>
          </div>

          <div className="flex items-center gap-3">
            <input
              type="range"
              min={50}
              max={95}
              step={1}
              disabled={!autoCompactEnabled}
              aria-label={t('settings.chat.autoCompactThreshold.title')}
              value={thresholdDraft}
              onChange={(e) => setThresholdDraft(Number(e.target.value))}
              onMouseUp={(e) => commitThreshold(Number(e.currentTarget.value))}
              onTouchEnd={(e) => commitThreshold(Number(e.currentTarget.value))}
              onKeyUp={(e) => commitThreshold(Number(e.currentTarget.value))}
              onBlur={(e) => commitThreshold(Number(e.currentTarget.value))}
              className="h-1.5 flex-1 cursor-pointer accent-[var(--accent)] disabled:cursor-not-allowed"
            />
            <div className="flex shrink-0 items-center gap-1">
              <input
                type="number"
                min={50}
                max={95}
                step={1}
                disabled={!autoCompactEnabled}
                aria-label={t('settings.chat.autoCompactThreshold.title')}
                value={thresholdDraft}
                onChange={(e) => {
                  const val = Number(e.target.value)
                  if (Number.isFinite(val)) setThresholdDraft(val)
                }}
                onBlur={() => commitThreshold(thresholdDraft)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitThreshold(thresholdDraft)
                }}
                className="w-14 rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-2 py-1 text-right font-mono text-caption tabular-nums text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none disabled:cursor-not-allowed"
              />
              <span className="font-mono text-caption text-[var(--ink-muted)]">%</span>
            </div>
          </div>
        </div>
      </StudioGroupCard>

      <StudioSectionHeader
        title={t('settings.chat.sectionInstructions')}
        subtitle={t('settings.chat.sectionInstructionsSub')}
      />
      <StudioGroupCard>
        <div className="space-y-2.5 p-4">
          <textarea
            rows={4}
            maxLength={8000}
            value={instructionsDraft}
            onChange={(e) => setInstructionsDraft(e.target.value)}
            placeholder={t('settings.chat.instructionsPlaceholder')}
            className="w-full resize-none rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-recessed)] px-3 py-2.5 text-body-sm leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-micro tabular-nums text-[var(--ink-muted)]">
              {instructionsDraft.length} / 8000
            </span>
            <div className="flex items-center gap-1.5">
              {instructionsDraft.length > 0 && (
                <button
                  type="button"
                  onClick={async () => {
                    setInstructionsDraft('')
                    if (settings.globalInstructions) {
                      await onUpdateSettings({ globalInstructions: '' })
                      toast.push({ kind: 'info', title: t('settings.chat.toastCleared') })
                    }
                  }}
                  className="rounded-lg px-2.5 py-1 text-caption text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  {t('settings.chat.clearBtn')}
                </button>
              )}
              <button
                type="button"
                disabled={!instructionsDirty || savingInstructions}
                onClick={() => void handleSaveInstructions()}
                className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-caption font-medium text-[var(--accent-fg)] transition hover:opacity-90 disabled:opacity-35"
              >
                {savingInstructions ? t('settings.chat.savingBtn') : t('settings.chat.saveBtn')}
              </button>
            </div>
          </div>
        </div>
      </StudioGroupCard>
    </div>
  )
}

export function EnginesTab({
  isEnterpriseSpace,
  settings,
  onUpdateSettings,
  detectedAgents,
  modelCatalog,
  capabilities,
  onRefreshCatalog,
  onOpenProvidersTab
}: {
  isEnterpriseSpace: boolean
  settings: AppSettings
  onUpdateSettings: (patch: UpdateAppSettingsPatch) => Promise<void>
  detectedAgents: TboatInstalledAgentInfo[]
  modelCatalog: Partial<Record<AgentKind, AgentModelCatalog>>
  capabilities: Partial<Record<AgentKind, AgentCapabilitiesSnapshot>>
  onRefreshCatalog: () => Promise<boolean>
  onOpenProvidersTab?: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const [expandedOverride, setExpandedOverride] = useState<Partial<Record<AgentKind, boolean>>>({})
  const [binDrafts, setBinDrafts] = useState<Record<AgentKind, string>>(agentRecord(kind => settings.agentBinaryOverrides?.[kind] || ''))
  const [envOpen, setEnvOpen] = useState(
    () => Object.keys(settings.agentExtraEnv || {}).length > 0
  )
  const [newEnvKey, setNewEnvKey] = useState('')
  const [newEnvVal, setNewEnvVal] = useState('')
  const [envError, setEnvError] = useState<string | null>(null)

  useEffect(() => {
    setBinDrafts(agentRecord(kind => settings.agentBinaryOverrides?.[kind] || ''))
  }, [settings.agentBinaryOverrides])

  const envEntries = useMemo(
    () => Object.entries(settings.agentExtraEnv || {}).sort(([a], [b]) => a.localeCompare(b)),
    [settings.agentExtraEnv]
  )

  const handleApplyBinaryOverride = async (kind: AgentKind, nextRaw: string): Promise<void> => {
    const trimmed = nextRaw.trim()
    const nextOverrides: Partial<Record<AgentKind, string>> = {
      ...(settings.agentBinaryOverrides || {})
    }
    nextOverrides[kind] = trimmed
    await onUpdateSettings({ agentBinaryOverrides: nextOverrides })
    await onRefreshCatalog()
    toast.push({
      kind: 'success',
      title: trimmed
        ? t('settings.engines.toastBinaryUpdated', {
            name: agentName(kind)
          })
        : t('settings.engines.toastBinaryReset')
    })
  }

  const handleAddEnvVar = async (): Promise<void> => {
    const key = newEnvKey.trim()
    if (!key) {
      setEnvError(t('settings.engines.envErrEmpty'))
      return
    }
    if (!ENV_KEY_RE.test(key)) {
      setEnvError(t('settings.engines.envErrInvalid'))
      return
    }
    setEnvError(null)
    await onUpdateSettings({
      agentExtraEnv: {
        ...(settings.agentExtraEnv || {}),
        [key]: newEnvVal
      }
    })
    setNewEnvKey('')
    setNewEnvVal('')
    toast.push({ kind: 'success', title: t('settings.engines.toastEnvAdded', { key }) })
  }

  const handleRemoveEnvVar = async (key: string): Promise<void> => {
    const next = { ...(settings.agentExtraEnv || {}) }
    delete next[key]
    await onUpdateSettings({ agentExtraEnv: next })
  }

  return (
    <div>
      {/* 1. Structured Engine Cards */}
      <StudioSectionHeader
        title={t('settings.engines.sectionModels')}
        subtitle={t('settings.engines.sectionModelsSub')}
      />
      <div className="divide-y divide-[var(--border-hairline)]">
        {AGENT_KINDS.map((kind) => {
          const isEnabled = agentEnabled(settings.enabledAgents, kind)
          const info = detectedAgents.find((a) => a.kind === kind)
          const models = modelCatalog[kind]?.models || []
          const cap = capabilities[kind]
          const chosenModelId =
            settings.defaultModelByAgent?.[kind] ||
            modelCatalog[kind]?.defaultModelId ||
            models[0]?.id ||
            ''
          const chosenModel = models.find((m) => m.id === chosenModelId) || models[0]
          const chosenEffort = (settings.defaultEffortByAgent?.[kind] ||
            chosenModel?.defaultEffort ||
            '') as ReasoningEffort | ''
          const savedOverride = settings.agentBinaryOverrides?.[kind] || ''
          const overrideOpen = Boolean(expandedOverride[kind])
          const capMeta =
            kind !== 'codex'
              ? cap?.commands?.length
                ? t('settings.engines.capCommands', { count: cap.commands.length })
                : null
              : cap
                ? t('settings.engines.capSkillsPlugins', {
                    skills: cap.skills.length,
                    plugins: cap.plugins.filter((p) => p.installed).length
                  })
                : null

          if (!isEnabled) {
            return (
              <div
                key={kind}
                className="flex items-center justify-between gap-3 py-4 opacity-75"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="size-2 shrink-0 rounded-full bg-[var(--ink-muted)]/45" />
                  <span className="text-body-sm font-medium text-[var(--ink-primary)]">
                    {agentName(kind)}
                  </span>
                  <span className="studio-meta">
                    {t('settings.engines.disabled')}
                  </span>
                </div>
                {onOpenProvidersTab && (
                  <button
                    type="button"
                    onClick={onOpenProvidersTab}
                    className="studio-action"
                  >
                    <span>{t('settings.engines.enableBtn')}</span>
                  </button>
                )}
              </div>
            )
          }

          return (
            <div key={kind} className="space-y-3 py-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span
                    className={`size-2 shrink-0 rounded-full ${
                      info?.available ? 'bg-emerald-500' : 'bg-amber-500'
                    }`}
                  />
                  <span className="text-body-sm font-semibold text-[var(--ink-primary)]">
                    {agentName(kind)}
                  </span>
                  <span className="studio-meta font-mono tabular-nums text-[var(--ink-secondary)]">
                    {info?.available
                      ? info.version
                        ? `v${info.version}`
                        : t('settings.engines.installed')
                      : t('settings.engines.notInstalled')}
                  </span>
                  <span className="text-micro tabular-nums text-[var(--ink-muted)]">
                    {t('settings.engines.modelsCount', { count: models.length })}
                    {capMeta ? ` · ${capMeta}` : ''}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {!info?.available && onOpenProvidersTab && (
                    <button
                      type="button"
                      onClick={onOpenProvidersTab}
                      className="studio-action studio-action-sm studio-action-accent"
                    >
                      <span>{t('settings.engines.installBtn')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedOverride((prev) => ({ ...prev, [kind]: !overrideOpen }))
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-micro text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    {overrideOpen ? (
                      <ChevronDown strokeWidth={1.5} className="size-3" />
                    ) : (
                      <ChevronRight strokeWidth={1.5} className="size-3" />
                    )}
                    <span>
                      {savedOverride
                        ? t('settings.engines.advancedOverride')
                        : t('settings.engines.advancedDefault')}
                    </span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <div className="text-micro font-medium text-[var(--ink-muted)]">
                    {t('settings.engines.defaultModel')}
                  </div>
                  <StudioSelect
                    className="w-full"
                    align="left"
                    value={chosenModelId}
                    placeholder={t('settings.engines.defaultModelPlaceholder')}
                    options={models.map((m) => ({
                      value: m.id,
                      label: m.displayName
                    }))}
                    onChange={(nextId) => {
                      const nextModel = models.find((m) => m.id === nextId)
                      const nextEffort = defaultModelEffort(nextModel)
                      void onUpdateSettings({
                        defaultModelByAgent: {
                          ...settings.defaultModelByAgent,
                          [kind]: nextId
                        },
                        ...(nextEffort
                          ? {
                              defaultEffortByAgent: {
                                ...settings.defaultEffortByAgent,
                                [kind]: nextEffort
                              }
                            }
                          : {})
                      })
                    }}
                  />
                </div>

                {chosenModel && chosenModel.efforts.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-micro font-medium text-[var(--ink-muted)]">
                      {t('settings.engines.defaultEffort')}
                    </div>
                    <StudioSelect
                      className="w-full"
                      align="left"
                      value={chosenEffort}
                      options={effortOptions(chosenModel).map((ef) => {
                        if (!ef) return { value: '', label: t('composer.model.defaultBadge') }
                        const meta = getEffortMeta(ef)
                        return {
                          value: ef,
                          label: meta?.label || ef,
                          description: meta?.hint
                        }
                      })}
                      onChange={(ef) =>
                        void onUpdateSettings({
                          defaultEffortByAgent: {
                            ...settings.defaultEffortByAgent,
                            [kind]: ef as ReasoningEffort
                          }
                        })
                      }
                    />
                  </div>
                )}
              </div>

              {overrideOpen && (
                <div className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
                  {info?.binaryPath && (
                    <div className="flex items-center gap-1.5 text-micro text-[var(--ink-muted)]">
                      <span className="shrink-0">{t('settings.engines.detectedPath')}</span>
                      <span className="truncate font-mono text-[var(--ink-secondary)]">
                        {info.binaryPath}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center gap-1.5">
                    <input
                      value={binDrafts[kind]}
                      onChange={(e) =>
                        setBinDrafts((prev) => ({ ...prev, [kind]: e.target.value }))
                      }
                      placeholder={
                        kind === 'codex'
                          ? t('settings.engines.overridePlaceholderCodex')
                          : kind === 'antigravity' ? t('settings.engines.overridePlaceholderAgy') : AGENT_BINARIES[kind]
                      }
                      className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-recessed)] px-2.5 py-1.5 font-mono text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--brand)]/45 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={binDrafts[kind].trim() === savedOverride}
                      onClick={() => void handleApplyBinaryOverride(kind, binDrafts[kind])}
                      className="h-8 shrink-0 rounded-lg bg-[var(--accent)] px-3 text-caption font-medium text-[var(--accent-fg)] transition hover:opacity-90 disabled:opacity-35"
                    >
                      {t('settings.engines.applyBtn')}
                    </button>
                    {savedOverride && (
                      <button
                        type="button"
                        onClick={() => void handleApplyBinaryOverride(kind, '')}
                        title={t('settings.engines.restoreAutoTitle')}
                        className="studio-action shrink-0"
                      >
                        <RotateCcw strokeWidth={1.5} className="size-3" />
                        <span>{t('settings.engines.autoBtn')}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>

      {/* 2. Global Defaults */}
      <StudioSectionHeader title={t('settings.engines.sectionDefaults')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.engines.defaultAgent.title')}
          description={t('settings.engines.defaultAgent.desc')}
          control={
            <StudioSelect
              className="w-[176px]"
              value={settings.defaultAgentType}
              options={configuredAgents(settings.enabledAgents).map(value => ({
                value,
                label: !agentEnabled(settings.enabledAgents, value)
                  ? t('settings.engines.agentDisabledOption', { name: agentName(value) }) : agentName(value),
                disabled: !agentEnabled(settings.enabledAgents, value)
              }))}
              onChange={(v) => void onUpdateSettings({ defaultAgentType: v as AgentKind })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.engines.defaultPermission.title')}
          description={t('settings.engines.defaultPermission.desc')}
          control={
            <StudioSelect
              className="w-[176px]"
              value={settings.defaultPermissionMode}
              options={PERMISSION_MODE_ORDER.map((mode) => {
                const meta = getPermissionModeMeta(mode)
                return {
                  value: mode,
                  label: meta.label,
                  description: meta.description
                }
              })}
              onChange={(v) =>
                void onUpdateSettings({ defaultPermissionMode: v as PermissionMode })
              }
            />
          }
        />

        {isEnterpriseSpace && (
          <StudioSettingRow
            title={t('settings.engines.workflowBroadcastPolicy.title')}
            description={t('settings.engines.workflowBroadcastPolicy.desc')}
            control={
              <StudioSelect
                className="w-[176px]"
                value={settings.aiWorkflowBroadcastPolicy ?? 'confirm'}
                options={[
                  {
                    value: 'confirm',
                    label: t('settings.engines.workflowBroadcastPolicy.confirm')
                  },
                  {
                    value: 'auto',
                    label: t('settings.engines.workflowBroadcastPolicy.auto')
                  }
                ]}
                onChange={(v) =>
                  void onUpdateSettings({
                    aiWorkflowBroadcastPolicy: v as 'confirm' | 'auto'
                  })
                }
              />
            }
          />
        )}

        <StudioSettingRow
          title={t('settings.engines.fastTier.title')}
          description={t('settings.engines.fastTier.desc')}
          control={
            <StudioSwitch
              checked={settings.defaultServiceTier === 'priority'}
              ariaLabel={t('settings.engines.fastTier.aria')}
              onChange={(checked) =>
                void onUpdateSettings({
                  defaultServiceTier: checked ? 'priority' : 'default'
                })
              }
            />
          }
        />
      </StudioGroupCard>

      {/* 3. Extra Environment Variables */}
      <StudioSectionHeader title={t('settings.engines.sectionEnv')} />
      <StudioGroupCard>
        <div className="px-4 py-3.5">
          <button
            type="button"
            onClick={() => setEnvOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 text-left"
          >
            <div>
              <div className="flex items-center gap-2 text-body-sm font-medium text-[var(--ink-primary)]">
                <span>{t('settings.engines.extraEnv.title')}</span>
                <span className="rounded-md bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-micro tabular-nums text-[var(--ink-muted)]">
                  {t('settings.engines.extraEnv.count', { count: envEntries.length })}
                </span>
              </div>
              <div className="mt-0.5 text-caption text-[var(--ink-muted)]">
                {t('settings.engines.extraEnv.desc')}
              </div>
            </div>
            {envOpen ? (
              <ChevronDown strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
            ) : (
              <ChevronRight strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
            )}
          </button>

          {envOpen && (
            <div className="mt-3 space-y-2.5 border-t border-[var(--border-hairline)] pt-3">
              {envEntries.length > 0 && (
                <div className="divide-y divide-[var(--border-hairline)]">
                  {envEntries.map(([k, v]) => (
                    <div
                      key={k}
                      className="flex items-center justify-between gap-2 px-3 py-1.5 font-mono text-caption"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="shrink-0 font-semibold text-[var(--ink-primary)]">
                          {k}
                        </span>
                        <span className="text-[var(--ink-muted)]">=</span>
                        <span className="truncate text-[var(--ink-secondary)]">{v}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRemoveEnvVar(k)}
                        title={t('settings.engines.extraEnv.removeTitle', { key: k })}
                        className="rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-rose-500"
                      >
                        <Trash2 strokeWidth={1.5} className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap">
                <input
                  value={newEnvKey}
                  onChange={(e) => {
                    setNewEnvKey(e.target.value)
                    if (envError) setEnvError(null)
                  }}
                  placeholder="KEY_NAME"
                  className="w-[152px] shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-recessed)] px-2.5 py-1.5 font-mono text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--brand)]/45 focus:outline-none"
                />
                <input
                  value={newEnvVal}
                  onChange={(e) => setNewEnvVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void handleAddEnvVar()
                    }
                  }}
                  placeholder={t('settings.engines.extraEnv.valuePlaceholder')}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-recessed)] px-2.5 py-1.5 font-mono text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--brand)]/45 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleAddEnvVar()}
                  className="studio-action studio-action-accent shrink-0"
                >
                  <Plus strokeWidth={1.5} className="size-3.5" />
                  <span>{t('settings.engines.extraEnv.addBtn')}</span>
                </button>
              </div>
              {envError && <div className="text-micro text-rose-500">{envError}</div>}
            </div>
          )}
        </div>
      </StudioGroupCard>
    </div>
  )
}

type SkillSourceFilter = 'all' | 'team_mandatory' | 'team_optional' | 'local'

export function SkillsTab({
  availableSkills,
  mcpServers = [],
  capabilities,
  connectorStatus,
  isEnterpriseSpace,
  mcpEnv,
  onRefreshSkills,
  onSyncEnterpriseSkills
}: {
  availableSkills: AvailableSkillItem[]
  mcpServers?: AgentMcpServer[]
  capabilities: Partial<Record<AgentKind, AgentCapabilitiesSnapshot>>
  connectorStatus: TboatConnectorStatus | null
  isEnterpriseSpace: boolean
  mcpEnv: TboatMcpEnv | null
  onRefreshSkills: () => Promise<void>
  onSyncEnterpriseSkills: () => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const [syncing, setSyncing] = useState(false)
  const [skillQuery, setSkillQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>('all')
  const [copiedMcp, setCopiedMcp] = useState(false)
  const [capsExpanded, setCapsExpanded] = useState(false)

  const mcpUrl = mcpEnv?.TBOAT_MCP_URL || connectorStatus?.mcpGatewayUrl || null
  const agyCommands = capabilities.antigravity?.commands || []
  const codexPlugins = (capabilities.codex?.plugins || []).filter((p) => p.installed)
  const codexApps = (capabilities.codex?.apps || []).filter((a) => a.enabled)
  const hasNativeCaps = agyCommands.length > 0 || codexPlugins.length > 0 || codexApps.length > 0

  const filteredSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase()
    return availableSkills.filter((s) => {
      if (sourceFilter !== 'all' && s.source !== sourceFilter) return false
      if (!q) return true
      return `${s.name} ${s.slug} ${s.description} ${s.path}`.toLowerCase().includes(q)
    })
  }, [availableSkills, skillQuery, sourceFilter])

  return (
    <div>
      {/* 1. Enterprise MCP Gateway & Live Capabilities */}
      {isEnterpriseSpace && <StudioSectionHeader title={t('settings.skills.sectionMcp')} />}
      {(isEnterpriseSpace || mcpServers.length > 0 || hasNativeCaps) && (
        <StudioGroupCard>
          {isEnterpriseSpace && (
            <div className="flex items-center justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0">
                <div className="text-body-sm font-medium text-[var(--ink-primary)]">
                  {t('settings.skills.gateway.title')}
                </div>
                <div className="mt-0.5 truncate font-mono text-caption text-[var(--ink-muted)]">
                  {mcpUrl || t('settings.skills.gateway.offline')}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {mcpUrl && (
                  <button
                    type="button"
                    onClick={async () => {
                      if (await copyText(mcpUrl)) {
                        setCopiedMcp(true)
                        window.setTimeout(() => setCopiedMcp(false), 1500)
                      }
                    }}
                    className="studio-action"
                  >
                    {copiedMcp ? (
                      <Check strokeWidth={1.5} className="size-3 text-emerald-500" />
                    ) : (
                      <Copy strokeWidth={1.5} className="size-3" />
                    )}
                    <span>{copiedMcp ? t('common.copied') : t('common.copy')}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={syncing}
                  onClick={async () => {
                    setSyncing(true)
                    try {
                      await onSyncEnterpriseSkills()
                      await onRefreshSkills()
                      toast.push({ kind: 'success', title: t('settings.skills.gateway.syncToast') })
                    } finally {
                      setSyncing(false)
                    }
                  }}
                  className="studio-action studio-action-accent"
                >
                  <RefreshCw strokeWidth={1.5} className={`size-3 ${syncing ? 'animate-spin' : ''}`} />
                  <span>{t('settings.skills.gateway.syncBtn')}</span>
                </button>
              </div>
            </div>
          )}

          {mcpServers.length > 0 && (
            <div className="px-4 py-3">
              <div className="mb-1.5 text-micro font-medium text-[var(--ink-muted)]">
                {t('settings.skills.mcpServersTitle', { count: mcpServers.length })}
              </div>
              <div className="divide-y divide-[var(--border-hairline)]">
                {mcpServers.map((srv) => (
                  <div
                    key={srv.name}
                    className="flex items-center justify-between gap-2 py-1.5 text-caption"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
                      <span className="truncate font-mono font-medium text-[var(--ink-primary)]">
                        {srv.name}
                      </span>
                    </div>
                    <span className="shrink-0 font-mono text-micro tabular-nums text-[var(--ink-muted)]">
                      {t('settings.skills.mcpToolsCount', { count: srv.toolsCount })}
                      {srv.resourcesCount > 0
                        ? ` · ${t('settings.skills.mcpResourcesCount', { count: srv.resourcesCount })}`
                        : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {hasNativeCaps && (
            <div className="px-4 py-3">
              <button
                type="button"
                onClick={() => setCapsExpanded((v) => !v)}
                className="flex w-full items-center justify-between gap-2 text-left"
              >
                <div>
                  <div className="text-body-sm font-medium text-[var(--ink-primary)]">
                    {t('settings.skills.nativeCaps.title')}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-caption tabular-nums text-[var(--ink-muted)]">
                    <span>
                      {t('settings.skills.nativeCaps.agyCommands', { count: agyCommands.length })}
                    </span>
                    <span>·</span>
                    <span>
                      {t('settings.skills.nativeCaps.codexPlugins', { count: codexPlugins.length })}
                    </span>
                    <span>·</span>
                    <span>
                      {t('settings.skills.nativeCaps.codexApps', { count: codexApps.length })}
                    </span>
                  </div>
                </div>
                {capsExpanded ? (
                  <ChevronDown strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
                ) : (
                  <ChevronRight strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
                )}
              </button>

              {capsExpanded && (
                <div className="mt-3 space-y-2.5 border-t border-[var(--border-hairline)] pt-3 text-micro">
                  {agyCommands.length > 0 && (
                    <div>
                      <div className="mb-1 text-[var(--ink-muted)]">
                        {t('settings.skills.nativeCaps.agyHeader')}
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-1">
                        {agyCommands.slice(0, 18).map((c) => (
                          <span
                            key={c.name}
                            className="font-mono text-[var(--ink-secondary)]"
                          >
                            /{c.name}
                          </span>
                        ))}
                        {agyCommands.length > 18 && (
                          <span className="px-1 py-0.5 text-[var(--ink-muted)]">
                            +{agyCommands.length - 18}
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                  {codexPlugins.length > 0 && (
                    <div>
                      <div className="mb-1 text-[var(--ink-muted)]">
                        {t('settings.skills.nativeCaps.pluginsHeader')}
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-1">
                        {codexPlugins.slice(0, 16).map((p) => (
                          <span
                            key={p.id}
                            className="text-[var(--ink-secondary)]"
                          >
                            @{p.displayName || p.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {codexApps.length > 0 && (
                    <div>
                      <div className="mb-1 text-[var(--ink-muted)]">
                        {t('settings.skills.nativeCaps.appsHeader')}
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-1">
                        {codexApps.slice(0, 16).map((a) => (
                          <span
                            key={a.id}
                            className="text-[var(--ink-secondary)]"
                          >
                            @{a.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </StudioGroupCard>
      )}

      <NativeExtensions onChanged={onRefreshSkills} />

      {/* 2. Searchable & Filtered Skills Library */}
      <StudioSectionHeader
        title={t('settings.skills.sectionLibrary', { count: filteredSkills.length })}
      />
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        {isEnterpriseSpace && (
          <StudioSegmented<SkillSourceFilter>
            value={sourceFilter}
            options={[
              { value: 'all', label: t('settings.skills.filter.all') },
              { value: 'team_mandatory', label: t('settings.skills.filter.teamMandatory') },
              { value: 'team_optional', label: t('settings.skills.filter.teamOptional') },
              { value: 'local', label: t('settings.skills.filter.local') }
            ]}
            onChange={setSourceFilter}
          />
        )}

        <div className="flex items-center gap-1.5">
          <div className="relative w-[196px]">
            <Search strokeWidth={1.5} className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
            <input
              value={skillQuery}
              onChange={(e) => setSkillQuery(e.target.value)}
              placeholder={t('settings.skills.searchPlaceholder')}
              className="studio-control w-full rounded-lg py-1 pr-2.5 pl-8 text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => void onRefreshSkills()}
            title={t('settings.skills.rescanTitle')}
            className="studio-action studio-action-icon"
          >
            <RefreshCw strokeWidth={1.5} className="size-3" />
          </button>
        </div>
      </div>

      <StudioGroupCard>
        {filteredSkills.length === 0 ? (
          <div className="py-10 text-center text-caption text-[var(--ink-muted)]">
            {t('settings.skills.empty')}
          </div>
        ) : (
          filteredSkills.map((sk) => (
            <div
              key={`${sk.source}-${sk.slug}`}
              className="flex items-start justify-between gap-3 px-4 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-caption font-semibold text-[var(--ink-primary)]">
                    /{sk.slug}
                  </span>
                  {sk.name !== sk.slug && (
                    <span className="text-caption text-[var(--ink-secondary)]">{sk.name}</span>
                  )}
                  <span className="studio-meta">
                    {sk.source === 'team_mandatory'
                      ? t('settings.skills.filter.teamMandatory')
                      : sk.source === 'team_optional'
                        ? t('settings.skills.filter.teamOptional')
                        : t('settings.skills.filter.local')}
                  </span>
                </div>
                {sk.description && (
                  <p className="mt-0.5 line-clamp-2 text-caption leading-relaxed text-[var(--ink-muted)]">
                    {sk.description}
                  </p>
                )}
              </div>
              {sk.path && (
                <button
                  type="button"
                  onClick={() => void window.tboat?.workspace.openInFinder(sk.path)}
                  title={sk.path}
                  className="shrink-0 rounded-md p-1.5 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  <ExternalLink strokeWidth={1.5} className="size-3.5" />
                </button>
              )}
            </div>
          ))
        )}
      </StudioGroupCard>
    </div>
  )
}
