import type { AgentModelCatalog } from '../../shared/types.js'

/**
 * Known context window sizes for well-known model families (Tier 2 fallback).
 * Returns `null` for unknown/custom/proxy models (Tier 3: NEVER guess wrong!).
 */
export function lookupKnownModelContextWindow(
  modelId: string | null | undefined,
  catalog?: AgentModelCatalog | null
): number | null {
  // Strip optional pipe-delimited effort suffix (e.g. "claude-sonnet-4-6-1m|medium" -> "claude-sonnet-4-6-1m")
  const rawBaseId = modelId?.split('|')[0]?.trim() ?? ''
  const normalizedId = rawBaseId.toLowerCase()

  // Tier 2a: Explicit contextWindow reported in cached model catalog
  if (catalog?.models?.length) {
    const matched = normalizedId
      ? catalog.models.find(
          (m) =>
            m.id.toLowerCase() === normalizedId ||
            Object.values(m.variantMap ?? {}).some((v) => v.toLowerCase() === normalizedId)
        )
      : catalog.models.find((m) => m.isDefault) ??
        (catalog.defaultModelId
          ? catalog.models.find((m) => m.id === catalog.defaultModelId)
          : undefined)
    if (
      matched &&
      typeof matched.contextWindow === 'number' &&
      Number.isFinite(matched.contextWindow) &&
      matched.contextWindow > 0
    ) {
      return matched.contextWindow
    }
  }

  const effectiveId = normalizedId || catalog?.defaultModelId?.trim().toLowerCase() || ''
  if (!effectiveId) return null

  // Tier 2b: Known model family map (Gemini 1M / Claude 200k / GPT & Codex)
  if (/\bgemini\b|gemini[-_.]/i.test(effectiveId)) {
    return 1_000_000
  }
  if (/\bclaude\b|claude[-_.]/i.test(effectiveId)) {
    if (/(?:^|[-_.\s])1m(?:$|[-_.\s])/i.test(effectiveId)) return 1_000_000
    return 200_000
  }
  if (/gpt-4\.1/i.test(effectiveId)) {
    return 1_000_000
  }
  if (/gpt-5|codex/i.test(effectiveId)) {
    return 272_000
  }
  if (/(?:^|\/)(?:o1|o3|o4)(?:[-_.]|$)/i.test(effectiveId)) {
    return 200_000
  }
  if (/gpt-4o/i.test(effectiveId)) {
    return 128_000
  }

  // Tier 3: Genuinely unknown model -> return null so auto-compact NEVER triggers falsely
  return null
}

/**
 * 3-Tier contextWindow detection:
 * 1. Live protocol contextWindow if reported (> 0)
 * 2. Model catalog / known family lookup
 * 3. Unknown -> null (never guess wrong!)
 */
export function resolveContextWindow3Tier(options: {
  liveContextWindow?: number | null
  modelId?: string | null
  catalog?: AgentModelCatalog | null
}): number | null {
  if (
    typeof options.liveContextWindow === 'number' &&
    Number.isFinite(options.liveContextWindow) &&
    options.liveContextWindow > 0
  ) {
    return options.liveContextWindow
  }
  return lookupKnownModelContextWindow(options.modelId, options.catalog)
}
