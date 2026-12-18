import type { AgentKind } from './types.js'

export type ExtensionKind = 'mcp' | 'plugin'
export type ExtensionRequest = {
  agent: AgentKind
  kind: ExtensionKind
} & (
  | { action: 'list' }
  | {
      action: 'add' | 'remove' | 'enable' | 'disable' | 'login' | 'logout'
      scope: string
      name: string
      transport?: 'http' | 'stdio'
      target?: string
      args?: string[]
    }
)

export interface ExtensionItem {
  name: string
  enabled: boolean
  transport?: 'http' | 'stdio'
  auth?: string
}

export interface ExtensionList {
  scope: string
  items: ExtensionItem[]
}
