import type { AgentNativeCommand } from '../../shared/types'

export interface ParsedTypedSlashCommand {
  name: string
  restArgs: string
}

export const IMMEDIATE_SLASH_COMMANDS = new Set(['compact', 'fork', 'mcp', 'automation'])

export function parseTypedSlashCommand(input: string): ParsedTypedSlashCommand | null {
  const trimmed = input.trim()
  if (!trimmed.startsWith('/')) return null
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match) return null
  return {
    name: match[1].toLowerCase(),
    restArgs: (match[2] || '').trim()
  }
}

/**
 * Determines whether the composer input is an executable slash command (native agent command,
 * immediate UI/RPC command, or workbench builtin command) rather than ordinary prose beginning
 * with a path like `/Users/foo/bar.ts` or `/api/v1/orders`.
 */
export function isRecognizedSlashCommandInput(params: {
  input: string
  matchedNative: Pick<AgentNativeCommand, 'name'> | null | undefined
  workbenchCommands: ReadonlyArray<{ command: string; enterpriseOnly?: boolean }>
  isEnterpriseSpace?: boolean
}): boolean {
  const parsed = parseTypedSlashCommand(params.input)
  if (!parsed) return false
  if (params.matchedNative) return true
  if (parsed.name === 'automation') return true
  if (!parsed.restArgs) {
    if (IMMEDIATE_SLASH_COMMANDS.has(parsed.name)) return true
    const token = `/${parsed.name}`
    if (
      params.workbenchCommands.some(
        (cmd) => (!cmd.enterpriseOnly || Boolean(params.isEnterpriseSpace)) && cmd.command === token
      )
    ) {
      return true
    }
  }
  return false
}
