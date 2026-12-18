import { z } from 'zod';
import type { ServerInfoResponse } from './server-info.js';

export const EnterpriseConnectionStateSchema = z.enum([
  'unconfigured',
  'online',
  'offline',
  'auth_revoked',
]);
export type EnterpriseConnectionState = z.infer<
  typeof EnterpriseConnectionStateSchema
>;

export const FeatureAccessReasonSchema = z.enum([
  'ok',
  'offline_degraded',
  'auth_revoked',
  'unconfigured',
  'missing_server_capability',
  'legacy_server',
]);
export type FeatureAccessReason = z.infer<typeof FeatureAccessReasonSchema>;

export interface FeatureRequirement {
  id: string;
  /** Server capabilities required; empty [] means pure client-side feature working against ANY server version or offline */
  requiredCapabilities: readonly string[];
  /** Whether this feature still works locally when the enterprise server is temporarily unreachable (offline) */
  availableOffline: boolean;
  /** Human-friendly hint for the minimum server version that introduced the required capabilities (for UI upgrade prompts only, NEVER used as the gating check) */
  minServerVersionHint?: string;
}

export const TBOAT_FEATURES = {
  // Pure client-side features (work offline, in personal spaces, and against any server version)
  local_agent_workbench: {
    id: 'local_agent_workbench',
    requiredCapabilities: [],
    availableOffline: true,
  },
  local_chat_and_files: {
    id: 'local_chat_and_files',
    requiredCapabilities: [],
    availableOffline: true,
  },
  offline_cached_context: {
    id: 'offline_cached_context',
    requiredCapabilities: [],
    availableOffline: true,
  },
  client_ui_enhancements: {
    id: 'client_ui_enhancements',
    requiredCapabilities: [],
    availableOffline: true,
  },

  // Server-backed features (gated dynamically on granular server capabilities, never semver locks)
  enterprise_onboarding_v2: {
    id: 'enterprise_onboarding_v2',
    requiredCapabilities: ['server_info', 'single_company_bootstrap'],
    availableOffline: false,
    minServerVersionHint: '0.1.0',
  },
  member_approval_workflow: {
    id: 'member_approval_workflow',
    requiredCapabilities: ['member_approval'],
    availableOffline: false,
    minServerVersionHint: '0.1.0',
  },
  invite_links_management: {
    id: 'invite_links_management',
    requiredCapabilities: ['invite_links'],
    availableOffline: false,
    minServerVersionHint: '0.1.0',
  },
  skill_bundles_sync: {
    id: 'skill_bundles_sync',
    requiredCapabilities: ['skill_bundles'],
    availableOffline: false,
    minServerVersionHint: '0.1.0',
  },
  requirement_board: {
    id: 'requirement_board',
    requiredCapabilities: ['requirement_board'],
    availableOffline: false,
    minServerVersionHint: '0.1.0',
  },
  team_memory_sync: {
    id: 'team_memory_sync',
    requiredCapabilities: ['team_memory'],
    availableOffline: false,
    minServerVersionHint: '0.1.0',
  },
  realtime_notifications: {
    id: 'realtime_notifications',
    requiredCapabilities: ['notifications_ws'],
    availableOffline: false,
    minServerVersionHint: '0.1.0',
  },
  enterprise_mcp_gateway: {
    id: 'enterprise_mcp_gateway',
    requiredCapabilities: ['server_info'],
    availableOffline: false,
    minServerVersionHint: '0.1.0',
  },
  server_update_status: {
    id: 'server_update_status',
    requiredCapabilities: ['update_status'],
    availableOffline: false,
    minServerVersionHint: '0.1.0',
  },
} as const satisfies Record<string, FeatureRequirement>;

export type TboatFeatureId = keyof typeof TBOAT_FEATURES;

export interface FeatureAccessContext {
  serverInfo: ServerInfoResponse | null | undefined;
  connectionState: EnterpriseConnectionState;
  isPersonalSpace?: boolean;
}

export interface FeatureAccessResult {
  featureId: string;
  enabled: boolean;
  reason: FeatureAccessReason;
  missingCapabilities: string[];
  minServerVersionHint: string | null;
}

export function hasServerCapability(
  serverInfo: ServerInfoResponse | null | undefined,
  capability: string,
): boolean {
  if (!serverInfo) return false;
  return serverInfo.capabilities.includes(capability);
}

export function getMissingServerCapabilities(
  serverInfo: ServerInfoResponse | null | undefined,
  requiredCapabilities: readonly string[],
): string[] {
  if (requiredCapabilities.length === 0) return [];
  const uniqueRequired = Array.from(new Set(requiredCapabilities));
  if (!serverInfo) return uniqueRequired;
  const advertised = new Set(serverInfo.capabilities);
  return uniqueRequired.filter((capability) => !advertised.has(capability));
}

export function hasAllServerCapabilities(
  serverInfo: ServerInfoResponse | null | undefined,
  requiredCapabilities: readonly string[],
): boolean {
  return (
    getMissingServerCapabilities(serverInfo, requiredCapabilities).length === 0
  );
}

function resolveFeatureRequirement(
  featureOrId: TboatFeatureId | FeatureRequirement,
): FeatureRequirement {
  if (typeof featureOrId === 'string') {
    const builtIn = TBOAT_FEATURES[featureOrId];
    if (!builtIn) {
      throw new Error(`Unknown TBoat feature ID: ${featureOrId}`);
    }
    return builtIn;
  }
  return featureOrId;
}

export function evaluateFeatureAccess(
  featureOrId: TboatFeatureId | FeatureRequirement,
  context: FeatureAccessContext,
): FeatureAccessResult {
  const feature = resolveFeatureRequirement(featureOrId);
  const minServerVersionHint = feature.minServerVersionHint ?? null;

  // Pure client-side features always work regardless of server version, personal space, or offline state.
  if (feature.requiredCapabilities.length === 0) {
    return {
      featureId: feature.id,
      enabled: true,
      reason: 'ok',
      missingCapabilities: [],
      minServerVersionHint,
    };
  }

  if (context.isPersonalSpace || context.connectionState === 'unconfigured') {
    return {
      featureId: feature.id,
      enabled: false,
      reason: 'unconfigured',
      missingCapabilities: [],
      minServerVersionHint,
    };
  }

  if (context.connectionState === 'auth_revoked') {
    return {
      featureId: feature.id,
      enabled: false,
      reason: 'auth_revoked',
      missingCapabilities: [],
      minServerVersionHint,
    };
  }

  if (context.connectionState === 'offline') {
    if (!feature.availableOffline || !context.serverInfo) {
      return {
        featureId: feature.id,
        enabled: false,
        reason: 'offline_degraded',
        missingCapabilities: [],
        minServerVersionHint,
      };
    }

    const missing = getMissingServerCapabilities(
      context.serverInfo,
      feature.requiredCapabilities,
    );
    if (missing.length > 0) {
      return {
        featureId: feature.id,
        enabled: false,
        reason: 'missing_server_capability',
        missingCapabilities: missing,
        minServerVersionHint,
      };
    }

    return {
      featureId: feature.id,
      enabled: true,
      reason: 'ok',
      missingCapabilities: [],
      minServerVersionHint,
    };
  }

  // connectionState === 'online'
  if (!context.serverInfo) {
    return {
      featureId: feature.id,
      enabled: false,
      reason: 'legacy_server',
      missingCapabilities: Array.from(new Set(feature.requiredCapabilities)),
      minServerVersionHint,
    };
  }

  const missing = getMissingServerCapabilities(
    context.serverInfo,
    feature.requiredCapabilities,
  );
  if (missing.length > 0) {
    return {
      featureId: feature.id,
      enabled: false,
      reason: 'missing_server_capability',
      missingCapabilities: missing,
      minServerVersionHint,
    };
  }

  return {
    featureId: feature.id,
    enabled: true,
    reason: 'ok',
    missingCapabilities: [],
    minServerVersionHint,
  };
}

export function evaluateAllFeatures(
  context: FeatureAccessContext,
): Record<TboatFeatureId, FeatureAccessResult> {
  const results = {} as Record<TboatFeatureId, FeatureAccessResult>;
  for (const id of Object.keys(TBOAT_FEATURES) as TboatFeatureId[]) {
    results[id] = evaluateFeatureAccess(id, context);
  }
  return results;
}
