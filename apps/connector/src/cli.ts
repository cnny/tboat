#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  AgentKindSchema,
  CURRENT_PROTOCOL_VERSION,
  NodeKindSchema,
  SkillEnforcementModeSchema,
  SkillScopeSchema,
  compareSemver,
  normalizeServerBaseUrl,
  type AgentKind,
  type ServerInfoResponse,
} from '@tboat/protocol';
import { createAdapterRegistry, getStandaloneAgyGeminiDir } from './adapters/index.js';
import {
  ConnectorApiClient,
  ConnectorApiError,
  formatConnectorError,
} from './daemon/api-client.js';
import {
  CONNECTOR_VERSION,
  adoptCanonicalServerUrl,
  getConnectorConfigPath,
  getServerStorageKey,
  getStandaloneCodexHome,
  inspectWorkspaces,
  loadConnectorConfig,
  resolvePrimarySkillsDir,
  resolveSafeServerEndpoint,
  saveConnectorConfig,
  type ConnectorConfig,
} from './daemon/config.js';
import { ConnectorDaemon } from './daemon/daemon.js';
import {
  SkillPublishValidationError,
  publishSkillBundle,
} from './sync/skill-publish.js';
import { cleanupManagedSkillsForSpace, listLocalSyncedSkills } from './sync/skill-sync.js';

interface ParsedArgs {
  command: string;
  flags: Map<string, string[]>;
  booleans: Set<string>;
  positionals: string[];
}

const BOOLEAN_CLI_FLAGS = new Set([
  'help',
  'once',
  'json',
  'dry-run',
  'publish',
  'draft-on-review',
]);

function parseCliArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  const command = args[0] && !args[0].startsWith('-') ? args[0] : 'help';
  const rest = command === 'help' && args[0]?.startsWith('-') ? args : args.slice(1);

  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();
  const positionals: string[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--help' || token === '-h') {
      booleans.add('help');
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        const value = token.slice(eqIdx + 1);
        const list = flags.get(key) ?? [];
        list.push(value);
        flags.set(key, list);
      } else {
        const key = token.slice(2);
        const next = rest[i + 1];
        if (!BOOLEAN_CLI_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          const list = flags.get(key) ?? [];
          list.push(next);
          flags.set(key, list);
          i += 1;
        } else {
          booleans.add(key);
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return { command, flags, booleans, positionals };
}

function getFlag(parsed: ParsedArgs, name: string): string | undefined {
  const vals = parsed.flags.get(name);
  return vals && vals.length > 0 ? vals[vals.length - 1] : undefined;
}

function getFlagAll(parsed: ParsedArgs, name: string): string[] {
  return parsed.flags.get(name) ?? [];
}

function hasBool(parsed: ParsedArgs, name: string): boolean {
  const val = getFlag(parsed, name);
  if (val !== undefined) {
    const lower = val.trim().toLowerCase();
    return lower === 'true' || lower === '1';
  }
  return parsed.booleans.has(name);
}

function printHelp(): void {
  console.log(`TBoat Edge Connector v${CONNECTOR_VERSION}

Usage:
  tboat-connector register --server <url> --code <code> --name <name> [--workspace <path>] [--mode personal|team_headless] [--skills-dir <path>]
  tboat-connector start [--poll-ms <ms>] [--heartbeat-ms <ms>] [--sync-ms <ms>] [--once]
  tboat-connector status [--json]
  tboat-connector sync-skills
  tboat skill publish <dir> [options]

Skill Publish Options:
  --slug <slug>                   Skill slug (default: inferred from SKILL.md or directory name)
  --name <name>                   Display name (default: inferred from SKILL.md)
  --description <text>            Short description (default: inferred from SKILL.md)
  --scope team|private            Skill scope (default: team)
  --department <id>               Optional department ID
  --enforcement optional|mandatory  Enforcement mode (default: optional)
  --agents codex,antigravity      Comma-separated target agents (default: codex,antigravity)
  --decision create|update        Submission mode (default: update if --target-skill-id/--base-version given, else create)
  --target-skill-id <id>          Existing skill ID to update
  --base-version <n>              Expected current version for optimistic concurrency control
  --change-summary <text>         Optional version change summary
  --publish                       Attempt immediate publish (subject to script review & RBAC)
  --draft-on-review               With --publish, fall back to draft when review is required
  --dry-run                       Validate, scan secrets, and print bundle summary without uploading
  --json                          Emit machine-readable JSON output

Environment overrides:
  TBOAT_HOME                      Override connector state root (default: ~/.tboat)
  TBOAT_SKILLS_DIR                Default managed skills root when no skills directory is configured
  TBOAT_REQUIRE_SIGNED_MANIFESTS  Set to true/1 to reject unsigned skill manifests
  TBOAT_CODEX_BIN                 Override codex binary path
  TBOAT_AGY_BIN                   Override agy binary path
`);
}

async function cmdRegister(parsed: ParsedArgs): Promise<void> {
  const serverUrl = getFlag(parsed, 'server');
  const code = getFlag(parsed, 'code');
  const name = getFlag(parsed, 'name') || os.hostname();
  const modeRaw = getFlag(parsed, 'mode') || 'personal';
  const skillsDir = getFlag(parsed, 'skills-dir');

  if (!serverUrl || !code) {
    console.error('Error: --server <url> and --code <code> are required.');
    process.exitCode = 1;
    return;
  }

  const normalizedRequestedUrl = normalizeServerBaseUrl(serverUrl).baseUrl;
  let effectiveServerUrl = normalizedRequestedUrl;
  let serverInfo: ServerInfoResponse | null = null;
  try {
    serverInfo = await ConnectorApiClient.fetchServerInfo(normalizedRequestedUrl);
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const errBody = (err as { body?: Record<string, unknown> })?.body;
    const errorCode = typeof errBody?.error === 'string' ? errBody.error : null;
    if (
      errorCode === 'tenant_not_found' ||
      errorCode === 'tenant_suspended' ||
      errorCode === 'not_tboat_server' ||
      status === 403 ||
      status === 404
    ) {
      throw err;
    }
    // Transient/proxied failure on /server-info: fall back to direct registration.
    console.warn(
      `Warning: Server discovery failed (${formatConnectorError(err)}); attempting direct registration.`,
    );
    serverInfo = null;
  }

  if (serverInfo) {
    if ((serverInfo as Record<string, unknown>).status === 'suspended') {
      console.error('Error: This company workspace is currently suspended.');
      process.exitCode = 1;
      return;
    }
    effectiveServerUrl = adoptCanonicalServerUrl(
      normalizedRequestedUrl,
      serverInfo.canonicalUrl,
    );
    if (compareSemver(CONNECTOR_VERSION, serverInfo.minClientVersion) < 0) {
      console.error(
        `Error: Connector v${CONNECTOR_VERSION} is older than the server's minimum required client version v${serverInfo.minClientVersion}. Please upgrade @tboat/connector.`,
      );
      process.exitCode = 1;
      return;
    }
    if (serverInfo.protocolVersion < CURRENT_PROTOCOL_VERSION) {
      console.warn(
        `Warning: Server protocol v${serverInfo.protocolVersion} is older than connector protocol v${CURRENT_PROTOCOL_VERSION}; running in compatibility mode.`,
      );
    }
  } else {
    console.warn(
      'Warning: Connected to a legacy v1 TBoat server without /api/v1/server-info; some onboarding capabilities are unavailable.',
    );
  }

  const mode = NodeKindSchema.parse(modeRaw);
  const workspaceArgs = getFlagAll(parsed, 'workspace');
  const workspacePaths =
    workspaceArgs.length > 0 ? workspaceArgs : [process.cwd()];

  const adapters = createAdapterRegistry();
  const [installedAgents, workspaces, previous] = await Promise.all([
    adapters.detectAll(),
    inspectWorkspaces(workspacePaths),
    loadConnectorConfig(),
  ]);

  const regResponse = await ConnectorApiClient.register(effectiveServerUrl, {
    code,
    name,
    kind: mode,
    hostname: os.hostname(),
    platform: `${process.platform}-${process.arch}`,
    connectorVersion: CONNECTOR_VERSION,
    installedAgents,
    workspaces,
  });

  const pinnedSigningKeys =
    regResponse.skillSigningPublicKeys && regResponse.skillSigningPublicKeys.length > 0
      ? regResponse.skillSigningPublicKeys
      : serverInfo?.skillSigningKeys && serverInfo.skillSigningKeys.length > 0
        ? serverInfo.skillSigningKeys
        : undefined;

  const config: ConnectorConfig = {
    serverUrl: effectiveServerUrl,
    nodeId: regResponse.node.id,
    teamId: regResponse.teamId,
    nodeToken: regResponse.nodeToken,
    nodeName: regResponse.node.name,
    mode: regResponse.node.kind,
    mcpUrl: resolveSafeServerEndpoint(
      effectiveServerUrl,
      regResponse.mcpUrl?.trim() || serverInfo?.endpoints?.mcp,
      '/mcp',
    ),
    workspaces,
    ...(skillsDir ? { skillsDir: path.resolve(skillsDir) } : {}),
    ...(pinnedSigningKeys ? { skillSigningKeys: pinnedSigningKeys } : {}),
    registeredAt: new Date().toISOString(),
  };

  // Standalone registrations reuse the two agent homes (and their login).
  // Retire the previous node's grants before assigning those homes to a new node.
  if (previous) {
    const primary = resolvePrimarySkillsDir(previous);
    const sameTeam =
      previous.teamId === config.teamId &&
      getServerStorageKey(previous.serverUrl) === getServerStorageKey(config.serverUrl);
    const cleanup = await cleanupManagedSkillsForSpace({
      targetDirs: [
        primary,
        `${primary}-team`,
        path.join(getStandaloneCodexHome(), 'skills'),
        path.join(getStandaloneAgyGeminiDir(), 'config', 'skills'),
      ],
      teamId: previous.teamId,
      serverUrl: previous.serverUrl,
      restrictedOnly: sameTeam,
      workspacePaths: sameTeam ? [] : previous.workspaces.map(({ path }) => path),
    });
    if (cleanup.errors.length) throw new Error(cleanup.errors.join('\n'));
  }
  const savedPath = await saveConnectorConfig(config);
  console.log(`Registered TBoat node "${config.nodeName}" (${config.nodeId})`);
  if (serverInfo?.companyName) {
    console.log(`  Company:    ${serverInfo.companyName}`);
  }
  console.log(`  Team:       ${config.teamId}`);
  console.log(`  Mode:       ${config.mode}`);
  console.log(`  Server:     ${config.serverUrl}`);
  console.log(`  MCP URL:    ${config.mcpUrl}`);
  console.log(`  Config:     ${savedPath}`);
  console.log(
    `  Workspaces: ${workspaces.map((w) => w.path).join(', ')}`,
  );
  console.log(
    `  Local CLIs: ${installedAgents
      .map((a) => `${a.kind}=${a.available ? a.version ?? 'ok' : 'not found'}`)
      .join(', ')}`,
  );
}

async function cmdStart(parsed: ParsedArgs): Promise<void> {
  const config = await loadConnectorConfig();
  if (!config) {
    console.error(
      `Connector is not registered yet (expected ${getConnectorConfigPath()}). Run "tboat-connector register ..." first.`,
    );
    process.exitCode = 1;
    return;
  }

  const pollMs = Number(getFlag(parsed, 'poll-ms') ?? '1500');
  const heartbeatMs = Number(getFlag(parsed, 'heartbeat-ms') ?? '10000');
  const syncMs = Number(getFlag(parsed, 'sync-ms') ?? '30000');
  const once = hasBool(parsed, 'once');

  let persistedConfig = config;
  const daemon = new ConnectorDaemon({
    config,
    pollIntervalMs: Number.isFinite(pollMs) && pollMs >= 200 ? pollMs : 1500,
    heartbeatIntervalMs:
      Number.isFinite(heartbeatMs) && heartbeatMs >= 1000 ? heartbeatMs : 10_000,
    skillSyncIntervalMs:
      Number.isFinite(syncMs) && syncMs >= 2000 ? syncMs : 30_000,
    stopOnAuthRejected: true,
    onAuthRejected: (status, reason) => {
      console.error(
        `[tboat-connector] Node authentication rejected (HTTP ${status}): ${reason}. Re-register this node to reconnect.`,
      );
      process.exitCode = 1;
    },
    onSigningKeysUpdated: async (keys) => {
      persistedConfig = { ...persistedConfig, skillSigningKeys: keys };
      await saveConnectorConfig(persistedConfig).catch(() => undefined);
    },
  });

  if (once) {
    const res = await daemon.runOnce();
    console.log(`Connector single cycle complete (processed=${res.processedCount}).`);
    return;
  }

  let shuttingDown = false;
  const shutdown = async (signalName: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signalName}, shutting down connector...`);
    await daemon.stop();
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await daemon.start();
  await daemon.waitUntilStopped();
}

async function cmdStatus(parsed: ParsedArgs): Promise<void> {
  const asJson = hasBool(parsed, 'json');
  const adapters = createAdapterRegistry();
  const [config, installedAgents] = await Promise.all([
    loadConnectorConfig(),
    adapters.detectAll(),
  ]);
  const primarySkillsDir = resolvePrimarySkillsDir(config);
  const syncedSkills = await listLocalSyncedSkills(primarySkillsDir);

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          connectorVersion: CONNECTOR_VERSION,
          configPath: getConnectorConfigPath(),
          registered: Boolean(config),
          node: config
            ? {
                nodeId: config.nodeId,
                nodeName: config.nodeName,
                teamId: config.teamId,
                serverUrl: config.serverUrl,
                mode: config.mode,
                mcpUrl: config.mcpUrl,
                workspaces: config.workspaces,
              }
            : null,
          installedAgents,
          primarySkillsDir,
          syncedSkills,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`TBoat Edge Connector v${CONNECTOR_VERSION}`);
  console.log(`Config file: ${getConnectorConfigPath()}`);
  if (config) {
    console.log(`Registered:  yes`);
    console.log(`  Node:      ${config.nodeName} (${config.nodeId})`);
    console.log(`  Team:      ${config.teamId}`);
    console.log(`  Mode:      ${config.mode}`);
    console.log(`  Server:    ${config.serverUrl}`);
    console.log(`  MCP URL:   ${config.mcpUrl}`);
    console.log(
      `  Workspaces: ${config.workspaces.map((w) => w.path).join(', ') || '(none)'}`,
    );
  } else {
    console.log(`Registered:  no`);
  }

  console.log(`\nLocal Agent CLIs:`);
  for (const agent of installedAgents) {
    console.log(
      `  - ${agent.kind}: ${agent.available ? `available (${agent.version ?? 'unknown'}) at ${agent.binaryPath}` : 'not found'}`,
    );
  }

  console.log(`\nSynced Skills (${primarySkillsDir}): ${syncedSkills.length}`);
  for (const skill of syncedSkills) {
    const fileLabel = skill.fileCount && skill.fileCount > 1 ? `, ${skill.fileCount} files` : '';
    const extraTags = [
      skill.containsScripts ? 'scripts' : null,
      skill.docsOnly ? 'docs-only' : null,
    ]
      .filter(Boolean)
      .join(', ');
    const hashPreview = (skill.bundleHash ?? skill.contentHash).slice(0, 12);
    console.log(
      `  - ${skill.slug} v${skill.version} [${skill.enforcementMode}/${skill.status}${fileLabel}${extraTags ? `, ${extraTags}` : ''}] (${hashPreview})`,
    );
  }
}

async function cmdSyncSkills(): Promise<void> {
  const config = await loadConnectorConfig();
  if (!config) {
    console.error(
      `Connector is not registered yet (expected ${getConnectorConfigPath()}). Run "tboat-connector register ..." first.`,
    );
    process.exitCode = 1;
    return;
  }

  const daemon = new ConnectorDaemon({
    config,
    onSigningKeysUpdated: async (keys) => {
      await saveConnectorConfig({ ...config, skillSigningKeys: keys }).catch(() => undefined);
    },
  });
  const summary = await daemon.syncSkillsNow();

  console.log(`Skill sync complete (manifest=${summary.manifestHash.slice(0, 12)})`);
  console.log(`  Primary dir:       ${daemon.primarySkillsDir}`);
  console.log(`  Active skills:     ${summary.activeSkillCount} (mandatory=${summary.mandatorySkillCount})`);
  console.log(`  Synced/updated:    ${summary.synced.length}`);
  console.log(`  Unchanged:         ${summary.unchanged.length}`);
  console.log(`  Disabled:          ${summary.disabled.length}`);
  console.log(`  Deferred AGY:      ${summary.deferredAgy.length}`);
  console.log(`  Skipped unmanaged: ${summary.skippedUnmanaged.length}`);
  console.log(`  AGENTS.md updated: ${summary.updatedAgentsMd.length}`);
  if (summary.signatureVerified !== undefined) {
    console.log(`  Signature:         ${summary.signatureVerified ? 'verified (ed25519)' : 'unsigned'}`);
  }
  if (summary.docsOnly) {
    console.log(`  Sync policy:       docs-only`);
  }
  if (summary.errors.length > 0) {
    console.error(`  Errors:\n    - ${summary.errors.join('\n    - ')}`);
    process.exitCode = 1;
  }
}

function parseAgentsFlag(parsed: ParsedArgs): AgentKind[] | undefined {
  const rawValues = [...getFlagAll(parsed, 'agents'), ...getFlagAll(parsed, 'agent')];
  if (rawValues.length === 0) return undefined;
  const agents: AgentKind[] = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim().toLowerCase();
      if (!trimmed) continue;
      const agent = AgentKindSchema.parse(trimmed);
      if (!seen.has(agent)) {
        seen.add(agent);
        agents.push(agent);
      }
    }
  }
  return agents.length > 0 ? agents : undefined;
}

async function cmdSkill(parsed: ParsedArgs): Promise<void> {
  const subcommand = parsed.positionals[0];
  if (subcommand !== 'publish') {
    console.error(
      subcommand
        ? `Unknown "skill" subcommand: ${subcommand}. Supported: publish`
        : 'Missing "skill" subcommand. Usage: tboat skill publish <dir> [options]',
    );
    process.exitCode = 1;
    return;
  }

  const targetDir = parsed.positionals[1] || getFlag(parsed, 'dir');
  if (!targetDir) {
    console.error('Error: skill directory path is required. Usage: tboat skill publish <dir> [options]');
    process.exitCode = 1;
    return;
  }

  const asJson = hasBool(parsed, 'json');
  const dryRun = hasBool(parsed, 'dry-run');
  const publish = hasBool(parsed, 'publish');
  const draftOnReview = hasBool(parsed, 'draft-on-review');
  const scopeRaw = getFlag(parsed, 'scope');
  const enforcementRaw = getFlag(parsed, 'enforcement');
  const departmentId = getFlag(parsed, 'department') ?? getFlag(parsed, 'department-id');
  const baseVersionRaw = getFlag(parsed, 'base-version');
  let baseVersion: number | undefined;
  if (baseVersionRaw !== undefined) {
    const trimmed = baseVersionRaw.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      const msg = `Invalid --base-version "${baseVersionRaw}". Expected a positive integer.`;
      if (asJson) {
        console.log(JSON.stringify({ ok: false, error: 'invalid_argument', message: msg }, null, 2));
      } else {
        console.error(`Error: ${msg}`);
      }
      process.exitCode = 1;
      return;
    }
    baseVersion = Number.parseInt(trimmed, 10);
  }
  const decisionRaw = getFlag(parsed, 'decision');
  let decision: 'create' | 'update' | undefined;
  if (decisionRaw !== undefined) {
    const normalizedDecision = decisionRaw.trim().toLowerCase();
    if (normalizedDecision !== 'create' && normalizedDecision !== 'update') {
      const msg = `Invalid --decision "${decisionRaw}". Expected "create" or "update".`;
      if (asJson) {
        console.log(JSON.stringify({ ok: false, error: 'invalid_argument', message: msg }, null, 2));
      } else {
        console.error(`Error: ${msg}`);
      }
      process.exitCode = 1;
      return;
    }
    decision = normalizedDecision;
  }

  let apiClient: ConnectorApiClient | null = null;
  if (!dryRun) {
    const config = await loadConnectorConfig();
    if (!config) {
      console.error(
        `Connector is not registered yet (expected ${getConnectorConfigPath()}). Run "tboat-connector register ..." first (or use --dry-run).`,
      );
      process.exitCode = 1;
      return;
    }
    apiClient = new ConnectorApiClient(config.serverUrl, config.nodeToken);
  }

  try {
    const result = await publishSkillBundle(apiClient, {
      dir: targetDir,
      slug: getFlag(parsed, 'slug'),
      name: getFlag(parsed, 'name'),
      description: getFlag(parsed, 'description'),
      scope: scopeRaw ? SkillScopeSchema.parse(scopeRaw) : undefined,
      departmentId: departmentId ?? null,
      enforcementMode: enforcementRaw ? SkillEnforcementModeSchema.parse(enforcementRaw) : undefined,
      targetAgents: parseAgentsFlag(parsed),
      changeSummary: getFlag(parsed, 'change-summary'),
      decision,
      targetSkillId: getFlag(parsed, 'target-skill-id'),
      baseVersion,
      publish,
      draftOnReview,
      dryRun,
    });

    if (result.response?.conflict) {
      process.exitCode = 1;
    }

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    const header = result.dryRun
      ? `Skill Bundle dry-run valid: ${result.slug}`
      : result.response?.conflict
        ? `Skill Bundle version conflict: ${result.slug}`
        : result.published
          ? `Skill Bundle published: ${result.slug}`
          : result.downgradedToDraft
            ? `Skill Bundle submitted as draft (review required): ${result.slug}`
            : `Skill Bundle draft submitted: ${result.slug}`;
    console.log(header);
    console.log(`  Name:        ${result.name}`);
    console.log(`  Scope:       ${result.scope}${result.departmentId ? ` (department=${result.departmentId})` : ''}`);
    console.log(`  Enforcement: ${result.enforcementMode} | Agents: ${result.targetAgents.join(', ')}`);
    console.log(`  Bundle hash: ${result.bundleHash}`);
    console.log(`  Files:       ${result.fileCount} (${result.totalSize} bytes${result.containsScripts ? `, ${result.scriptCount} script(s)` : ''})`);
    if (result.subSkills.length > 0) {
      console.log(`  Sub-skills:  ${result.subSkills.map((s) => `${s.slug} (${s.path})`).join(', ')}`);
    }
    if (result.requires.length > 0) {
      console.log(`  Requires:    ${result.requires.map((r) => r.raw).join(', ')}`);
    }
    if (!result.dryRun) {
      console.log(`  Blobs:       uploaded=${result.uploadedBlobs.length}, reused=${result.reusedBlobs.length}`);
    }
    console.log('  Tree:');
    for (const file of result.files) {
      const modeStr = file.isExecutable ? '0755 +x' : '0644';
      const scriptTag = file.isScript ? ' [script]' : '';
      console.log(`    - ${file.path} (${file.size}B, ${modeStr}${scriptTag}) ${file.sha256.slice(0, 12)}`);
    }
    if (result.ignoredPaths.length > 0) {
      console.log(`  Ignored (${result.ignoredPaths.length}): ${result.ignoredPaths.slice(0, 10).join(', ')}${result.ignoredPaths.length > 10 ? ', ...' : ''}`);
    }
    if (result.highRiskWarnings.length > 0) {
      console.warn('  High-risk warnings (will require reviewer approval):');
      for (const warn of result.highRiskWarnings) {
        console.warn(`    - ${warn.filePath}: ${warn.reasons.join(', ')}`);
      }
    }
    if (result.downgradedToDraft && result.reviewReasons?.length) {
      console.warn(`  Review reasons: ${result.reviewReasons.join(', ')}`);
    }
    if (result.response?.conflict) {
      process.exitCode = 1;
    }
  } catch (err) {
    if (asJson) {
      if (err instanceof SkillPublishValidationError) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              error: 'validation_failed',
              message: err.message,
              issues: err.issues,
              secretFindings: err.secretFindings,
              invalidRequires: err.invalidRequires,
            },
            null,
            2,
          ),
        );
      } else if (err instanceof ConnectorApiError) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              status: err.status,
              message: err.message,
              body: err.body,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(
          JSON.stringify(
            { ok: false, message: err instanceof Error ? err.message : String(err) },
            null,
            2,
          ),
        );
      }
      process.exitCode = 1;
      return;
    }

    if (err instanceof SkillPublishValidationError) {
      console.error(`Skill Bundle validation failed:`);
      for (const issue of err.issues) {
        console.error(`  - [${issue.code}]${issue.path ? ` ${issue.path}:` : ''} ${issue.message}`);
      }
      for (const bad of err.invalidRequires) {
        console.error(`  - [invalid_requires] ${bad}`);
      }
      for (const finding of err.secretFindings) {
        console.error(
          `  - [secret:${finding.ruleId}] ${finding.filePath ?? 'SKILL.md'}${finding.line ? `:${finding.line}` : ''}: ${finding.label}`,
        );
      }
      process.exitCode = 1;
      return;
    }

    if (
      err instanceof ConnectorApiError &&
      err.status === 403 &&
      typeof err.body === 'object' &&
      err.body !== null &&
      (err.body as Record<string, unknown>).error === 'direct_publish_requires_review'
    ) {
      const reasons = (err.body as Record<string, unknown>).reviewReasons;
      console.error(
        `Direct publish blocked by governance review (${Array.isArray(reasons) ? reasons.join(', ') : 'review required'}).`,
      );
      console.error(
        'Re-run without --publish (or pass --draft-on-review) to submit a review draft.',
      );
      process.exitCode = 1;
      return;
    }

    throw err;
  }
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv);
  if (parsed.command === 'help' || hasBool(parsed, 'help')) {
    printHelp();
    return;
  }

  switch (parsed.command) {
    case 'register':
      await cmdRegister(parsed);
      break;
    case 'start':
      await cmdStart(parsed);
      break;
    case 'status':
      await cmdStatus(parsed);
      break;
    case 'sync-skills':
      await cmdSyncSkills();
      break;
    case 'skill':
      await cmdSkill(parsed);
      break;
    default:
      console.error(`Unknown command: ${parsed.command}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
