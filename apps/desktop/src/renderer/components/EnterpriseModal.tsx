import { AGENT_KINDS, AGENT_NAMES, evaluateFeatureAccess, validateCompanyCode } from '@tboat/protocol'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Ban,
  Brain,
  Building2,
  Check,
  Clock,
  Cloud,
  Copy,
  ExternalLink,
  Folder,
  FolderPlus,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  WifiOff,
  X
} from 'lucide-react'
import {
  buildCloudConsoleUrl,
  buildCloudWorkspaceUrl,
  extractCloudCompanyCode,
  resolveCloudHostingConfig
} from '../../shared/cloud-host'
import {
  buildAdminConsoleUrl,
  getServerStorageKey,
  resolveSafeServerEndpoint,
  serverHasCapability
} from '../../shared/enterprise-urls'
import { useFeatureAccess } from '../hooks/useFeatureAccess'
import type {
  TboatAuthState,
  TboatCloudHostingConfig,
  TboatConnectorStatus,
  TboatDeepLinkConnectPayload,
  TboatInstalledAgentInfo,
  TboatMcpEnv,
  TboatMembershipNotice,
  TboatServerInfoResult,
  TboatSyncedSkillsSummary
} from '../../shared/types'
import {
  basename,
  copyText,
  enterpriseApi,
  formatRelativeTime,
  hasMinRole,
  ROLE_LABELS
} from '../lib/utils'
import { useI18n } from '../i18n'
import { useToast } from './Toast'
import { EnterpriseHubIcon, SkillsSparkIcon, TBoatAppIcon } from './BrandMark'
import { MotionModal } from './Motion'
import { StudioSegmented, StudioSelect } from './StudioControls'

interface MonthlyUsage {
  total: number | null
  executions: number
  missing: number
}

function MyMonthlyUsage({ teamId }: { teamId: string }) {
  const { t, intlLocale } = useI18n()
  const [usage, setUsage] = useState<MonthlyUsage | null>()

  useEffect(() => {
    let active = true
    void enterpriseApi<MonthlyUsage>('GET', `/api/v1/teams/${encodeURIComponent(teamId)}/usage/me`)
      .then((result) => { if (active) setUsage(result) })
      .catch(() => { if (active) setUsage(null) })
    return () => { active = false }
  }, [teamId])

  const value = usage === undefined ? '…'
    : usage === null ? t('statusBar.unavailable')
    : !usage.executions ? t('enterpriseModal.usage.empty')
    : usage.total == null ? '—' : usage.total.toLocaleString(intlLocale)

  return (
    <div className="flex w-full flex-wrap items-baseline gap-x-2 text-caption text-[var(--ink-secondary)]">
      {t('enterpriseModal.usage.month')}
      <strong className="font-mono font-semibold tabular-nums text-[var(--ink-primary)]">{value}</strong>
      {usage && usage.missing > 0 && (
        <span className="text-[var(--ink-muted)]">
          {t('enterpriseModal.usage.missing', { count: usage.missing.toLocaleString(intlLocale) })}
        </span>
      )}
    </div>
  )
}

export interface EnterpriseDeepLinkRequest extends TboatDeepLinkConnectPayload {
  nonce: number
}

interface EnterpriseModalProps {
  open: boolean
  onClose: () => void
  authState: TboatAuthState | null
  connectorStatus: TboatConnectorStatus | null
  syncedSkills: TboatSyncedSkillsSummary | null
  pendingDraftCount: number
  isEnterpriseSpace: boolean
  pendingDeepLink?: EnterpriseDeepLinkRequest | null
  onDeepLinkHandled?: () => void
  onManage: (view: 'skills' | 'memories') => void
  detectedAgents: TboatInstalledAgentInfo[]
  personalItemCount?: number
  onOpenMigrationModal?: () => void
  onLogout: () => void
  onStateUpdated: (nextAuth?: TboatAuthState, nextConnector?: TboatConnectorStatus) => Promise<void>
}

export function EnterpriseModal({
  open,
  onClose,
  authState,
  connectorStatus,
  syncedSkills,
  pendingDraftCount,
  isEnterpriseSpace,
  pendingDeepLink,
  onDeepLinkHandled,
  onManage,
  detectedAgents,
  personalItemCount = 0,
  onOpenMigrationModal,
  onLogout,
  onStateUpdated
}: EnterpriseModalProps): React.JSX.Element | null {
  const { t, locale } = useI18n()
  const toast = useToast()

  // Hosted Cloud vs Self-Hosted entry config
  const [cloudConfig, setCloudConfig] = useState<TboatCloudHostingConfig>(() =>
    resolveCloudHostingConfig({})
  )
  const [cloudConfigLoaded, setCloudConfigLoaded] = useState(false)
  const [connectMode, setConnectMode] = useState<'cloud' | 'self_hosted'>('cloud')
  const [companyCode, setCompanyCode] = useState('')

  // Signed-out 2-step onboarding & auth form
  const [authTab, setAuthTab] = useState<'login' | 'register'>('login')
  const [serverUrl, setServerUrl] = useState(authState?.serverUrl || '')
  const [discovery, setDiscovery] = useState<TboatServerInfoResult | null>(null)
  const [checkingServer, setCheckingServer] = useState(false)
  const [setupToken, setSetupToken] = useState('')
  const [companyName, setCompanyName] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [joinNote, setJoinNote] = useState('')
  const [inviteCode, setInviteCode] = useState('')
  const [localPendingNotice, setLocalPendingNotice] = useState<TboatMembershipNotice | null>(null)
  const [recheckPassword, setRecheckPassword] = useState('')
  const [recheckingPending, setRecheckingPending] = useState(false)
  const [submittingAuth, setSubmittingAuth] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)

  const [syncing, setSyncing] = useState(false)
  const [syncingMemories, setSyncingMemories] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [mcpEnv, setMcpEnv] = useState<TboatMcpEnv | null>(null)
  const [copiedMcp, setCopiedMcp] = useState(false)

  const prevAuthenticatedRef = useRef<boolean>(Boolean(authState?.authenticated))
  const prevOpenRef = useRef<boolean>(false)
  const handledDeepLinkNonceRef = useRef<number | null>(null)

  const clearSensitiveFormFields = useCallback(() => {
    setPassword('')
    setRecheckPassword('')
    setSetupToken('')
    setInviteCode('')
    setJoinNote('')
    setCompanyName('')
    setAuthError(null)
  }, [])

  const syncModeForServerUrl = useCallback(
    (url: string | null | undefined, cfg: TboatCloudHostingConfig) => {
      if (!cfg.enabled) {
        setConnectMode('self_hosted')
        return
      }
      const trimmed = url?.trim() ?? ''
      if (!trimmed) {
        setConnectMode('cloud')
        return
      }
      const matched = extractCloudCompanyCode(trimmed, cfg.baseDomain)
      if (matched) {
        setConnectMode('cloud')
        setCompanyCode(matched)
      } else {
        setConnectMode('self_hosted')
      }
    },
    []
  )

  useEffect(() => {
    let active = true
    const getter = window.tboat?.enterprise?.getCloudConfig
    if (!getter) {
      setCloudConfigLoaded(true)
      return
    }
    void getter()
      .then((cfg) => {
        if (!active) return
        setCloudConfig(cfg)
        setCloudConfigLoaded(true)
        if (!cfg.enabled) {
          setConnectMode('self_hosted')
        }
      })
      .catch(() => {
        if (!active) return
        setCloudConfigLoaded(true)
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (authState?.serverUrl) setServerUrl(authState.serverUrl)
  }, [authState?.serverUrl])

  useEffect(() => {
    if (!open) {
      prevOpenRef.current = false
      return
    }
    if (!cloudConfigLoaded) return
    const justOpened = !prevOpenRef.current
    prevOpenRef.current = true
    if (pendingDeepLink || discovery || authState?.authenticated) {
      return
    }
    if (justOpened || !cloudConfig.enabled) {
      syncModeForServerUrl(authState?.serverUrl || serverUrl, cloudConfig)
    }
  }, [
    open,
    cloudConfigLoaded,
    cloudConfig,
    pendingDeepLink,
    discovery,
    authState?.authenticated,
    authState?.serverUrl,
    serverUrl,
    syncModeForServerUrl
  ])

  useEffect(() => {
    const nowAuthenticated = Boolean(authState?.authenticated)
    const wasAuthenticated = prevAuthenticatedRef.current
    prevAuthenticatedRef.current = nowAuthenticated
    if (nowAuthenticated) {
      setLocalPendingNotice(null)
      setDiscovery(null)
      clearSensitiveFormFields()
    } else if (wasAuthenticated) {
      setDiscovery(null)
      setEmail('')
      setDisplayName('')
      clearSensitiveFormFields()
    }
  }, [authState?.authenticated, clearSensitiveFormFields])

  const loadSignedInExtras = useCallback(async () => {
    if (!open || !isEnterpriseSpace) return
    try {
      const env = await window.tboat?.enterprise.getMcpEnv()
      setMcpEnv(env || null)
    } catch {
      setMcpEnv(null)
    }
  }, [open, isEnterpriseSpace, authState?.activeTeamId])

  useEffect(() => {
    void loadSignedInExtras()
  }, [loadSignedInExtras])

  const isSignedIn = !!authState?.authenticated
  const isOffline = isSignedIn && authState?.connectionState === 'offline'
  const isAdmin = hasMinRole(authState?.activeRole, 'admin')
  const mcpAccess = useFeatureAccess('enterprise_mcp_gateway', authState, {
    isPersonalSpace: !isEnterpriseSpace
  })
  const skillsSyncAccess = useFeatureAccess('skill_bundles_sync', authState, {
    isPersonalSpace: !isEnterpriseSpace
  })
  const memorySyncAccess = useFeatureAccess('team_memory_sync', authState, {
    isPersonalSpace: !isEnterpriseSpace
  })
  const engines = connectorStatus?.detectedAgents?.length
    ? connectorStatus.detectedAgents
    : detectedAgents

  const activePendingNotice = !isSignedIn
    ? (localPendingNotice ?? authState?.pendingMembership ?? null)
    : null
  const discoveredInfo = discovery?.serverInfo ?? null
  const compatibility = discovery?.compatibility ?? null
  const isClientTooOld = compatibility?.status === 'client_too_old'
  const discoveryEvalContext = { serverInfo: discoveredInfo, connectionState: 'online' as const }
  const supportsBootstrap = serverHasCapability(discoveredInfo, 'single_company_bootstrap')
  const supportsInvites = evaluateFeatureAccess('invite_links_management', discoveryEvalContext).enabled
  const supportsApproval = evaluateFeatureAccess('member_approval_workflow', discoveryEvalContext).enabled
  const needsInitialSetup = Boolean(
    discovery && discoveredInfo && !discoveredInfo.initialized && supportsBootstrap
  )
  const registrationPolicy = discoveredInfo?.registration.policy ?? 'open'
  const canShowRegisterTab =
    Boolean(discovery?.legacy) || registrationPolicy !== 'disabled' || supportsInvites
  const isInviteRequired =
    supportsInvites &&
    Boolean(
      discoveredInfo?.registration.requireInviteCode ||
        registrationPolicy === 'invite_only' ||
        registrationPolicy === 'disabled'
    )
  const allowedEmailDomains = discoveredInfo?.registration.enforceEmailDomainForRegistration
    ? (discoveredInfo.registration.allowedEmailDomains ?? [])
    : []

  const effectiveConnectMode: 'cloud' | 'self_hosted' = cloudConfig.enabled
    ? connectMode
    : 'self_hosted'
  const trimmedCompanyCode = companyCode.trim()
  const companyCodeValidation = trimmedCompanyCode
    ? validateCompanyCode(trimmedCompanyCode)
    : null
  const resolvedCloudPreviewUrl =
    cloudConfig.enabled && companyCodeValidation?.valid
      ? buildCloudWorkspaceUrl(
          companyCodeValidation.code,
          cloudConfig.baseDomain,
          cloudConfig.protocol
        )
      : null
  const isDiscoveredCloud = Boolean(
    cloudConfig.enabled &&
      discovery &&
      extractCloudCompanyCode(discovery.canonicalUrl || serverUrl, cloudConfig.baseDomain)
  )

  const discoverServerByUrl = useCallback(
    async (rawTargetUrl: string) => {
      if (!window.tboat?.enterprise) return
      const trimmed = rawTargetUrl.trim()
      if (!trimmed) {
        setAuthError(t('enterpriseModal.auth.errorFallback'))
        return
      }
      setCheckingServer(true)
      setAuthError(null)
      try {
        const res = await window.tboat.enterprise.fetchServerInfo(trimmed)
        if (!res.ok) {
          setAuthError(res.error || t('enterpriseModal.auth.connectFailed'))
          return
        }
        setServerUrl(res.canonicalUrl || trimmed)
        setDiscovery(res)
        const info = res.serverInfo ?? null
        if (info?.registration.policy === 'disabled' && !serverHasCapability(info, 'invite_links')) {
          setAuthTab('login')
        }
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : t('enterpriseModal.auth.connectFailed'))
      } finally {
        setCheckingServer(false)
      }
    },
    [t]
  )

  useEffect(() => {
    if (!open || !pendingDeepLink || !cloudConfigLoaded) return
    if (handledDeepLinkNonceRef.current === pendingDeepLink.nonce) return
    handledDeepLinkNonceRef.current = pendingDeepLink.nonce
    onDeepLinkHandled?.()

    if (authState?.authenticated) {
      const sameServer =
        getServerStorageKey(authState.serverUrl) === getServerStorageKey(pendingDeepLink.serverUrl)
      toast.push({
        kind: 'info',
        title: sameServer
          ? t('enterpriseModal.toast.deepLinkAlreadyConnected', {
              server: pendingDeepLink.serverUrl
            })
          : t('enterpriseModal.toast.deepLinkSignOutFirst', {
              server: pendingDeepLink.serverUrl
            })
      })
      return
    }

    setLocalPendingNotice(null)
    if (authState?.pendingMembership && window.tboat?.enterprise?.clearPendingMembership) {
      void window.tboat.enterprise
        .clearPendingMembership()
        .then((next) => onStateUpdated(next))
        .catch(() => undefined)
    }

    setDiscovery(null)
    clearSensitiveFormFields()
    setAuthTab('login')
    setServerUrl(pendingDeepLink.serverUrl)
    if (pendingDeepLink.email) {
      setEmail(pendingDeepLink.email)
    }

    const matchedCode = cloudConfig.enabled
      ? extractCloudCompanyCode(pendingDeepLink.serverUrl, cloudConfig.baseDomain)
      : null
    if (matchedCode) {
      setConnectMode('cloud')
      setCompanyCode(matchedCode)
    } else {
      setConnectMode('self_hosted')
    }

    void discoverServerByUrl(pendingDeepLink.serverUrl)
  }, [
    open,
    pendingDeepLink,
    cloudConfigLoaded,
    cloudConfig,
    authState?.authenticated,
    authState?.serverUrl,
    authState?.pendingMembership,
    onDeepLinkHandled,
    onStateUpdated,
    clearSensitiveFormFields,
    discoverServerByUrl,
    toast,
    t
  ])

  const handleCompanyCodeChange = (raw: string) => {
    setAuthError(null)
    if (cloudConfig.enabled && (raw.includes('://') || raw.includes('.'))) {
      const extracted = extractCloudCompanyCode(raw, cloudConfig.baseDomain)
      if (extracted) {
        setCompanyCode(extracted)
        return
      }
    }
    setCompanyCode(raw.toLowerCase().replace(/\s+/g, ''))
  }

  const handleCreateCloudWorkspace = async () => {
    if (!cloudConfig.enabled || !cloudConfig.consoleUrl) return
    const href = buildCloudConsoleUrl(cloudConfig.consoleUrl, { source: 'desktop' })
    if (!href) return
    const { ok } = await window.tboat.app.openExternal(href)
    if (!ok) toast.push({ kind: 'error', title: t('common.operationFailed') })
  }

  const handleDiscoverServer = async (e: React.FormEvent) => {
    e.preventDefault()
    if (effectiveConnectMode === 'cloud' && cloudConfig.enabled) {
      const check = validateCompanyCode(companyCode)
      if (!check.valid) {
        setAuthError(
          check.reason === 'reserved'
            ? t('enterpriseModal.auth.companyCodeReserved')
            : t('enterpriseModal.auth.companyCodeInvalid')
        )
        return
      }
      const targetUrl = buildCloudWorkspaceUrl(
        check.code,
        cloudConfig.baseDomain,
        cloudConfig.protocol
      )
      setServerUrl(targetUrl)
      await discoverServerByUrl(targetUrl)
      return
    }
    await discoverServerByUrl(serverUrl)
  }

  const handleChangeServer = () => {
    const previousUrl = discovery?.canonicalUrl || serverUrl
    setDiscovery(null)
    setEmail('')
    setDisplayName('')
    clearSensitiveFormFields()
    syncModeForServerUrl(previousUrl, cloudConfig)
  }

  const handleSetupSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!window.tboat?.enterprise || isClientTooOld) return
    const trimmedName = displayName.trim()
    if (trimmedName.length < 2) {
      setAuthError(t('enterpriseModal.auth.realNameRequired'))
      return
    }
    setSubmittingAuth(true)
    setAuthError(null)
    try {
      const targetUrl = discovery?.canonicalUrl || serverUrl.trim()
      const res = await window.tboat.enterprise.setupFirstAdmin({
        serverUrl: targetUrl,
        setupToken: setupToken.trim(),
        companyName: companyName.trim(),
        displayName: trimmedName,
        email: email.trim(),
        password
      })
      if (!res.ok) {
        setAuthError(res.error || t('enterpriseModal.auth.errorFallback'))
        return
      }
      toast.push({
        kind: 'success',
        title: t('enterpriseModal.toast.setupSuccess'),
        description: t('enterpriseModal.toast.authSuccessDesc')
      })
      setPassword('')
      setSetupToken('')
      setDiscovery(null)
      await onStateUpdated(res.state)
      onClose()
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : t('enterpriseModal.auth.connectFailed'))
    } finally {
      setSubmittingAuth(false)
    }
  }

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!window.tboat?.enterprise || isClientTooOld) return
    const targetUrl = discovery?.canonicalUrl || serverUrl.trim()
    if (!targetUrl) {
      setAuthError(t('enterpriseModal.auth.errorFallback'))
      return
    }
    if (authTab === 'register' && displayName.trim().length < 2) {
      setAuthError(t('enterpriseModal.auth.realNameRequired'))
      return
    }
    setSubmittingAuth(true)
    setAuthError(null)
    try {
      const res =
        authTab === 'login'
          ? await window.tboat.enterprise.login({
              email: email.trim(),
              password,
              serverUrl: targetUrl
            })
          : await window.tboat.enterprise.register({
              email: email.trim(),
              password,
              displayName: displayName.trim(),
              joinNote: joinNote.trim() || undefined,
              inviteCode: inviteCode.trim() || undefined,
              serverUrl: targetUrl
            })

      if (res.status === 'pending_approval') {
        const notice: TboatMembershipNotice = res.pendingMembership ?? {
          status: 'pending',
          serverUrl: targetUrl,
          companyName: discoveredInfo?.companyName ?? null,
          email: email.trim(),
          displayName: displayName.trim(),
          message: null
        }
        setLocalPendingNotice(notice)
        toast.push({
          kind: 'info',
          title: t('enterpriseModal.toast.pendingApproval')
        })
        await onStateUpdated(res.state)
        return
      }

      if (
        res.status === 'membership_pending' ||
        res.status === 'membership_rejected' ||
        res.status === 'account_disabled'
      ) {
        if (res.pendingMembership) {
          setLocalPendingNotice(res.pendingMembership)
        }
        await onStateUpdated(res.state)
        return
      }

      if (!res.ok) {
        setAuthError(res.error || t('enterpriseModal.auth.errorFallback'))
        return
      }
      toast.push({
        kind: 'success',
        title:
          authTab === 'login'
            ? t('enterpriseModal.toast.loginSuccess')
            : t('enterpriseModal.toast.registerSuccess'),
        description: t('enterpriseModal.toast.authSuccessDesc')
      })
      setPassword('')
      setDiscovery(null)
      await onStateUpdated(res.state)
      onClose()
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : t('enterpriseModal.auth.connectFailed'))
    } finally {
      setSubmittingAuth(false)
    }
  }

  const handleRecheckPending = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!window.tboat?.enterprise || !activePendingNotice) return
    const pwd = password || recheckPassword
    if (!pwd) return
    setRecheckingPending(true)
    setAuthError(null)
    try {
      const res = await window.tboat.enterprise.login({
        serverUrl: activePendingNotice.serverUrl,
        email: activePendingNotice.email,
        password: pwd
      })
      if (res.ok) {
        setLocalPendingNotice(null)
        setPassword('')
        setRecheckPassword('')
        setDiscovery(null)
        toast.push({
          kind: 'success',
          title: t('enterpriseModal.toast.loginSuccess'),
          description: t('enterpriseModal.toast.authSuccessDesc')
        })
        await onStateUpdated(res.state)
        onClose()
        return
      }
      if (res.status === 'membership_pending') {
        if (res.pendingMembership) setLocalPendingNotice(res.pendingMembership)
        toast.push({ kind: 'info', title: t('enterpriseModal.status.stillPendingToast') })
        await onStateUpdated(res.state)
        return
      }
      if (res.status === 'membership_rejected' || res.status === 'account_disabled') {
        if (res.pendingMembership) setLocalPendingNotice(res.pendingMembership)
        await onStateUpdated(res.state)
        return
      }
      setAuthError(res.error || t('enterpriseModal.auth.errorFallback'))
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : t('enterpriseModal.auth.connectFailed'))
    } finally {
      setRecheckingPending(false)
    }
  }

  const handleClearPending = async () => {
    setLocalPendingNotice(null)
    setRecheckPassword('')
    setPassword('')
    setAuthError(null)
    if (window.tboat?.enterprise?.clearPendingMembership) {
      const next = await window.tboat.enterprise.clearPendingMembership()
      await onStateUpdated(next)
    }
  }

  const handleSwitchTeam = async (teamId: string) => {
    if (!window.tboat?.enterprise) return
    const next = await window.tboat.enterprise.switchTeam(teamId)
    toast.push({ kind: 'success', title: t('enterpriseModal.toast.teamSwitched') })
    await onStateUpdated(next)
  }

  const handleSyncNow = async () => {
    if (!window.tboat?.enterprise) return
    setSyncing(true)
    try {
      const res = await window.tboat.enterprise.syncSkillsNow()
      await onStateUpdated(undefined, res.status)
      toast.push({
        kind: res.ok ? 'success' : 'error',
        title: res.ok
          ? t('enterpriseModal.toast.syncSuccess')
          : res.error || t('enterpriseModal.toast.syncFailed')
      })
    } finally {
      setSyncing(false)
    }
  }

  const handleSyncMemoriesNow = async () => {
    if (!window.tboat?.enterprise?.syncMemoriesNow) return
    setSyncingMemories(true)
    try {
      const res = await window.tboat.enterprise.syncMemoriesNow()
      await onStateUpdated()
      toast.push({
        kind: res.ok ? 'success' : 'error',
        title: res.ok
          ? t('memories.toast.synced', { count: res.count })
          : res.error || t('memories.toast.syncFailed')
      })
    } finally {
      setSyncingMemories(false)
    }
  }

  const handleReconnect = async () => {
    if (!window.tboat?.enterprise) return
    setReconnecting(true)
    try {
      const nextAuth = window.tboat.enterprise.retryConnection
        ? await window.tboat.enterprise.retryConnection()
        : undefined
      if (nextAuth && nextAuth.connectionState === 'offline') {
        await onStateUpdated(nextAuth)
        toast.push({
          kind: 'warning',
          title: t('enterprise.offline.stillOfflineToast')
        })
        return
      }
      const st = await window.tboat.enterprise.reconnectConnector()
      await onStateUpdated(nextAuth, st)
      toast.push({
        kind: st.connected ? 'success' : 'warning',
        title: st.connected
          ? t('enterpriseModal.toast.reconnected')
          : st.lastError || t('enterpriseModal.toast.reconnectAttempted')
      })
    } finally {
      setReconnecting(false)
    }
  }

  const handleAddWorkspace = async () => {
    if (!window.tboat?.workspace || !window.tboat?.enterprise) return
    const res = await window.tboat.workspace.pickFolder()
    if (res.canceled || !res.path) return
    const current = authState?.workspaces || []
    if (current.some((w) => w.path === res.path)) return
    const st = await window.tboat.enterprise.updateConnectorWorkspaces([
      ...current,
      { path: res.path, name: res.name || basename(res.path) }
    ])
    await onStateUpdated(undefined, st)
    toast.push({
      kind: 'success',
      title: t('enterpriseModal.toast.workspaceAdded', { name: basename(res.path) })
    })
  }

  const handleRemoveWorkspace = async (pathToRemove: string) => {
    if (!window.tboat?.enterprise) return
    const next = (authState?.workspaces || []).filter((w) => w.path !== pathToRemove)
    const st = await window.tboat.enterprise.updateConnectorWorkspaces(next)
    await onStateUpdated(undefined, st)
  }

  const openAdmin = async () => {
    if (!isAdmin || !authState?.authenticated || !authState.serverUrl) return
    const href = buildAdminConsoleUrl(authState.serverUrl, {
      adminEndpoint: authState.serverInfo?.endpoints?.admin ?? null,
      locale,
      teamId: authState.activeTeamId
    })
    const { ok } = await window.tboat.app.openExternal(href)
    if (!ok) toast.push({ kind: 'error', title: t('common.operationFailed') })
  }

  const mcpUrl = authState?.serverUrl
    ? resolveSafeServerEndpoint(
        authState.serverUrl,
        mcpEnv?.TBOAT_MCP_URL ||
          connectorStatus?.mcpGatewayUrl ||
          authState.serverInfo?.endpoints?.mcp,
        '/mcp'
      ).replace(/\/+$/, '')
    : mcpEnv?.TBOAT_MCP_URL || connectorStatus?.mcpGatewayUrl || ''

  return (
    <MotionModal
      open={open}
      onClose={onClose}
      variant="dialog"
      panelClassName="enterprise-settings studio-popover w-full max-w-[660px] max-h-[86vh] flex flex-col rounded-2xl overflow-hidden"
    >
        {/* Header */}
        <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5">
          <div className="flex items-center gap-2.5">
            {isSignedIn ? (
              <EnterpriseHubIcon size={19} />
            ) : (
              <TBoatAppIcon size={22} />
            )}
            <div>
              <h3 className="font-display text-title-sm font-semibold tracking-[-0.02em] text-[var(--ink-primary)]">
                {isSignedIn
                  ? t('enterpriseModal.header.titleSignedIn')
                  : t('enterpriseModal.header.titleSignedOut')}
              </h3>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <X strokeWidth={1.5} className="size-4" />
          </button>
        </div>

        {/* Body */}
        {!isSignedIn ? (
          activePendingNotice ? (
            <form onSubmit={(e) => void handleRecheckPending(e)} className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-6">
                <div
                  className={`rounded-xl border p-4 ${
                    activePendingNotice.status === 'pending'
                      ? 'border-amber-500/30 bg-amber-500/10'
                      : 'border-rose-500/30 bg-rose-500/10'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    {activePendingNotice.status === 'pending' ? (
                      <Clock strokeWidth={1.6} className="mt-0.5 size-5 shrink-0 text-amber-500" />
                    ) : (
                      <Ban strokeWidth={1.6} className="mt-0.5 size-5 shrink-0 text-rose-500" />
                    )}
                    <div className="min-w-0 space-y-1">
                      <div className="text-body-sm font-semibold text-[var(--ink-primary)]">
                        {activePendingNotice.status === 'pending'
                          ? t('enterpriseModal.status.pendingTitle', {
                              company:
                                activePendingNotice.companyName ||
                                t('enterpriseModal.status.companyFallback')
                            })
                          : activePendingNotice.status === 'rejected'
                            ? t('enterpriseModal.status.rejectedTitle', {
                                company:
                                  activePendingNotice.companyName ||
                                  t('enterpriseModal.status.companyFallback')
                              })
                            : t('enterpriseModal.status.disabledTitle')}
                      </div>
                      <p className="text-caption text-[var(--ink-secondary)]">
                        {activePendingNotice.status === 'pending'
                          ? t('enterpriseModal.status.pendingDesc')
                          : activePendingNotice.status === 'rejected'
                            ? t('enterpriseModal.status.rejectedDesc')
                            : t('enterpriseModal.status.disabledDesc')}
                      </p>
                      {activePendingNotice.message && activePendingNotice.status !== 'pending' && (
                        <p className="text-caption text-rose-600 dark:text-rose-400">
                          {activePendingNotice.message}
                        </p>
                      )}
                    </div>
                  </div>
                </div>

                <div className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-4 text-caption">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[var(--ink-muted)]">{t('enterpriseModal.auth.serverUrlLabel')}</span>
                    <span className="truncate font-mono text-[var(--ink-primary)]">
                      {activePendingNotice.companyName
                        ? `${activePendingNotice.companyName} · ${activePendingNotice.serverUrl}`
                        : activePendingNotice.serverUrl}
                    </span>
                  </div>
                  {activePendingNotice.displayName && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[var(--ink-muted)]">{t('enterpriseModal.auth.displayNameLabel')}</span>
                      <span className="truncate font-medium text-[var(--ink-primary)]">
                        {activePendingNotice.displayName}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[var(--ink-muted)]">{t('enterpriseModal.auth.emailLabel')}</span>
                    <span className="truncate font-mono text-[var(--ink-primary)]">
                      {activePendingNotice.email}
                    </span>
                  </div>
                </div>

                {activePendingNotice.status === 'pending' && !password && (
                  <div>
                    <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                      {t('enterpriseModal.status.passwordToRecheck')}
                    </label>
                    <input
                      required
                      type="password"
                      value={recheckPassword}
                      onChange={(e) => setRecheckPassword(e.target.value)}
                      placeholder={t('enterpriseModal.auth.passwordPlaceholder')}
                      className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                )}

                {authError && (
                  <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3.5 py-2.5 text-body-sm text-rose-600 dark:text-rose-400">
                    {authError}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
                <span className="text-caption text-[var(--ink-muted)]">
                  {t('enterpriseModal.auth.offlineHint')}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleClearPending()}
                    className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    {t('enterpriseModal.status.backToSignIn')}
                  </button>
                  {activePendingNotice.status === 'pending' && (
                    <button
                      type="submit"
                      disabled={recheckingPending || (!password && !recheckPassword)}
                      className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-50"
                    >
                      {recheckingPending ? (
                        <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
                      ) : (
                        <RefreshCw strokeWidth={1.5} className="size-3.5" />
                      )}
                      {t('enterpriseModal.status.recheckButton')}
                    </button>
                  )}
                </div>
              </div>
            </form>
          ) : !discovery ? (
            /* Step 1: Enter Server URL & Auto-Discover */
            <form onSubmit={(e) => void handleDiscoverServer(e)} className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-6">
                {/* Local Engine Readiness Strip */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
                  <div className="flex items-center gap-2 text-caption text-[var(--ink-secondary)]">
                    <ShieldCheck strokeWidth={1.5} className="h-4 w-4 shrink-0 text-emerald-500" />
                    <span>{t('enterpriseModal.auth.detectedEngines')}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    {AGENT_KINDS.map((kind) => {
                      const info = engines.find((a) => a.kind === kind)
                      return (
                        <span key={kind} className="studio-meta gap-1.5 text-caption">
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              info?.available ? 'bg-emerald-500' : 'bg-[var(--ink-muted)]/55'
                            }`}
                          />
                          <span className="font-medium text-[var(--ink-primary)]">
                            {AGENT_NAMES[kind]}
                          </span>
                          {info?.available && info.version && (
                            <span className="text-[var(--ink-muted)]">{info.version}</span>
                          )}
                        </span>
                      )
                    })}
                  </div>
                </div>

                {cloudConfig.enabled && (
                  <StudioSegmented<'cloud' | 'self_hosted'>
                    className="w-full [&>button]:flex-1 [&>button]:justify-center [&>button]:py-1.5"
                    value={effectiveConnectMode}
                    options={[
                      {
                        value: 'cloud',
                        label: t('enterpriseModal.auth.modeCloud'),
                        icon: Cloud
                      },
                      {
                        value: 'self_hosted',
                        label: t('enterpriseModal.auth.modeSelfHosted'),
                        icon: Building2
                      }
                    ]}
                    onChange={(next) => {
                      setConnectMode(next)
                      setAuthError(null)
                    }}
                  />
                )}

                {effectiveConnectMode === 'cloud' && cloudConfig.enabled ? (
                  <div className="space-y-4">
                    <div>
                      <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                        {t('enterpriseModal.auth.companyCodeLabel')}
                      </label>
                      <div className="flex items-stretch overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] focus-within:border-[var(--accent)]">
                        <input
                          required
                          autoFocus
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={companyCode}
                          onChange={(e) => handleCompanyCodeChange(e.target.value)}
                          placeholder={t('enterpriseModal.auth.companyCodePlaceholder')}
                          className="min-w-0 flex-1 bg-transparent px-3 py-2 font-mono text-body-sm text-[var(--ink-primary)] focus:outline-none"
                        />
                        <span className="flex shrink-0 select-none items-center border-l border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 px-3 font-mono text-caption text-[var(--ink-muted)]">
                          .{cloudConfig.baseDomain}
                        </span>
                      </div>
                      {resolvedCloudPreviewUrl ? (
                        <p className="mt-1.5 flex items-center gap-1.5 text-caption text-emerald-600 dark:text-emerald-400">
                          <Check strokeWidth={1.8} className="size-3.5 shrink-0" />
                          <span className="truncate font-mono">
                            {t('enterpriseModal.auth.cloudUrlPreview', {
                              url: resolvedCloudPreviewUrl
                            })}
                          </span>
                        </p>
                      ) : companyCodeValidation && !companyCodeValidation.valid ? (
                        <p className="mt-1.5 text-caption text-amber-600 dark:text-amber-400">
                          {companyCodeValidation.reason === 'reserved'
                            ? t('enterpriseModal.auth.companyCodeReserved')
                            : t('enterpriseModal.auth.companyCodeInvalid')}
                        </p>
                      ) : (
                        <p className="mt-1.5 text-caption text-[var(--ink-muted)]">
                          {t('enterpriseModal.auth.companyCodeHint')}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 px-4 py-3">
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-body-sm font-medium text-[var(--ink-primary)]">
                          {t('enterpriseModal.auth.needCloudWorkspaceTitle')}
                        </div>
                        <p className="text-caption text-[var(--ink-muted)]">
                          {t('enterpriseModal.auth.needCloudWorkspaceDesc')}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleCreateCloudWorkspace()}
                        className="studio-press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 text-caption font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent-ink)]"
                      >
                        <Sparkles strokeWidth={1.6} className="size-3.5 text-[var(--accent-ink)]" />
                        <span>{t('enterpriseModal.auth.createCloudWorkspace')}</span>
                        <ExternalLink strokeWidth={1.5} className="size-3 text-[var(--ink-muted)]" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                      {t('enterpriseModal.auth.serverUrlLabel')}
                    </label>
                    <input
                      required
                      autoFocus
                      value={serverUrl}
                      onChange={(e) => setServerUrl(e.target.value)}
                      placeholder={t('enterpriseModal.auth.serverUrlPlaceholder')}
                      className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                    <p className="mt-1.5 text-caption text-[var(--ink-muted)]">
                      {t('enterpriseModal.auth.serverUrlHint')}
                    </p>
                  </div>
                )}

                {authError && (
                  <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3.5 py-2.5 text-body-sm text-rose-600 dark:text-rose-400">
                    {authError}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
                <span className="text-caption text-[var(--ink-muted)]">
                  {t('enterpriseModal.auth.offlineHint')}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={onClose}
                    className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={
                      checkingServer ||
                      (effectiveConnectMode === 'cloud'
                        ? !companyCodeValidation?.valid
                        : !serverUrl.trim())
                    }
                    className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-50"
                  >
                    {checkingServer ? (
                      <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
                    ) : (
                      <ArrowRight strokeWidth={1.5} className="size-3.5" />
                    )}
                    {checkingServer
                      ? t('enterpriseModal.auth.checkingServer')
                      : effectiveConnectMode === 'cloud'
                        ? t('enterpriseModal.auth.connectCloud')
                        : t('enterpriseModal.auth.continueServer')}
                  </button>
                </div>
              </div>
            </form>
          ) : (
            /* Step 2: Verified Server -> First-Admin Setup OR Login/Register */
            <form
              onSubmit={(e) => void (needsInitialSetup ? handleSetupSubmit(e) : handleAuthSubmit(e))}
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-6">
                {/* Verified Server Identity Strip */}
                <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    {isDiscoveredCloud ? (
                      <Cloud strokeWidth={1.5} className="size-4 shrink-0 text-[var(--accent-ink)]" />
                    ) : (
                      <Building2 strokeWidth={1.5} className="size-4 shrink-0 text-[var(--accent-ink)]" />
                    )}
                    <div className="min-w-0">
                      <div className="truncate text-body-sm font-semibold text-[var(--ink-primary)]">
                        {needsInitialSetup
                          ? t('enterpriseModal.auth.uninitializedTitle')
                          : discoveredInfo?.companyName || t('enterpriseModal.auth.companyVerified')}
                      </div>
                      <div className="truncate font-mono text-micro text-[var(--ink-muted)]">
                        {discovery.canonicalUrl || serverUrl}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleChangeServer}
                    className="studio-action shrink-0"
                  >
                    {t('enterpriseModal.auth.changeServer')}
                  </button>
                </div>

                {/* Compatibility Banner */}
                {compatibility && compatibility.status !== 'compatible' && (
                  <div
                    className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-caption ${
                      isClientTooOld
                        ? 'border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400'
                        : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    <AlertTriangle strokeWidth={1.6} className="mt-0.5 size-4 shrink-0" />
                    <span>
                      {compatibility.status === 'client_too_old'
                        ? t('enterpriseModal.compat.clientTooOld', {
                            clientVersion: compatibility.clientVersion,
                            minVersion: compatibility.minClientVersion || ''
                          })
                        : compatibility.status === 'legacy_server'
                          ? t('enterpriseModal.compat.legacyServer')
                          : t('enterpriseModal.compat.serverOlder', {
                              protocolVersion: String(compatibility.serverProtocolVersion)
                            })}
                    </span>
                  </div>
                )}

                {needsInitialSetup ? (
                  /* First-Admin Setup Form */
                  <div className="space-y-3.5">
                    <div className="flex items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-caption text-[var(--ink-secondary)]">
                      <KeyRound strokeWidth={1.5} className="mt-0.5 size-4 shrink-0 text-[var(--accent-ink)]" />
                      <span>{t('enterpriseModal.auth.uninitializedHint')}</span>
                    </div>

                    <div>
                      <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                        {t('enterpriseModal.auth.setupTokenLabel')}
                      </label>
                      <input
                        required
                        minLength={16}
                        value={setupToken}
                        onChange={(e) => setSetupToken(e.target.value)}
                        placeholder={t('enterpriseModal.auth.setupTokenPlaceholder')}
                        className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                          {t('enterpriseModal.auth.companyNameLabel')}
                        </label>
                        <input
                          required
                          minLength={2}
                          maxLength={100}
                          value={companyName}
                          onChange={(e) => setCompanyName(e.target.value)}
                          placeholder={t('enterpriseModal.auth.companyNamePlaceholder')}
                          className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                          {t('enterpriseModal.auth.displayNameLabel')}
                        </label>
                        <input
                          required
                          minLength={2}
                          maxLength={60}
                          value={displayName}
                          onChange={(e) => setDisplayName(e.target.value)}
                          placeholder={t('enterpriseModal.auth.displayNamePlaceholder')}
                          className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                          {t('enterpriseModal.auth.emailLabel')}
                        </label>
                        <input
                          required
                          type="email"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          placeholder="admin@company.com"
                          className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                          {t('enterpriseModal.auth.passwordLabel')}
                        </label>
                        <input
                          required
                          type="password"
                          minLength={6}
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder={t('enterpriseModal.auth.passwordPlaceholder')}
                          className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>
                    </div>
                  </div>
                ) : (
                  /* Standard Login / Register */
                  <>
                    {canShowRegisterTab ? (
                      <StudioSegmented<'login' | 'register'>
                        className="w-full [&>button]:flex-1 [&>button]:justify-center [&>button]:py-1.5"
                        value={authTab}
                        options={[
                          { value: 'login', label: t('enterpriseModal.auth.tabLogin') },
                          { value: 'register', label: t('enterpriseModal.auth.tabRegister') }
                        ]}
                        onChange={(next) => {
                          setAuthTab(next)
                          setAuthError(null)
                        }}
                      />
                    ) : (
                      <p className="text-caption text-[var(--ink-muted)]">
                        {t('enterpriseModal.auth.policyDisabledHint')}
                      </p>
                    )}

                    {authTab === 'register' && (
                      <div>
                        <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                          {t('enterpriseModal.auth.displayNameLabel')}
                        </label>
                        <input
                          required
                          minLength={2}
                          maxLength={60}
                          value={displayName}
                          onChange={(e) => setDisplayName(e.target.value)}
                          placeholder={t('enterpriseModal.auth.displayNamePlaceholder')}
                          className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>
                    )}

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                          {t('enterpriseModal.auth.emailLabel')}
                        </label>
                        <input
                          required
                          type="email"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          placeholder="name@company.com"
                          className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                          {t('enterpriseModal.auth.passwordLabel')}
                        </label>
                        <input
                          required
                          type="password"
                          minLength={authTab === 'register' ? 6 : undefined}
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder={t('enterpriseModal.auth.passwordPlaceholder')}
                          className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>
                    </div>

                    {authTab === 'register' && (supportsInvites || supportsApproval) && (
                      <>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          {supportsInvites && (
                            <div className={!supportsApproval ? 'sm:col-span-2' : undefined}>
                              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                                {isInviteRequired
                                  ? t('enterpriseModal.auth.inviteCodeRequiredLabel')
                                  : t('enterpriseModal.auth.inviteCodeLabel')}
                              </label>
                              <input
                                required={isInviteRequired}
                                value={inviteCode}
                                onChange={(e) => setInviteCode(e.target.value)}
                                placeholder={t('enterpriseModal.auth.inviteCodePlaceholder')}
                                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                              />
                            </div>
                          )}
                          {supportsApproval && (
                            <div className={!supportsInvites ? 'sm:col-span-2' : undefined}>
                              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                                {t('enterpriseModal.auth.joinNoteLabel')}
                              </label>
                              <input
                                maxLength={200}
                                value={joinNote}
                                onChange={(e) => setJoinNote(e.target.value)}
                                placeholder={t('enterpriseModal.auth.joinNotePlaceholder')}
                                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
                              />
                            </div>
                          )}
                        </div>

                        <div className="space-y-1 text-caption text-[var(--ink-muted)]">
                          {registrationPolicy === 'approval_required' && supportsApproval && (
                            <p>{t('enterpriseModal.auth.policyApprovalHint')}</p>
                          )}
                          {registrationPolicy === 'invite_only' && supportsInvites && (
                            <p>{t('enterpriseModal.auth.policyInviteOnlyHint')}</p>
                          )}
                          {registrationPolicy === 'disabled' && supportsInvites && (
                            <p>{t('enterpriseModal.auth.policyDisabledInviteHint')}</p>
                          )}
                          {allowedEmailDomains.length > 0 && (
                            <p>
                              {t('enterpriseModal.auth.allowedDomainsHint', {
                                domains: allowedEmailDomains.join(', ')
                              })}
                            </p>
                          )}
                        </div>
                      </>
                    )}

                    {authTab === 'register' && !supportsInvites && !supportsApproval && (
                      <p className="text-caption text-[var(--ink-muted)]">
                        {t('enterpriseModal.auth.firstUserHint')}
                      </p>
                    )}
                  </>
                )}

                {authError && (
                  <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3.5 py-2.5 text-body-sm text-rose-600 dark:text-rose-400">
                    {authError}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
                <span className="text-caption text-[var(--ink-muted)]">
                  {t('enterpriseModal.auth.offlineHint')}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={onClose}
                    className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={submittingAuth || isClientTooOld}
                    className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-50"
                  >
                    {submittingAuth && <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />}
                    {needsInitialSetup
                      ? t('enterpriseModal.auth.submitSetup')
                      : authTab === 'login'
                        ? t('enterpriseModal.auth.submitLogin')
                        : t('enterpriseModal.auth.submitRegister')}
                  </button>
                </div>
              </div>
            </form>
          )
        ) : (
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {/* Account & Team Bar */}
            <div className="px-5 py-3 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 flex items-center justify-between gap-3 flex-wrap shrink-0">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-full bg-[var(--accent)] text-[var(--accent-fg)] text-caption font-semibold flex items-center justify-center shrink-0">
                  {(authState.user?.displayName || 'T').slice(-2)}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-body-sm font-semibold text-[var(--ink-primary)] truncate">
                      {authState.user?.displayName}
                    </span>
                    {authState.activeRole && (
                      <span className="px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-ink)] text-micro font-medium">
                        {ROLE_LABELS[authState.activeRole]}
                      </span>
                    )}
                  </div>
                  <div className="text-caption text-[var(--ink-muted)] truncate">
                    {authState.user?.email} · {authState.serverUrl}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                {authState.teams.length > 1 && (
                  <StudioSelect
                    className="w-[148px]"
                    value={authState.activeTeamId || ''}
                    options={authState.teams.map((team) => ({ value: team.id, label: team.name }))}
                    onChange={(teamId) => void handleSwitchTeam(teamId)}
                  />
                )}
                {isEnterpriseSpace && isAdmin && (
                  <button
                    type="button"
                    onClick={() => void openAdmin()}
                    title={t('browser.action.openExternal')}
                    className="studio-press inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1.5 text-caption font-medium text-[var(--accent-ink)] hover:bg-[var(--bg-hover)]"
                  >
                    <ExternalLink strokeWidth={1.5} className="size-3.5" />
                    {t('enterpriseModal.account.admin')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={onLogout}
                  className="studio-action hover:text-rose-600 dark:hover:text-rose-400"
                >
                  <LogOut strokeWidth={1.5} className="w-3.5 h-3.5" />
                  {t('enterpriseModal.account.signOut')}
                </button>
              </div>
              {open && isEnterpriseSpace && !isOffline && authState.activeTeamId && (
                <MyMonthlyUsage key={`${authState.user?.id}:${authState.activeTeamId}`} teamId={authState.activeTeamId} />
              )}
            </div>

            {isOffline && (
              <div className="flex items-center justify-between gap-3 border-b border-amber-500/25 bg-amber-500/10 px-5 py-2.5 text-caption text-amber-900 dark:text-amber-200">
                <div className="flex min-w-0 items-center gap-2">
                  <WifiOff strokeWidth={1.6} className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span className="truncate">{t('enterprise.offline.bannerMessage')}</span>
                </div>
                <button
                  type="button"
                  disabled={reconnecting}
                  onClick={() => void handleReconnect()}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-amber-500/35 bg-[var(--bg-canvas)]/80 px-2 text-micro font-medium text-amber-900 hover:bg-[var(--bg-canvas)] disabled:opacity-50 dark:text-amber-200"
                >
                  <RefreshCw strokeWidth={1.6} className={`size-3 ${reconnecting ? 'animate-spin' : ''}`} />
                  {reconnecting ? t('enterprise.offline.retryingBtn') : t('enterprise.offline.retryBtn')}
                </button>
              </div>
            )}

            {!isEnterpriseSpace && (
              <div className="p-6 text-body-sm text-[var(--ink-secondary)]">
                {authState.teams.length > 0
                  ? t('enterpriseModal.account.personalSpaceHint')
                  : t('enterpriseModal.account.noActiveTeamHint')}
              </div>
            )}

            {isEnterpriseSpace && <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[var(--border-hairline)] px-5">
              {/* Node Connection & Detected Engines */}
              <div className="space-y-3 py-5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2.5 h-2.5 rounded-full ${
                        connectorStatus?.connected
                          ? 'bg-emerald-500'
                          : connectorStatus?.connecting
                            ? 'bg-amber-500 animate-pulse'
                            : 'bg-[var(--ink-muted)]/55'
                      }`}
                    />
                    <span className="text-body-sm font-semibold text-[var(--ink-primary)]">
                      {t('enterpriseModal.node.label', {
                        name:
                          connectorStatus?.nodeName ||
                          t('enterpriseModal.node.connectingPlaceholder')
                      })}
                    </span>
                    <span className="text-caption text-[var(--ink-muted)]">
                      {connectorStatus?.connected
                        ? t('enterpriseModal.node.online')
                        : connectorStatus?.connecting
                          ? t('enterpriseModal.node.connecting')
                          : t('enterpriseModal.node.offline')}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={reconnecting}
                    onClick={() => void handleReconnect()}
                    className="studio-action"
                  >
                    <RefreshCw strokeWidth={1.5} className={`w-3 h-3 ${reconnecting ? 'animate-spin' : ''}`} />
                    {t('enterpriseModal.node.reconnect')}
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-8">
                  {AGENT_KINDS.map((kind) => {
                    const info = engines.find((e) => e.kind === kind)
                    return (
                      <div
                        key={kind}
                        className="min-w-0"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-body-sm font-semibold text-[var(--ink-primary)]">
                            {AGENT_NAMES[kind]}
                          </span>
                          <span
                            className={`text-micro font-medium ${
                              info?.available
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-[var(--ink-muted)]'
                            }`}
                          >
                            {info?.available
                              ? t('enterpriseModal.engine.ready')
                              : t('enterpriseModal.engine.notDetected')}
                          </span>
                        </div>
                        <div className="mt-1 text-micro font-mono text-[var(--ink-muted)] truncate">
                          {info?.version ||
                            info?.binaryPath ||
                            t('enterpriseModal.engine.notInstalled')}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* Skill Sync & Toggles */}
              <div className="space-y-3.5 py-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <SkillsSparkIcon size={16} />
                    <div>
                      <div className="text-body-sm font-semibold text-[var(--ink-primary)]">
                        {t('enterpriseModal.skills.syncSummary', {
                          active:
                            syncedSkills?.activeCount ??
                            connectorStatus?.syncedSkillCount ??
                            0,
                          mandatory: syncedSkills?.mandatoryCount ?? 0
                        })}
                      </div>
                      <div className="text-micro text-[var(--ink-muted)]">
                        {t('enterpriseModal.skills.lastSync', {
                          time: formatRelativeTime(
                            syncedSkills?.lastSyncAt || connectorStatus?.lastSyncAt
                          )
                        })}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onManage('skills')}
                      className="studio-action"
                    >
                      {t('skills.header.title')}
                      {pendingDraftCount > 0 && (
                        <span className="rounded-full bg-[var(--accent-soft)] px-1.5 tabular-nums text-[var(--accent-ink)]">
                          {t('skills.tabs.drafts', { count: pendingDraftCount })}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={syncing || !skillsSyncAccess.enabled}
                      onClick={() => void handleSyncNow()}
                      className="studio-action studio-action-accent disabled:opacity-50"
                    >
                      <RefreshCw strokeWidth={1.5} className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
                      {t('enterpriseModal.skills.syncNow')}
                    </button>
                  </div>
                </div>

                <div className="space-y-3">
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Brain strokeWidth={1.5} className="w-4 h-4 text-[var(--accent-ink)] shrink-0" />
                        <div className="min-w-0">
                          <div className="text-body-sm font-medium text-[var(--ink-primary)]">
                            {t('enterpriseModal.memory.title')}
                          </div>
                          <div className="text-micro text-[var(--ink-muted)]">
                            {t('enterpriseModal.memory.statusLine', {
                              count: connectorStatus?.memoryIndexCount ?? 0,
                              time: formatRelativeTime(connectorStatus?.lastMemorySyncAt)
                            })}
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onManage('memories')}
                          className="studio-action"
                        >
                          {t('memories.title')}
                        </button>
                        <button
                          type="button"
                          disabled={syncingMemories || !memorySyncAccess.enabled}
                          onClick={() => void handleSyncMemoriesNow()}
                          className="studio-action shrink-0 disabled:opacity-50"
                        >
                          <RefreshCw
                            strokeWidth={1.5}
                            className={`w-3 h-3 ${syncingMemories ? 'animate-spin' : ''}`}
                          />
                          {t('memories.header.syncNow')}
                        </button>
                      </div>
                    </div>
                  </div>

                  {personalItemCount > 0 && onOpenMigrationModal && (
                    <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--border-hairline)]">
                      <div>
                        <div className="text-body-sm font-medium text-[var(--ink-primary)]">
                          {t('space.importFromPersonal')}
                        </div>
                        <div className="text-micro text-[var(--ink-muted)]">
                          {t('space.migration.subtitle')}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          onClose()
                          onOpenMigrationModal()
                        }}
                        className="studio-action shrink-0"
                      >
                        {t('space.importFromPersonal')}
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Managed Local Workspaces */}
              <div className="space-y-3 py-5">
                <div className="flex items-center justify-between">
                  <div className="text-body-sm font-semibold text-[var(--ink-primary)] flex items-center gap-1.5">
                    <Folder strokeWidth={1.5} className="w-4 h-4 text-[var(--accent-ink)]" />
                    {t('enterpriseModal.workspaces.title')}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleAddWorkspace()}
                    className="studio-action studio-action-accent"
                  >
                    <FolderPlus strokeWidth={1.5} className="w-3.5 h-3.5" />
                    {t('enterpriseModal.workspaces.add')}
                  </button>
                </div>
                {(authState.workspaces || []).length === 0 ? (
                  <div className="text-caption text-[var(--ink-muted)] py-2">
                    {t('enterpriseModal.workspaces.empty')}
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--border-hairline)]">
                    {authState.workspaces.map((w) => (
                      <div
                        key={w.path}
                        className="flex items-center justify-between gap-2 py-2"
                      >
                        <div className="min-w-0">
                          <div className="text-body-sm font-medium text-[var(--ink-primary)] truncate">
                            {w.name || basename(w.path)}
                          </div>
                          <div className="text-micro font-mono text-[var(--ink-muted)] truncate">
                            {w.path}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleRemoveWorkspace(w.path)}
                          className="p-1 rounded-md text-[var(--ink-muted)] hover:text-rose-500 hover:bg-[var(--bg-hover)] shrink-0"
                        >
                          <Trash2 strokeWidth={1.5} className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Enterprise MCP Gateway */}
              <div className="flex items-center justify-between gap-3 py-5">
                <div className="min-w-0">
                  <div className="text-body-sm font-semibold text-[var(--ink-primary)] flex items-center gap-1.5">
                    <Sparkles strokeWidth={1.5} className="w-3.5 h-3.5 text-[var(--accent-ink)]" />
                    {t('enterpriseModal.mcp.title')}
                  </div>
                  <div className="mt-1 text-caption font-mono text-[var(--ink-muted)] truncate">
                    {!mcpAccess.enabled && mcpAccess.reason === 'offline_degraded'
                      ? t('enterprise.offline.mcpPaused')
                      : mcpUrl}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={!mcpUrl || (!mcpAccess.enabled && mcpAccess.reason === 'offline_degraded')}
                  onClick={async () => {
                    if (await copyText(mcpUrl)) {
                      setCopiedMcp(true)
                      setTimeout(() => setCopiedMcp(false), 1500)
                    }
                  }}
                  className="studio-action shrink-0 disabled:opacity-50"
                >
                  {copiedMcp ? (
                    <Check strokeWidth={1.5} className="w-3.5 h-3.5 text-emerald-500" />
                  ) : (
                    <Copy strokeWidth={1.5} className="w-3.5 h-3.5" />
                  )}
                  {copiedMcp ? t('enterpriseModal.mcp.copied') : t('enterpriseModal.mcp.copyUrl')}
                </button>
              </div>
            </div>}
          </div>
        )}
    </MotionModal>
  )
}
