import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  NodeKindSchema,
  NodeWorkspaceSchema,
  SkillSigningPublicKeySchema,
  adoptCanonicalServerUrl,
  buildServerEndpoint,
  normalizeServerBaseUrl,
  resolveSafeServerEndpoint,
  usageGitRemote,
  type NodeKind,
  type NodeWorkspace,
  type SkillSigningPublicKey,
} from '@tboat/protocol';
import { buildAugmentedEnv } from '../adapters/env.js';

const execFileAsync = promisify(execFile);

export const CONNECTOR_VERSION = '0.1.0';

export const ConnectorConfigSchema = z.object({
  serverUrl: z.string().url(),
  nodeId: z.string().min(1),
  teamId: z.string().min(1),
  nodeToken: z.string().min(16),
  nodeName: z.string().min(1),
  mode: NodeKindSchema.default('personal'),
  mcpUrl: z.string().url(),
  workspaces: z.array(NodeWorkspaceSchema).default([]),
  skillsDir: z.string().optional(),
  skillSigningKeys: z.array(SkillSigningPublicKeySchema).optional(),
  requireSignedManifests: z.boolean().optional(),
  docsOnlyTargets: z.array(z.string().min(1)).optional(),
  registeredAt: z.string().min(1),
});

export type ConnectorConfig = z.infer<typeof ConnectorConfigSchema>;

export interface ProgrammaticConnectorConfig {
  serverUrl: string;
  nodeId: string;
  teamId: string;
  nodeToken: string;
  nodeName: string;
  mode?: NodeKind;
  mcpUrl?: string;
  workspaces?: NodeWorkspace[];
  skillsDir?: string;
  skillSigningKeys?: SkillSigningPublicKey[];
  requireSignedManifests?: boolean;
  docsOnlyTargets?: string[];
  registeredAt?: string;
}

export function getServerStorageKey(serverUrl: string | null | undefined): string | null {
  const trimmed = serverUrl?.trim();
  if (!trimmed) return null;
  try {
    return normalizeServerBaseUrl(trimmed).storageKey;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase() || null;
  }
}

export { adoptCanonicalServerUrl, resolveSafeServerEndpoint };

export function normalizeConnectorConfig(
  input: ProgrammaticConnectorConfig | ConnectorConfig,
): ConnectorConfig {
  const normalized = normalizeServerBaseUrl(input.serverUrl);
  const normalizedServerUrl = normalized.baseUrl;
  return ConnectorConfigSchema.parse({
    serverUrl: normalizedServerUrl,
    nodeId: input.nodeId,
    teamId: input.teamId,
    nodeToken: input.nodeToken,
    nodeName: input.nodeName,
    mode: input.mode ?? 'personal',
    mcpUrl: input.mcpUrl?.trim()
      ? input.mcpUrl.trim().replace(/\/+$/, '')
      : buildServerEndpoint(normalizedServerUrl, '/mcp'),
    workspaces: input.workspaces ?? [],
    skillsDir: input.skillsDir,
    ...(input.skillSigningKeys !== undefined ? { skillSigningKeys: input.skillSigningKeys } : {}),
    ...(input.requireSignedManifests !== undefined
      ? { requireSignedManifests: input.requireSignedManifests }
      : {}),
    ...(input.docsOnlyTargets !== undefined ? { docsOnlyTargets: input.docsOnlyTargets } : {}),
    registeredAt: input.registeredAt ?? new Date().toISOString(),
  });
}

export function getTboatHome(): string {
  const override = process.env.TBOAT_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.tboat');
}

/** Used by standalone tools when there is no desktop space. */
export function getStandaloneCodexHome(): string {
  return path.join(getTboatHome(), 'agent-runtime', 'codex-home');
}

export function getConnectorConfigPath(): string {
  return path.join(getTboatHome(), 'connector.json');
}

export function getSkillBlobCacheDir(): string {
  return path.join(getTboatHome(), 'cache', 'skill-blobs');
}

export function resolvePrimarySkillsDir(config?: Partial<ConnectorConfig> | null): string {
  if (config?.skillsDir?.trim()) {
    return path.resolve(config.skillsDir.trim());
  }
  const envDir = process.env.TBOAT_SKILLS_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.join(getTboatHome(), 'skills');
}

export async function loadConnectorConfig(): Promise<ConnectorConfig | null> {
  const configPath = getConnectorConfigPath();
  try {
    const raw = await readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    return ConnectorConfigSchema.parse(parsed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export async function saveConnectorConfig(
  config: ProgrammaticConnectorConfig | ConnectorConfig,
): Promise<string> {
  const validated = normalizeConnectorConfig(config);
  const configPath = getConnectorConfigPath();
  const dir = path.dirname(configPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.connector.json.tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
  );
  await writeFile(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await chmod(tmpPath, 0o600).catch(() => undefined);
  await rename(tmpPath, configPath);
  return configPath;
}

async function detectGitBranch(dirPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      { cwd: dirPath, timeout: 3000, env: buildAugmentedEnv() },
    );
    const branch = stdout.trim();
    return branch || null;
  } catch {
    return null;
  }
}

/** Resolve from the execution directory, including linked worktrees and nested folders. */
export async function getUsageGitRemote(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
      cwd, timeout: 3000, env: buildAugmentedEnv(),
    });
    return usageGitRemote(stdout);
  } catch {
    return null;
  }
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function inspectWorkspaces(workspacePaths: string[]): Promise<NodeWorkspace[]> {
  const uniquePaths = Array.from(
    new Set(workspacePaths.map((p) => path.resolve(p))),
  );
  const results: NodeWorkspace[] = [];
  for (const wsPath of uniquePaths) {
    const [gitBranch, gitRemote, hasAgentsMd] = await Promise.all([
      detectGitBranch(wsPath),
      getUsageGitRemote(wsPath),
      fileExists(path.join(wsPath, 'AGENTS.md')),
    ]);
    results.push({
      path: wsPath,
      name: path.basename(wsPath) || wsPath,
      gitBranch,
      gitRemote,
      hasAgentsMd,
    });
  }
  return results;
}
