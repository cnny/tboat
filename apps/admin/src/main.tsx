import { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { AuthMeResponse, ServerInfoResponse, TeamWithRole } from '@tboat/protocol'
import {
  Blocks,
  BookOpen,
  CalendarRange,
  ChartNoAxesCombined,
  CheckCircle2,
  ClipboardList,
  Folders,
  GitBranch,
  Languages,
  LayoutDashboard,
  LibraryBig,
  LogOut,
  Menu,
  Monitor,
  Network,
  PanelLeft,
  ScrollText,
  Settings2,
  Users,
  UsersRound,
  X,
  type LucideIcon,
} from 'lucide-react'
import logo from '@tboat/design-system/assets/icons/tboat-app-icon.png'
import '@tboat/design-system/tokens.css'
import '@tboat/design-system/skins.css'
import '@tboat/design-system/shuimo.css'
import { SUPPORTED_LOCALES, type Locale } from '@tboat/protocol'
import { locale, applyLanguage, tr } from './i18n'
import './style.css'
import { Select, namedOptions } from './Select'
import { AdminContext, ApiError, api, getServerInfo } from './api'
import { ErrorMessage } from './ui'
import {
  JoinView,
  NoAccessView,
  SetupView,
  SignInView,
  TenantStatusErrorView,
  parseHashRoute,
} from './Onboarding'
import { Organization } from './Organization'
import { Projects } from './Projects'
import { Assets } from './Assets'
import { Catalog } from './Catalog'
import { Research } from './Research'
import { Dashboard } from './Dashboard'

function navigation(): { name: string; pages: [string, string, LucideIcon][]; owner?: boolean }[] {
  return [
    {
      name: tr('analytics'),
      owner: true,
      pages: [
        ['overview', tr('overview'), LayoutDashboard],
        ['usage', tr('usage'), ChartNoAxesCombined],
      ],
    },
    {
      name: tr('engineering'),
      pages: [
        ['projects', tr('projects'), Folders],
        ['requirements', tr('requirements'), ClipboardList],
        ['sprints', tr('sprints'), CalendarRange],
        ['workload', tr('workload'), UsersRound],
        ['templates', tr('templates'), GitBranch],
      ],
    },
    {
      name: tr('organization'),
      pages: [
        ['members', tr('members'), Users],
        ['departments', tr('departments'), Network],
      ],
    },
    {
      name: tr('assets'),
      pages: [
        ['catalog', tr('catalog'), BookOpen],
        ['skills', tr('skills'), Blocks],
        ['memories', tr('memories'), LibraryBig],
      ],
    },
    {
      name: tr('system'),
      pages: [
        ['nodes', tr('nodes'), Monitor],
        ['audit', tr('audit'), ScrollText],
        ['settings', tr('settings'), Settings2],
      ],
    },
  ]
}

function Language({
  value,
  disabled,
  onChange,
}: {
  value: Locale
  disabled: boolean
  onChange: (locale: Locale) => void
}) {
  return (
    <Select
      className="language"
      icon={<Languages size={17} />}
      disabled={disabled}
      aria-label={tr('language')}
      value={value}
      onChange={(next) => onChange(next as Locale)}
      options={SUPPORTED_LOCALES.map((opt) => ({
        value: opt.code,
        label: opt.nativeLabel,
        lang: opt.htmlLang,
        dir: opt.dir,
      }))}
    />
  )
}

function Brand() {
  return (
    <div className="brand">
      <img width={35} height={35} src={logo} alt="" />
      TBoat <span>{tr('console')}</span>
    </div>
  )
}

function Page({ page, query }: { page: string; query: URLSearchParams }) {
  switch (page) {
    case 'projects':
      return <Projects query={query} />
    case 'catalog':
      return <Catalog />
    case 'overview':
    case 'usage':
      return <Dashboard page={page} repo={query.get('repo')} />
    case 'skills':
    case 'memories':
      return (
        <Assets
          page={page}
          unclassified={query.get('unclassified') === '1'}
          projectId={query.get('projectId')}
          skillId={query.get('skillId')}
        />
      )
    case 'sprints':
    case 'workload':
    case 'requirements':
    case 'templates':
      return <Research page={page} status={query.get('status')} requirementId={query.get('id')} />
    default:
      return <Organization page={page} />
  }
}

type Team = TeamWithRole & { role: 'admin' | 'owner' }
function canManage(team: TeamWithRole): team is Team {
  return team.role === 'admin' || team.role === 'owner'
}

function App() {
  const [serverInfo, setServerInfo] = useState<ServerInfoResponse | null | undefined>(undefined)
  const [serverStatusError, setServerStatusError] = useState<{
    code: 'tenant_not_found' | 'tenant_suspended'
    message: string
  } | null>(null)
  const [account, setAccount] = useState<AuthMeResponse | null>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [menu, setMenu] = useState(false)
  const [compact, setCompact] = useState(false)
  const [language, setLanguage] = useState(locale)
  const [switching, setSwitching] = useState(false)
  const [route, setRoute] = useState(location.hash.slice(1))
  const [notice, setNotice] = useState<{ message: string }>()
  const notify = useCallback((message: string) => setNotice(message ? { message } : undefined), [])

  const languageSelect = (
    <Language
      value={language}
      disabled={switching}
      onChange={async (next) => {
        setSwitching(true)
        try {
          setLanguage(await applyLanguage(next))
          setError('')
          notify('')
        } catch {
          setError(tr('connection'))
        } finally {
          setSwitching(false)
        }
      }}
    />
  )

  const teams = account?.teams.filter(canManage) ?? []
  const requested = new URLSearchParams(location.search).get('team')
  const team =
    teams.find((t) => t.id === requested) ?? teams.find((t) => t.id === account?.activeTeamId) ?? teams[0]

  const refreshServerInfo = useCallback(async () => {
    try {
      const info = await getServerInfo()
      setServerInfo(info)
      const status = (info as { status?: unknown }).status
      if (status === 'suspended') {
        setServerStatusError({
          code: 'tenant_suspended',
          message: tr('errTenantSuspended'),
        })
      } else {
        setServerStatusError(null)
      }
    } catch (e) {
      setServerInfo(null)
      if (e instanceof ApiError && (e.code === 'tenant_not_found' || e.code === 'tenant_suspended')) {
        setServerStatusError({ code: e.code, message: e.message })
        return
      }
      setServerStatusError(null)
      if (!(e instanceof ApiError && e.status === 404 && e.code !== 'tenant_not_found')) {
        setError(e instanceof Error ? e.message : tr('connection'))
      }
    }
  }, [])

  useEffect(() => {
    function expired() {
      setAccount(null)
      setMenu(false)
      setError(tr('sessionExpired'))
    }
    function navigate() {
      notify('')
      setRoute(location.hash.slice(1))
      window.scrollTo(0, 0)
      setMenu(false)
    }
    window.addEventListener('tboat:expired', expired)
    window.addEventListener('hashchange', navigate)

    void refreshServerInfo()
    api<AuthMeResponse>('/auth/me')
      .then(setAccount)
      .catch((e) => {
        setAccount(null)
        if (e instanceof ApiError && (e.code === 'tenant_not_found' || e.code === 'tenant_suspended')) {
          setServerStatusError((prev) =>
            prev ?? {
              code: e.code as 'tenant_not_found' | 'tenant_suspended',
              message: e.message,
            },
          )
          return
        }
        if (!(e instanceof ApiError && e.status === 401)) setError(e.message)
      })

    return () => {
      window.removeEventListener('hashchange', navigate)
      window.removeEventListener('tboat:expired', expired)
    }
  }, [notify, refreshServerInfo])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => notify(''), 3200)
    return () => clearTimeout(timer)
  }, [notice, notify])

  const clearHashToRoot = useCallback(() => {
    history.replaceState(null, '', location.pathname + location.search)
    setRoute('')
    setError('')
  }, [])

  const navigateHash = useCallback((nextHash: string) => {
    location.hash = nextHash
    setError('')
  }, [])

  async function logout() {
    setBusy(true)
    try {
      await api('/auth/logout', 'POST')
      history.replaceState(null, '', location.pathname)
      setAccount(null)
      setError('')
      setMenu(false)
      setRoute('')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function selectTeam(id: string) {
    // Keep team selection scoped to this browser tab. Never change a Desktop session.
    location.assign(location.pathname + '?team=' + encodeURIComponent(id) + location.hash)
  }

  const hashRoute = parseHashRoute(route)
  const searchParams = new URLSearchParams(location.search)
  const setupTokenParam = hashRoute.params.get('token') ?? searchParams.get('token') ?? ''
  const inviteParam = hashRoute.params.get('invite') ?? searchParams.get('invite') ?? ''

  const booting = serverInfo === undefined || account === undefined
  const showTenantError = !booting && Boolean(serverStatusError)
  const showSetup = !booting && !showTenantError && (serverInfo?.initialized === false || hashRoute.path === 'setup')
  const showJoin = !booting && !showTenantError && !showSetup && hashRoute.path === 'join'

  if (booting || showTenantError || showSetup || showJoin || !account || !team) {
    const companyLabel = serverInfo?.companyName
    document.title = serverStatusError
      ? `TBoat · ${
          serverStatusError.code === 'tenant_suspended'
            ? tr('tenantSuspendedTitle')
            : tr('tenantNotFoundTitle')
        }`
      : companyLabel
        ? `TBoat · ${companyLabel}`
        : 'TBoat · ' + tr('console')
    const wideAuth = showSetup || showJoin || Boolean(account && !team)
    return (
      <main className={'signin' + (wideAuth ? ' signin-wide' : '')}>
        <div className="signin-art" aria-hidden="true" />
        {languageSelect}
        <section className="stack">
          <Brand />
          {booting ? (
            <p className="muted">{tr('loading')}</p>
          ) : serverStatusError ? (
            <TenantStatusErrorView code={serverStatusError.code} />
          ) : showSetup ? (
            <SetupView
              serverInfo={serverInfo}
              initialToken={setupTokenParam}
              canReturnToConsole={Boolean(account && team)}
              onCompleted={(auth, createdCompanyName) => {
                setAccount(auth)
                setServerInfo((prev) =>
                  prev
                    ? { ...prev, initialized: true, companyName: createdCompanyName }
                    : prev,
                )
                history.replaceState(null, '', location.pathname)
                setRoute('')
                setError('')
                notify(tr('setupSuccess'))
                void refreshServerInfo()
              }}
              onGoToSignIn={clearHashToRoot}
            />
          ) : showJoin ? (
            <JoinView
              serverInfo={serverInfo}
              initialInvite={inviteParam}
              canReturnToConsole={Boolean(account && team)}
              onSignedIn={(auth) => {
                setAccount(auth)
                history.replaceState(null, '', location.pathname)
                setRoute('')
                setError('')
              }}
              onSessionCleared={() => setAccount(null)}
              onGoToSignIn={clearHashToRoot}
              onBackToConsole={clearHashToRoot}
            />
          ) : account ? (
            <NoAccessView
              account={account}
              serverInfo={serverInfo}
              busy={busy}
              error={error}
              onLogout={logout}
            />
          ) : (
            <SignInView
              serverInfo={serverInfo}
              externalError={error}
              onSignedIn={(auth) => {
                setAccount(auth)
                setError('')
              }}
              onGoToJoin={() => navigateHash('/join')}
            />
          )}
        </section>
      </main>
    )
  }

  const visible = navigation().filter((s) => !s.owner || team.role === 'owner')
  const pages = visible.flatMap((s) => s.pages)
  const [page, title] = pages.find((p) => p[0] === hashRoute.path) ?? pages[0]
  const group = visible.find((s) => s.pages.some((p) => p[0] === page))!
  document.title = title + ' · ' + team.name + ' · TBoat'
  return (
    <AdminContext.Provider
      key={team.id}
      value={{ teamId: team.id, userId: account.user.id, role: team.role, notify }}
    >
      <div
        className={'workspace' + (menu ? ' show-nav' : '') + (compact ? ' compact' : '')}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setMenu(false)
        }}
      >
        {menu && <button className="scrim" onClick={() => setMenu(false)} aria-label={tr('close')} />}
        <aside>
          <div className="toolbar">
            <Brand />
            <button className="mobile quiet" onClick={() => setMenu(false)} aria-label={tr('collapse')}>
              <X size={18} />
            </button>
          </div>
          <div className="team-switch">
            {teams.length === 1 ? (
              <strong>{team.name}</strong>
            ) : (
              <Select
                aria-label={tr('team')}
                value={team.id}
                onChange={selectTeam}
                options={namedOptions(teams)}
              />
            )}
          </div>
          <nav>
            {visible.map((group) => (
              <section key={group.pages[0][0]}>
                <h3>{group.name}</h3>
                {group.pages.map(([id, text, Icon]) => (
                  <a
                    key={id}
                    href={'#' + id}
                    title={text}
                    aria-label={text}
                    aria-current={page === id ? 'page' : undefined}
                    onClick={() => setMenu(false)}
                  >
                    <Icon size={17} />
                    <span>{text}</span>
                  </a>
                ))}
              </section>
            ))}
          </nav>
          <div className="account">
            <span className="avatar">{Array.from(account.user.displayName)[0]}</span>
            <div>
              <strong>{account.user.displayName}</strong>
              <small>{team.role === 'owner' ? tr('owner') : tr('admin')}</small>
            </div>
            <button
              className="quiet"
              aria-label={tr('signOut')}
              title={tr('signOut')}
              onClick={logout}
              disabled={busy}
            >
              <LogOut size={17} />
            </button>
          </div>
        </aside>
        <main className="content">
          <div className="page-head">
            <button
              className="mobile"
              aria-expanded={menu}
              aria-label={tr('expand')}
              onClick={() => setMenu(true)}
            >
              <Menu size={19} />
            </button>
            <button
              className="quiet desktop"
              aria-label={compact ? tr('expand') : tr('collapse')}
              aria-expanded={!compact}
              onClick={() => setCompact(!compact)}
            >
              <PanelLeft size={18} />
            </button>
            <small>{group.name}</small>
            {languageSelect}
          </div>
          <ErrorMessage error={error} />
          <div className="page" key={route}>
            {page !== 'projects' && <h1>{title}</h1>}
            <Page page={page} query={hashRoute.params} />
          </div>
        </main>
        {notice && (
          <div role="status" className="toast">
            <CheckCircle2 size={17} />
            {notice.message}
          </div>
        )}
      </div>
    </AdminContext.Provider>
  )
}
const root = createRoot(document.getElementById('root')!)
applyLanguage(locale).then(() => root.render(<App />))
