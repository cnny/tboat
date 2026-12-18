import React, { useMemo, useState } from 'react'
import { BellRing, Check, Monitor, Moon, Sun, Volume2, VolumeX } from 'lucide-react'
import type {
  AppSettings,
  ChatWidthPreference,
  CodeFontPreference,
  FontSizePreference,
  LanguagePreference,
  NotificationSoundPreference,
  OpenInAppInfo,
  SkinPreference,
  ThemePreference,
  UiDensityPreference,
  UpdateAppSettingsPatch
} from '../../../shared/types'
import { SUPPORTED_LOCALES, useI18n } from '../../i18n'
import { playNotificationChime } from '../../lib/sound'
import { getPermissionModeMeta } from '../../lib/utils'
import { getCodeFontOptions, getCodeFontStack } from '../../lib/studioPresets'
import {
  StudioGroupCard,
  StudioSectionHeader,
  StudioSegmented,
  StudioSelect,
  StudioSettingRow,
  StudioSwitch,
  StudioValueButton
} from '../StudioControls'
import { useToast } from '../Toast'

interface CommonTabProps {
  settings: AppSettings
  onUpdateSettings: (patch: UpdateAppSettingsPatch) => Promise<void>
}

export function GeneralTab({
  settings,
  onUpdateSettings,
  openInApps,
  defaultEngineLabel,
  onOpenEngines
}: CommonTabProps & {
  openInApps: OpenInAppInfo[]
  defaultEngineLabel: string
  onOpenEngines: () => void
}): React.JSX.Element {
  const { t } = useI18n()

  const languageOptions = useMemo(
    () =>
      SUPPORTED_LOCALES.map((opt) => ({
        value: opt.code as LanguagePreference,
        label: opt.nativeLabel,
        description: opt.code === 'en' ? `${opt.label} (Default)` : opt.label
      })),
    []
  )

  const openInOptions = useMemo(() => {
    const base = [
      {
        value: 'auto',
        label: t('settings.general.openIn.autoLabel'),
        description: t('settings.general.openIn.autoDesc')
      }
    ]
    const available = openInApps.filter((a) => a.available)
    const mapped = available.map((a) => ({
      value: a.id,
      label: a.name,
      description: t('settings.general.openIn.externalAppDesc')
    }))
    if (
      settings.defaultOpenInAppId &&
      settings.defaultOpenInAppId !== 'auto' &&
      !mapped.some((o) => o.value === settings.defaultOpenInAppId)
    ) {
      mapped.push({
        value: settings.defaultOpenInAppId,
        label: settings.defaultOpenInAppId,
        description: t('settings.general.openIn.savedMissingDesc')
      })
    }
    return [...base, ...mapped]
  }, [openInApps, settings.defaultOpenInAppId, t])

  const zoomOptions = useMemo(
    () =>
      (['90', '95', '100', '105', '110', '120'] as const).map((pct) => ({
        value: pct,
        label: `${pct}%`
      })),
    []
  )

  const currentZoomKey = String(
    [90, 95, 100, 105, 110, 120].reduce((best, cand) =>
      Math.abs(cand - (settings.uiZoomPercent || 100)) <
      Math.abs(best - (settings.uiZoomPercent || 100))
        ? cand
        : best
    )
  )

  return (
    <div>
      <StudioSectionHeader title={t('settings.general.sectionWorkspace')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.general.openIn.title')}
          control={
            <StudioSelect
              className="w-60"
              value={settings.defaultOpenInAppId || 'auto'}
              options={openInOptions}
              onChange={(v) => void onUpdateSettings({ defaultOpenInAppId: v })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.general.zoom.title')}
          control={
            <StudioSelect
              className="w-36"
              value={currentZoomKey}
              options={zoomOptions}
              onChange={(v) => void onUpdateSettings({ uiZoomPercent: Number(v) })}
            />
          }
        />
      </StudioGroupCard>

      <StudioSectionHeader title={t('settings.general.sectionWindow')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.general.closeToTray.title')}
          control={
            <StudioSwitch
              checked={settings.closeToTray}
              ariaLabel={t('settings.general.closeToTray.title')}
              onChange={(checked) => void onUpdateSettings({ closeToTray: checked })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.general.trayIcon.title')}
          control={
            <StudioSwitch
              checked={settings.showTrayIcon}
              ariaLabel={t('settings.general.trayIcon.title')}
              onChange={(checked) => void onUpdateSettings({ showTrayIcon: checked })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.general.restoreSession.title')}
          control={
            <StudioSwitch
              checked={settings.restoreLastSession}
              ariaLabel={t('settings.general.restoreSession.title')}
              onChange={(checked) => void onUpdateSettings({ restoreLastSession: checked })}
            />
          }
        />
      </StudioGroupCard>

      <StudioSectionHeader title={t('settings.general.sectionEngine')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.general.defaultEngine')}
          control={<StudioValueButton onClick={onOpenEngines}>{defaultEngineLabel}</StudioValueButton>}
        />
        <StudioSettingRow
          title={t('settings.general.defaultPermissions')}
          control={
            <StudioValueButton onClick={onOpenEngines}>
              {getPermissionModeMeta(settings.defaultPermissionMode).label}
            </StudioValueButton>
          }
        />
      </StudioGroupCard>
      <StudioSectionHeader title={t('settings.general.language.title')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.general.language.title')}
          description={t('settings.general.language.desc')}
          control={
            <StudioSelect<LanguagePreference>
              className="w-56"
              value={settings.language || 'en'}
              options={languageOptions}
              onChange={(language) => void onUpdateSettings({ language })}
            />
          }
        />
      </StudioGroupCard>
    </div>
  )
}

const SKIN_OPTIONS: SkinPreference[] = [
  'shuimo', 'harbor', 'iris', 'coral', 'rose',
  'terracotta', 'pine', 'ink', 'amber', 'graphite'
]

export function AppearanceTab({ settings, onUpdateSettings }: CommonTabProps): React.JSX.Element {
  const { t } = useI18n()
  const codeFontStack = getCodeFontStack(settings.codeFontFamily)
  const codeFontOptions = getCodeFontOptions()
  const activeSkin: SkinPreference = settings.skin || 'shuimo'
  const isDarkPreview =
    settings.theme === 'dark' ||
    (settings.theme === 'system' &&
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches))

  return (
    <div>
      <StudioSectionHeader title={t('settings.appearance.sectionTheme')} />
      <StudioGroupCard>
        <div className="px-4 py-3.5">
          <div className="text-body-sm font-medium text-[var(--ink-primary)]">
            {t('settings.appearance.skin.title')}
          </div>
          <div className="mt-0.5 text-caption text-[var(--ink-muted)]">
            {t('settings.appearance.skin.desc')}
          </div>
          <div
            role="radiogroup"
            aria-label={t('settings.appearance.skin.title')}
            className="settings-skins mt-3.5 grid gap-2.5"
          >
            {SKIN_OPTIONS.map((skin) => {
              const name = t(`settings.appearance.skin.${skin}`)
              const selected = activeSkin === skin
              return (
                <label key={skin} className="relative min-w-0 cursor-pointer" title={name}>
                  <input
                    type="radio"
                    className="sr-only"
                    name="appearance-skin"
                    value={skin}
                    checked={selected}
                    onChange={() => void onUpdateSettings({ skin })}
                  />
                  <span className="skin-preview" data-preview={skin} data-night={isDarkPreview}>
                    <span className="skin-landscape" aria-hidden="true" />
                    <span className="flex items-center gap-1.5 px-2 py-1.5 text-caption">
                      <span className="size-2 shrink-0 rounded-full bg-[var(--preview-pigment)]" aria-hidden="true" />
                      <span className="truncate">{name}</span>
                      {selected && (
                        <Check className="ms-auto size-3.5 shrink-0 text-[var(--preview-pigment)]" strokeWidth={2.5} aria-hidden="true" />
                      )}
                    </span>
                  </span>
                </label>
              )
            })}
          </div>
        </div>
        <StudioSettingRow
          title={t('settings.appearance.theme.title')}
          description={t('settings.appearance.theme.desc')}
          control={
            <StudioSegmented<ThemePreference>
              value={settings.theme}
              options={[
                { value: 'light', label: t('settings.appearance.theme.light'), icon: Sun },
                { value: 'dark', label: t('settings.appearance.theme.dark'), icon: Moon },
                { value: 'system', label: t('settings.appearance.theme.system'), icon: Monitor }
              ]}
              onChange={(theme) => void onUpdateSettings({ theme })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.appearance.fontSize.title')}
          description={t('settings.appearance.fontSize.desc')}
          control={
            <StudioSegmented<FontSizePreference>
              value={settings.fontSize}
              options={[
                { value: 'sm', label: t('settings.appearance.fontSize.sm') },
                { value: 'md', label: t('settings.appearance.fontSize.md') },
                { value: 'lg', label: t('settings.appearance.fontSize.lg') }
              ]}
              onChange={(fontSize) => void onUpdateSettings({ fontSize })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.appearance.density.title')}
          description={t('settings.appearance.density.desc')}
          control={
            <StudioSegmented<UiDensityPreference>
              value={settings.density}
              options={[
                { value: 'compact', label: t('settings.appearance.density.compact') },
                { value: 'comfortable', label: t('settings.appearance.density.comfortable') },
                { value: 'spacious', label: t('settings.appearance.density.spacious') }
              ]}
              onChange={(density) => void onUpdateSettings({ density })}
            />
          }
        />
      </StudioGroupCard>

      <StudioSectionHeader title={t('settings.appearance.sectionTypography')} />
      <StudioGroupCard>
        <div className="px-4 py-3.5">
          <div className="flex items-center justify-between gap-5">
            <div className="min-w-0 flex-1">
              <div className="text-body-sm font-medium text-[var(--ink-primary)]">
                {t('settings.appearance.codeFont.title')}
              </div>
              <div className="mt-0.5 text-caption leading-relaxed text-[var(--ink-muted)]">
                {t('settings.appearance.codeFont.desc')}
              </div>
            </div>
            <StudioSelect<CodeFontPreference>
              className="w-[192px] shrink-0"
              value={settings.codeFontFamily}
              options={codeFontOptions.map((f) => ({
                value: f.value,
                label: f.label,
                description: f.description
              }))}
              onChange={(codeFontFamily) => void onUpdateSettings({ codeFontFamily })}
            />
          </div>

          <div
            className="mt-2.5 overflow-x-auto whitespace-nowrap rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-caption text-[var(--ink-secondary)]"
            style={{ fontFamily: codeFontStack }}
          >
            <span className="text-[var(--ink-primary)]">
              const ok = await tboat.run(&#123; mode: &apos;studio&apos; &#125;)
            </span>
            <span className="ml-2.5 text-[var(--ink-muted)]">// 0O 1lI =&gt; !==</span>
          </div>
        </div>

        <StudioSettingRow
          title={t('settings.appearance.chatWidth.title')}
          description={t('settings.appearance.chatWidth.desc')}
          control={
            <StudioSegmented<ChatWidthPreference>
              value={settings.chatWidth}
              options={[
                { value: 'standard', label: t('settings.appearance.chatWidth.standard') },
                { value: 'wide', label: t('settings.appearance.chatWidth.wide') },
                { value: 'full', label: t('settings.appearance.chatWidth.full') }
              ]}
              onChange={(chatWidth) => void onUpdateSettings({ chatWidth })}
            />
          }
        />
      </StudioGroupCard>
    </div>
  )
}

export function NotificationsTab({
  settings,
  onUpdateSettings
}: CommonTabProps): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const [testing, setTesting] = useState(false)

  const handleTestNotification = async (): Promise<void> => {
    setTesting(true)
    try {
      playNotificationChime(settings.notificationSound)
      await window.tboat?.app?.notify({
        title: t('settings.notifications.test.title'),
        body: t('settings.notifications.test.body'),
        force: true,
        silent: settings.notificationSound === 'none'
      })
      toast.push({
        kind: 'info',
        title: t('settings.notifications.test.toastTitle'),
        description:
          settings.notificationSound === 'none'
            ? t('settings.notifications.test.toastDescMuted')
            : t('settings.notifications.test.toastDescActive')
      })
    } finally {
      setTesting(false)
    }
  }

  return (
    <div>
      <StudioSectionHeader title={t('settings.notifications.sectionAlerts')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.notifications.enabled.title')}
          description={t('settings.notifications.enabled.desc')}
          control={
            <StudioSwitch
              checked={settings.notificationsEnabled}
              ariaLabel={t('settings.notifications.enabled.title')}
              onChange={(notificationsEnabled) =>
                void onUpdateSettings({ notificationsEnabled })
              }
            />
          }
        />

        <StudioSettingRow
          title={t('settings.notifications.onComplete.title')}
          description={t('settings.notifications.onComplete.desc')}
          className={settings.notificationsEnabled ? '' : 'opacity-55'}
          control={
            <StudioSwitch
              checked={settings.notifyOnComplete}
              disabled={!settings.notificationsEnabled}
              ariaLabel={t('settings.notifications.onComplete.title')}
              onChange={(notifyOnComplete) => void onUpdateSettings({ notifyOnComplete })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.notifications.onApproval.title')}
          description={t('settings.notifications.onApproval.desc')}
          className={settings.notificationsEnabled ? '' : 'opacity-55'}
          control={
            <StudioSwitch
              checked={settings.notifyOnApproval}
              disabled={!settings.notificationsEnabled}
              ariaLabel={t('settings.notifications.onApproval.title')}
              onChange={(notifyOnApproval) => void onUpdateSettings({ notifyOnApproval })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.notifications.onError.title')}
          description={t('settings.notifications.onError.desc')}
          className={settings.notificationsEnabled ? '' : 'opacity-55'}
          control={
            <StudioSwitch
              checked={settings.notifyOnError}
              disabled={!settings.notificationsEnabled}
              ariaLabel={t('settings.notifications.onError.title')}
              onChange={(notifyOnError) => void onUpdateSettings({ notifyOnError })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.notifications.onGroupMention.title')}
          description={t('settings.notifications.onGroupMention.desc')}
          className={settings.notificationsEnabled ? '' : 'opacity-55'}
          control={
            <StudioSwitch
              checked={settings.notifyOnGroupMention !== false}
              disabled={!settings.notificationsEnabled}
              ariaLabel={t('settings.notifications.onGroupMention.title')}
              onChange={(notifyOnGroupMention) => void onUpdateSettings({ notifyOnGroupMention })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.notifications.strongMentionFocused.title')}
          description={t('settings.notifications.strongMentionFocused.desc')}
          className={
            settings.notificationsEnabled && settings.notifyOnGroupMention !== false
              ? ''
              : 'opacity-55'
          }
          control={
            <StudioSwitch
              checked={settings.strongMentionAlertWhenFocused !== false}
              disabled={!settings.notificationsEnabled || settings.notifyOnGroupMention === false}
              ariaLabel={t('settings.notifications.strongMentionFocused.title')}
              onChange={(strongMentionAlertWhenFocused) =>
                void onUpdateSettings({ strongMentionAlertWhenFocused })
              }
            />
          }
        />

        <StudioSettingRow
          title={t('settings.notifications.onlyUnfocused.title')}
          description={t('settings.notifications.onlyUnfocused.desc')}
          className={settings.notificationsEnabled ? '' : 'opacity-55'}
          control={
            <StudioSwitch
              checked={settings.notifyOnlyWhenUnfocused}
              disabled={!settings.notificationsEnabled}
              ariaLabel={t('settings.notifications.onlyUnfocused.title')}
              onChange={(notifyOnlyWhenUnfocused) =>
                void onUpdateSettings({ notifyOnlyWhenUnfocused })
              }
            />
          }
        />
      </StudioGroupCard>

      <StudioSectionHeader title={t('settings.notifications.sectionSound')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.notifications.sound.title')}
          description={t('settings.notifications.sound.desc')}
          control={
            <StudioSegmented<NotificationSoundPreference>
              value={settings.notificationSound}
              options={[
                { value: 'none', label: t('settings.notifications.sound.none'), icon: VolumeX },
                { value: 'subtle', label: t('settings.notifications.sound.subtle'), icon: Volume2 },
                { value: 'glass', label: t('settings.notifications.sound.glass'), icon: BellRing }
              ]}
              onChange={(notificationSound) => {
                playNotificationChime(notificationSound)
                void onUpdateSettings({ notificationSound })
              }}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.notifications.dockBadge.title')}
          description={t('settings.notifications.dockBadge.desc')}
          control={
            <StudioSwitch
              checked={settings.showDockBadge}
              ariaLabel={t('settings.notifications.dockBadge.title')}
              onChange={(showDockBadge) => {
                void onUpdateSettings({ showDockBadge })
                if (!showDockBadge) {
                  void window.tboat?.app?.setBadgeCount(0)
                }
              }}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.notifications.testRow.title')}
          description={t('settings.notifications.testRow.desc')}
          control={
            <button
              type="button"
              disabled={testing}
              onClick={() => void handleTestNotification()}
              className="studio-action"
            >
              <BellRing strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />
              <span>{t('settings.notifications.testRow.btn')}</span>
            </button>
          }
        />
      </StudioGroupCard>
    </div>
  )
}
