import type {
  AgentKind,
  CanonicalRunEvent,
  DiffFileEntry,
  InstalledAgentInfo,
  MandatorySkillRef,
  TokenUsage,
} from '@tboat/protocol';

export interface McpGatewayConfig {
  url: string;
  authToken: string;
}

export interface RunTurnInput {
  runId: string;
  sessionId: string;
  workspacePath: string;
  prompt: string;
  externalSessionRef?: string | null;
  useWorktree?: boolean;
  sandboxMode?: 'read-only' | 'workspace-write';
  effort?: 'low' | 'medium' | 'high';
  mcpGateway?: McpGatewayConfig | null;
  mandatorySkills?: MandatorySkillRef[];
  stageName?: string | null;
  privateKnowledgeAllowed?: boolean;
  /** Optional formatted Turn-1 `Knowledge Network (scope -> tags)` block for progressive memory retrieval. */
  knowledgeNetworkText?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: CanonicalRunEvent) => void;
  onUsage?: (usage: TokenUsage | null) => void;
}

export interface RunTurnResult {
  externalSessionRef: string | null;
  finalText: string;
  toolActivityCount: number;
  transcriptSummary: string;
  diffFiles: DiffFileEntry[];
  durationMs: number;
}

export interface ReadOnlyStructuredPromptInput {
  prompt: string;
  jsonSchema: Record<string, unknown>;
  workspacePath?: string;
  effort?: 'low' | 'medium';
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ReadOnlyStructuredPromptResult<T = unknown> {
  data: T;
  rawText: string;
  externalSessionRef: string | null;
  durationMs: number;
}

export interface AgentAdapter {
  readonly id: AgentKind;
  detectInstalled(): Promise<InstalledAgentInfo>;
  runTurn(input: RunTurnInput): Promise<RunTurnResult>;
  runReadOnlyStructuredPrompt<T = unknown>(
    input: ReadOnlyStructuredPromptInput,
  ): Promise<ReadOnlyStructuredPromptResult<T>>;
}

export interface NdjsonSplitter {
  push(chunk: string | Buffer): void;
  flush(): void;
}

/**
 * Incremental NDJSON line splitter resilient to arbitrary chunk boundaries and CRLF.
 */
export function createNdjsonLineSplitter(
  onLine: (line: string) => void,
): NdjsonSplitter {
  let buffer = '';

  return {
    push(chunk: string | Buffer) {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx).replace(/\r$/, '');
        buffer = buffer.slice(newlineIdx + 1);
        if (rawLine.trim().length > 0) {
          onLine(rawLine);
        }
        newlineIdx = buffer.indexOf('\n');
      }
    },
    flush() {
      const trailing = buffer.replace(/\r$/, '');
      buffer = '';
      if (trailing.trim().length > 0) {
        onLine(trailing);
      }
    },
  };
}

/**
 * Extracts a JSON value from model output, tolerating fenced markdown blocks or surrounding prose.
 */
export function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Empty structured output from CLI');
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to fenced / substring extraction.
  }

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // Fall through to brace scan.
    }
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = trimmed.slice(firstBrace, lastBrace + 1);
    return JSON.parse(candidate);
  }

  throw new Error(`Unable to parse structured JSON from output: ${trimmed.slice(0, 200)}`);
}

export function truncateOutput(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

export function buildTranscriptSummary(
  finalText: string,
  toolActivityCount: number,
  diffFiles: DiffFileEntry[],
): string {
  const parts: string[] = [];
  if (toolActivityCount > 0) {
    parts.push(`tools=${toolActivityCount}`);
  }
  if (diffFiles.length > 0) {
    parts.push(`files=${diffFiles.map((f) => f.path).slice(0, 5).join(',')}`);
  }
  const cleanSnippet = finalText.replace(/\s+/g, ' ').trim().slice(0, 280);
  if (cleanSnippet) {
    parts.push(cleanSnippet);
  }
  return parts.join(' | ') || 'Turn completed with empty output';
}

export const ENTERPRISE_KNOWLEDGE_GUIDANCE = [
  '<team_knowledge>',
  'You have two capability MCPs (`tboat-memory` and `tboat-skill`) plus installed team skills. Apply relevant installed skills naturally.',
  '',
  'Follow these rules:',
  '- **Search before answering (progressive recall)**: If a question involves company/department rules, policies, terminology, reimbursement/refund standards, code/data mappings, or past decisions -> inspect the Turn-1 `Knowledge Network (scope -> tags)` first, call `list_memory_summaries({ scope, tags: [...] })` (1+ required tags from the Knowledge Network — never pull a full scope without tags -> up to 100 concise summaries + IDs), then batch ALL candidate IDs in ONE `get_memories({ ids: [...] })` call (you can mix `p...` personal and `m...` shared IDs without passing `scope`) BEFORE answering. Use `search_memory({ queries: [...] })` as fallback for fuzzy, cross-scope, or untagged lookup (returns both your local personal notes and shared team memories). Skip re-searching facts already retrieved earlier in this thread unless the topic changes or new requirements/rules are introduced.',
  '- **Save proactively when an item clears the Reuse Test** (check existing memories via `list_memory_summaries` or `search_memory` once first if not already checked to avoid duplicates; no need to ask permission; always include a concise `summary` <= 15 chars / 15字以内 and 1+ concise `tags` so the memory appears in the Knowledge Network):',
  '  1. **User preferences, working habits & corrections**: The user states or corrects a standing rule, output format, or habit (e.g. "不对 / 以后统一用 X / 改用 Y", "别写脚本，直接给 cURL", "太啰嗦，先说结论", "don\'t do X, just give Y") -> call `save_memory` or `update_memory` (`scope: "personal"` for individual style/habits, or a shared scope for team rules).',
  '  2. **Shared team knowledge (`project` / `department` / `company`) — Reuse Test**: *"Would another teammate working on a different task weeks later still benefit from this?"* If yes, save proactively when backed by existing merged codebase truth or discussion/confirmation:',
  '     - **Business rules & metric definitions (业务口径/规则)**: formulas, policy/product boundaries, and rules stated naturally in discussion.',
  '     - **Code & data maps (代码与数据地图)**: where core features/configs/data live (services, DB tables, key columns/enums, table relations, system entry points, cross-module/service contracts).',
  '     - **Engineering conventions & decisions**: build/deploy/release/auth/env conventions and confirmed architectural or product decisions.',
  '     - **Stable real-world traps**: non-obvious constraints in the existing codebase, toolchain, or external APIs that affect future tasks (even on first discovery).',
  '     Include concise `summary` (<= 15 chars), `domains`/`tags`, and `validUntil` for time-bound rules (`action: "flag_conflict"` for genuine contradictions, `action: "mark_stale"` for outdated facts).',
  '  3. **Repeatable 3+ step workflow**: A reusable playbook, diagnostic/verification checklist, approval/release SOP, or template (any role: product, operations, marketing, localization, support, finance, legal, design, HR, or engineering) -> call `search_skill` first, then `save_skill` or `update_skill`.',
  '- **Redline — skip for shared memory (`project` / `department` / `company`)**:',
  '  - Single-file / single-component bugfixes, CSS/layout breakpoint tweaks, DOM/class/timer cleanup, or one-off implementation mechanics (keep these in code/comments/commits).',
  '  - Unmerged, uncommitted, local-preview, prototype, or WIP findings (local UI/theme experiments, anything "local-only / not yet live / 仅本地验证 / 本地预览"). Do not dump local/WIP details into `project` just because a Git repo is open.',
  '  - Routine session progress, one-off debugging traces or single-use debug values (UIDs/tokens/temp queries), generic public library docs, secrets, credentials, or individual customer PII.',
  '- **Scopes**:',
  '  - `scope: "personal"` -> individual preferences, output style, personal shortcuts, or user-requested personal notes (stored strictly on this device, never uploaded).',
  '  - `scope: "project"` (auto-binds in a single Git repo, or pass `projectId` from `Projects:` across multiple repos), `"department"`, or `"company"` -> shared team knowledge (team rules and mandatory skills take precedence over personal preferences).',
  '',
  'Quick call shapes (call directly — no need to read schema files first):',
  '- `list_memory_summaries({ scope: "personal"|"project"|"department"|"company", tags: ["t1", "t2"], projectId?: "..." })` (1+ required tags from Knowledge Network)',
  '- `get_memories({ ids: ["id1", "id2"] })` (batch all candidate IDs in ONE call; `p...` and `m...` IDs route automatically without `scope`)',
  '- `search_memory({ queries: ["k1", "k2"], projectId?: "..." })`',
  '- `save_memory({ title: "...", summary: "<=15字梗概", content: "...", tags: ["..."], scope: "personal"|"project"|"department"|"company", projectId?: "..." })`',
  '- `update_memory({ id: "...", expectedVersion: 1, action: "patch"|"replace"|"flag_conflict"|"mark_stale", oldText: "...", newText: "...", summary?: "<=15字梗概" })`',
  '- `search_skill({ query: "..." })` | `read_skill({ slug: "..." })`',
  '- `save_skill({ name: "...", description: "...", content: "...", scope: "personal"|"department"|"company" })`',
  '- `update_skill({ slug: "...", expectedVersion: 1, action: "patch"|"edit"|"mark_deprecated", oldText: "...", newText: "..." })`',
  '</team_knowledge>',
].join('\n');

export const ENTERPRISE_SHARED_ONLY_KNOWLEDGE_GUIDANCE = [
  '<team_knowledge>',
  'You have two capability MCPs (`tboat-memory` and `tboat-skill`) for shared team knowledge plus installed team skills. Apply relevant installed skills naturally.',
  '',
  'Follow these rules:',
  '- **Search before answering (progressive recall)**: If a question involves company/department rules, policies, terminology, reimbursement/refund standards, code/data mappings, or past decisions -> inspect the Turn-1 `Knowledge Network (scope -> tags)` first, call `list_memory_summaries({ scope, tags: [...] })` (1+ required tags from the Knowledge Network — never pull a full scope without tags -> up to 100 concise summaries + IDs), then batch ALL candidate IDs in ONE `get_memories({ ids: [...] })` call BEFORE answering. Use `search_memory({ queries: [...] })` as fallback for fuzzy, cross-scope, or untagged lookup. Skip re-searching facts already retrieved earlier in this thread unless the topic changes or new requirements/rules are introduced.',
  '- **Save proactively when an item clears the Reuse Test** (check existing memories via `list_memory_summaries` or `search_memory` once first if not already checked to avoid duplicates; no need to ask permission; always include a concise `summary` <= 15 chars / 15字以内 and 1+ concise `tags` so the memory appears in the Knowledge Network):',
  '  1. **Standing team rule / policy correction**: A participant corrects you or states a standing team rule/policy (e.g. "不对 / 以后统一用 X / 改用 Y", "actually we changed X to Y") -> call `save_memory` or `update_memory`.',
  '  2. **Shared team knowledge (`project` / `department` / `company`) — Reuse Test**: *"Would another teammate working on a different task weeks later still benefit from this?"* If yes, save proactively when backed by existing merged codebase truth or discussion/confirmation:',
  '     - **Business rules & metric definitions (业务口径/规则)**: formulas, policy/product boundaries, and rules stated naturally in discussion.',
  '     - **Code & data maps (代码与数据地图)**: where core features/configs/data live (services, DB tables, key columns/enums, table relations, system entry points, cross-module/service contracts).',
  '     - **Engineering conventions & decisions**: build/deploy/release/auth/env conventions and confirmed architectural or product decisions.',
  '     - **Stable real-world traps**: non-obvious constraints in the existing codebase, toolchain, or external APIs that affect future tasks (even on first discovery).',
  '     Include concise `summary` (<= 15 chars), `domains`/`tags`, and `validUntil` for time-bound rules (`action: "flag_conflict"` for genuine contradictions, `action: "mark_stale"` for outdated facts).',
  '  3. **Repeatable 3+ step workflow**: A reusable playbook, diagnostic/verification checklist, approval/release SOP, or template (any role: product, operations, marketing, localization, support, finance, legal, design, HR, or engineering) -> call `search_skill` first, then `save_skill` or `update_skill`.',
  '- **Redline — skip for shared memory**:',
  '  - Single-file / single-component bugfixes, CSS/layout breakpoint tweaks, DOM/class/timer cleanup, or one-off implementation mechanics (keep these in code/comments/commits).',
  '  - Unmerged, uncommitted, local-preview, prototype, or WIP findings (local UI/theme experiments, anything "local-only / not yet live / 仅本地验证 / 本地预览"). Do not dump local/WIP details into `project` just because a repo is bound.',
  '  - Routine session progress, one-off debugging traces or single-use debug values (UIDs/tokens/temp queries), generic public library docs, secrets, credentials, or individual customer PII.',
  '- **Shared scopes only**: Use `scope: "project"` (bound Git repo `save_memory` only; pass `projectId` if bound), `"department"`, or `"company"`. This shared session only accesses shared team knowledge.',
  '',
  'Quick call shapes (call directly — no need to read schema files first):',
  '- `list_memory_summaries({ scope: "project"|"department"|"company", tags: ["t1", "t2"], projectId?: "..." })` (1+ required tags from Knowledge Network)',
  '- `get_memories({ ids: ["id1", "id2"] })` (batch all candidate IDs in ONE call)',
  '- `search_memory({ queries: ["k1", "k2"], projectId?: "..." })`',
  '- `save_memory({ title: "...", summary: "<=15字梗概", content: "...", tags: ["..."], scope: "project"|"department"|"company", projectId?: "..." })`',
  '- `update_memory({ id: "...", expectedVersion: 1, action: "patch"|"replace"|"flag_conflict"|"mark_stale", oldText: "...", newText: "...", summary?: "<=15字梗概" })`',
  '- `search_skill({ query: "..." })` | `read_skill({ slug: "..." })`',
  '- `save_skill({ name: "...", description: "...", content: "...", scope: "department"|"company" })`',
  '- `update_skill({ slug: "...", expectedVersion: 1, action: "patch"|"edit"|"mark_deprecated", oldText: "...", newText: "..." })`',
  '</team_knowledge>',
].join('\n');

export const PERSONAL_KNOWLEDGE_GUIDANCE = [
  '<personal_knowledge>',
  'Local-only memory & skill tools (`list_memory_summaries`, `get_memories`, `search_memory`, `save_memory`, `update_memory`, `search_skill`, `read_skill`, `save_skill`, `update_skill`) store everything strictly on this device (`scope: "personal"`, never uploaded). Call directly without reading schema files first.',
  '- If a question depends on saved personal preferences or conventions -> inspect the Turn-1 `Knowledge Network (scope -> tags)`, call `list_memory_summaries({ scope: "personal", tags: [...] })` (1+ required tags; never pull a full scope without tags) then batch all candidate IDs in ONE `get_memories({ ids: [...] })` call (or `search_memory({ queries: [...] })` as fallback); skip re-searching facts already retrieved earlier in this thread unless the topic changes.',
  '- Save proactively (no need to ask permission) when the user states or corrects a preference, output style, or working habit (e.g. "别写脚本，直接给 cURL", "太啰嗦，先说结论"), asks to keep a personal note, establishes a useful personal shortcut, or refines a reusable 3+ step personal workflow -> call `save_memory({ title, summary: "<=15字梗概", content, tags: ["..."], scope: "personal" })` (always include 1+ concise `tags`) / `update_memory` or `save_skill({ name, description, content, scope: "personal" })`.',
  '- For throwaway Q&A, math, one-off debug logs/IDs, or temporary drafts -> skip saving and answer directly. Keep secrets and credentials out of memory.',
  '</personal_knowledge>',
].join('\n');

export const PRE_COMPACT_EXTRACTION_PROMPT = [
  'Before this conversation is compacted, review whether any durable, cross-task knowledge from this session is still unsaved (save up to 1–2 concise items if genuinely new):',
  '- **Shared memory (`project` / `department` / `company`)**: Check for unsaved code/table/service mappings or cross-module contracts, business rules/metric口径, env/build/deploy/auth conventions, stable codebase/framework/API constraints, or confirmed decisions useful to teammates on future tasks -> check existing memories via `list_memory_summaries` (with 1+ tags) or `search_memory` first, then call `save_memory` or `update_memory` (`source: "pre_compact"`, with concise `summary` <= 15 chars / 15字以内, 1+ concise `tags` / `domains`, and `validUntil` if time-bound).',
  '- **Personal memory (`scope: "personal"`)**: Unsaved user corrections, preferences, output style, personal shortcuts, or user-requested notes kept strictly on this device -> check `list_memory_summaries` (with 1+ tags) or `search_memory` first, then call `save_memory` or `update_memory` with `scope: "personal"`, `source: "pre_compact"`, concise `summary` (<= 15 chars), and 1+ `tags`.',
  '- **Reusable 3+ step workflows, checklists, templates, or runbooks** -> call `search_skill` first, then `save_skill` or `update_skill` (`source: "pre_compact"`; `scope: "personal"` vs `"department"` / `"company"`).',
  '',
  '**Skip for shared memory**: single-file/component bugfixes, CSS/layout breakpoint tweaks, DOM/class/timer cleanup, unmerged/local-preview/WIP findings (`仅本地验证 / 本地预览` — do not dump local/WIP details into `project` just because a Git repo is open), session summaries, one-off debug traces/IDs, generic library docs, secrets, or PII.',
  'Do not modify workspace files or run shell commands during this review. If everything worthwhile is already saved or nothing clears this bar, reply `Nothing to save.` without calling any tools.',
].join('\n');

export const PERSONAL_PRE_COMPACT_EXTRACTION_PROMPT = [
  'Before this conversation is compacted, review whether any useful personal preferences, corrections, shortcuts, or reusable workflows are still unsaved locally (save up to 1–2 concise items if genuinely new):',
  '- **Personal preferences, corrections, output style, shortcuts, or user-requested notes** -> check `list_memory_summaries` (with 1+ tags) or `search_memory` first, then call `save_memory` or `update_memory` with `scope: "personal"`, `source: "pre_compact"`, concise `summary` (<= 15 chars / 15字以内), and 1+ `tags` (stored strictly on this device, never uploaded).',
  '- **Reusable personal 3+ step workflows, checklists, or templates** -> call `search_skill` first, then `save_skill` or `update_skill` with `scope: "personal"` and `source: "pre_compact"`.',
  '',
  'Skip throwaway Q&A, one-off debug logs/IDs, session summaries, secrets, and credentials. Do not modify workspace files or run shell commands during this review.',
  'If everything useful is already saved or nothing needs retaining, reply `Nothing to save.` without calling any tools.',
].join('\n');

export function buildEnrichedTurnPrompt(
  input: RunTurnInput,
  options: { includeMcpEnvHint?: boolean } = {},
): string {
  const contextLines: string[] = [];

  if (input.stageName) {
    contextLines.push(`- Current Requirement Stage: ${input.stageName}`);
  }

  if (input.mandatorySkills && input.mandatorySkills.length > 0) {
    const skillsList = input.mandatorySkills
      .map((s) => `${s.slug} (v${s.version}: ${s.name})`)
      .join(', ');
    contextLines.push(`- Mandatory Team Skills active for this turn: ${skillsList}`);
  }

  if (input.privateKnowledgeAllowed === false) {
    contextLines.push(
      '- Privacy Boundary: This task only has access to shared resources. Do NOT expose private user memories, personal credentials, or private skills.',
    );
  }

  if (input.knowledgeNetworkText?.trim()) {
    contextLines.push(input.knowledgeNetworkText.trim());
  }

  if (options.includeMcpEnvHint && input.mcpGateway) {
    contextLines.push(
      input.privateKnowledgeAllowed === false
        ? ENTERPRISE_SHARED_ONLY_KNOWLEDGE_GUIDANCE
        : ENTERPRISE_KNOWLEDGE_GUIDANCE,
      'With shell permission, use node "$TBOAT_MCP_CALLER" TOOL with a JSON object on stdin, or append --schema for its parameters. Never expose credentials.',
    );
  }

  if (contextLines.length === 0) {
    return input.prompt;
  }

  return [
    '<tboat_context>',
    ...contextLines,
    '</tboat_context>',
    '',
    input.prompt,
  ].join('\n');
}
