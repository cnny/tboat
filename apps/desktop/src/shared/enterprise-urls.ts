import {
  CURRENT_PROTOCOL_VERSION,
  adoptCanonicalServerUrl,
  compareSemver,
  normalizeServerBaseUrl,
  resolveSafeServerEndpoint,
  type ServerInfoResponse
} from '@tboat/protocol'
import type { TboatServerCompatibility } from './types.js'

export { adoptCanonicalServerUrl, resolveSafeServerEndpoint }

const CORE_SINGLE_COMPANY_V2_CAPABILITIES = [
  'server_info',
  'single_company_bootstrap',
  'member_approval'
] as const

const CORE_MULTI_TENANT_V2_CAPABILITIES = [
  'server_info',
  'multi_tenant',
  'member_approval'
] as const

function getCoreV2Capabilities(mode: ServerInfoResponse['mode']): readonly string[] {
  return mode === 'multi_tenant'
    ? CORE_MULTI_TENANT_V2_CAPABILITIES
    : CORE_SINGLE_COMPANY_V2_CAPABILITIES
}

export function getServerStorageKey(raw: string | null | undefined): string {
  const trimmed = raw?.trim()
  if (!trimmed) return ''
  try {
    return normalizeServerBaseUrl(trimmed).storageKey
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase()
  }
}

export function serverHasCapability(
  serverInfo: ServerInfoResponse | null | undefined,
  capability: string
): boolean {
  if (!serverInfo) return false
  return serverInfo.capabilities.includes(capability)
}

export function buildAdminConsoleUrl(
  serverUrl: string,
  options: {
    adminEndpoint?: string | null
    locale?: string | null
    teamId?: string | null
  } = {}
): string {
  const adminBase = resolveSafeServerEndpoint(serverUrl, options.adminEndpoint, '/admin/')
  const url = new URL(adminBase)
  if (options.locale?.trim()) url.searchParams.set('lang', options.locale.trim())
  if (options.teamId?.trim()) url.searchParams.set('team', options.teamId.trim())
  return url.href
}

export function evaluateServerCompatibility(
  clientVersion: string,
  serverInfo: ServerInfoResponse | null
): TboatServerCompatibility {
  if (!serverInfo) {
    return {
      status: 'legacy_server',
      clientVersion,
      serverVersion: null,
      serverProtocolVersion: 1,
      minClientVersion: null,
      missingCapabilities: [...CORE_SINGLE_COMPANY_V2_CAPABILITIES]
    }
  }

  const missingCapabilities = getCoreV2Capabilities(serverInfo.mode).filter(
    (cap) => !serverInfo.capabilities.includes(cap)
  )

  if (compareSemver(clientVersion, serverInfo.minClientVersion) < 0) {
    return {
      status: 'client_too_old',
      clientVersion,
      serverVersion: serverInfo.serverVersion,
      serverProtocolVersion: serverInfo.protocolVersion,
      minClientVersion: serverInfo.minClientVersion,
      missingCapabilities
    }
  }

  if (
    serverInfo.protocolVersion < CURRENT_PROTOCOL_VERSION ||
    missingCapabilities.length > 0
  ) {
    return {
      status: 'server_older',
      clientVersion,
      serverVersion: serverInfo.serverVersion,
      serverProtocolVersion: serverInfo.protocolVersion,
      minClientVersion: serverInfo.minClientVersion,
      missingCapabilities
    }
  }

  return {
    status: 'compatible',
    clientVersion,
    serverVersion: serverInfo.serverVersion,
    serverProtocolVersion: serverInfo.protocolVersion,
    minClientVersion: serverInfo.minClientVersion,
    missingCapabilities: []
  }
}
