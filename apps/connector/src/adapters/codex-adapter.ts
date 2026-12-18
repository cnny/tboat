import { spawn, execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readTokenUsage } from '@tboat/protocol';
import type {
  CanonicalRunEvent,
  DiffFileEntry,
  InstalledAgentInfo,
  SubagentSummary,
} from '@tboat/protocol';
import { getStandaloneCodexHome } from '../daemon/config.js';
import { buildAugmentedEnv } from './env.js';
import { prepareIsolatedCodexHome } from './isolation.js';
import {
  type AgentAdapter,
  type ReadOnlyStructuredPromptInput,
  type ReadOnlyStructuredPromptResult,
  type RunTurnInput,
  type RunTurnResult,
  buildEnrichedTurnPrompt,
  buildTranscriptSummary,
  createNdjsonLineSplitter,
  extractJsonFromText,
  truncateOutput,
} from './types.js';

const execFileAsync = promisify(execFile);

const DEFAULT_TURN_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_STRUCTURED_TIMEOUT_MS = 2 * 60 * 1000;

export interface CodexAdapterOptions {
  binaryPath?: string;
  /** Isolated CODEX_HOME directory owned by TBoat so headless runs never pollute ~/.codex */
  codexHomeDir?: string;
  /** Desktop-managed accounts available to an embedded connector. */
  codexAccountsDir?: string;
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SUBAGENT_MESSAGE_MAX_CHARS = 1000;

export const FERNET_CIPHERTEXT_MIN_BODY_LENGTH = 20;
export const FERNET_CIPHERTEXT_RE = new RegExp(
  `^gAAAAAB[A-Za-z0-9_-]{${FERNET_CIPHERTEXT_MIN_BODY_LENGTH},}(?:={0,2}|…|\\.\\.\\.)?$`,
);

const TERMINAL_CODEX_SUBAGENT_STATUSES = new Set([
  'completed',
  'errored',
  'interrupted',
  'cancelled',
  'shutdown',
  'notFound',
]);

const CODEX_COLLAB_SPAWN_TOOLS = new Set(['spawnAgent', 'spawn_agent']);
const CODEX_COLLAB_NON_SPAWN_LIFECYCLE_TOOLS = new Set([
  'sendInput',
  'send_input',
  'followupTask',
  'followup_task',
  'wait',
  'closeAgent',
  'close_agent',
]);
const CODEX_SUBAGENT_ACTIVITY_STATUS_MAP: Readonly<Record<string, string>> = {
  started: 'running',
  interrupted: 'interrupted',
  completed: 'completed',
  failed: 'errored',
  errored: 'errored',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  shutdown: 'shutdown',
};

function sanitizeCodexSubagentText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || FERNET_CIPHERTEXT_RE.test(trimmed)) return undefined;
  if (!trimmed.includes('\n')) return trimmed;
  const lines = trimmed.split(/\r?\n/);
  let removed = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (FERNET_CIPHERTEXT_RE.test(line.trim())) {
      removed = true;
      continue;
    }
    kept.push(line);
  }
  if (!removed) return trimmed;
  const cleaned = kept.join('\n').trim();
  return cleaned || undefined;
}

function readFirstString(
  obj: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function truncateSubagentText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= SUBAGENT_MESSAGE_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, SUBAGENT_MESSAGE_MAX_CHARS)}…`;
}

function extractCodexPayloadThreadId(payload: Record<string, unknown>): string | null {
  const direct = readFirstString(payload, ['threadId', 'thread_id']);
  if (direct) return direct;
  if (isRecord(payload.item)) {
    const fromItem = readFirstString(payload.item, ['threadId', 'thread_id']);
    if (fromItem) return fromItem;
  }
  if (isRecord(payload.thread)) {
    const fromThread = readFirstString(payload.thread, ['id', 'threadId', 'thread_id']);
    if (fromThread) return fromThread;
  }
  return null;
}

interface ParsedCodexThreadSpawn {
  parentThreadId: string | null;
  agentNickname: string | null;
  agentRole: string | null;
  agentPath: string | null;
}

function hasAnySubAgentSource(thread: Record<string, unknown>): boolean {
  if (!isRecord(thread.source)) return false;
  return 'subAgent' in thread.source || 'sub_agent' in thread.source;
}

function parseCodexThreadSpawnSource(
  thread: Record<string, unknown>,
): ParsedCodexThreadSpawn | null {
  // Explicitly reject forked threads (triage/prediction forks set forkedFromId)
  if (readFirstString(thread, ['forkedFromId', 'forked_from_id'])) {
    return null;
  }
  if (!isRecord(thread.source)) return null;
  const subAgent = thread.source.subAgent ?? thread.source.sub_agent;
  // Reject non-spawn internal subagent sources ("compact", "memory_consolidation", "review", { other })
  if (!isRecord(subAgent)) return null;
  const spawn = subAgent.thread_spawn ?? subAgent.threadSpawn;
  if (!isRecord(spawn)) return null;

  const parentThreadId =
    readFirstString(thread, ['parentThreadId', 'parent_thread_id']) ??
    readFirstString(spawn, ['parent_thread_id', 'parentThreadId']) ??
    null;

  return {
    parentThreadId,
    agentNickname:
      readFirstString(thread, ['agentNickname', 'agent_nickname']) ??
      readFirstString(spawn, ['agent_nickname', 'agentNickname']) ??
      null,
    agentRole:
      readFirstString(thread, ['agentRole', 'agent_role']) ??
      readFirstString(spawn, ['agent_role', 'agentRole']) ??
      null,
    agentPath:
      readFirstString(spawn, ['agent_path', 'agentPath']) ??
      readFirstString(thread, ['agentPath', 'agent_path']) ??
      null,
  };
}

function mapCodexThreadStatus(rawStatus: unknown, currentStatus?: string): string | null {
  if (typeof rawStatus === 'string') {
    const trimmed = rawStatus.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!isRecord(rawStatus)) return null;
  const statusType = typeof rawStatus.type === 'string' ? rawStatus.type : '';
  switch (statusType) {
    case 'active': {
      const flags = Array.isArray(rawStatus.activeFlags)
        ? rawStatus.activeFlags.map(String)
        : [];
      if (flags.includes('waitingOnApproval') || flags.includes('waitingOnUserInput')) {
        return 'requires_action';
      }
      return 'running';
    }
    case 'systemError':
      return 'errored';
    case 'idle':
      if (currentStatus && TERMINAL_CODEX_SUBAGENT_STATUSES.has(currentStatus)) {
        return null;
      }
      return currentStatus === 'running' ||
        currentStatus === 'requires_action' ||
        currentStatus === 'pendingInit'
        ? 'completed'
        : 'idle';
    case 'notLoaded':
      return null;
    default:
      return null;
  }
}

function mapCodexSubAgentActivityStatus(kind: string): string | undefined {
  return CODEX_SUBAGENT_ACTIVITY_STATUS_MAP[kind];
}

interface TrackedCodexSubagent {
  id: string;
  parentSubagentId: string | null;
  title: string | null;
  description: string | null;
  role: string | null;
  model: string | null;
  cwd: string | null;
  status: string;
  sawLiveLifecycle: boolean;
  message: string | null;
  error: string | null;
  startedAt: string;
}

function normalizeDiffStatus(raw: unknown): DiffFileEntry['status'] {
  if (raw === 'add' || raw === 'added' || raw === 'create' || raw === 'created') {
    return 'added';
  }
  if (raw === 'delete' || raw === 'deleted' || raw === 'remove' || raw === 'removed') {
    return 'deleted';
  }
  if (raw === 'rename' || raw === 'renamed') {
    return 'renamed';
  }
  return 'modified';
}

export interface CodexParserContext {
  runId: string;
  sessionId: string;
  onUsage?: RunTurnInput['onUsage'];
  now?: () => string;
}

export class CodexJsonlParser {
  private readonly ctx: CodexParserContext;
  private readonly now: () => string;
  private readonly agentMessageTextById = new Map<string, string>();
  private readonly agentMessageOrder: string[] = [];
  private readonly diffFilesByPath = new Map<string, DiffFileEntry>();
  private readonly trackedSubagents = new Map<string, TrackedCodexSubagent>();
  private emittedTurnStarted = false;
  private emittedTurnTerminal = false;
  private hasEmittedAnyText = false;
  private readonly startedAtMs: number;

  public externalSessionRef: string | null = null;
  public toolActivityCount = 0;
  public errorMessage: string | null = null;
  public readonly nonJsonLines: string[] = [];

  constructor(ctx: CodexParserContext) {
    this.ctx = ctx;
    this.now = ctx.now ?? (() => new Date().toISOString());
    this.startedAtMs = Date.now();
  }

  public get finalText(): string {
    return this.agentMessageOrder
      .map((id) => this.agentMessageTextById.get(id) ?? '')
      .filter((t) => t.length > 0)
      .join('\n\n')
      .trim();
  }

  public get diffFiles(): DiffFileEntry[] {
    return Array.from(this.diffFilesByPath.values());
  }

  public get hasTerminalEvent(): boolean {
    return this.emittedTurnTerminal;
  }

  public parseLine(line: string): CanonicalRunEvent[] {
    const trimmed = line.trim();
    if (!trimmed) {
      return [];
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.nonJsonLines.push(trimmed);
      return [];
    }

    if (!isRecord(parsed)) {
      return [];
    }

    const events: CanonicalRunEvent[] = [];
    const base = {
      runId: this.ctx.runId,
      sessionId: this.ctx.sessionId,
      timestamp: this.now(),
    };

    // Codex app-server JSON-RPC notification stream (`{ method, params }`)
    if (typeof parsed.method === 'string') {
      const params = isRecord(parsed.params) ? parsed.params : {};
      this.handleJsonRpcNotification(parsed.method, params, events, base);
      return events;
    }

    if (typeof parsed.type !== 'string') {
      return [];
    }

    if (parsed.type === 'thread/started') {
      const thread = isRecord(parsed.thread) ? parsed.thread : parsed;
      this.handleThreadStarted(thread, events, base);
      return events;
    }

    if (parsed.type === 'thread.started') {
      if (isRecord(parsed.thread) || isRecord(parsed.source)) {
        const thread = isRecord(parsed.thread) ? parsed.thread : parsed;
        this.handleThreadStarted(thread, events, base);
      } else if (typeof parsed.thread_id === 'string' && parsed.thread_id.length > 0) {
        this.externalSessionRef = parsed.thread_id;
      }
      return events;
    }

    // Route child-thread events to subagent telemetry so they never terminate or pollute parent turn.
    const registeredChild = this.getRegisteredChild(parsed);
    if (registeredChild) {
      const normalizedMethod = parsed.type.replaceAll('.', '/');
      this.handleChildNotification(registeredChild, normalizedMethod, parsed, events, base);
      return events;
    }

    switch (parsed.type) {
      case 'turn.started': {
        if (!this.emittedTurnStarted) {
          this.emittedTurnStarted = true;
          events.push({
            ...base,
            type: 'turn_started',
            agentKind: 'codex',
            externalSessionRef: this.externalSessionRef,
          });
        }
        break;
      }

      case 'item.started': {
        this.ensureTurnStarted(events, base);
        if (isRecord(parsed.item)) {
          this.handleItemStarted(parsed.item, events, base);
        }
        break;
      }

      case 'item.updated': {
        this.ensureTurnStarted(events, base);
        if (isRecord(parsed.item)) {
          this.handleItemUpdated(parsed.item, events, base);
        }
        break;
      }

      case 'item.completed': {
        this.ensureTurnStarted(events, base);
        if (isRecord(parsed.item)) {
          this.handleItemCompleted(parsed.item, events, base);
        }
        break;
      }

      case 'turn.completed': {
        this.ctx.onUsage?.(readTokenUsage(parsed.usage));
        this.ensureTurnStarted(events, base);
        if (this.diffFilesByPath.size > 0) {
          events.push({
            ...base,
            type: 'diff_summary',
            files: this.diffFiles,
            summary: `${this.diffFilesByPath.size} file(s) changed`,
          });
        }
        this.emittedTurnTerminal = true;
        events.push({
          ...base,
          type: 'turn_completed',
          finalText: this.finalText,
          externalSessionRef: this.externalSessionRef,
          toolActivityCount: this.toolActivityCount,
          durationMs: Math.max(0, Date.now() - this.startedAtMs),
        });
        break;
      }

      case 'turn.failed':
      case 'error': {
        if (parsed.type === 'turn.failed' && parsed.usage) {
          this.ctx.onUsage?.(readTokenUsage(parsed.usage));
        }
        const msg =
          (isRecord(parsed.error) && typeof parsed.error.message === 'string'
            ? parsed.error.message
            : null) ??
          (typeof parsed.message === 'string' ? parsed.message : null) ??
          'Codex turn failed';
        this.errorMessage = msg;
        if (parsed.type === 'turn.failed' && !this.emittedTurnTerminal) {
          this.emittedTurnTerminal = true;
          events.push({
            ...base,
            type: 'turn_failed',
            error: msg,
            recoverable: false,
          });
        }
        break;
      }

      default:
        break;
    }

    return events;
  }

  private getRegisteredChild(payload: Record<string, unknown>): TrackedCodexSubagent | null {
    const threadId = extractCodexPayloadThreadId(payload);
    if (!threadId || threadId === this.externalSessionRef) {
      return null;
    }
    return this.trackedSubagents.get(threadId) ?? null;
  }

  private registerOrUpdateSubagent(
    id: string,
    timestamp: string,
    patch: {
      parentSubagentId?: string | null;
      title?: string | null;
      description?: string | null;
      role?: string | null;
      model?: string | null;
      cwd?: string | null;
      status?: string;
      message?: string | null;
      error?: string | null;
    },
  ): { child: TrackedCodexSubagent; isNew: boolean } {
    const cleanTitle = sanitizeCodexSubagentText(patch.title) ?? null;
    const cleanDescription = sanitizeCodexSubagentText(patch.description) ?? null;
    const cleanMessage =
      patch.message === null
        ? null
        : patch.message !== undefined
          ? sanitizeCodexSubagentText(patch.message) ?? undefined
          : undefined;
    const cleanError =
      patch.error === null
        ? null
        : patch.error !== undefined
          ? sanitizeCodexSubagentText(patch.error) ?? undefined
          : undefined;
    const existing = this.trackedSubagents.get(id);
    if (!existing) {
      const created: TrackedCodexSubagent = {
        id,
        parentSubagentId: patch.parentSubagentId ?? null,
        title: cleanTitle,
        description: cleanDescription,
        role: patch.role ?? null,
        model: patch.model ?? null,
        cwd: patch.cwd ?? null,
        status: patch.status ?? 'running',
        sawLiveLifecycle: false,
        message: cleanMessage ?? null,
        error: cleanError ?? null,
        startedAt: timestamp,
      };
      this.trackedSubagents.set(id, created);
      return { child: created, isNew: true };
    }

    // Never overwrite an already-registered child's parentSubagentId (prevents sibling reparenting).
    if (cleanTitle !== null) existing.title = cleanTitle;
    if (cleanDescription !== null) existing.description = cleanDescription;
    if (patch.role !== undefined && patch.role !== null) existing.role = patch.role;
    if (patch.model !== undefined && patch.model !== null) existing.model = patch.model;
    if (patch.cwd !== undefined && patch.cwd !== null) existing.cwd = patch.cwd;
    if (patch.status !== undefined) existing.status = patch.status;
    if (cleanMessage !== undefined) existing.message = cleanMessage;
    if (cleanError !== undefined) existing.error = cleanError;
    return { child: existing, isNew: false };
  }

  private handleThreadStarted(
    thread: Record<string, unknown>,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    const threadId = readFirstString(thread, ['id', 'threadId', 'thread_id']);
    if (!threadId) return;

    // Ignore forked threads and non-spawn internal subagents (compact, review, memory_consolidation).
    if (readFirstString(thread, ['forkedFromId', 'forked_from_id'])) {
      return;
    }

    const spawnMeta = parseCodexThreadSpawnSource(thread);
    if (!spawnMeta) {
      if (!hasAnySubAgentSource(thread) && !this.externalSessionRef) {
        this.externalSessionRef = threadId;
      }
      return;
    }

    const parentId = spawnMeta.parentThreadId;
    if (!parentId || threadId === parentId || threadId === this.externalSessionRef) {
      return;
    }
    if (
      this.externalSessionRef &&
      parentId !== this.externalSessionRef &&
      !this.trackedSubagents.has(parentId)
    ) {
      return;
    }

    const parentSubagentId = this.trackedSubagents.has(parentId) ? parentId : null;
    const title =
      sanitizeCodexSubagentText(readFirstString(thread, ['name'])) ??
      sanitizeCodexSubagentText(spawnMeta.agentNickname) ??
      sanitizeCodexSubagentText(spawnMeta.agentPath) ??
      null;
    const role = spawnMeta.agentRole;
    const model = readFirstString(thread, ['model']) ?? null;
    const cwd = readFirstString(thread, ['cwd']) ?? null;
    const status = mapCodexThreadStatus(thread.status) ?? 'running';

    const { child, isNew } = this.registerOrUpdateSubagent(threadId, base.timestamp, {
      parentSubagentId,
      title,
      role,
      model,
      cwd,
      status,
    });

    this.ensureTurnStarted(events, base);
    const agent: SubagentSummary = {
      id: child.id,
      source: 'native',
      agentKind: 'codex',
      ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
      ...(title ? { title } : {}),
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(cwd ? { cwd } : {}),
      status,
      ...(isNew ? { startedAt: child.startedAt } : {}),
      updatedAt: base.timestamp,
    };
    events.push({
      ...base,
      type: 'subagent_updated',
      agent,
    });
  }

  private handleCollabOrSubagentActivityItem(
    item: Record<string, unknown>,
    senderSubagentId: string | null,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): boolean {
    const itemType = typeof item.type === 'string' ? item.type : '';

    if (itemType === 'collabAgentToolCall' || itemType === 'collab_agent_tool_call') {
      const tool = typeof item.tool === 'string' ? item.tool : undefined;
      const isSpawn = Boolean(tool && CODEX_COLLAB_SPAWN_TOOLS.has(tool));
      const isNonSpawnLifecycleTool = Boolean(
        tool && CODEX_COLLAB_NON_SPAWN_LIFECYCLE_TOOLS.has(tool),
      );
      const prompt = sanitizeCodexSubagentText(readFirstString(item, ['prompt']));
      const model = sanitizeCodexSubagentText(readFirstString(item, ['model']));
      const senderThreadId = readFirstString(item, ['senderThreadId', 'sender_thread_id']);
      const candidateParentSubagentId = isSpawn
        ? senderSubagentId ??
          (senderThreadId && this.trackedSubagents.has(senderThreadId) ? senderThreadId : null)
        : null;

      const rawReceivers = item.receiverThreadIds ?? item.receiver_thread_ids;
      const receiverThreadIds = Array.isArray(rawReceivers)
        ? rawReceivers
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map((v) => v.trim())
        : [];
      const rawStates = item.agentsStates ?? item.agents_states;
      const states: Record<string, { status?: string; message?: string | null; error?: string | null }> =
        isRecord(rawStates)
          ? (rawStates as Record<
              string,
              { status?: string; message?: string | null; error?: string | null }
            >)
          : {};

      for (const id of new Set([...receiverThreadIds, ...Object.keys(states)])) {
        if (!id || id === this.externalSessionRef) continue;
        const existing = this.trackedSubagents.get(id);
        const prevModel = existing?.model ?? null;
        const state = isRecord(states[id]) ? states[id] : undefined;
        const stateStatus =
          typeof state?.status === 'string' && state.status.trim().length > 0
            ? state.status.trim()
            : undefined;
        const rawStatus = stateStatus ?? (isSpawn ? 'pendingInit' : undefined);
        const suppressNonTerminalStatus = Boolean(
          existing &&
            rawStatus &&
            !TERMINAL_CODEX_SUBAGENT_STATUSES.has(rawStatus) &&
            (TERMINAL_CODEX_SUBAGENT_STATUSES.has(existing.status) ||
              (existing.sawLiveLifecycle &&
                (isNonSpawnLifecycleTool || existing.status === 'requires_action'))),
        );
        const effectiveStatus = suppressNonTerminalStatus ? undefined : rawStatus;
        const rawMessage = sanitizeCodexSubagentText(state?.message);
        const message = rawMessage ? truncateSubagentText(rawMessage) : undefined;
        const rawError = sanitizeCodexSubagentText(state?.error);
        const error = rawError ? truncateSubagentText(rawError) : undefined;
        const description = isSpawn && prompt ? prompt : undefined;

        const { child, isNew } = this.registerOrUpdateSubagent(id, base.timestamp, {
          parentSubagentId: candidateParentSubagentId,
          description,
          model,
          status: effectiveStatus,
          message,
          error,
        });

        const shouldEmit =
          isNew ||
          effectiveStatus !== undefined ||
          Boolean(description) ||
          Boolean(model && model !== prevModel) ||
          Boolean(message) ||
          Boolean(error);
        if (!shouldEmit) continue;

        const agent: SubagentSummary = {
          id: child.id,
          source: 'native',
          agentKind: 'codex',
          ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
          ...(description ? { description } : {}),
          ...(model ? { model } : {}),
          ...(effectiveStatus ? { status: effectiveStatus } : {}),
          ...(message ? { message } : {}),
          ...(error ? { error } : {}),
          ...(isNew ? { startedAt: child.startedAt } : {}),
          updatedAt: base.timestamp,
        };
        events.push({
          ...base,
          type: 'subagent_updated',
          agent,
        });
      }
      return true;
    }

    if (itemType === 'subAgentActivity' || itemType === 'sub_agent_activity') {
      const agentThreadId = readFirstString(item, [
        'agentThreadId',
        'agent_thread_id',
        'threadId',
        'thread_id',
      ]);
      if (!agentThreadId || agentThreadId === this.externalSessionRef) {
        return true;
      }

      const kind = readFirstString(item, ['kind']) ?? 'started';
      const isStartActivity = kind === 'started';
      const existing = this.trackedSubagents.get(agentThreadId);
      const prevTitle = existing?.title ?? null;
      const prevRole = existing?.role ?? null;
      const prevModel = existing?.model ?? null;
      const rawStatus = mapCodexSubAgentActivityStatus(kind);
      const suppressNonTerminalStatus = Boolean(
        existing &&
          rawStatus &&
          !TERMINAL_CODEX_SUBAGENT_STATUSES.has(rawStatus) &&
          (TERMINAL_CODEX_SUBAGENT_STATUSES.has(existing.status) || existing.sawLiveLifecycle),
      );
      const effectiveStatus = suppressNonTerminalStatus ? undefined : rawStatus;
      const agentPath = sanitizeCodexSubagentText(
        readFirstString(item, [
          'agentPath',
          'agent_path',
          'title',
          'agentNickname',
          'agent_nickname',
        ]),
      );
      const role = readFirstString(item, ['agentRole', 'agent_role', 'role']);
      const model = sanitizeCodexSubagentText(readFirstString(item, ['model']));
      const rawMessage = sanitizeCodexSubagentText(readFirstString(item, ['message', 'summary']));
      const message = rawMessage ? truncateSubagentText(rawMessage) : undefined;
      const declaredParent = readFirstString(item, [
        'parentThreadId',
        'parent_thread_id',
        'senderThreadId',
        'sender_thread_id',
      ]);
      const candidateParentSubagentId = isStartActivity
        ? senderSubagentId ??
          (declaredParent && this.trackedSubagents.has(declaredParent) ? declaredParent : null)
        : null;

      const { child, isNew } = this.registerOrUpdateSubagent(agentThreadId, base.timestamp, {
        parentSubagentId: candidateParentSubagentId,
        title: agentPath ?? null,
        role: role ?? null,
        model: model ?? null,
        status: existing ? effectiveStatus : effectiveStatus ?? 'idle',
        message,
      });

      const emittedStatus = existing ? effectiveStatus : child.status;
      const shouldEmit =
        isNew ||
        emittedStatus !== undefined ||
        Boolean(agentPath && agentPath !== prevTitle) ||
        Boolean(role && role !== prevRole) ||
        Boolean(model && model !== prevModel) ||
        Boolean(message);
      if (!shouldEmit) {
        return true;
      }

      const agent: SubagentSummary = {
        id: child.id,
        source: 'native',
        agentKind: 'codex',
        ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
        ...(agentPath ? { title: agentPath } : {}),
        ...(role ? { role } : {}),
        ...(model ? { model } : {}),
        ...(emittedStatus ? { status: emittedStatus } : {}),
        ...(message ? { message } : {}),
        ...(isNew ? { startedAt: child.startedAt } : {}),
        updatedAt: base.timestamp,
      };
      events.push({
        ...base,
        type: 'subagent_updated',
        agent,
      });
      return true;
    }

    return false;
  }

  private handleJsonRpcNotification(
    method: string,
    params: Record<string, unknown>,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    if (method === 'thread/started') {
      const thread = isRecord(params.thread) ? params.thread : params;
      this.handleThreadStarted(thread, events, base);
      return;
    }

    const child = this.getRegisteredChild(params);
    if (child) {
      this.handleChildNotification(child, method, params, events, base);
      return;
    }

    if (method === 'turn/started') {
      this.ensureTurnStarted(events, base);
      return;
    }

    if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
      if (!isRecord(params.item)) return;
      this.ensureTurnStarted(events, base);
      if (method === 'item/started') {
        this.handleItemStarted(params.item, events, base);
      } else if (method === 'item/updated') {
        this.handleItemUpdated(params.item, events, base);
      } else {
        this.handleItemCompleted(params.item, events, base);
      }
      return;
    }

    if (method === 'turn/completed') {
      this.ensureTurnStarted(events, base);
      const turnObj = isRecord(params.turn) ? params.turn : {};
      const rawStatus = typeof turnObj.status === 'string' ? turnObj.status.toLowerCase() : 'completed';
      if (rawStatus === 'failed') {
        const errMsg =
          (typeof turnObj.error === 'string' && turnObj.error) ||
          (isRecord(turnObj.error) && typeof turnObj.error.message === 'string'
            ? turnObj.error.message
            : null) ||
          'Codex turn failed';
        this.errorMessage = errMsg;
        if (!this.emittedTurnTerminal) {
          this.emittedTurnTerminal = true;
          events.push({
            ...base,
            type: 'turn_failed',
            error: errMsg,
            recoverable: false,
          });
        }
        return;
      }
      if (this.diffFilesByPath.size > 0) {
        events.push({
          ...base,
          type: 'diff_summary',
          files: this.diffFiles,
          summary: `${this.diffFilesByPath.size} file(s) changed`,
        });
      }
      this.emittedTurnTerminal = true;
      events.push({
        ...base,
        type: 'turn_completed',
        finalText: this.finalText,
        externalSessionRef: this.externalSessionRef,
        toolActivityCount: this.toolActivityCount,
        durationMs: Math.max(0, Date.now() - this.startedAtMs),
      });
    }
  }

  private handleChildNotification(
    child: TrackedCodexSubagent,
    method: string,
    params: Record<string, unknown>,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    // Never let child telemetry/usage/errors overwrite parent turn state.
    if (
      method === 'thread/tokenUsage/updated' ||
      method === 'turn/diff/updated' ||
      method === 'thread/goal/updated' ||
      method === 'thread/goal/cleared' ||
      method === 'error'
    ) {
      return;
    }

    if (
      method === 'thread/status/changed' ||
      method.startsWith('turn/') ||
      method.startsWith('item/')
    ) {
      child.sawLiveLifecycle = true;
    }

    if (method === 'thread/status/changed') {
      const mapped = mapCodexThreadStatus(params.status, child.status);
      if (mapped && mapped !== child.status) {
        const restartedFromTerminal =
          TERMINAL_CODEX_SUBAGENT_STATUSES.has(child.status) &&
          !TERMINAL_CODEX_SUBAGENT_STATUSES.has(mapped);
        child.status = mapped;
        if (restartedFromTerminal) child.error = null;
        this.ensureTurnStarted(events, base);
        events.push({
          ...base,
          type: 'subagent_updated',
          agent: {
            id: child.id,
            source: 'native',
            agentKind: 'codex',
            ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
            status: mapped,
            ...(restartedFromTerminal ? { error: null } : {}),
            updatedAt: base.timestamp,
          },
        });
      }
      return;
    }

    if (method === 'thread/closed') {
      child.status = 'shutdown';
      this.ensureTurnStarted(events, base);
      events.push({
        ...base,
        type: 'subagent_updated',
        agent: {
          id: child.id,
          source: 'native',
          agentKind: 'codex',
          ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
          status: 'shutdown',
          updatedAt: base.timestamp,
        },
      });
      return;
    }

    if (method === 'turn/started') {
      child.status = 'running';
      child.error = null;
      this.ensureTurnStarted(events, base);
      events.push({
        ...base,
        type: 'subagent_updated',
        agent: {
          id: child.id,
          source: 'native',
          agentKind: 'codex',
          ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
          status: 'running',
          error: null,
          updatedAt: base.timestamp,
        },
      });
      return;
    }

    if (method === 'turn/completed' || method === 'turn/failed') {
      const turnObj = isRecord(params.turn) ? params.turn : {};
      const rawStatus =
        method === 'turn/failed'
          ? 'failed'
          : typeof turnObj.status === 'string'
            ? turnObj.status.toLowerCase()
            : 'completed';
      const failed = rawStatus === 'failed';
      const interrupted = rawStatus === 'interrupted';
      const status = failed ? 'errored' : interrupted ? 'interrupted' : 'completed';
      const errSource = turnObj.error ?? params.error;
      const errMsg = failed
        ? (typeof errSource === 'string' && errSource) ||
          (isRecord(errSource) && typeof errSource.message === 'string' ? errSource.message : null) ||
          (typeof params.message === 'string' ? params.message : null) ||
          'Subagent turn failed'
        : null;
      child.status = status;
      child.error = errMsg;
      this.ensureTurnStarted(events, base);
      events.push({
        ...base,
        type: 'subagent_updated',
        agent: {
          id: child.id,
          source: 'native',
          agentKind: 'codex',
          ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
          status,
          ...(failed && errMsg ? { error: truncateSubagentText(errMsg) } : {}),
          updatedAt: base.timestamp,
        },
      });
      return;
    }

    if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
      if (!isRecord(params.item)) return;
      this.ensureTurnStarted(events, base);
      if (this.handleCollabOrSubagentActivityItem(params.item, child.id, events, base)) {
        return;
      }
      const itemType = typeof params.item.type === 'string' ? params.item.type : '';
      if (
        method === 'item/completed' &&
        (itemType === 'agentMessage' || itemType === 'agent_message') &&
        typeof params.item.text === 'string' &&
        params.item.text.trim().length > 0
      ) {
        const cleanText = sanitizeCodexSubagentText(params.item.text);
        if (!cleanText) return;
        const message = truncateSubagentText(cleanText);
        child.message = message;
        events.push({
          ...base,
          type: 'subagent_updated',
          agent: {
            id: child.id,
            source: 'native',
            agentKind: 'codex',
            ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
            message,
            updatedAt: base.timestamp,
          },
        });
      }
    }
  }

  private ensureTurnStarted(
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    if (!this.emittedTurnStarted) {
      this.emittedTurnStarted = true;
      events.push({
        ...base,
        type: 'turn_started',
        agentKind: 'codex',
        externalSessionRef: this.externalSessionRef,
      });
    }
  }

  private emitAgentMessageDelta(
    itemId: string,
    fullText: string,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    if (!this.agentMessageTextById.has(itemId)) {
      this.agentMessageOrder.push(itemId);
      this.agentMessageTextById.set(itemId, '');
      if (this.hasEmittedAnyText && fullText.length > 0) {
        events.push({
          ...base,
          type: 'text_delta',
          delta: '\n\n',
        });
      }
    }

    const previous = this.agentMessageTextById.get(itemId) ?? '';
    if (fullText.length > previous.length && fullText.startsWith(previous)) {
      const delta = fullText.slice(previous.length);
      this.agentMessageTextById.set(itemId, fullText);
      if (delta.length > 0) {
        this.hasEmittedAnyText = true;
        events.push({
          ...base,
          type: 'text_delta',
          delta,
        });
      }
    } else if (fullText !== previous && fullText.length > 0) {
      this.agentMessageTextById.set(itemId, fullText);
      this.hasEmittedAnyText = true;
      events.push({
        ...base,
        type: 'text_delta',
        delta: fullText,
      });
    }
  }

  private handleItemStarted(
    item: Record<string, unknown>,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    if (this.handleCollabOrSubagentActivityItem(item, null, events, base)) {
      return;
    }

    const itemId = typeof item.id === 'string' ? item.id : `codex_${Date.now()}`;
    const itemType = typeof item.type === 'string' ? item.type : '';

    if (itemType === 'command_execution') {
      const command = typeof item.command === 'string' ? item.command : '';
      events.push({
        ...base,
        type: 'tool_call',
        toolCallId: itemId,
        toolName: 'command_execution',
        args: { command },
        summary: command ? `Run: ${command.slice(0, 140)}` : 'Execute command',
      });
    } else if (itemType === 'mcp_tool_call') {
      const server = typeof item.server === 'string' ? item.server : '';
      const tool = typeof item.tool === 'string' ? item.tool : 'mcp_tool';
      const toolName = server ? `${server}.${tool}` : tool;
      events.push({
        ...base,
        type: 'tool_call',
        toolCallId: itemId,
        toolName,
        args: item.arguments,
        summary: `MCP: ${toolName}`,
      });
    } else if (itemType === 'web_search') {
      const query = typeof item.query === 'string' ? item.query : '';
      events.push({
        ...base,
        type: 'tool_call',
        toolCallId: itemId,
        toolName: 'web_search',
        args: { query },
        summary: query ? `Search: ${query.slice(0, 120)}` : 'Web search',
      });
    } else if (itemType === 'file_change') {
      events.push({
        ...base,
        type: 'tool_call',
        toolCallId: itemId,
        toolName: 'file_change',
        args: item.changes,
        summary: 'Modify workspace files',
      });
    } else if (itemType === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
      events.push({
        ...base,
        type: 'thinking',
        text: item.text,
      });
    }
  }

  private handleItemUpdated(
    item: Record<string, unknown>,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    if (this.handleCollabOrSubagentActivityItem(item, null, events, base)) {
      return;
    }

    const itemId = typeof item.id === 'string' ? item.id : `codex_${Date.now()}`;
    const itemType = typeof item.type === 'string' ? item.type : '';

    if (itemType === 'agent_message' && typeof item.text === 'string') {
      this.emitAgentMessageDelta(itemId, item.text, events, base);
    } else if (itemType === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
      events.push({
        ...base,
        type: 'thinking',
        text: item.text,
      });
    }
  }

  private handleItemCompleted(
    item: Record<string, unknown>,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    if (this.handleCollabOrSubagentActivityItem(item, null, events, base)) {
      return;
    }

    const itemId = typeof item.id === 'string' ? item.id : `codex_${Date.now()}`;
    const itemType = typeof item.type === 'string' ? item.type : '';

    if (itemType === 'agent_message' && typeof item.text === 'string') {
      this.emitAgentMessageDelta(itemId, item.text, events, base);
      return;
    }

    if (itemType === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
      events.push({
        ...base,
        type: 'thinking',
        text: item.text,
      });
      return;
    }

    if (itemType === 'command_execution') {
      this.toolActivityCount += 1;
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
      const status = typeof item.status === 'string' ? item.status : '';
      const ok = exitCode !== null ? exitCode === 0 : status !== 'failed';
      const output =
        typeof item.aggregated_output === 'string'
          ? truncateOutput(item.aggregated_output)
          : undefined;
      events.push({
        ...base,
        type: 'tool_result',
        toolCallId: itemId,
        toolName: 'command_execution',
        ok,
        output,
        summary: exitCode !== null ? `exit=${exitCode}` : status || 'completed',
      });
      return;
    }

    if (itemType === 'mcp_tool_call') {
      this.toolActivityCount += 1;
      const server = typeof item.server === 'string' ? item.server : '';
      const tool = typeof item.tool === 'string' ? item.tool : 'mcp_tool';
      const toolName = server ? `${server}.${tool}` : tool;
      const status = typeof item.status === 'string' ? item.status : 'completed';
      const ok = status !== 'failed' && !item.error;
      const rawOutput =
        typeof item.result === 'string'
          ? item.result
          : item.result !== undefined
            ? JSON.stringify(item.result)
            : item.error !== undefined
              ? JSON.stringify(item.error)
              : undefined;
      events.push({
        ...base,
        type: 'tool_result',
        toolCallId: itemId,
        toolName,
        ok,
        output: rawOutput ? truncateOutput(rawOutput) : undefined,
        summary: `${toolName}: ${status}`,
      });
      return;
    }

    if (itemType === 'web_search') {
      this.toolActivityCount += 1;
      events.push({
        ...base,
        type: 'tool_result',
        toolCallId: itemId,
        toolName: 'web_search',
        ok: true,
        summary: 'Web search completed',
      });
      return;
    }

    if (itemType === 'file_change') {
      this.toolActivityCount += 1;
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const changedFiles: DiffFileEntry[] = [];
      for (const ch of changes) {
        if (isRecord(ch) && typeof ch.path === 'string' && ch.path.length > 0) {
          const entry: DiffFileEntry = {
            path: ch.path,
            status: normalizeDiffStatus(ch.kind ?? ch.status),
          };
          this.diffFilesByPath.set(entry.path, entry);
          changedFiles.push(entry);
        }
      }
      const status = typeof item.status === 'string' ? item.status : 'completed';
      events.push({
        ...base,
        type: 'tool_result',
        toolCallId: itemId,
        toolName: 'file_change',
        ok: status !== 'failed',
        summary: `${changedFiles.length} file(s) updated`,
      });
      return;
    }

    if (itemType === 'error' && typeof item.message === 'string') {
      this.errorMessage = item.message;
    }
  }
}

// Connector jobs can share a Codex home. Do not read personal summaries or
// make these jobs eligible for a later native memory extraction pass.
const DISABLE_NATIVE_MEMORIES = [
  '-c', 'features.memories=false',
  '-c', 'memories.use_memories=false',
  '-c', 'memories.generate_memories=false',
];

export function buildCodexTurnArgs(input: RunTurnInput): {
  args: string[];
  envOverrides: Record<string, string>;
} {
  const effort = input.effort ?? 'medium';
  const sandboxMode = input.sandboxMode ?? 'workspace-write';
  const envOverrides: Record<string, string> = {};
  const configArgs = [
    ...DISABLE_NATIVE_MEMORIES,
    '-c', `model_reasoning_effort="${escapeTomlString(effort)}"`,
  ];

  if (input.mcpGateway) {
    configArgs.push(
      '-c',
      `mcp_servers.tboat.url="${escapeTomlString(input.mcpGateway.url)}"`,
      '-c',
      'mcp_servers.tboat.bearer_token_env_var="TBOAT_MCP_TOKEN"',
    );
    envOverrides.TBOAT_MCP_TOKEN = input.mcpGateway.authToken;
    envOverrides.TBOAT_MCP_URL = input.mcpGateway.url;
  }

  if (input.externalSessionRef) {
    const args = [
      'exec',
      'resume',
      '--skip-git-repo-check',
      '--json',
      '-c',
      `sandbox_mode="${escapeTomlString(sandboxMode)}"`,
      ...configArgs,
    ];
    if (input.useWorktree) {
      args.push('--worktree');
    }
    args.push(input.externalSessionRef, '-');
    return { args, envOverrides };
  }

  const args = [
    'exec',
    '--skip-git-repo-check',
    '-C',
    input.workspacePath,
    '-s',
    sandboxMode,
    '--json',
    ...configArgs,
  ];
  if (input.useWorktree) {
    args.push('--worktree');
  }
  args.push('-');
  return { args, envOverrides };
}

export function buildCodexStructuredArgs(
  schemaFilePath: string,
  workspacePath: string,
  effort: 'low' | 'medium' = 'low',
): string[] {
  return [
    'exec',
    '--ephemeral',
    '--skip-git-repo-check',
    '-C',
    workspacePath,
    '-s',
    'read-only',
    ...DISABLE_NATIVE_MEMORIES,
    '-c',
    `model_reasoning_effort="${escapeTomlString(effort)}"`,
    '--output-schema',
    schemaFilePath,
    '--json',
    '-',
  ];
}

async function resolveExecutable(candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  try {
    const { stdout } = await execFileAsync('which', ['codex'], {
      timeout: 3000,
      env: buildAugmentedEnv(),
    });
    const resolved = stdout.trim();
    if (resolved) {
      return resolved;
    }
  } catch {
    // Not in PATH
  }
  return null;
}

export class CodexAdapter implements AgentAdapter {
  public readonly id = 'codex' as const;
  private readonly explicitBinaryPath?: string;
  private readonly codexHomeDir: string;
  private readonly codexAccountsDir?: string;

  constructor(options: CodexAdapterOptions = {}) {
    this.explicitBinaryPath = options.binaryPath;
    this.codexHomeDir = options.codexHomeDir?.trim()
      ? path.resolve(options.codexHomeDir.trim())
      : getStandaloneCodexHome();
    this.codexAccountsDir = options.codexAccountsDir;
  }

  private async resolveIsolationEnv(): Promise<Record<string, string>> {
    const prepared = await prepareIsolatedCodexHome(this.codexHomeDir, undefined, {
      codexAccountsDir: this.codexAccountsDir,
    });
    return { CODEX_HOME: prepared.codexHomeDir };
  }

  private async getBinaryPath(): Promise<string> {
    const candidates = [
      this.explicitBinaryPath ?? '',
      process.env.TBOAT_CODEX_BIN ?? '',
      '/usr/local/bin/codex',
      '/opt/homebrew/bin/codex',
    ];
    const resolved = await resolveExecutable(candidates);
    if (!resolved) {
      throw new Error('Codex CLI binary not found (checked TBOAT_CODEX_BIN, PATH, /usr/local/bin/codex)');
    }
    return resolved;
  }

  public async detectInstalled(): Promise<InstalledAgentInfo> {
    try {
      const binaryPath = await this.getBinaryPath();
      const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
        timeout: 5000,
        env: buildAugmentedEnv({ CODEX_HOME: this.codexHomeDir }),
      });
      const raw = `${stdout}\n${stderr}`.trim();
      const versionMatch = /(\d+\.\d+\.\d+[^\s]*)/.exec(raw);
      return {
        kind: 'codex',
        available: true,
        version: versionMatch ? versionMatch[1] : raw || null,
        binaryPath,
        supportsChat: true,
      };
    } catch {
      return {
        kind: 'codex',
        available: false,
        version: null,
        binaryPath: null,
        supportsChat: true,
      };
    }
  }

  public async runTurn(input: RunTurnInput): Promise<RunTurnResult> {
    const binaryPath = await this.getBinaryPath();
    const { args, envOverrides } = buildCodexTurnArgs(input);
    const isolationEnv = await this.resolveIsolationEnv();
    const enrichedPrompt = buildEnrichedTurnPrompt(input);
    const parser = new CodexJsonlParser({
      runId: input.runId,
      sessionId: input.sessionId,
      onUsage: input.onUsage,
    });
    parser.externalSessionRef = input.externalSessionRef ?? null;
    const startedAt = Date.now();

    const { exitCode, stderrText, aborted, timedOut } = await this.spawnAndStream({
      binaryPath,
      args,
      cwd: input.workspacePath,
      stdinText: enrichedPrompt,
      envOverrides: {
        ...isolationEnv,
        ...envOverrides,
      },
      timeoutMs: input.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
      signal: input.signal,
      onStdoutLine: (line) => {
        const events = parser.parseLine(line);
        for (const ev of events) {
          input.onEvent?.(ev);
        }
      },
    });

    const durationMs = Date.now() - startedAt;

    if (aborted || timedOut) {
      const reason = timedOut
        ? `Codex turn timed out after ${Math.round(durationMs / 1000)}s`
        : 'Codex turn aborted';
      if (!parser.hasTerminalEvent) {
        input.onEvent?.({
          runId: input.runId,
          sessionId: input.sessionId,
          timestamp: new Date().toISOString(),
          type: 'turn_failed',
          error: reason,
          code: timedOut ? 'TIMEOUT' : 'ABORTED',
          recoverable: true,
        });
      }
      throw new Error(reason);
    }

    if (exitCode !== 0 || (parser.errorMessage && !parser.finalText)) {
      const errMsg =
        parser.errorMessage ||
        stderrText.trim() ||
        `Codex CLI exited with code ${exitCode ?? 'unknown'}`;
      if (!parser.hasTerminalEvent) {
        input.onEvent?.({
          runId: input.runId,
          sessionId: input.sessionId,
          timestamp: new Date().toISOString(),
          type: 'turn_failed',
          error: errMsg,
          code: `EXIT_${exitCode ?? 'ERR'}`,
          recoverable: false,
        });
      }
      throw new Error(errMsg);
    }

    const finalText = parser.finalText;
    const diffFiles = parser.diffFiles;
    if (!parser.hasTerminalEvent) {
      input.onEvent?.({
        runId: input.runId,
        sessionId: input.sessionId,
        timestamp: new Date().toISOString(),
        type: 'turn_completed',
        finalText,
        externalSessionRef: parser.externalSessionRef,
        toolActivityCount: parser.toolActivityCount,
        durationMs,
      });
    }

    return {
      externalSessionRef: parser.externalSessionRef,
      finalText,
      toolActivityCount: parser.toolActivityCount,
      transcriptSummary: buildTranscriptSummary(finalText, parser.toolActivityCount, diffFiles),
      diffFiles,
      durationMs,
    };
  }

  public async runReadOnlyStructuredPrompt<T = unknown>(
    input: ReadOnlyStructuredPromptInput,
  ): Promise<ReadOnlyStructuredPromptResult<T>> {
    const binaryPath = await this.getBinaryPath();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-schema-'));
    const schemaPath = path.join(tmpDir, 'schema.json');
    const startedAt = Date.now();

    try {
      await writeFile(schemaPath, JSON.stringify(input.jsonSchema, null, 2), 'utf8');
      const workspacePath = input.workspacePath || tmpDir;
      const args = buildCodexStructuredArgs(schemaPath, workspacePath, input.effort ?? 'low');
      const parser = new CodexJsonlParser({
        runId: 'structured',
        sessionId: 'structured',
      });

      const isolationEnv = await this.resolveIsolationEnv();
      const { exitCode, stderrText, aborted, timedOut } = await this.spawnAndStream({
        binaryPath,
        args,
        cwd: workspacePath,
        stdinText: input.prompt,
        envOverrides: isolationEnv,
        timeoutMs: input.timeoutMs ?? DEFAULT_STRUCTURED_TIMEOUT_MS,
        signal: input.signal,
        onStdoutLine: (line) => {
          parser.parseLine(line);
        },
      });

      if (timedOut) {
        throw new Error('Codex structured prompt timed out');
      }
      if (aborted) {
        throw new Error('Codex structured prompt aborted');
      }
      if (exitCode !== 0 && !parser.finalText) {
        throw new Error(
          parser.errorMessage ||
            stderrText.trim() ||
            `Codex structured prompt exited with code ${exitCode ?? 'unknown'}`,
        );
      }

      const rawText = parser.finalText;
      const data = extractJsonFromText(rawText) as T;
      return {
        data,
        rawText,
        externalSessionRef: parser.externalSessionRef,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private spawnAndStream(opts: {
    binaryPath: string;
    args: string[];
    cwd: string;
    stdinText: string;
    envOverrides: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal;
    onStdoutLine: (line: string) => void;
  }): Promise<{
    exitCode: number | null;
    stderrText: string;
    aborted: boolean;
    timedOut: boolean;
  }> {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        resolve({ exitCode: null, stderrText: '', aborted: true, timedOut: false });
        return;
      }

      const child = spawn(opts.binaryPath, opts.args, {
        cwd: opts.cwd,
        env: buildAugmentedEnv(opts.envOverrides),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stderrText = '';
      let aborted = false;
      let timedOut = false;
      let settled = false;
      let forceKillTimer: NodeJS.Timeout | null = null;

      const splitter = createNdjsonLineSplitter(opts.onStdoutLine);

      const terminateChild = () => {
        if (child.killed) return;
        child.kill('SIGTERM');
        forceKillTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already exited
          }
        }, 3000);
        forceKillTimer.unref?.();
      };

      const onAbort = () => {
        aborted = true;
        terminateChild();
      };

      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, opts.timeoutMs);
      timeoutHandle.unref?.();

      const cleanup = () => {
        clearTimeout(timeoutHandle);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        opts.signal?.removeEventListener('abort', onAbort);
      };

      child.stdout.on('data', (chunk: Buffer) => {
        splitter.push(chunk);
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        if (stderrText.length < 16384) {
          stderrText += text;
        }
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        splitter.flush();
        resolve({
          exitCode: code,
          stderrText,
          aborted,
          timedOut,
        });
      });

      child.stdin.on('error', () => {
        // Ignore EPIPE if process exits before consuming stdin
      });
      child.stdin.end(opts.stdinText);
    });
  }
}
