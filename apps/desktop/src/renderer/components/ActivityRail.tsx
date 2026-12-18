import { useRef, useState } from 'react'
import {
  Bell, Building2, CircleUserRound, Clock, Kanban, Library, LogIn, LogOut, Moon, Plus, Settings, Sun
} from 'lucide-react'
import type { TboatAuthState } from '../../shared/types'
import { AccountAvatar } from './AccountAvatar'
import { PortalPopover } from './Motion'
import { useI18n } from '../i18n'
import type { ActiveView, ThemeMode } from '../lib/utils'
import { TBoatAppIcon } from './BrandMark'

interface NavigationProps {
  activeView: ActiveView
  isEnterpriseSpace: boolean
  isMac: boolean
  unreadRuns: number
  settingsOpen: boolean
  onNewSession: () => void
  onSelectView: (view: ActiveView) => void
}

interface ActivityToolsProps {
  authState: TboatAuthState | null
  online: boolean
  onOpenProfile: () => void
  onOpenEnterprise: () => void
  onLogout: () => void
  settingsOpen: boolean
  unreadNotificationCount: number
  hasUnreadMention?: boolean
  notificationsOpen: boolean
  isEnterpriseSpace: boolean
  theme: ThemeMode
  onToggleNotifications: () => void
  onToggleTheme: () => void
  onOpenSettings: () => void
}

export function PrimaryNavigation({
  activeView, isEnterpriseSpace, isMac, unreadRuns, settingsOpen, onNewSession, onSelectView
}: NavigationProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const zh = locale.startsWith('zh')
  const items = [
    { id: 'board', label: t('sidebar.nav.board'), icon: Kanban },
    { id: 'knowledge', label: t('sidebar.nav.knowledge'), icon: Library },
    { id: 'schedules', label: zh ? '定时任务' : 'Scheduled tasks', icon: Clock }
  ] as const

  return (
    <nav className="workbench-navigation" aria-label="Primary navigation">
      <button
        type="button"
        aria-label={t('sidebar.newChat')}
        title={`${t('sidebar.newChat')} (${isMac ? '⌘N' : 'Ctrl N'})`}
        onClick={onNewSession}
      >
        <Plus className="size-[17px] shrink-0" strokeWidth={1.75} />
        <span className="navigation-name truncate">{t('sidebar.newChat')}</span>
      </button>
      {items.map(({ id, label, icon: Icon }) => {
        if (!isEnterpriseSpace && id === 'board') return null
        const selected = !settingsOpen && activeView === id
        const unread = id === 'schedules' && unreadRuns > 0
        const hint = unread ? label + ' · ' + unreadRuns + (zh ? ' 条未读结果' : ' unread runs') : label
        return (
          <button
            key={id}
            type="button"
            aria-label={hint}
            aria-current={selected ? 'page' : undefined}
            title={hint}
            onClick={() => onSelectView(id)}
          >
            <span className="relative shrink-0">
              <Icon className="size-[17px]" strokeWidth={selected ? 1.85 : 1.55} />
              {unread && <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-rose-500 ring-2 ring-[var(--bg-rail)]" />}
            </span>
            <span className="navigation-name truncate">{label}</span>
          </button>
        )
      })}
    </nav>
  )
}

export function ActivityTools({
  authState, online, onOpenProfile, onOpenEnterprise, onLogout,
  settingsOpen, unreadNotificationCount, hasUnreadMention = false, notificationsOpen, isEnterpriseSpace, theme,
  onToggleNotifications, onToggleTheme, onOpenSettings
}: ActivityToolsProps): React.JSX.Element {
  const { t } = useI18n()
  const [accountOpen, setAccountOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const user = authState?.authenticated ? authState.user : null
  const name = user ? user.displayName || user.email : t('settings.profile.signIn')
  const choose = (action: () => void) => {
    setAccountOpen(false)
    action()
  }
  const ThemeIcon = theme === 'dark' ? Sun : Moon
  const themeLabel = t(theme === 'dark' ? 'sidebar.switchToLight' : 'sidebar.switchToDark')
  const settingsLabel = t('sidebar.preferencesTitle')

  return (
    <div className="workbench-tools">
      <button
        type="button"
        className="account-trigger"
        ref={trigger}
        title={name}
        aria-label={user ? `${name} · ${t('settings.nav.profile.label')}` : name}
        aria-expanded={user ? accountOpen : undefined}
        onClick={() => user ? setAccountOpen(open => !open) : onOpenEnterprise()}
      >
        {user
          ? <AccountAvatar user={user} className="size-[22px] text-[10px]" />
          : <LogIn className="size-[17px]" strokeWidth={1.55} />}
        <span className="navigation-name truncate">{name}</span>
      </button>
      {user && (
        <PortalPopover
          open={accountOpen}
          onClose={() => setAccountOpen(false)}
          anchorRef={trigger}
          side="top"
          align="left"
          sideOffset={7}
          className="account-menu w-[250px] rounded-2xl p-1.5"
        >
          <div className="flex items-center gap-2.5 px-2.5 py-2">
            <AccountAvatar user={user} className="size-8 text-caption" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-body-sm font-medium">{name}</span>
                <span
                  title={t(online ? 'sidebar.statusOnline' : 'sidebar.statusOffline')}
                  className={`size-1.5 shrink-0 rounded-full ${online ? 'bg-emerald-500' : 'bg-amber-500'}`}
                />
              </div>
              <div className="truncate text-caption text-[var(--ink-muted)]">{user.email}</div>
            </div>
          </div>
          <hr />
          <button type="button" onClick={() => choose(onOpenProfile)}>
            <CircleUserRound />{t('settings.nav.profile.label')}
          </button>
          {!settingsOpen && (
            <button type="button" onClick={() => choose(onOpenSettings)}>
              <Settings />{t('settings.modal.title')}
            </button>
          )}
          <button type="button" onClick={() => choose(onOpenEnterprise)}>
            <Building2 />{t('sidebar.manageEnterprise')}
          </button>
          <hr />
          <button type="button" onClick={() => choose(onLogout)}>
            <LogOut />{t('settings.profile.signOut')}
          </button>
        </PortalPopover>
      )}
      {isEnterpriseSpace && (
        <button
          type="button"
          data-notif-trigger="true"
          className="relative"
          title={unreadNotificationCount ? `${t('notif.title')} · ${unreadNotificationCount}` : t('notif.title')}
          aria-label={unreadNotificationCount ? `${t('notif.title')} (${unreadNotificationCount})` : t('notif.title')}
          aria-pressed={notificationsOpen}
          onClick={onToggleNotifications}
        >
          <Bell className="size-[17px]" strokeWidth={1.55} />
          {unreadNotificationCount > 0 && (
            <span
              data-testid="notif-bell-badge"
              className={`pointer-events-none absolute -top-0.5 -right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[10px] leading-none font-semibold text-white tabular-nums ring-2 ring-[var(--bg-rail)] ${
                hasUnreadMention ? 'bg-amber-500 dark:text-slate-950' : 'bg-rose-600'
              }`}
            >
              {unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}
            </span>
          )}
        </button>
      )}
      <button type="button" title={themeLabel} aria-label={themeLabel} onClick={onToggleTheme}>
        <ThemeIcon className="size-[17px]" strokeWidth={1.55} />
      </button>
      <button
        type="button"
        title={settingsLabel}
        aria-label={settingsLabel}
        aria-current={settingsOpen ? 'page' : undefined}
        onClick={onOpenSettings}
      >
        <Settings className="size-[17px]" strokeWidth={settingsOpen ? 1.85 : 1.55} />
      </button>
    </div>
  )
}

export function ActivityRail({ navigation, tools }: {
  navigation: React.ReactNode
  tools: React.ReactNode
}): React.JSX.Element {
  return (
    <aside className="tboat-rail flex w-[var(--chrome-rail-w)] shrink-0 flex-col items-center select-none">
      <div className="tboat-rail-top titlebar-drag h-[var(--chrome-header-h)] w-full shrink-0" />
      <div className="tboat-rail-body flex min-h-0 w-full flex-1 flex-col items-center gap-5 pt-3 pb-4">
        <TBoatAppIcon size={24} />
        {navigation}
        {tools}
      </div>
    </aside>
  )
}
