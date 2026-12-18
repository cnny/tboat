import { useMemo } from 'react'
import {
  evaluateAllFeatures,
  evaluateFeatureAccess,
  TBOAT_FEATURES,
  type EnterpriseConnectionState,
  type FeatureAccessResult,
  type FeatureRequirement,
  type TboatFeatureId
} from '@tboat/protocol'
import type { TboatAuthState } from '../../shared/types'

export { TBOAT_FEATURES, evaluateAllFeatures, evaluateFeatureAccess }
export type { EnterpriseConnectionState, FeatureAccessResult, FeatureRequirement, TboatFeatureId }

export interface ResolveFeatureAccessOptions {
  authState: TboatAuthState | null | undefined
  isPersonalSpace?: boolean
}

export function deriveEnterpriseConnectionState(
  authState: TboatAuthState | null | undefined
): EnterpriseConnectionState {
  if (!authState) return 'unconfigured'
  if (authState.connectionState) return authState.connectionState
  if (authState.authenticated) return 'online'
  if (authState.pendingMembership?.status === 'disabled') return 'auth_revoked'
  return 'unconfigured'
}

export function resolveFeatureAccess(
  featureOrId: TboatFeatureId | FeatureRequirement,
  options: ResolveFeatureAccessOptions
): FeatureAccessResult {
  const { authState, isPersonalSpace = false } = options
  const connectionState = deriveEnterpriseConnectionState(authState)

  // Prefer server/main-evaluated map for built-in IDs when in enterprise space & no override needed,
  // while still supporting dynamic FeatureRequirement objects and personal-space evaluation.
  if (
    typeof featureOrId === 'string' &&
    !isPersonalSpace &&
    authState?.features &&
    authState.features[featureOrId]
  ) {
    return authState.features[featureOrId]
  }

  return evaluateFeatureAccess(featureOrId, {
    serverInfo: authState?.serverInfo ?? null,
    connectionState,
    isPersonalSpace
  })
}

export function resolveAllFeatureAccess(
  options: ResolveFeatureAccessOptions
): Record<TboatFeatureId, FeatureAccessResult> {
  const { authState, isPersonalSpace = false } = options
  if (!isPersonalSpace && authState?.features) {
    return authState.features
  }
  return evaluateAllFeatures({
    serverInfo: authState?.serverInfo ?? null,
    connectionState: deriveEnterpriseConnectionState(authState),
    isPersonalSpace
  })
}

export function useFeatureAccess(
  featureOrId: TboatFeatureId | FeatureRequirement,
  authState: TboatAuthState | null | undefined,
  options?: { isPersonalSpace?: boolean }
): FeatureAccessResult {
  const isPersonalSpace = Boolean(options?.isPersonalSpace)
  const serverInfo = authState?.serverInfo ?? null
  const connectionState = deriveEnterpriseConnectionState(authState)
  const preEvaluated =
    typeof featureOrId === 'string' && !isPersonalSpace ? authState?.features?.[featureOrId] : undefined

  return useMemo(() => {
    if (preEvaluated) return preEvaluated
    return evaluateFeatureAccess(featureOrId, {
      serverInfo,
      connectionState,
      isPersonalSpace
    })
  }, [featureOrId, preEvaluated, serverInfo, connectionState, isPersonalSpace])
}

export function useAllFeatureAccess(
  authState: TboatAuthState | null | undefined,
  options?: { isPersonalSpace?: boolean }
): Record<TboatFeatureId, FeatureAccessResult> {
  const isPersonalSpace = Boolean(options?.isPersonalSpace)
  const serverInfo = authState?.serverInfo ?? null
  const connectionState = deriveEnterpriseConnectionState(authState)
  const preEvaluated = !isPersonalSpace ? authState?.features : undefined

  return useMemo(() => {
    if (preEvaluated) return preEvaluated
    return evaluateAllFeatures({
      serverInfo,
      connectionState,
      isPersonalSpace
    })
  }, [preEvaluated, serverInfo, connectionState, isPersonalSpace])
}
