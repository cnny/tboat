// Single invocation for scoped agy print sessions. The gateway owns validation and authorization.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export type TboatMcpServerId =
  | 'tboat-memory'
  | 'tboat-skill'
  | 'tboat-board'
  | 'tboat';

export const ALLOWED_TBOAT_MCP_SERVERS: ReadonlySet<TboatMcpServerId> = new Set([
  'tboat-memory',
  'tboat-skill',
  'tboat-board',
  'tboat',
]);

export const MEMORY_MCP_TOOLS: ReadonlySet<string> = new Set([
  'search_memory',
  'list_memory_summaries',
  'get_memories',
  'save_memory',
  'update_memory',
]);

export const SKILL_MCP_TOOLS: ReadonlySet<string> = new Set([
  'search_skill',
  'read_skill',
  'save_skill',
  'update_skill',
]);

export const BOARD_MCP_TOOLS: ReadonlySet<string> = new Set([
  'get_requirement_context',
  'post_requirement_note',
  'search_requirement_group',
  'list_requirements',
  'list_sprints',
  'list_requirement_templates',
  'list_team_members',
  'create_requirement',
  'update_requirement',
  'transition_requirement_stage',
  'submit_stage_handoff',
  'dispatch_stage_tasks',
  'create_sprint',
]);

export const ALLOWED_TBOAT_MCP_TOOLS: ReadonlySet<string> = new Set([
  ...MEMORY_MCP_TOOLS,
  ...SKILL_MCP_TOOLS,
  ...BOARD_MCP_TOOLS,
]);

export interface ParsedTboatMcpToolRef {
  server: TboatMcpServerId;
  toolName: string;
}

export interface ResolvedAgyMcpInvocation extends ParsedTboatMcpToolRef {
  url: string;
  token: string;
}

export function normalizeTboatMcpServer(raw: string): TboatMcpServerId | null {
  const cleaned = raw.trim().toLowerCase().replace(/^mcp(?:__|_|[:/])/, '');
  switch (cleaned) {
    case 'tboat-memory':
    case 'tboat_memory':
    case 'tboatmemory':
      return 'tboat-memory';
    case 'tboat-skill':
    case 'tboat_skill':
    case 'tboatskill':
      return 'tboat-skill';
    case 'tboat-board':
    case 'tboat_board':
    case 'tboatboard':
      return 'tboat-board';
    case 'tboat':
      return 'tboat';
    default:
      return null;
  }
}

function inferServerForTool(toolName: string): TboatMcpServerId | null {
  if (MEMORY_MCP_TOOLS.has(toolName)) return 'tboat-memory';
  if (SKILL_MCP_TOOLS.has(toolName)) return 'tboat-skill';
  if (BOARD_MCP_TOOLS.has(toolName)) return 'tboat-board';
  return null;
}

function isToolAllowedOnServer(server: TboatMcpServerId, toolName: string): boolean {
  switch (server) {
    case 'tboat-memory':
      return MEMORY_MCP_TOOLS.has(toolName);
    case 'tboat-skill':
      return SKILL_MCP_TOOLS.has(toolName);
    case 'tboat-board':
      return BOARD_MCP_TOOLS.has(toolName);
    case 'tboat':
      return ALLOWED_TBOAT_MCP_TOOLS.has(toolName);
  }
}

/**
 * Parses bare or server-qualified tool references (e.g. `search_memory`,
 * `tboat-memory/save_memory`, `mcp_tboat-memory_save_memory`,
 * `mcp__tboat_skill__save_skill`, `mcp_tboat-skill_read_skill`,
 * `tboat-board:get_requirement_context`, `tboat/read_skill`) against the
 * Option A capability MCP allowlist (`tboat-memory`, `tboat-skill`, `tboat-board`).
 */
export function parseTboatMcpToolRef(rawName: string | undefined): ParsedTboatMcpToolRef | null {
  const trimmed = rawName?.trim();
  if (!trimmed) return null;

  const withoutMcpPrefix = trimmed.replace(/^mcp(?:__|_|[:/])/i, '');

  // Support `<server>__<tool>`, `<server>/<tool>`, `<server>:<tool>`, or `<server>.<tool>`
  const qualified = /^([a-z0-9_-]+)(?:__|\/|:|\.)([a-z0-9_]+)$/i.exec(withoutMcpPrefix);
  if (qualified) {
    const server = normalizeTboatMcpServer(qualified[1]!);
    const toolName = qualified[2]!.toLowerCase();
    if (!server || !isToolAllowedOnServer(server, toolName)) {
      return null;
    }
    return { server, toolName };
  }

  // Support single-underscore AGY eager format: `mcp_tboat-memory_save_memory`, `mcp_tboat-skill_read_skill`
  const singleUnderscore =
    /^(tboat[-_]memory|tboatmemory|tboat[-_]skill|tboatskill|tboat[-_]board|tboatboard|tboat)_([a-z0-9_]+)$/i.exec(
      withoutMcpPrefix,
    );
  if (singleUnderscore) {
    const server = normalizeTboatMcpServer(singleUnderscore[1]!);
    const toolName = singleUnderscore[2]!.toLowerCase();
    if (!server || !isToolAllowedOnServer(server, toolName)) {
      return null;
    }
    return { server, toolName };
  }

  const bareTool = withoutMcpPrefix.toLowerCase();
  const inferredServer = inferServerForTool(bareTool);
  if (!inferredServer) {
    return null;
  }
  return { server: inferredServer, toolName: bareTool };
}

export function resolveAgyMcpInvocation(
  rawName: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedAgyMcpInvocation | null {
  const parsed = parseTboatMcpToolRef(rawName);
  if (!parsed) return null;

  const canonicalCategory = inferServerForTool(parsed.toolName) ?? parsed.server;
  let url: string | undefined;
  let token: string | undefined;

  if (canonicalCategory === 'tboat-memory') {
    url = env.TBOAT_MEMORY_MCP_URL || env.TBOAT_MCP_URL;
    token = env.TBOAT_MEMORY_MCP_TOKEN || env.TBOAT_MCP_TOKEN;
  } else if (canonicalCategory === 'tboat-skill') {
    url = env.TBOAT_SKILL_MCP_URL || env.TBOAT_MCP_URL;
    token = env.TBOAT_SKILL_MCP_TOKEN || env.TBOAT_MCP_TOKEN;
  } else if (canonicalCategory === 'tboat-board') {
    url = env.TBOAT_BOARD_MCP_URL || env.TBOAT_MCP_URL;
    token = env.TBOAT_BOARD_MCP_TOKEN || env.TBOAT_MCP_TOKEN;
  } else {
    url = env.TBOAT_MCP_URL;
    token = env.TBOAT_MCP_TOKEN;
  }

  if (!url?.trim() || !token?.trim()) {
    return null;
  }

  return {
    ...parsed,
    url: url.trim(),
    token: token.trim(),
  };
}

async function call() {
  const [rawName, mode] = process.argv.slice(2);
  if (mode && mode !== '--schema') {
    throw new Error();
  }
  const invocation = resolveAgyMcpInvocation(rawName, process.env);
  if (!invocation) {
    throw new Error();
  }
  const { toolName: name, url, token } = invocation;
  const request = mode === '--schema'
    ? { method: 'tools/list' }
    : { method: 'tools/call', params: { name, arguments: z.record(z.unknown()).parse(JSON.parse(readFileSync(0, 'utf8'))) } };
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...request }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error();
  const { result } = z.object({
    result: z.object({
      tools: z.array(z.object({ name: z.string(), inputSchema: z.record(z.unknown()) })).optional(),
      content: z.array(z.object({ text: z.string() })).optional(),
      isError: z.boolean().optional(),
    }),
  }).parse(await response.json());
  const output = mode === '--schema'
    ? JSON.stringify(result.tools?.find(item => item.name === name)?.inputSchema)
    : result.content?.[0]?.text;
  if (typeof output !== 'string' || output.includes(token)) throw new Error();
  process.stdout.write(output + '\n');
  if (result.isError) process.exitCode = 1;
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]!) === fileURLToPath(import.meta.url);

if (isMainModule) {
  call().catch(() => {
    // Do not print the failed request, raw upstream errors, environment or stdin.
    process.stderr.write('TBoat tool unavailable or invalid input.\n');
    process.exitCode = 1;
  });
}
