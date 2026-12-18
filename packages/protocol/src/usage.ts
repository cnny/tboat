import { z } from 'zod';
import {
  AgentKindSchema,
  CANONICAL_GIT_REMOTE_REGEX,
  IdSchema,
  parseNetworkGitRemote,
} from './common.js';

const count = z.number().int().nonnegative().safe();
export const TokenUsageSchema = z.object({
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  cachedTokens: count.nullable(),
  reasoningTokens: count.nullable(),
  totalTokens: count,
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

/** Only decode model usage, never context occupancy (used/size) or quota windows. */
export function readTokenUsage(value: unknown): TokenUsage | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const input = raw.inputTokens ?? raw.input_tokens;
  const output = raw.outputTokens ?? raw.output_tokens;
  const result = TokenUsageSchema.safeParse({
    inputTokens: input ?? null,
    outputTokens: output ?? null,
    cachedTokens:
      raw.cachedInputTokens ??
      raw.cachedReadTokens ??
      raw.cached_input_tokens ??
      raw.cache_read_tokens ??
      null,
    reasoningTokens:
      raw.reasoningOutputTokens ??
      raw.thoughtTokens ??
      raw.reasoning_output_tokens ??
      raw.thinking_tokens ??
      null,
    totalTokens:
      raw.totalTokens ??
      raw.total_tokens ??
      (typeof input === 'number' && typeof output === 'number' ? input + output : null),
  });
  return result.success ? result.data : null;
}

// Send only a canonical network repository identifier, never a local path or URL credentials.
const gitRemoteSchema = z
  .string()
  .max(500)
  .regex(CANONICAL_GIT_REMOTE_REGEX);
export function usageGitRemote(origin: string): string | null {
  return parseNetworkGitRemote(origin);
}

const report = z.object({
  occurredAt: z.string().datetime().optional(),
  gitRemote: z.union([gitRemoteSchema, z.literal('').transform(() => null)]).nullable(),
  usage: TokenUsageSchema.nullable(),
});
export const DesktopUsageReportSchema = report.extend({
  eventId: z.string().uuid(),
  nodeId: IdSchema.optional(),
  agentKind: AgentKindSchema,
  modelId: z.string().max(250).nullable(),
  requirementId: IdSchema.nullable(),
  isBackground: z.boolean(),
});
export type DesktopUsageReport = z.infer<typeof DesktopUsageReportSchema>;

export const ConnectorUsageReportSchema = report.extend({
  jobId: IdSchema,
  attempt: z.number().int().positive(),
});
export type ConnectorUsageReport = z.infer<typeof ConnectorUsageReportSchema>;
