import antigravityLogo from '@lobehub/icons-static-svg/icons/antigravity-color.svg'
import claudeLogo from '@lobehub/icons-static-svg/icons/claudecode-color.svg'
import codexLogo from '@lobehub/icons-static-svg/icons/codex-color.svg'
import cursorLogo from '@lobehub/icons-static-svg/icons/cursor.svg'
import hermesLogo from '@lobehub/icons-static-svg/icons/hermesagent.svg'
import copilotLogo from '@lobehub/icons-static-svg/icons/githubcopilot.svg'
import kimiLogo from '@lobehub/icons-static-svg/icons/kimi-color.svg'
import kiroLogo from '@lobehub/icons-static-svg/icons/kiro-color.svg'
import openCodeLogo from '@lobehub/icons-static-svg/icons/opencode.svg'
import qoderLogo from '@lobehub/icons-static-svg/icons/qoder-color.svg'
import workbuddyLogo from '@lobehub/icons-static-svg/icons/workbuddy-color.svg'
import tboatLogo from '@tboat/design-system/assets/icons/tboat-logo.png'
import tboatAppIcon from '@tboat/design-system/assets/icons/tboat-app-icon.png'
import enterpriseHubIcon from '@tboat/design-system/assets/icons/enterprise-hub.png'
import skillsSparkIcon from '@tboat/design-system/assets/icons/skills-spark.png'
import type { AgentKind } from '../../shared/types'
import { isCustomAgentKind, type BuiltinAgentKind } from '@tboat/protocol'
import { Plug } from 'lucide-react'

interface BrandIconProps {
  size?: number
  className?: string
}

function BrandIcon({
  src,
  size = 20,
  className = '',
  monochrome = true
}: BrandIconProps & { src: string; monochrome?: boolean }): React.JSX.Element {
  return (
    <img
      src={src}
      width={size}
      height={size}
      alt=""
      draggable={false}
      className={`shrink-0 object-contain select-none ${monochrome ? 'dark:invert dark:opacity-90' : ''} ${className}`}
    />
  )
}

export function TBoatMark(props: BrandIconProps): React.JSX.Element {
  return <BrandIcon src={tboatLogo} {...props} />
}

export function TBoatAppIcon(props: BrandIconProps): React.JSX.Element {
  return <BrandIcon src={tboatAppIcon} monochrome={false} {...props} />
}

const providerLogos: Record<BuiltinAgentKind, string> = {
  codex: codexLogo,
  antigravity: antigravityLogo,
  claude: claudeLogo,
  hermes: hermesLogo,
  workbuddy: workbuddyLogo,
  qoder: qoderLogo,
  cursor: cursorLogo,
  opencode: openCodeLogo,
  copilot: copilotLogo,
  kimi: kimiLogo,
  kiro: kiroLogo
}

export function EngineIcon({ kind, size = 20, className = '' }: BrandIconProps & { kind: AgentKind }): React.JSX.Element {
  if (isCustomAgentKind(kind)) return <Plug size={size} className={`shrink-0 ${className}`} aria-hidden />
  const darkStyle = kind === 'qoder'
    ? `dark:rounded-[25%] dark:bg-white ${size >= 24 ? 'dark:p-1' : 'dark:p-0.5'}`
    : ['cursor', 'hermes', 'opencode', 'copilot'].includes(kind) ? 'dark:invert' : ''
  return (
    <BrandIcon
      src={providerLogos[kind]}
      size={size}
      monochrome={false}
      className={`${darkStyle} ${className}`}
    />
  )
}

export function EnterpriseHubIcon(props: BrandIconProps): React.JSX.Element {
  return <BrandIcon src={enterpriseHubIcon} {...props} />
}

export function SkillsSparkIcon(props: BrandIconProps): React.JSX.Element {
  return <BrandIcon src={skillsSparkIcon} {...props} />
}
