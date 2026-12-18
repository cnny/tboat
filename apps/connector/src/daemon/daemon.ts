import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ConnectorUsageReportSchema,
  evaluateFeatureAccess,
  hasServerCapability,
  type ConnectorUsageReport,
  type EnterpriseConnectionState,
  type FeatureAccessResult,
  type FeatureRequirement,
  type ServerInfoResponse,
  type TboatFeatureId,
} from '@tboat/protocol';
import type {
  AgentKind,
  AgentTurnDispatchJob,
  CanonicalRunEvent,
  DispatchJob,
  InstalledAgentInfo,
  MandatorySkillRef,
  NodeWorkspace,
  SkillDependencySpec,
  SkillEnforcementMode,
  SkillManifestEntry,
  SkillSigningPublicKey,
  SkillSubSkillInfo,
  TokenUsage,
} from '@tboat/protocol';
import { createAdapterRegistry, getStandaloneAgyGeminiDir, type AdapterRegistry } from '../adapters/index.js';
import {
  cleanupManagedSkillsForSpace,
  computeSha256Hex,
  isTeamWideSkill,
  listLocalSyncedSkills,
  normalizeContentHash,
  syncSkillsFromServer,
  teamStageSkills,
  updateWorkspaceAgentsMd,
  type AgentSkillDirectoryTarget,
  type SkillSyncApiClient,
  type SkillSyncSummary,
  type TboatManagedFileRecord,
} from '../sync/skill-sync.js';
import {
  ConnectorApiClient,
  formatConnectorError,
  isAuthRejectionError,
  isTransientServerError,
  type ServerDiscoveryResult,
} from './api-client.js';
import { PendingUsage } from './pending-usage.js';
import {
  CONNECTOR_VERSION,
  getServerStorageKey,
  getSkillBlobCacheDir,
  getStandaloneCodexHome,
  getTboatHome,
  getUsageGitRemote,
  inspectWorkspaces,
  normalizeConnectorConfig,
  resolvePrimarySkillsDir,
  type ConnectorConfig,
  type ProgrammaticConnectorConfig,
} from './config.js';

export interface DaemonLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

const DEFAULT_LOGGER: DaemonLogger = {
  info: (msg) => console.log(`[tboat-connector] ${new Date().toISOString()} ${msg}`),
  warn: (msg) => console.warn(`[tboat-connector] ${new Date().toISOString()} WARN ${msg}`),
  error: (msg) => console.error(`[tboat-connector] ${new Date().toISOString()} ERROR ${msg}`),
};

export interface McpEnvVars {
  TBOAT_MCP_URL: string;
  TBOAT_MCP_TOKEN: string;
}

export interface SyncedSkillSummaryItem {
  skillId: string;
  slug: string;
  name: string;
  description: string;
  scope: SkillManifestEntry['scope'];
  departmentId: string | null;
  version: number;
  contentHash: string;
  bundleHash?: string | null;
  fileCount?: number;
  totalSize?: number;
  containsScripts?: boolean;
  scriptCount?: number;
  effectiveDocsOnly?: boolean;
  subSkills?: SkillSubSkillInfo[];
  requires?: SkillDependencySpec[];
  managedFiles?: TboatManagedFileRecord[];
  enforcementMode: SkillEnforcementMode;
  targetAgents: AgentKind[];
  dependencyTargetAgents?: AgentKind[];
  status: 'active' | 'disabled';
  skillPath: string;
  skillDir?: string;
  syncedAt: string;
}

export interface SyncedSkillsSummary {
  primarySkillsDir: string;
  totalCount: number;
  activeCount: number;
  mandatoryCount: number;
  disabledCount: number;
  lastSyncAt: string | null;
  docsOnly?: boolean;
  skills: SyncedSkillSummaryItem[];
}

export interface ConnectorStatusSnapshot {
  running: boolean;
  connected: boolean;
  connectionState: EnterpriseConnectionState;
  serverCapabilities: string[];
  nodeId: string;
  nodeName: string;
  serverUrl: string;
  detectedAgents: InstalledAgentInfo[];
  workspaces: NodeWorkspace[];
  syncedSkillCount: number;
  lastHeartbeatAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  activeJobCount: number;
  hasDeferredAgySkills?: boolean;
}

export interface SyncSkillsNowOptions {
  afterCurrent?: boolean;
  forceFlushAgy?: boolean;
  urgentAgyFlush?: boolean;
}

export type ConnectorStatusListener = (snapshot: ConnectorStatusSnapshot) => void;

export interface ConnectorRuntimeOptions {
  adapters?: AdapterRegistry;
  /** Isolated CODEX_HOME directory owned by TBoat for headless connector runs */
  codexHomeDir?: string;
  /** Desktop-managed accounts available to an embedded connector. */
  codexAccountsDir?: string;
  agyGeminiDir?: string;
  agyAppDataDirName?: string;
  agyUseFileTokenStorage?: boolean;
  /** Shared jobs never use the employee's private agent homes. */
  sharedCodexHomeDir?: string;
  sharedAgyGeminiDir?: string;
  /** TBoat-owned replacement targets for the personal agent mirrors. */
  isolatedSkillDirs?: AgentSkillDirectoryTarget[];
}

export interface ConnectorDaemonOptions extends ConnectorRuntimeOptions {
  config: ProgrammaticConnectorConfig | ConnectorConfig;
  apiClient?: ConnectorApiClient;
  onMemoryIndexVersionChanged?: (hash: string) => void;
  getAppliedMemoryIndexHash?: () => string | null;
  /**
   * Optional cache-protection gate for Antigravity skill writes.
   * When it returns `false`, routine additions/updates to AGY skill dirs are deferred
   * until an idle window (or `syncSkillsNow({ forceFlushAgy: true })`), while urgent
   * revocations/disables/rollbacks still flush immediately.
   */
  canFlushAgySkills?: () => boolean;
  /** Notified whenever a sync leaves routine AGY skill updates deferred. */
  onAgySkillsDeferred?: () => void;
  /** Notified when heartbeat, skill sync, or job lease receives HTTP 401/403 (e.g. node or user revoked). */
  onAuthRejected?: (status: number, reason: string) => void;
  /** Pinned Ed25519 signing keys for verifying Skill manifests & bundles. */
  signingKeys?: SkillSigningPublicKey[];
  /** Reject unsigned manifests when true (overrides config.requireSignedManifests). */
  requireSignedManifests?: boolean;
  /** Called when signing keys are refreshed from the server during key rotation. */
  onSigningKeysUpdated?: (keys: SkillSigningPublicKey[]) => void | Promise<void>;
  /** Force docs-only sync across all targets (local tightening only). */
  docsOnly?: boolean;
  /** Target labels or agent kinds (e.g. 'codex', 'antigravity', 'primary', '*') constrained to docs-only. */
  docsOnlyTargets?: string[];
  /** Override local content-addressed blob cache dir (null disables disk blob cache). */
  blobCacheDir?: string | null;
  pollIntervalMs?: number;
  maxIdlePollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  maxHeartbeatBackoffMs?: number;
  skillSyncIntervalMs?: number;
  maxSkillSyncBackoffMs?: number;
  /** Stop the daemon automatically on explicit 401/403 revocation (default false; used by standalone CLI). */
  stopOnAuthRejected?: boolean;
  /** Optional discovered ServerInfo snapshot for capability checks. */
  initialServerInfo?: ServerInfoResponse | null;
  leaseDurationSeconds?: number;
  maxConcurrentJobs?: number;
  logger?: DaemonLogger;
}

const DEFAULT_POLL_INTERVAL_MS = 1500;
const DEFAULT_MAX_IDLE_POLL_INTERVAL_MS = 10_000;
const DEFAULT_BUSY_POLL_INTERVAL_MS = 300;
const DEFAULT_SKILL_SYNC_INTERVAL_MS = 300_000;

const IMMEDIATE_FLUSH_EVENT_TYPES = new Set<CanonicalRunEvent['type']>([
  'turn_started',
  'tool_call',
  'tool_result',
  'approval_request',
  'approval_resolved',
  'diff_summary',
  'turn_completed',
  'turn_failed',
]);

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const s = await stat(dirPath);
    return s.isDirectory();
  } catch {
    return false;
  }
}

function createAgentRuntime(options: ConnectorRuntimeOptions, config: ConnectorConfig) {
  const personal = config.mode === 'personal';
  const codexHomeDir = path.resolve(options.codexHomeDir?.trim() || getStandaloneCodexHome());
  const agyGeminiDir = path.resolve(options.agyGeminiDir?.trim() || getStandaloneAgyGeminiDir());
  const serverKey = getServerStorageKey(config.serverUrl) ?? config.serverUrl;
  const identity = computeSha256Hex(JSON.stringify([serverKey, config.teamId, config.nodeId])).slice(0, 24);
  const sharedRoot = path.join(getTboatHome(), 'agent-runtime', 'shared', identity);
  // Headless installations only have one audience. Keep their existing agent
  // homes and credentials. Personal installations need a second, shared home.
  const sharedCodexHomeDir = path.resolve(options.sharedCodexHomeDir?.trim() ||
    (personal ? path.join(sharedRoot, 'codex-home') : codexHomeDir));
  const sharedAgyGeminiDir = path.resolve(options.sharedAgyGeminiDir?.trim() ||
    (personal ? path.join(sharedRoot, 'agy-gemini') : agyGeminiDir));
  if ([codexHomeDir, sharedCodexHomeDir].includes(path.join(os.homedir(), '.codex'))) {
    throw new Error('TBoat requires a separate Codex home.');
  }
  if (personal && (sharedCodexHomeDir === codexHomeDir || sharedAgyGeminiDir === agyGeminiDir)) {
    throw new Error('Shared jobs require separate agent homes.');
  }
  const registry = (codexDir: string, agyDir: string) => options.adapters ?? createAdapterRegistry({
    codex: { codexHomeDir: codexDir, codexAccountsDir: options.codexAccountsDir },
    antigravity: { agyGeminiDir: agyDir, agyAppDataDirName: options.agyAppDataDirName, useFileTokenStorage: options.agyUseFileTokenStorage },
  });
  const personalDirs: AgentSkillDirectoryTarget[] = options.isolatedSkillDirs ?? [
    { label: 'tboat-codex', dir: path.join(codexHomeDir, 'skills'), filterAgent: 'codex' },
    { label: 'tboat-agy', dir: path.join(agyGeminiDir, 'config', 'skills'), filterAgent: 'antigravity' },
  ];
  const sharedDirs: AgentSkillDirectoryTarget[] = [
    { label: 'shared-codex', dir: path.join(sharedCodexHomeDir, 'skills'), filterAgent: 'codex', audience: 'shared' },
    { label: 'shared-agy', dir: path.join(sharedAgyGeminiDir, 'config', 'skills'), filterAgent: 'antigravity', audience: 'shared' },
  ];
  const isolatedSkillDirs = [
    ...(personal ? personalDirs.map((entry) => ({ ...entry, dir: path.resolve(entry.dir) })) : []),
    ...sharedDirs,
  ];
  const sharedAdapters = registry(sharedCodexHomeDir, sharedAgyGeminiDir);
  return {
    adapters: personal ? registry(codexHomeDir, agyGeminiDir) : sharedAdapters,
    sharedAdapters,
    isolatedSkillDirs,
  };
}

export class ConnectorDaemon {
  private readonly pendingUsage: PendingUsage<ConnectorUsageReport>;
  private readonly config: ConnectorConfig;
  private readonly apiClient: ConnectorApiClient;
  private runtime: ReturnType<typeof createAgentRuntime>;
  private workspaces: NodeWorkspace[];
  private readonly pollIntervalMs: number;
  private readonly maxIdlePollIntervalMs: number;
  private currentIdlePollDelayMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly maxHeartbeatBackoffMs: number;
  private currentHeartbeatDelayMs: number;
  private consecutiveHeartbeatFailures = 0;
  private readonly skillSyncIntervalMs: number;
  private readonly maxSkillSyncBackoffMs: number;
  private currentSkillSyncDelayMs: number;
  private consecutiveSkillSyncFailures = 0;
  private consecutivePollFailures = 0;
  private readonly stopOnAuthRejected: boolean;
  private readonly leaseDurationSeconds: number;
  private readonly maxConcurrentJobs: number;
  private readonly logger: DaemonLogger;

  private running = false;
  private connected = false;
  private connectionState: EnterpriseConnectionState = 'offline';
  private serverInfo: ServerInfoResponse | null = null;
  private stopController: AbortController | null = null;
  private stoppedPromise: Promise<void> | null = null;
  private resolveStopped: (() => void) | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private skillSyncTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;

  private installedAgents: InstalledAgentInfo[] = [];
  private syncedSkillCount = 0;
  private lastHeartbeatAt: string | null = null;
  private lastSyncAt: string | null = null;
  private heartbeatError: string | null = null;
  private skillSyncError: string | null = null;
  private hasCompletedInitialSync = false;
  private lastSyncedManifestHash: string | null = null;
  private lastHeartbeatSkillsHash: string | null = null;
  private lastHeartbeatMemoryHash: string | null = null;
  private readonly onMemoryIndexVersionChanged: ConnectorDaemonOptions['onMemoryIndexVersionChanged'];
  private readonly getAppliedMemoryIndexHash: ConnectorDaemonOptions['getAppliedMemoryIndexHash'];
  private readonly canFlushAgySkills: ConnectorDaemonOptions['canFlushAgySkills'];
  private readonly onAgySkillsDeferred: ConnectorDaemonOptions['onAgySkillsDeferred'];
  private readonly onAuthRejected: ConnectorDaemonOptions['onAuthRejected'];
  private signingKeys: SkillSigningPublicKey[];
  private readonly requireSignedManifests: boolean;
  private readonly onSigningKeysUpdated: ConnectorDaemonOptions['onSigningKeysUpdated'];
  private readonly docsOnly: boolean;
  private readonly docsOnlyTargets: Set<string>;
  private readonly blobCacheDir: string | null;
  private lastManifestDocsOnly = false;
  private _hasDeferredAgySkills = false;
  private lastTeamSkills: SkillManifestEntry[] = [];
  private syncInFlight: Promise<SkillSyncSummary> | null = null;
  private retiringDirs: Promise<void> = Promise.resolve();
  private readonly skillListeners = new Set<() => void>();

  private readonly activeJobs = new Map<string, Promise<void>>();
  private readonly activeSessionIds = new Set<string>();
  private readonly statusListeners = new Set<ConnectorStatusListener>();

  constructor(options: ConnectorDaemonOptions) {
    this.config = normalizeConnectorConfig(options.config);
    this.apiClient =
      options.apiClient ??
      new ConnectorApiClient(this.config.serverUrl, this.config.nodeToken);
    this.pendingUsage = new PendingUsage(
      getTboatHome(),
      ['connector', getServerStorageKey(this.config.serverUrl) ?? this.config.serverUrl, this.config.teamId, this.config.nodeId],
      ConnectorUsageReportSchema,
      async (report) => {
        await this.apiClient.postUsage(report);
        return true;
      },
    );
    this.runtime = createAgentRuntime(options, this.config);
    this.onMemoryIndexVersionChanged = options.onMemoryIndexVersionChanged;
    this.getAppliedMemoryIndexHash = options.getAppliedMemoryIndexHash;
    this.canFlushAgySkills = options.canFlushAgySkills;
    this.onAgySkillsDeferred = options.onAgySkillsDeferred;
    this.onAuthRejected = options.onAuthRejected;
    const mergedKeys = new Map<string, SkillSigningPublicKey>();
    for (const k of this.config.skillSigningKeys ?? []) mergedKeys.set(k.keyId, k);
    for (const k of options.signingKeys ?? []) mergedKeys.set(k.keyId, k);
    this.signingKeys = Array.from(mergedKeys.values());
    this.requireSignedManifests = Boolean(
      options.requireSignedManifests ?? this.config.requireSignedManifests,
    );
    this.onSigningKeysUpdated = options.onSigningKeysUpdated;
    this.docsOnly = Boolean(options.docsOnly);
    this.docsOnlyTargets = new Set(
      (options.docsOnlyTargets ?? this.config.docsOnlyTargets ?? [])
        .map((t) => t.trim())
        .filter(Boolean),
    );
    this.blobCacheDir =
      options.blobCacheDir !== undefined ? options.blobCacheDir : getSkillBlobCacheDir();
    this.workspaces = this.config.workspaces.map((w) => ({ ...w }));
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const defaultMaxIdleMs =
      options.pollIntervalMs !== undefined && options.pollIntervalMs < 1000
        ? this.pollIntervalMs
        : Math.max(this.pollIntervalMs, DEFAULT_MAX_IDLE_POLL_INTERVAL_MS);
    this.maxIdlePollIntervalMs = Math.max(
      this.pollIntervalMs,
      options.maxIdlePollIntervalMs ?? defaultMaxIdleMs,
    );
    this.currentIdlePollDelayMs = this.pollIntervalMs;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;
    const defaultMaxHeartbeatBackoffMs = Math.max(
      this.heartbeatIntervalMs,
      Math.min(60_000, this.heartbeatIntervalMs * 6),
    );
    this.maxHeartbeatBackoffMs = Math.max(
      this.heartbeatIntervalMs,
      options.maxHeartbeatBackoffMs ?? defaultMaxHeartbeatBackoffMs,
    );
    this.currentHeartbeatDelayMs = this.heartbeatIntervalMs;
    this.skillSyncIntervalMs = options.skillSyncIntervalMs ?? DEFAULT_SKILL_SYNC_INTERVAL_MS;
    const defaultMaxSkillSyncBackoffMs = Math.max(
      this.skillSyncIntervalMs,
      Math.min(600_000, this.skillSyncIntervalMs * 4),
    );
    this.maxSkillSyncBackoffMs = Math.max(
      this.skillSyncIntervalMs,
      options.maxSkillSyncBackoffMs ?? defaultMaxSkillSyncBackoffMs,
    );
    this.currentSkillSyncDelayMs = this.skillSyncIntervalMs;
    this.stopOnAuthRejected = Boolean(options.stopOnAuthRejected);
    this.serverInfo = options.initialServerInfo ?? null;
    this.leaseDurationSeconds = options.leaseDurationSeconds ?? 60;
    this.maxConcurrentJobs = options.maxConcurrentJobs ?? 2;
    this.logger = options.logger ?? DEFAULT_LOGGER;
  }

  public getServerInfo(): ServerInfoResponse | null {
    return this.serverInfo;
  }

  public setServerInfo(info: ServerInfoResponse | null): void {
    this.serverInfo = info;
    this.emitStatusChange();
  }

  public async refreshServerInfo(
    options?: { timeoutMs?: number },
  ): Promise<ServerDiscoveryResult> {
    const result = await this.apiClient.discoverServer({
      timeoutMs: options?.timeoutMs,
      signal: this.stopController?.signal,
    });
    if (result.connectionState === 'online') {
      this.serverInfo = result.serverInfo;
      this.emitStatusChange();
    } else if (result.authRejected) {
      this.connected = false;
      this.connectionState = 'auth_revoked';
      this.emitStatusChange();
    }
    return result;
  }

  public hasCapability(capability: string): boolean {
    return hasServerCapability(this.serverInfo, capability);
  }

  public evaluateFeature(
    featureOrId: TboatFeatureId | FeatureRequirement,
  ): FeatureAccessResult {
    return evaluateFeatureAccess(featureOrId, {
      serverInfo: this.serverInfo,
      connectionState: this.connectionState,
    });
  }

  public get primarySkillsDir(): string {
    return resolvePrimarySkillsDir(this.config);
  }

  public get hasDeferredAgySkills(): boolean {
    return this._hasDeferredAgySkills;
  }

  public getSigningKeys(): SkillSigningPublicKey[] {
    return this.signingKeys.map((k) => ({ ...k }));
  }

  public setSigningKeys(keys: SkillSigningPublicKey[]): void {
    const merged = new Map<string, SkillSigningPublicKey>();
    for (const k of keys) merged.set(k.keyId, { ...k });
    this.signingKeys = Array.from(merged.values());
  }

  private resolveTargetDocsOnly(target: AgentSkillDirectoryTarget): boolean {
    return Boolean(
      this.docsOnly ||
        target.docsOnly ||
        this.docsOnlyTargets.has('*') ||
        this.docsOnlyTargets.has(target.label) ||
        (target.filterAgent && this.docsOnlyTargets.has(target.filterAgent)),
    );
  }

  private get teamSkillsDir(): string {
    return `${this.primarySkillsDir}-team`;
  }

  private get lastMandatorySkills(): SkillManifestEntry[] {
    return this.lastTeamSkills.filter((s) => s.enforcementMode === 'mandatory');
  }

  public async updateAgentRuntime(options: ConnectorRuntimeOptions): Promise<void> {
    // Replace both providers before any asynchronous work. Already running turns
    // and downloads retain their own adapters and destination directories.
    const previous = this.runtime;
    const pending = this.syncInFlight;
    const next = createAgentRuntime(options, this.config);
    this.runtime = next;
    this.syncInFlight = null;
    this.lastSyncedManifestHash = null;
    this.syncedSkillCount = 0;
    this.lastSyncAt = null;
    this.hasCompletedInitialSync = false;
    this._hasDeferredAgySkills = false;
    // Let any previous download finish before retiring the directories it used.
    // A rapid second switch may already have re-selected one of those homes.
    this.retiringDirs = Promise.allSettled([this.retiringDirs, pending]).then(async () => {
      const current = new Set(this.runtime.isolatedSkillDirs.map(({ dir }) => dir));
      const retired = previous.isolatedSkillDirs.map(({ dir }) => dir).filter((dir) => !current.has(dir));
      if (retired.length) await this.revokeRestrictedSkills(retired);
    });
    await this.retiringDirs;
    if (this.running && next === this.runtime) {
      await this.syncSkillsNow().catch((err) => {
        this.logger.warn(`Account skill sync failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  private async revokeRestrictedSkills(
    targetDirs = [this.primarySkillsDir, ...this.runtime.isolatedSkillDirs.map(({ dir }) => dir)],
  ): Promise<void> {
    this.lastSyncedManifestHash = null;
    const result = await cleanupManagedSkillsForSpace({
      targetDirs,
      teamId: this.config.teamId,
      serverUrl: this.config.serverUrl,
      restrictedOnly: true,
    });
    for (const error of result.errors) this.logger.warn(`Skill revocation warning: ${error}`);
    if (result.disabled.length) this.emitSkillsChanged();
  }

  public onSkillsChanged(listener: () => void): () => void {
    this.skillListeners.add(listener);
    return () => { this.skillListeners.delete(listener); };
  }

  private emitSkillsChanged(): void {
    for (const listener of this.skillListeners) {
      try {
        listener();
      } catch {
        // A UI subscriber must not interrupt sync or revocation.
      }
    }
  }

  public getStatusSnapshot(): ConnectorStatusSnapshot {
    return {
      running: this.running,
      connected: this.connected,
      connectionState: this.connectionState,
      serverCapabilities: this.serverInfo ? [...this.serverInfo.capabilities] : [],
      nodeId: this.config.nodeId,
      nodeName: this.config.nodeName,
      serverUrl: this.config.serverUrl,
      detectedAgents: this.installedAgents.map((a) => ({ ...a })),
      workspaces: this.workspaces.map((w) => ({ ...w })),
      syncedSkillCount: this.syncedSkillCount,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastSyncAt: this.lastSyncAt,
      lastError: this.heartbeatError ?? this.skillSyncError,
      activeJobCount: this.activeJobs.size,
      hasDeferredAgySkills: this._hasDeferredAgySkills,
    };
  }

  public getMcpEnv(): McpEnvVars | null {
    const url = this.config.mcpUrl?.trim();
    const token = this.config.nodeToken?.trim();
    if (!url || !token) {
      return null;
    }
    return {
      TBOAT_MCP_URL: url,
      TBOAT_MCP_TOKEN: token,
    };
  }

  public async getSyncedSkillsSummary(): Promise<SyncedSkillsSummary> {
    const localSkills = await listLocalSyncedSkills(this.primarySkillsDir);
    const expectedServerKey = getServerStorageKey(this.config.serverUrl);
    const items: SyncedSkillSummaryItem[] = localSkills.filter((meta) =>
      meta.teamId === this.config.teamId &&
      (!meta.serverUrl || getServerStorageKey(meta.serverUrl) === expectedServerKey) &&
      meta.scope && (isTeamWideSkill(meta) || (this.config.mode === 'personal' && meta.status === 'active')),
    ).map((meta) => {
      const skillDir = path.join(this.primarySkillsDir, meta.slug);
      return {
        skillId: meta.skillId,
        slug: meta.slug,
        name: meta.name,
        description: meta.description,
        scope: meta.scope!,
        departmentId: meta.departmentId ?? null,
        version: meta.version,
        contentHash: meta.contentHash,
        bundleHash: meta.bundleHash ?? null,
        fileCount: meta.fileCount ?? (meta.managedFiles?.length || 1),
        ...(meta.totalSize !== undefined ? { totalSize: meta.totalSize } : {}),
        containsScripts: Boolean(meta.containsScripts),
        scriptCount: meta.scriptCount ?? 0,
        effectiveDocsOnly: Boolean(meta.docsOnly),
        ...(meta.subSkills ? { subSkills: meta.subSkills } : {}),
        ...(meta.requires ? { requires: meta.requires } : {}),
        ...(meta.managedFiles ? { managedFiles: meta.managedFiles } : {}),
        enforcementMode: meta.enforcementMode,
        targetAgents: [...meta.targetAgents],
        dependencyTargetAgents: [...(meta.dependencyTargetAgents ?? [])],
        status: meta.status,
        skillPath: path.join(
          skillDir,
          meta.status === 'disabled' ? 'SKILL.md.disabled' : 'SKILL.md',
        ),
        skillDir,
        syncedAt: meta.syncedAt,
      };
    });

    const activeItems = items.filter((s) => s.status === 'active');
    const mandatoryItems = activeItems.filter((s) => s.enforcementMode === 'mandatory');
    const disabledItems = items.filter((s) => s.status === 'disabled');

    return {
      primarySkillsDir: this.primarySkillsDir,
      totalCount: items.length,
      activeCount: activeItems.length,
      mandatoryCount: mandatoryItems.length,
      disabledCount: disabledItems.length,
      lastSyncAt: this.lastSyncAt,
      docsOnly: this.lastManifestDocsOnly || this.docsOnly,
      skills: items,
    };
  }

  public onStatusChange(listener: ConnectorStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private emitStatusChange(): void {
    if (this.statusListeners.size === 0) return;
    const snapshot = this.getStatusSnapshot();
    for (const listener of this.statusListeners) {
      try {
        listener(snapshot);
      } catch {
        // Never allow a status subscriber to crash the daemon
      }
    }
  }

  public async updateWorkspaces(workspaces: NodeWorkspace[]): Promise<void> {
    const nameByResolvedPath = new Map<string, string>();
    const paths: string[] = [];
    for (const ws of workspaces) {
      if (!ws.path?.trim()) continue;
      const resolved = path.resolve(ws.path);
      if (!nameByResolvedPath.has(resolved)) {
        paths.push(resolved);
        nameByResolvedPath.set(
          resolved,
          ws.name?.trim() || path.basename(resolved) || resolved,
        );
      }
    }

    const inspected = await inspectWorkspaces(paths);
    this.workspaces = inspected.map((ws) => ({
      ...ws,
      name: nameByResolvedPath.get(ws.path) || ws.name,
    }));
    this.config.workspaces = this.workspaces.map((w) => ({ ...w }));
    this.emitStatusChange();

    if (this.hasCompletedInitialSync) {
      for (const ws of this.workspaces) {
        if (await dirExists(ws.path)) {
          await updateWorkspaceAgentsMd({
            workspacePath: ws.path,
            mandatorySkills: this.lastMandatorySkills,
            primarySkillsDir: this.teamSkillsDir,
            docsOnly:
              this.lastManifestDocsOnly ||
              this.docsOnly ||
              this.docsOnlyTargets.has('*') ||
              this.docsOnlyTargets.has('team'),
          }).catch(() => undefined);
        }
      }
    }

    if (this.running) {
      await this.sendHeartbeat().catch((err) => {
        this.logger.warn(
          `Post-workspace-update heartbeat error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.heartbeatError = null;
    this.consecutiveHeartbeatFailures = 0;
    this.currentHeartbeatDelayMs = this.heartbeatIntervalMs;
    this.consecutiveSkillSyncFailures = 0;
    this.currentSkillSyncDelayMs = this.skillSyncIntervalMs;
    this.consecutivePollFailures = 0;
    this.stopController = new AbortController();
    this.stoppedPromise = new Promise<void>((resolve) => {
      this.resolveStopped = resolve;
    });
    this.emitStatusChange();

    this.installedAgents = await this.runtime.adapters.detectAll();
    const agentsSummary = this.installedAgents
      .map((a) => `${a.kind}:${a.available ? a.version ?? 'ok' : 'missing'}`)
      .join(', ');
    this.logger.info(
      `Starting node "${this.config.nodeName}" (${this.config.nodeId}) -> ${this.config.serverUrl} | CLIs: ${agentsSummary}`,
    );
    this.emitStatusChange();

    // Initial skill sync + immediate heartbeat (both fail-soft on transient server outage)
    await this.syncSkillsNow().catch((err) => {
      const detail = formatConnectorError(err);
      this.logger.warn(
        isTransientServerError(err)
          ? `Server temporarily unreachable during initial skill sync (${detail}); keeping local skills and retrying with backoff.`
          : `Initial skill sync failed: ${detail}`,
      );
    });
    if (!this.running) return;

    await this.sendHeartbeat().catch((err) => {
      const detail = formatConnectorError(err);
      this.logger.warn(
        isTransientServerError(err)
          ? `Server temporarily unreachable during initial heartbeat (${detail}); keeping daemon alive and retrying with backoff.`
          : `Initial heartbeat failed: ${detail}`,
      );
    });

    if (!this.running) return;

    this.scheduleNextHeartbeat(this.consumeHeartbeatDelayMs());
    this.scheduleNextSkillSync(this.consumeSkillSyncDelayMs());

    this.currentIdlePollDelayMs = this.pollIntervalMs;
    this.scheduleNextPoll(Math.min(100, this.pollIntervalMs));
  }

  public waitUntilStopped(): Promise<void> {
    return this.stoppedPromise ?? Promise.resolve();
  }

  public async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.connected = false;
    if (this.connectionState === 'online') {
      this.connectionState = 'offline';
    }
    this.logger.info('Stopping connector daemon...');

    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    if (this.skillSyncTimer) clearTimeout(this.skillSyncTimer);
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.heartbeatTimer = null;
    this.skillSyncTimer = null;
    this.pollTimer = null;

    this.stopController?.abort();
    if (this.activeJobs.size > 0) {
      await Promise.allSettled(this.activeJobs.values());
    }
    await Promise.allSettled([this.retiringDirs, this.syncInFlight]);
    await this.revokeRestrictedSkills();
    this.logger.info('Connector daemon stopped.');
    this.emitStatusChange();
    this.resolveStopped?.();
    this.resolveStopped = null;
  }

  public async runOnce(): Promise<{ processedCount: number }> {
    this.stopController = new AbortController();
    this.installedAgents = await this.runtime.adapters.detectAll();
    await this.syncSkillsNow().catch((err) => {
      this.logger.warn(`Skill sync error: ${err instanceof Error ? err.message : String(err)}`);
    });
    await this.sendHeartbeat().catch((err) => {
      this.logger.warn(`Heartbeat error: ${err instanceof Error ? err.message : String(err)}`);
    });

    const processed = await this.pollAndDispatchOnce();
    if (this.activeJobs.size > 0) {
      await Promise.allSettled(this.activeJobs.values());
    }
    return { processedCount: processed };
  }

  public async syncSkillsNow(
    optionsOrAfterCurrent: boolean | SyncSkillsNowOptions = false,
  ): Promise<SkillSyncSummary> {
    const opts: SyncSkillsNowOptions =
      typeof optionsOrAfterCurrent === 'boolean'
        ? { afterCurrent: optionsOrAfterCurrent }
        : optionsOrAfterCurrent;
    const afterCurrent = Boolean(opts.afterCurrent);
    const forceFlushAgy = Boolean(opts.forceFlushAgy);
    const urgentAgyFlush = Boolean(opts.urgentAgyFlush);

    if (this.syncInFlight) {
      const current = this.syncInFlight;
      if (!afterCurrent && !forceFlushAgy && !urgentAgyFlush) return current;
      // A push or forced flush can arrive after the in-flight request took its snapshot.
      const runtime = this.runtime;
      await current.catch(() => undefined);
      if (runtime !== this.runtime || this.stopController?.signal.aborted) return current;
      return this.syncSkillsNow({ afterCurrent: false, forceFlushAgy, urgentAgyFlush });
    }

    const runtime = this.runtime;
    const retiring = this.retiringDirs;
    const work = (async () => {
      try {
        await retiring;
        if (this.stopController?.signal.aborted) throw new Error('Connector stopped.');
        const workspacePaths = this.workspaces.map((w) => w.path);
        const manifest = await this.apiClient.getSkillsManifest();
        const syncClient: SkillSyncApiClient = {
          getSkillsManifest: async () => manifest,
          getSkillContent: (id) => this.apiClient.getSkillContent(id),
          ...(typeof this.apiClient.getSkillBundle === 'function'
            ? { getSkillBundle: (id, ver) => this.apiClient.getSkillBundle(id, ver) }
            : {}),
          ...(typeof this.apiClient.getSkillBlob === 'function'
            ? { getSkillBlob: (id, sha, ver) => this.apiClient.getSkillBlob(id, sha, ver) }
            : {}),
          ...(typeof this.apiClient.getSkillBlobsBatch === 'function'
            ? {
                getSkillBlobsBatch: (id, hashes, ver) =>
                  this.apiClient.getSkillBlobsBatch(id, hashes, ver),
              }
            : {}),
          ...(typeof this.apiClient.getSkillSigningKeys === 'function'
            ? { getSkillSigningKeys: () => this.apiClient.getSkillSigningKeys() }
            : {}),
        };
        const extraSkillDirs = runtime.isolatedSkillDirs.map((target) => ({
          ...target,
          docsOnly: this.resolveTargetDocsOnly(target),
        }));
        const globalDocsOnly = this.docsOnly || this.docsOnlyTargets.has('*');
        const primaryDocsOnly = globalDocsOnly || this.docsOnlyTargets.has('primary');
        const teamDocsOnly = globalDocsOnly || this.docsOnlyTargets.has('team');

        const summary = await syncSkillsFromServer(syncClient, {
          primarySkillsDir: this.primarySkillsDir,
          teamSkillsDir: this.teamSkillsDir,
          audience: this.config.mode === 'personal' ? 'personal' : 'shared',
          extraSkillDirs,
          workspacePaths,
          serverUrl: this.config.serverUrl,
          teamId: this.config.teamId,
          canFlushAgySkills: this.canFlushAgySkills,
          forceFlushAgy,
          urgentAgyFlush,
          signingKeys: this.signingKeys,
          requireSignedManifests: this.requireSignedManifests,
          onSigningKeysUpdated: async (keys) => {
            this.setSigningKeys(keys);
            await this.onSigningKeysUpdated?.(keys);
          },
          docsOnly: globalDocsOnly,
          primaryDocsOnly,
          teamDocsOnly,
          blobCacheDir: this.blobCacheDir,
          onWarning: (msg) => this.logger.warn(msg),
        });

        const localSynced = await listLocalSyncedSkills(this.primarySkillsDir);
        if (runtime !== this.runtime) {
          if (summary.errors.length) throw new Error(summary.errors[0]);
          return summary;
        }
        this.syncedSkillCount = localSynced.filter((s) => s.teamId === this.config.teamId && s.status === 'active').length;

        if (
          summary.synced.length > 0 ||
          summary.disabled.length > 0 ||
          summary.deferredAgy.length > 0 ||
          summary.updatedAgentsMd.length > 0
        ) {
          this.logger.info(
            `Skill sync: synced=${summary.synced.length}, unchanged=${summary.unchanged.length}, disabled=${summary.disabled.length}, deferredAgy=${summary.deferredAgy.length}, skippedUnmanaged=${summary.skippedUnmanaged.length}, agentsMdUpdated=${summary.updatedAgentsMd.length}`,
          );
        }
        for (const skipped of summary.skippedUnmanaged) {
          this.logger.warn(
            `Refused to overwrite unmanaged skill ${skipped.slug} in ${skipped.directory}: ${skipped.reason}`,
          );
        }
        if (summary.activeSkillCount !== manifest.skills.length) {
          this.logger.warn(
            `Skipped ${manifest.skills.length - summary.activeSkillCount} manifest skill(s) not applicable to this node audience or with invalid slugs.`,
          );
        }
        if (summary.synced.length || summary.disabled.length) this.emitSkillsChanged();
        // Only hard sync errors fail the run. Locally edited or unmanaged skills
        // are logged and skipped so all remaining skills finish syncing cleanly.
        if (summary.errors.length) throw new Error([...new Set(summary.errors)].join('\n'));

        this._hasDeferredAgySkills = summary.deferredAgy.length > 0;
        if (this._hasDeferredAgySkills) {
          try {
            this.onAgySkillsDeferred?.();
          } catch {
            // A subscriber must not interrupt skill sync.
          }
        }

        this.lastTeamSkills = manifest.skills.filter((s) => s.status === 'active' && isTeamWideSkill(s));
        this.lastManifestDocsOnly = Boolean(summary.docsOnly);
        this.hasCompletedInitialSync = true;
        this.lastSyncedManifestHash = manifest.manifestHash;
        this.lastSyncAt = new Date().toISOString();
        this.skillSyncError = null;
        this.consecutiveSkillSyncFailures = 0;
        this.currentSkillSyncDelayMs = this.skillSyncIntervalMs;
        this.emitStatusChange();
        return summary;
      } catch (err) {
        if (runtime !== this.runtime) throw err;
        if (isAuthRejectionError(err)) {
          this.lastSyncedManifestHash = null;
          this.connected = false;
          this.connectionState = 'auth_revoked';
          await this.revokeRestrictedSkills();
          this.onAuthRejected?.(err.status, err.message);
          if (this.stopOnAuthRejected) {
            void this.stop();
          }
        } else if (isTransientServerError(err)) {
          // Transient outage: keep saved credentials and already-synced local skills intact.
          this.connected = false;
          if (this.connectionState !== 'auth_revoked') {
            this.connectionState = 'offline';
          }
          this.consecutiveSkillSyncFailures += 1;
        } else {
          this.lastSyncedManifestHash = null;
        }
        this.skillSyncError = formatConnectorError(err);
        this.emitStatusChange();
        throw err;
      }
    })();

    this.syncInFlight = work;
    try {
      return await work;
    } finally {
      if (this.syncInFlight === work) this.syncInFlight = null;
    }
  }

  /**
   * Flushes any routine Antigravity skill updates that were deferred while AGY was active.
   * Returns `null` when nothing is deferred or (unless `force: true`) AGY is not yet idle.
   */
  public async flushDeferredAgySkillsNow(
    options?: { force?: boolean },
  ): Promise<SkillSyncSummary | null> {
    const force = Boolean(options?.force);
    if (!this._hasDeferredAgySkills && !force) {
      return null;
    }
    if (!force && this.canFlushAgySkills && !this.canFlushAgySkills()) {
      return null;
    }
    return this.syncSkillsNow({ afterCurrent: true, forceFlushAgy: force });
  }

  public async sendHeartbeat(): Promise<void> {
    try {
      const nameByPath = new Map(
        this.workspaces.map((w) => [path.resolve(w.path), w.name]),
      );
      const inspected = await inspectWorkspaces(
        this.workspaces.map((w) => w.path),
      );
      const workspaces = inspected.map((w) => ({
        ...w,
        name: nameByPath.get(w.path) || w.name,
      }));
      this.workspaces = workspaces;
      this.config.workspaces = workspaces.map((w) => ({ ...w }));

      const wasOffline = !this.connected || this.consecutiveHeartbeatFailures > 0;
      const previousFailures = this.consecutiveHeartbeatFailures;

      const response = await this.apiClient.heartbeat(
        {
          installedAgents: this.installedAgents,
          workspaces,
          syncedSkillCount: this.syncedSkillCount,
          appliedSkillManifestHash: this.lastSyncedManifestHash,
          appliedMemoryIndexHash: this.getAppliedMemoryIndexHash?.() ?? null,
          connectorVersion: CONNECTOR_VERSION,
          activeJobIds: Array.from(this.activeJobs.keys()),
          status: 'online',
        },
        { signal: this.stopController?.signal },
      );

      this.connected = true;
      this.connectionState = 'online';
      this.consecutiveHeartbeatFailures = 0;
      this.currentHeartbeatDelayMs = this.heartbeatIntervalMs;
      void this.pendingUsage.flush();
      this.lastHeartbeatAt = new Date().toISOString();
      this.heartbeatError = null;
      if (previousFailures > 0) {
        this.logger.info(
          `Server connection restored after ${previousFailures} failed heartbeat(s).`,
        );
      }
      this.emitStatusChange();

      const memoryHash = response.memoryIndexVersionHash;
      if (memoryHash && !this.stopController?.signal.aborted) {
        const previous = this.lastHeartbeatMemoryHash;
        this.lastHeartbeatMemoryHash = memoryHash;
        if (previous && previous !== memoryHash) this.onMemoryIndexVersionChanged?.(memoryHash);
      }
      const nextHash = response.mandatorySkillsVersionHash ?? null;
      let triggeredSkillSync = false;
      // Heartbeat revisions are change notifications, not proof of installation.
      // Retry unchanged failures on the regular sync interval, not every heartbeat.
      if (nextHash && !this.syncInFlight && !this.stopController?.signal.aborted) {
        const changed = this.lastHeartbeatSkillsHash !== null && nextHash !== this.lastHeartbeatSkillsHash;
        this.lastHeartbeatSkillsHash = nextHash;
        if (changed && (this.skillSyncError || nextHash !== this.lastSyncedManifestHash)) {
          triggeredSkillSync = true;
          this.logger.info(`Detected skill manifest update (${nextHash.slice(0, 12)}), syncing now...`);
          void this.syncSkillsNow().catch((err) => {
            this.logger.warn(`Triggered skill sync error: ${formatConnectorError(err)}`);
          });
        }
      }
      if (
        !triggeredSkillSync &&
        wasOffline &&
        (!this.hasCompletedInitialSync || this.skillSyncError !== null) &&
        !this.syncInFlight &&
        !this.stopController?.signal.aborted
      ) {
        triggeredSkillSync = true;
        void this.syncSkillsNow().catch((err) => {
          this.logger.warn(`Recovery skill sync error: ${formatConnectorError(err)}`);
        });
      }
      if (
        !triggeredSkillSync &&
        !this.syncInFlight &&
        !this.stopController?.signal.aborted &&
        this._hasDeferredAgySkills &&
        (!this.canFlushAgySkills || this.canFlushAgySkills())
      ) {
        this.logger.info('Antigravity idle window reached; flushing deferred skill updates...');
        void this.flushDeferredAgySkillsNow().catch((err) => {
          this.logger.warn(
            `Deferred Antigravity skill flush error: ${formatConnectorError(err)}`,
          );
        });
      }
    } catch (err) {
      this.connected = false;
      if (isAuthRejectionError(err)) {
        this.connectionState = 'auth_revoked';
        await this.syncInFlight?.catch(() => undefined);
        await this.revokeRestrictedSkills();
        this.onAuthRejected?.(err.status, err.message);
        if (this.stopOnAuthRejected) {
          void this.stop();
        }
      } else {
        if (this.connectionState !== 'auth_revoked') {
          this.connectionState = 'offline';
        }
        this.consecutiveHeartbeatFailures += 1;
      }
      this.heartbeatError = formatConnectorError(err);
      this.emitStatusChange();
      throw err;
    }
  }

  private consumeHeartbeatDelayMs(): number {
    if (this.consecutiveHeartbeatFailures === 0) {
      this.currentHeartbeatDelayMs = this.heartbeatIntervalMs;
      return this.heartbeatIntervalMs;
    }
    const nextDelay = this.currentHeartbeatDelayMs;
    this.currentHeartbeatDelayMs = Math.min(
      this.maxHeartbeatBackoffMs,
      Math.max(nextDelay + 1, Math.round(nextDelay * 2)),
    );
    return nextDelay;
  }

  private scheduleNextHeartbeat(delayMs: number): void {
    if (!this.running) return;
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      void this.heartbeatTick();
    }, delayMs);
  }

  private async heartbeatTick(): Promise<void> {
    if (!this.running) return;
    try {
      await this.sendHeartbeat();
    } catch (err) {
      if (!this.running) return;
      const delayMs = this.consumeHeartbeatDelayMs();
      const detail = formatConnectorError(err);
      if (isAuthRejectionError(err)) {
        this.logger.error(`Heartbeat rejected (${err.status}): ${detail}`);
      } else if (
        this.consecutiveHeartbeatFailures <= 3 ||
        this.consecutiveHeartbeatFailures % 5 === 0
      ) {
        this.logger.warn(
          `Server temporarily unreachable during heartbeat (${detail}); retrying in ${delayMs}ms.`,
        );
      }
      this.scheduleNextHeartbeat(delayMs);
      return;
    }
    this.scheduleNextHeartbeat(this.consumeHeartbeatDelayMs());
  }

  private consumeSkillSyncDelayMs(): number {
    if (this.consecutiveSkillSyncFailures === 0) {
      this.currentSkillSyncDelayMs = this.skillSyncIntervalMs;
      return this.skillSyncIntervalMs;
    }
    const nextDelay = this.currentSkillSyncDelayMs;
    this.currentSkillSyncDelayMs = Math.min(
      this.maxSkillSyncBackoffMs,
      Math.max(nextDelay + 1, Math.round(nextDelay * 2)),
    );
    return nextDelay;
  }

  private scheduleNextSkillSync(delayMs: number): void {
    if (!this.running) return;
    if (this.skillSyncTimer) clearTimeout(this.skillSyncTimer);
    this.skillSyncTimer = setTimeout(() => {
      void this.skillSyncTick();
    }, delayMs);
  }

  private async skillSyncTick(): Promise<void> {
    if (!this.running) return;
    try {
      await this.syncSkillsNow();
    } catch (err) {
      if (!this.running) return;
      const delayMs = this.consumeSkillSyncDelayMs();
      const detail = formatConnectorError(err);
      if (isAuthRejectionError(err)) {
        this.logger.error(`Skill sync rejected (${err.status}): ${detail}`);
      } else if (
        this.consecutiveSkillSyncFailures <= 3 ||
        this.consecutiveSkillSyncFailures % 5 === 0
      ) {
        this.logger.warn(
          `Periodic skill sync deferred while server is offline (${detail}); retrying in ${delayMs}ms.`,
        );
      }
      this.scheduleNextSkillSync(delayMs);
      return;
    }
    this.scheduleNextSkillSync(this.consumeSkillSyncDelayMs());
  }

  private scheduleNextPoll(delayMs: number): void {
    if (!this.running) return;
    this.pollTimer = setTimeout(() => {
      void this.pollTick();
    }, delayMs);
  }

  private async pollTick(): Promise<void> {
    if (!this.running) return;
    let leasedCount = 0;
    let pollFailed = false;
    try {
      leasedCount = await this.pollAndDispatchOnce();
      this.consecutivePollFailures = 0;
    } catch (err) {
      pollFailed = true;
      const detail = formatConnectorError(err);
      if (isAuthRejectionError(err)) {
        this.connected = false;
        this.connectionState = 'auth_revoked';
        this.emitStatusChange();
        this.onAuthRejected?.(err.status, err.message);
        this.logger.error(`Job lease poll rejected (${err.status}): ${detail}`);
        if (this.stopOnAuthRejected) {
          void this.stop();
          return;
        }
      } else {
        this.consecutivePollFailures += 1;
        if (isTransientServerError(err)) {
          const prevConnected = this.connected;
          const prevState = this.connectionState;
          this.connected = false;
          if (this.connectionState !== 'auth_revoked') {
            this.connectionState = 'offline';
          }
          if (prevConnected !== this.connected || prevState !== this.connectionState) {
            this.emitStatusChange();
          }
        }
        if (
          this.consecutivePollFailures <= 2 ||
          this.consecutivePollFailures % 5 === 0
        ) {
          this.logger.warn(`Job lease poll error: ${detail}`);
        }
      }
    }
    if (leasedCount > 0) {
      this.currentIdlePollDelayMs = this.pollIntervalMs;
      this.scheduleNextPoll(Math.min(DEFAULT_BUSY_POLL_INTERVAL_MS, this.pollIntervalMs));
      return;
    }
    if (!pollFailed && this.activeJobs.size > 0) {
      this.currentIdlePollDelayMs = this.pollIntervalMs;
      this.scheduleNextPoll(this.pollIntervalMs);
      return;
    }

    const nextDelay = this.currentIdlePollDelayMs;
    this.currentIdlePollDelayMs = Math.min(
      this.maxIdlePollIntervalMs,
      Math.max(nextDelay + 1, Math.round(nextDelay * 1.5)),
    );
    this.scheduleNextPoll(nextDelay);
  }

  private async pollAndDispatchOnce(): Promise<number> {
    const capacity = this.maxConcurrentJobs - this.activeJobs.size;
    if (capacity <= 0) {
      return 0;
    }

    const { jobs } = await this.apiClient.leaseJobs({
      maxJobs: Math.min(capacity, 5),
      leaseDurationSeconds: this.leaseDurationSeconds,
    });

    if (jobs.length === 0) {
      return 0;
    }

    for (const job of jobs) {
      if (this.activeJobs.has(job.id)) {
        continue;
      }
      const taskPromise = this.executeLeasedJob(job).finally(() => {
        this.activeJobs.delete(job.id);
        this.emitStatusChange();
      });
      this.activeJobs.set(job.id, taskPromise);
      this.emitStatusChange();
    }

    return jobs.length;
  }

  private async executeLeasedJob(job: DispatchJob): Promise<void> {
    const leaseToken = job.leaseToken;
    if (!leaseToken) {
      this.logger.error(`Leased job ${job.id} (${job.type}) missing leaseToken`);
      return;
    }

    this.logger.info(`Claimed job ${job.id} (${job.type})`);

    const renewIntervalMs = Math.max(
      10_000,
      Math.floor((this.leaseDurationSeconds * 1000) / 2.5),
    );
    const renewTimer = setInterval(() => {
      void this.apiClient
        .renewJobLease(job.id, {
          leaseToken,
          extendSeconds: this.leaseDurationSeconds,
        })
        .catch((err) => {
          this.logger.warn(
            `Lease renew failed for job ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }, renewIntervalMs);
    renewTimer.unref?.();

    const sessionId =
      job.type === 'agent_turn' ? job.payload.sessionId : null;

    try {
      // Wait briefly if another turn on the exact same session is still wrapping up locally
      if (sessionId) {
        while (this.activeSessionIds.has(sessionId) && !this.stopController?.signal.aborted) {
          await new Promise((r) => setTimeout(r, 250));
        }
        this.activeSessionIds.add(sessionId);
      }

      if (job.type === 'agent_turn') {
        await this.handleAgentTurnJob(job, leaseToken);
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Job ${job.id} (${job.type}) failed: ${errorMsg}`);
      await this.apiClient
        .failJob(job.id, {
          leaseToken,
          error: errorMsg.slice(0, 2000),
          retryable: false,
        })
        .catch((failErr) => {
          this.logger.error(
            `Failed to report job failure for ${job.id}: ${failErr instanceof Error ? failErr.message : String(failErr)}`,
          );
        });
    } finally {
      clearInterval(renewTimer);
      if (sessionId) {
        this.activeSessionIds.delete(sessionId);
      }
    }
  }

  private async resolveWorkspacePath(requested?: string | null): Promise<string> {
    if (requested && (await dirExists(requested))) {
      return requested;
    }
    const firstConfigured = this.workspaces[0]?.path;
    if (firstConfigured && (await dirExists(firstConfigured))) {
      return firstConfigured;
    }
    return os.tmpdir();
  }

  private async handleAgentTurnJob(
    job: AgentTurnDispatchJob,
    leaseToken: string,
  ): Promise<void> {
    const payload = job.payload;
    const workspacePath = await this.resolveWorkspacePath(payload.workspacePath);

    // Ensure mandatory skills (global + current stage) are synced and reflected in AGENTS.md before turn starts
    if (payload.mandatorySkills.length > 0 && (await dirExists(workspacePath))) {
      const knownById = new Map(
        this.lastTeamSkills.map((s) => [s.skillId, s]),
      );
      const needsSync = payload.mandatorySkills.some((ref) => {
        const known = knownById.get(ref.id);
        if (!known) return true;
        if (normalizeContentHash(known.contentHash) !== normalizeContentHash(ref.contentHash)) {
          return true;
        }
        if (ref.bundleHash) {
          const knownBundleHash = known.bundleHash
            ? normalizeContentHash(known.bundleHash)
            : null;
          if (knownBundleHash !== normalizeContentHash(ref.bundleHash)) {
            return true;
          }
        }
        return false;
      });
      if (needsSync) {
        await this.syncSkillsNow().catch((err) => {
          this.logger.warn(
            `Pre-turn skill sync warning: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
      await this.ensureStageAgentsMd(
        workspacePath,
        payload.stageName ?? null,
        teamStageSkills(payload.mandatorySkills, this.lastTeamSkills),
      ).catch((err) => {
        this.logger.warn(
          `Non-fatal AGENTS.md stage update warning: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    let seq = 0;
    const pendingEvents: CanonicalRunEvent[] = [];
    let flushTimer: NodeJS.Timeout | null = null;
    let flushChain: Promise<void> = Promise.resolve();

    const flushBatch = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (pendingEvents.length === 0) {
        return;
      }
      const batch = pendingEvents.splice(0, pendingEvents.length);
      flushChain = flushChain.then(async () => {
        try {
          await this.apiClient.postJobEvents(job.id, {
            leaseToken,
            events: batch,
          });
        } catch (err) {
          this.logger.warn(
            `Failed posting ${batch.length} run event(s) for job ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    };

    const enqueueEvent = (event: CanonicalRunEvent) => {
      seq += 1;
      pendingEvents.push({ ...event, seq });
      if (
        IMMEDIATE_FLUSH_EVENT_TYPES.has(event.type) ||
        pendingEvents.length >= 8
      ) {
        flushBatch();
      } else if (!flushTimer) {
        flushTimer = setTimeout(flushBatch, 200);
        flushTimer.unref?.();
      }
    };

    const gitRemote = payload.workspaceExplicit && workspacePath === payload.workspacePath
      ? getUsageGitRemote(workspacePath)
      : Promise.resolve(null);
    let usage: TokenUsage | null = null;
    try {
      const adapters = this.config.mode === 'personal' && payload.privateKnowledgeAllowed === true
        ? this.runtime.adapters
        : this.runtime.sharedAdapters;
      const result = await adapters.get(payload.agentKind).runTurn({
        runId: payload.runId,
        sessionId: payload.sessionId,
        workspacePath,
        prompt: payload.prompt,
        externalSessionRef: payload.externalSessionRef ?? null,
        sandboxMode: 'workspace-write',
        effort: 'low',
        mcpGateway: {
          url: payload.mcpGatewayUrl,
          authToken: payload.mcpAuthToken,
        },
        mandatorySkills: teamStageSkills(payload.mandatorySkills, this.lastTeamSkills),
        stageName: payload.stageName ?? null,
        privateKnowledgeAllowed: payload.privateKnowledgeAllowed,
        signal: this.stopController?.signal,
        onEvent: enqueueEvent,
        onUsage: (value) => { usage = value; },
      }).finally(() => {
        const occurredAt = new Date().toISOString();
        void gitRemote.then((remote) => this.pendingUsage.record({
          jobId: job.id, attempt: job.attempts, gitRemote: remote, usage, occurredAt,
        }));
      });

      flushBatch();
      await flushChain;

      await this.apiClient.completeJob(job.id, {
        leaseToken,
        result: {
          externalSessionRef: result.externalSessionRef,
          finalText: result.finalText,
          toolActivityCount: result.toolActivityCount,
          transcriptSummary: result.transcriptSummary,
          diffFiles: result.diffFiles,
          durationMs: result.durationMs,
        },
      });
      this.logger.info(
        `Completed agent_turn job ${job.id} (${payload.agentKind}, tools=${result.toolActivityCount}, ${result.durationMs}ms)`,
      );
    } catch (err) {
      flushBatch();
      await flushChain;
      throw err;
    }
  }

  private async ensureStageAgentsMd(
    workspacePath: string,
    stageName: string | null,
    stageMandatorySkills: MandatorySkillRef[],
  ): Promise<void> {
    await updateWorkspaceAgentsMd({
      workspacePath,
      mandatorySkills: this.lastMandatorySkills,
      primarySkillsDir: this.teamSkillsDir,
      docsOnly:
        this.lastManifestDocsOnly ||
        this.docsOnly ||
        this.docsOnlyTargets.has('*') ||
        this.docsOnlyTargets.has('team'),
      stageContext: {
        stageName,
        mandatorySkills: stageMandatorySkills,
      },
    });
  }
}
