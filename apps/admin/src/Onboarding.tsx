import { useEffect, useState, type FormEvent } from 'react'
import type { AuthMeResponse, RegisterResponse, ServerInfoResponse } from '@tboat/protocol'
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  CheckCircle2,
  Clock,
  Copy,
  KeyRound,
  Monitor,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react'
import { ApiError, api, registerAccount, setupFirstAdmin } from './api'
import { tr } from './i18n'
import { ErrorMessage } from './ui'

export function parseHashRoute(hash: string) {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  const queryIndex = raw.indexOf('?')
  const rawPath = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw
  const query = queryIndex >= 0 ? raw.slice(queryIndex + 1) : ''
  const path = rawPath.replace(/^\/+/, '')
  return { path, params: new URLSearchParams(query), raw }
}

function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

export function resolveDisplayServerUrl(serverInfo: ServerInfoResponse | null): string {
  const browserBase = (
    location.origin + location.pathname.replace(/\/admin(?:\/.*)?$/, '').replace(/\/+$/, '')
  ).replace(/\/+$/, '')
  const canonical = serverInfo?.canonicalUrl?.trim().replace(/\/+$/, '')
  if (!canonical) return browserBase
  try {
    const parsedCanonical = new URL(canonical)
    const parsedBrowser = new URL(browserBase)
    if (isLocalHost(parsedCanonical.hostname) && !isLocalHost(parsedBrowser.hostname)) {
      return browserBase
    }
  } catch {
    return browserBase
  }
  return canonical
}

function CompanyPill({ name }: { name?: string | null }) {
  if (!name) return null
  return (
    <div className="auth-company" aria-label={tr('workspaceLabel')}>
      <Building2 size={15} />
      <span>{name}</span>
    </div>
  )
}

export function SetupView({
  serverInfo,
  initialToken,
  canReturnToConsole,
  onCompleted,
  onGoToSignIn,
}: {
  serverInfo: ServerInfoResponse | null
  initialToken: string
  canReturnToConsole: boolean
  onCompleted: (auth: AuthMeResponse, companyName: string) => void
  onGoToSignIn: () => void
}) {
  const [setupToken, setSetupToken] = useState(initialToken)
  const [companyName, setCompanyName] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (initialToken) setSetupToken(initialToken)
  }, [initialToken])

  if (serverInfo?.initialized) {
    return (
      <div className="stack auth-panel">
        <CompanyPill name={serverInfo.companyName} />
        <div className="auth-status-card" data-tone="good">
          <div className="row">
            <ShieldCheck size={18} />
            <strong>{tr('alreadyInitializedTitle')}</strong>
          </div>
          <p className="muted">
            {tr('alreadyInitializedBody', { company: serverInfo.companyName || 'TBoat' })}
          </p>
        </div>
        <button type="button" className="primary" onClick={onGoToSignIn}>
          {canReturnToConsole ? tr('openConsole') : tr('goToSignIn')}
          <ArrowRight size={16} />
        </button>
      </div>
    )
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const cleanToken = setupToken.trim()
    const cleanCompany = companyName.trim()
    const cleanName = displayName.trim()
    const cleanEmail = email.trim()

    if (cleanToken.length < 16) {
      setError(tr('errSetupTokenMin'))
      return
    }
    if (cleanCompany.length < 2) {
      setError(tr('errCompanyNameMin'))
      return
    }
    if (cleanName.length < 2) {
      setError(tr('errDisplayNameMin'))
      return
    }
    if (password.length < 6) {
      setError(tr('errPasswordMin'))
      return
    }

    setBusy(true)
    setError('')
    try {
      const res = await setupFirstAdmin({
        setupToken: cleanToken,
        companyName: cleanCompany,
        displayName: cleanName,
        email: cleanEmail,
        password,
      })
      onCompleted(
        {
          user: res.user,
          teams: res.teams,
          activeTeamId: res.activeTeamId,
        },
        cleanCompany,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="stack auth-panel" onSubmit={handleSubmit}>
      <div className="auth-heading">
        <h1>{tr('setupTitle')}</h1>
        <p className="muted">{tr('setupSubtitle')}</p>
      </div>
      <label>
        {tr('setupToken')}
        <input
          name="setupToken"
          className="mono-input"
          value={setupToken}
          onChange={(e) => setSetupToken(e.target.value)}
          placeholder="tbsetup_..."
          autoComplete="off"
          required
          autoFocus={!initialToken}
        />
        <small>{tr('setupTokenHint')}</small>
      </label>
      <label>
        {tr('companyName')}
        <input
          name="companyName"
          value={companyName}
          onChange={(e) => setCompanyName(e.target.value)}
          placeholder={tr('companyNamePlaceholder')}
          minLength={2}
          maxLength={100}
          required
          autoFocus={Boolean(initialToken)}
        />
      </label>
      <label>
        {tr('adminName')}
        <input
          name="displayName"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder={tr('realNamePlaceholder')}
          minLength={2}
          maxLength={60}
          required
        />
      </label>
      <label>
        {tr('email')}
        <input
          type="email"
          name="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="admin@company.com"
          autoComplete="username"
          required
        />
      </label>
      <label>
        {tr('password')}
        <input
          type="password"
          name="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
          minLength={6}
          maxLength={128}
          required
        />
      </label>
      <ErrorMessage error={error} />
      <button className="primary" type="submit" disabled={busy}>
        {busy ? tr('settingUp') : tr('setupSubmit')}
        <ArrowRight size={16} />
      </button>
    </form>
  )
}

export function JoinView({
  serverInfo,
  initialInvite,
  canReturnToConsole,
  onSignedIn,
  onSessionCleared,
  onGoToSignIn,
  onBackToConsole,
}: {
  serverInfo: ServerInfoResponse | null
  initialInvite: string
  canReturnToConsole: boolean
  onSignedIn: (auth: AuthMeResponse) => void
  onSessionCleared: () => void
  onGoToSignIn: () => void
  onBackToConsole: () => void
}) {
  const [inviteCode, setInviteCode] = useState(initialInvite)
  const [displayName, setDisplayName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [joinNote, setJoinNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<RegisterResponse | null>(null)
  const [copiedUrl, setCopiedUrl] = useState(false)

  useEffect(() => {
    if (initialInvite) setInviteCode(initialInvite)
  }, [initialInvite])

  const policy = serverInfo?.registration.policy ?? 'approval_required'
  const inviteRequired = policy === 'invite_only' || policy === 'disabled'
  const companyName = serverInfo?.companyName ?? ''
  const allowedDomains = serverInfo?.registration.allowedEmailDomains ?? []
  const enforceDomains = Boolean(
    serverInfo?.registration.enforceEmailDomainForRegistration && allowedDomains.length > 0,
  )

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const cleanInvite = inviteCode.trim()
    const cleanName = displayName.trim()
    const cleanEmail = email.trim()
    const cleanNote = joinNote.trim()

    if (inviteRequired && !cleanInvite) {
      setError(tr('errInviteRequired'))
      return
    }
    if (cleanName.length < 2) {
      setError(tr('errDisplayNameMin'))
      return
    }
    if (password.length < 6) {
      setError(tr('errPasswordMin'))
      return
    }

    setBusy(true)
    setError('')
    try {
      const res = await registerAccount({
        email: cleanEmail,
        password,
        displayName: cleanName,
        ...(cleanNote ? { joinNote: cleanNote } : {}),
        ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
      })
      if (
        res.status === 'active' &&
        !res.teams.some((t) => t.role === 'admin' || t.role === 'owner')
      ) {
        // Clear the browser cookie for non-admin joins so refreshing does not trap users in "Access restricted".
        void api('/auth/logout', 'POST').catch(() => undefined)
        onSessionCleared()
      }
      setResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('failed'))
    } finally {
      setBusy(false)
    }
  }

  async function copyServerUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url)
      setCopiedUrl(true)
      setTimeout(() => setCopiedUrl(false), 2000)
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }

  if (result?.status === 'pending_approval') {
    const resolvedCompany = result.companyName || companyName || 'TBoat'
    return (
      <div className="stack auth-panel">
        <CompanyPill name={resolvedCompany} />
        <div className="auth-status-card" data-tone="warn" role="status">
          <div className="row">
            <Clock size={18} />
            <strong>{tr('joinPendingTitle')}</strong>
            <span className="badge" data-status="pending">
              {tr('memberStatusPending')}
            </span>
          </div>
          <p>{tr('joinPendingBody', { company: resolvedCompany })}</p>
          <dl className="auth-meta">
            <div>
              <dt>{tr('realName')}</dt>
              <dd>{result.user.displayName}</dd>
            </div>
            <div>
              <dt>{tr('email')}</dt>
              <dd>{result.user.email}</dd>
            </div>
          </dl>
        </div>
        <button type="button" className="primary" onClick={onGoToSignIn}>
          {tr('goToSignIn')}
          <ArrowRight size={16} />
        </button>
      </div>
    )
  }

  if (result?.status === 'active') {
    const canAdmin = result.teams.some((t) => t.role === 'admin' || t.role === 'owner')
    const resolvedCompany = result.teams[0]?.name || companyName || 'TBoat'
    const serverAddr = resolveDisplayServerUrl(serverInfo)
    return (
      <div className="stack auth-panel">
        <CompanyPill name={resolvedCompany} />
        <div className="auth-status-card" data-tone="good" role="status">
          <div className="row">
            <CheckCircle2 size={18} />
            <strong>{tr('joinActiveTitle')}</strong>
            <span className="badge" data-status="active">
              {tr('memberStatusActive')}
            </span>
          </div>
          <p>{tr('joinActiveBody', { company: resolvedCompany })}</p>
          <dl className="auth-meta">
            <div>
              <dt>{tr('realName')}</dt>
              <dd>{result.user.displayName}</dd>
            </div>
            <div>
              <dt>{tr('email')}</dt>
              <dd>{result.user.email}</dd>
            </div>
          </dl>
          <label>
            {tr('serverAddress')}
            <div className="copy-field">
              <input
                dir="ltr"
                className="mono-input"
                readOnly
                value={serverAddr}
                onFocus={(e) => e.target.select()}
              />
              <button type="button" onClick={() => copyServerUrl(serverAddr)}>
                <Copy size={14} />
                {copiedUrl ? tr('copied') : tr('copy')}
              </button>
            </div>
          </label>
        </div>
        {canAdmin ? (
          <button
            type="button"
            className="primary"
            onClick={() =>
              onSignedIn({
                user: result.user,
                teams: result.teams,
                activeTeamId: result.activeTeamId,
              })
            }
          >
            {tr('openConsole')}
            <ArrowRight size={16} />
          </button>
        ) : (
          <div className="info-hint" role="note">
            <Monitor size={16} />
            <span>{tr('joinDesktopNextSteps')}</span>
          </div>
        )}
      </div>
    )
  }

  return (
    <form className="stack auth-panel" onSubmit={handleSubmit}>
      <CompanyPill name={companyName} />
      <div className="auth-heading">
        <h1>{companyName ? tr('joinTitle', { company: companyName }) : tr('joinTitleGeneric')}</h1>
        <p className="muted">{tr('joinSubtitle')}</p>
      </div>
      {policy === 'disabled' && !inviteCode.trim() && (
        <div className="auth-notice" data-tone="warn">
          <KeyRound size={16} />
          <span>{tr('joinDisabledNotice')}</span>
        </div>
      )}
      {policy === 'invite_only' && !inviteCode.trim() && (
        <div className="auth-notice" data-tone="info">
          <KeyRound size={16} />
          <span>{tr('joinNeedInviteNotice')}</span>
        </div>
      )}
      <label>
        {inviteRequired ? tr('inviteCode') : tr('inviteCodeOptional')}
        <input
          name="inviteCode"
          className="mono-input"
          value={inviteCode}
          onChange={(e) => setInviteCode(e.target.value)}
          placeholder={tr('inviteCodePlaceholder')}
          autoComplete="off"
          required={inviteRequired}
        />
      </label>
      <label>
        {tr('realName')}
        <input
          name="displayName"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder={tr('realNamePlaceholder')}
          minLength={2}
          maxLength={60}
          required
          autoFocus
        />
      </label>
      <label>
        {tr('email')}
        <input
          type="email"
          name="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="name@company.com"
          autoComplete="username"
          required
        />
        {enforceDomains && !inviteCode.trim() && (
          <small>{tr('joinAllowedDomainsHint', { domains: allowedDomains.join(', ') })}</small>
        )}
      </label>
      <label>
        {tr('password')}
        <input
          type="password"
          name="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
          minLength={6}
          maxLength={128}
          required
        />
      </label>
      <label>
        {tr('joinNote')}
        <input
          name="joinNote"
          value={joinNote}
          onChange={(e) => setJoinNote(e.target.value)}
          placeholder={tr('joinNotePlaceholder')}
          maxLength={200}
        />
      </label>
      <ErrorMessage error={error} />
      <button className="primary" type="submit" disabled={busy}>
        {busy ? tr('joining') : tr('joinSubmit')}
        <ArrowRight size={16} />
      </button>
      <div className="auth-links">
        <a
          href="#sign-in"
          onClick={(e) => {
            e.preventDefault()
            onGoToSignIn()
          }}
        >
          {tr('haveAccount')}
        </a>
        {canReturnToConsole && (
          <a
            href="#overview"
            onClick={(e) => {
              e.preventDefault()
              onBackToConsole()
            }}
          >
            {tr('backToConsole')}
          </a>
        )}
      </div>
    </form>
  )
}

export function SignInView({
  serverInfo,
  externalError,
  onSignedIn,
  onGoToJoin,
}: {
  serverInfo: ServerInfoResponse | null
  externalError: string
  onSignedIn: (auth: AuthMeResponse) => void
  onGoToJoin: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [errorCode, setErrorCode] = useState<string>()

  async function login(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    setBusy(true)
    setError('')
    setErrorCode(undefined)
    try {
      const { user, teams, activeTeamId } = await api<AuthMeResponse>('/auth/login', 'POST', {
        email: String(form.get('email')).trim(),
        password: form.get('password'),
      })
      onSignedIn({ user, teams, activeTeamId })
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message)
        setErrorCode(err.code)
      } else {
        setError((err as Error).message)
      }
    } finally {
      setBusy(false)
    }
  }

  const displayError = error || externalError

  return (
    <form className="stack auth-panel" onSubmit={login}>
      <CompanyPill name={serverInfo?.companyName} />
      <h1>{tr('signIn')}</h1>
      <label>
        {tr('email')}{' '}
        <input
          type="email"
          name="email"
          autoComplete="username"
          placeholder="name@company.com"
          required
          autoFocus
        />
      </label>
      <label>
        {tr('password')}{' '}
        <input name="password" type="password" autoComplete="current-password" required />
      </label>
      {errorCode === 'membership_pending' ? (
        <div className="auth-status-card" data-tone="warn" role="alert">
          <div className="row">
            <Clock size={16} />
            <strong>{tr('memberStatusPending')}</strong>
          </div>
          <p>{displayError}</p>
        </div>
      ) : (
        <ErrorMessage error={displayError} />
      )}
      <button className="primary" disabled={busy}>
        {busy ? tr('signingIn') : tr('signIn')}
        <ArrowRight size={16} />
      </button>
      {serverInfo?.initialized && (
        <div className="auth-links">
          <a
            href="#/join"
            onClick={(e) => {
              e.preventDefault()
              onGoToJoin()
            }}
          >
            {tr('needToJoin')}
          </a>
        </div>
      )}
    </form>
  )
}

export function NoAccessView({
  account,
  serverInfo,
  busy,
  error,
  onLogout,
}: {
  account: AuthMeResponse
  serverInfo: ServerInfoResponse | null
  busy: boolean
  error: string
  onLogout: () => void
}) {
  const [copied, setCopied] = useState(false)
  const serverAddr = resolveDisplayServerUrl(serverInfo)

  async function copyUrl() {
    try {
      await navigator.clipboard.writeText(serverAddr)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }

  return (
    <div className="stack auth-panel">
      <CompanyPill name={serverInfo?.companyName} />
      <div className="auth-heading">
        <h1>{tr('noAccess')}</h1>
        <p className="muted">
          {account.user.email} · {tr('adminOnly')}
        </p>
      </div>
      <div className="auth-status-card" data-tone="info">
        <div className="row">
          <Monitor size={17} />
          <strong>{tr('noAccessDesktopTitle')}</strong>
        </div>
        <p className="muted">{tr('noAccessDesktopBody')}</p>
        <label>
          {tr('serverAddress')}
          <div className="copy-field">
            <input
              dir="ltr"
              className="mono-input"
              readOnly
              value={serverAddr}
              onFocus={(e) => e.target.select()}
            />
            <button type="button" onClick={copyUrl}>
              <Copy size={14} />
              {copied ? tr('copied') : tr('copy')}
            </button>
          </div>
        </label>
      </div>
      <button type="button" onClick={onLogout} disabled={busy}>
        {tr('switchAccount')}{' '}
      </button>
      <ErrorMessage error={error} />
    </div>
  )
}

export function TenantStatusErrorView({
  code,
}: {
  code: 'tenant_not_found' | 'tenant_suspended'
}) {
  const isSuspended = code === 'tenant_suspended'
  const currentUrl = resolveDisplayServerUrl(null)
  return (
    <div className="stack auth-panel">
      <div className="auth-status-card" data-tone={isSuspended ? 'danger' : 'warn'} role="alert">
        <div className="row">
          {isSuspended ? <ShieldAlert size={18} /> : <AlertTriangle size={18} />}
          <strong>{isSuspended ? tr('tenantSuspendedTitle') : tr('tenantNotFoundTitle')}</strong>
        </div>
        <p>{isSuspended ? tr('tenantSuspendedBody') : tr('tenantNotFoundBody')}</p>
        {!isSuspended && (
          <code className="resource-id">
            <bdi dir="ltr">{currentUrl}</bdi>
          </code>
        )}
      </div>
    </div>
  )
}
