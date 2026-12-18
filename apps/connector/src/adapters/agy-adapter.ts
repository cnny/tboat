import { spawn, execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isAgentKind, readTokenUsage } from '@tboat/protocol';
import type {
  AgentKind,
  CanonicalRunEvent,
  DiffFileEntry,
  InstalledAgentInfo,
  SubagentSummary,
} from '@tboat/protocol';
import { buildAugmentedEnv } from './env.js';
import { DEFAULT_AGY_APP_DATA_DIR } from './isolation.js';
import { getTboatHome } from '../daemon/config.js';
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

export interface AgyAdapterOptions {
  binaryPath?: string;
  agyGeminiDir?: string;
  agyAppDataDirName?: string;
  useFileTokenStorage?: boolean;
}

export function getStandaloneAgyGeminiDir(): string {
  return path.join(getTboatHome(), 'agent-runtime', 'agy-gemini');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SUBAGENT_MESSAGE_MAX_CHARS = 1000;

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

function extractClaudeParentToolUseId(meta: unknown): string | undefined {
  if (!isRecord(meta)) return undefined;
  const claudeMeta = isRecord(meta.claudeCode) ? meta.claudeCode : undefined;
  return (
    readFirstString(claudeMeta, ['parent_tool_use_id', 'parentToolUseId']) ??
    readFirstString(meta, ['parent_tool_use_id', 'parentToolUseId'])
  );
}

function extractAcpText(update: Record<string, unknown>): string {
  const content = update.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (isRecord(item) && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
    if (parts.length > 0) return parts.join('');
  }
  if (isRecord(content) && typeof content.text === 'string') {
    return content.text;
  }
  return readFirstString(update, ['text', 'message']) ?? '';
}

function extractAcpToolOutput(update: Record<string, unknown>): string | undefined {
  const rawOutput = isRecord(update.rawOutput) ? update.rawOutput : null;
  const fromRaw = readFirstString(rawOutput, [
    'combinedOutput',
    'combined_output',
    'stdout',
    'output',
    'content',
    'error',
  ]);
  if (fromRaw) return truncateOutput(fromRaw);
  if (rawOutput && Array.isArray(rawOutput.content)) {
    const parts: string[] = [];
    for (const item of rawOutput.content) {
      if (typeof item === 'string') parts.push(item);
      else if (isRecord(item) && typeof item.text === 'string') parts.push(item.text);
    }
    if (parts.length > 0) return truncateOutput(parts.join('\n'));
  }
  if (typeof update.rawOutput === 'string' && update.rawOutput.trim()) {
    return truncateOutput(update.rawOutput);
  }
  return undefined;
}

interface TrackedAcpSubagent {
  id: string;
  parentSubagentId: string | null;
  agentKind: AgentKind;
  title: string | null;
  description: string | null;
  role: string | null;
  model: string | null;
  cwd: string | null;
  status: string;
  message: string | null;
  error: string | null;
  synthetic: boolean;
  startedAt: string;
  bufferedText: string;
}

interface ParentToolCallMeta {
  title?: string;
  description?: string;
  role?: string;
  model?: string;
}

const FILE_EDIT_TOOL_NAMES = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
]);

export interface AgyParserContext {
  runId: string;
  sessionId: string;
  agentKind?: AgentKind;
  onUsage?: RunTurnInput['onUsage'];
  now?: () => string;
}

export class AgyStreamJsonParser {
  private readonly ctx: AgyParserContext;
  private readonly agentKind: AgentKind;
  private readonly now: () => string;
  private readonly startedToolSteps = new Set<string>();
  private readonly completedToolSteps = new Set<string>();
  private readonly diffFilesByPath = new Map<string, DiffFileEntry>();
  private readonly trackedSubagents = new Map<string, TrackedAcpSubagent>();
  private readonly parentToolMetaById = new Map<string, ParentToolCallMeta>();
  private emittedTurnStarted = false;
  private emittedTurnTerminal = false;
  private streamedText = '';
  private resultResponse: string | null = null;
  private readonly startedAtMs: number;

  public externalSessionRef: string | null = null;
  public toolActivityCount = 0;
  public errorMessage: string | null = null;
  public readonly nonJsonLines: string[] = [];

  constructor(ctx: AgyParserContext) {
    this.ctx = ctx;
    this.agentKind = ctx.agentKind ?? 'antigravity';
    this.now = ctx.now ?? (() => new Date().toISOString());
    this.startedAtMs = Date.now();
  }

  public get finalText(): string {
    return (this.resultResponse ?? this.streamedText).trim();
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

    if (typeof parsed.conversation_id === 'string' && parsed.conversation_id.length > 0) {
      this.externalSessionRef = parsed.conversation_id;
    }

    const eventType = typeof parsed.event === 'string' ? parsed.event : '';
    const method = typeof parsed.method === 'string' ? parsed.method : '';

    if (eventType === 'init') {
      if (!this.emittedTurnStarted) {
        this.emittedTurnStarted = true;
        events.push({
          ...base,
          type: 'turn_started',
          agentKind: this.agentKind,
          externalSessionRef: this.externalSessionRef,
        });
      }
      return events;
    }

    if (eventType === 'step_update' && isRecord(parsed.step_update)) {
      this.handleStepUpdate(parsed.step_update, events, base, parsed._meta);
      return events;
    }

    if (eventType === 'subagent_update') {
      const payload = isRecord(parsed.subagent_update)
        ? parsed.subagent_update
        : isRecord(parsed.subagent)
          ? parsed.subagent
          : parsed;
      this.handleAcpSubagentUpdate(payload, null, events, base);
      return events;
    }

    if (eventType === 'result' && isRecord(parsed.result)) {
      this.handleResult(parsed.result, events, base);
      return events;
    }

    // ACP JSON-RPC `session/update` notifications (or direct sessionUpdate envelopes)
    if (
      method === 'session/update' ||
      eventType === 'session/update' ||
      (!eventType && !method && typeof parsed.sessionUpdate === 'string')
    ) {
      const params = isRecord(parsed.params) ? parsed.params : parsed;
      const update = isRecord(params.update)
        ? params.update
        : typeof parsed.sessionUpdate === 'string'
          ? parsed
          : null;
      if (update && typeof update.sessionUpdate === 'string') {
        this.handleAcpSessionUpdate(params, update, events, base);
      }
      return events;
    }

    // Fallback: handle single-JSON `--output-format json` payload if passed through parser
    if (!eventType && !method && typeof parsed.status === 'string') {
      this.handleResult(parsed, events, base);
      return events;
    }

    return events;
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
        agentKind: this.agentKind,
        externalSessionRef: this.externalSessionRef,
      });
    }
  }

  private getOrCreateSyntheticSubagent(
    id: string,
    timestamp: string,
  ): { subagent: TrackedAcpSubagent; created: boolean } {
    const existing = this.trackedSubagents.get(id);
    if (existing) {
      return { subagent: existing, created: false };
    }
    const meta = this.parentToolMetaById.get(id);
    const created: TrackedAcpSubagent = {
      id,
      parentSubagentId: null,
      agentKind: this.agentKind,
      title: meta?.title ?? null,
      description: meta?.description ?? null,
      role: meta?.role ?? null,
      model: meta?.model ?? null,
      cwd: null,
      status: 'running',
      message: null,
      error: null,
      synthetic: true,
      startedAt: timestamp,
      bufferedText: '',
    };
    this.trackedSubagents.set(id, created);
    return { subagent: created, created: true };
  }

  private emitChildPatch(
    child: TrackedAcpSubagent,
    patch: Partial<SubagentSummary>,
    includeInitialFields: boolean,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    this.ensureTurnStarted(events, base);
    const agent: SubagentSummary = {
      id: child.id,
      source: 'native',
      agentKind: child.agentKind,
      ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
      ...(includeInitialFields
        ? {
            ...(child.title !== null ? { title: child.title } : {}),
            ...(child.description !== null ? { description: child.description } : {}),
            ...(child.role !== null ? { role: child.role } : {}),
            ...(child.model !== null ? { model: child.model } : {}),
            ...(child.cwd !== null ? { cwd: child.cwd } : {}),
            ...(child.status ? { status: child.status } : {}),
            startedAt: child.startedAt,
          }
        : {}),
      ...patch,
      updatedAt: base.timestamp,
    };
    events.push({
      ...base,
      type: 'subagent_updated',
      agent,
    });
  }

  private handleAcpSubagentUpdate(
    update: Record<string, unknown>,
    parentChild: TrackedAcpSubagent | null,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    const id = readFirstString(update, ['sessionId', 'subagentId', 'id']);
    if (!id || id === this.externalSessionRef) {
      return;
    }

    const explicitParentId = readFirstString(update, ['parentSubagentId', 'parentSessionId']);
    const parentSubagentId =
      parentChild?.id ??
      (explicitParentId && explicitParentId !== this.externalSessionRef && explicitParentId !== id
        ? explicitParentId
        : undefined);

    const rawAgentKind = readFirstString(update, ['agentKind', 'agentType']);
    const resolvedAgentKind: AgentKind =
      rawAgentKind && isAgentKind(rawAgentKind) ? rawAgentKind : this.agentKind;

    const stateObj = isRecord(update.state) ? update.state : null;
    const rawState =
      readFirstString(stateObj, ['state', 'status']) ??
      (typeof update.state === 'string' && update.state.trim() ? update.state.trim() : undefined) ??
      readFirstString(update, ['status']);
    const stopReason =
      readFirstString(stateObj, ['stopReason', 'stop_reason']) ??
      readFirstString(update, ['stopReason', 'stop_reason']);
    const hasStateField = 'state' in update || 'status' in update;
    const status =
      rawState === 'idle'
        ? (stopReason ?? 'idle')
        : (rawState ?? (hasStateField ? 'unknown' : undefined));

    const isErrorStatus = status === 'error' || status === 'errored' || status === 'failed';
    const error =
      readFirstString(stateObj, ['error']) ??
      readFirstString(update, ['error']) ??
      (isErrorStatus
        ? (readFirstString(stateObj, ['message', 'reason']) ??
          readFirstString(update, ['message', 'reason']))
        : undefined);
    const rawMessage = isErrorStatus
      ? undefined
      : (readFirstString(update, ['message']) ?? readFirstString(stateObj, ['message']));
    const message = rawMessage ? truncateSubagentText(rawMessage) : undefined;

    const hasTitle = 'title' in update;
    const title = hasTitle
      ? typeof update.title === 'string'
        ? update.title
        : null
      : undefined;
    const hasDescription = 'description' in update;
    const description = hasDescription
      ? typeof update.description === 'string'
        ? update.description
        : null
      : undefined;
    const hasRole =
      'role' in update ||
      'subagentRole' in update ||
      'subagent_type' in update ||
      'subagentType' in update ||
      'agentRole' in update;
    const role = hasRole
      ? (readFirstString(update, ['role', 'subagentRole', 'subagent_type', 'subagentType', 'agentRole']) ??
        null)
      : undefined;
    const hasModel = 'model' in update;
    const model = hasModel ? (readFirstString(update, ['model']) ?? null) : undefined;
    const hasCwd = 'cwd' in update;
    const cwd = hasCwd ? (typeof update.cwd === 'string' ? update.cwd : null) : undefined;

    let tracked = this.trackedSubagents.get(id);
    const isNew = !tracked;
    if (!tracked) {
      tracked = {
        id,
        parentSubagentId: parentSubagentId ?? null,
        agentKind: resolvedAgentKind,
        title: title ?? null,
        description: description ?? null,
        role: role ?? null,
        model: model ?? null,
        cwd: cwd ?? null,
        status: status ?? 'running',
        message: message ?? null,
        error: error ?? null,
        synthetic: false,
        startedAt: base.timestamp,
        bufferedText: '',
      };
      this.trackedSubagents.set(id, tracked);
    } else {
      if (parentSubagentId !== undefined) tracked.parentSubagentId = parentSubagentId;
      if (rawAgentKind && isAgentKind(rawAgentKind)) tracked.agentKind = rawAgentKind;
      if (title !== undefined) tracked.title = title;
      if (description !== undefined) tracked.description = description;
      if (role !== undefined) tracked.role = role;
      if (model !== undefined) tracked.model = model;
      if (cwd !== undefined) tracked.cwd = cwd;
      if (status !== undefined) tracked.status = status;
      if (message !== undefined) tracked.message = message;
      if (error !== undefined) tracked.error = error;
    }

    const patch: Partial<SubagentSummary> = {
      ...(parentSubagentId !== undefined ? { parentSubagentId } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(status !== undefined ? { status } : isNew ? { status: tracked.status } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(isNew ? { startedAt: tracked.startedAt } : {}),
    };
    this.emitChildPatch(tracked, patch, false, events, base);
  }

  private handleAcpSessionUpdate(
    params: Record<string, unknown>,
    update: Record<string, unknown>,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    if (!kind) return;

    const notifSessionId = readFirstString(params, ['sessionId']);
    if (!this.externalSessionRef && notifSessionId && !this.trackedSubagents.has(notifSessionId)) {
      this.externalSessionRef = notifSessionId;
    }

    const isParentNotif =
      !notifSessionId || !this.externalSessionRef || notifSessionId === this.externalSessionRef;

    let childTarget: TrackedAcpSubagent | null = null;
    let newlyRegisteredSynthetic = false;

    if (!isParentNotif) {
      // Strictly isolate active turn from unregistered/forked sessions: only registered subagents route here.
      childTarget = notifSessionId ? (this.trackedSubagents.get(notifSessionId) ?? null) : null;
      if (!childTarget) return;
    } else {
      // Claude-agent-acp compatibility: route parent-session updates tagged with
      // `_meta.claudeCode.parent_tool_use_id` into a synthetic child subagent summary.
      const parentToolUseId =
        extractClaudeParentToolUseId(update._meta) ?? extractClaudeParentToolUseId(params._meta);
      if (parentToolUseId && parentToolUseId !== this.externalSessionRef) {
        const res = this.getOrCreateSyntheticSubagent(parentToolUseId, base.timestamp);
        childTarget = res.subagent;
        newlyRegisteredSynthetic = res.created;
      }
    }

    if (kind === 'subagent_update') {
      this.handleAcpSubagentUpdate(update, childTarget, events, base);
      return;
    }

    // Parent-only metadata/usage notifications must never leak from child sessions.
    if (
      kind === 'usage_update' ||
      kind === 'config_option_update' ||
      kind === 'current_mode_update' ||
      kind === 'available_commands_update'
    ) {
      return;
    }

    if (kind === 'state_update') {
      if (!childTarget) return;
      const stateObj = isRecord(update.state) ? update.state : null;
      const rawState =
        readFirstString(stateObj, ['state', 'status']) ??
        (typeof update.state === 'string' && update.state.trim() ? update.state.trim() : undefined) ??
        readFirstString(update, ['status']);
      const stopReason =
        readFirstString(stateObj, ['stopReason', 'stop_reason']) ??
        readFirstString(update, ['stopReason', 'stop_reason']);
      const status = rawState === 'idle' ? (stopReason ?? 'idle') : rawState;
      const isErrorStatus = status === 'error' || status === 'errored' || status === 'failed';
      const error =
        readFirstString(stateObj, ['error']) ??
        readFirstString(update, ['error']) ??
        (isErrorStatus
          ? (readFirstString(stateObj, ['message', 'reason']) ??
            readFirstString(update, ['message', 'reason']))
          : undefined);
      if (status) childTarget.status = status;
      if (error) childTarget.error = error;
      if (status || error || newlyRegisteredSynthetic) {
        this.emitChildPatch(
          childTarget,
          {
            ...(status ? { status } : {}),
            ...(error ? { error } : {}),
          },
          newlyRegisteredSynthetic,
          events,
          base,
        );
      }
      return;
    }

    if (kind === 'session_info_update') {
      if (!childTarget) return;
      const title = readFirstString(update, ['title']);
      if (title) childTarget.title = title;
      if (title || newlyRegisteredSynthetic) {
        this.emitChildPatch(
          childTarget,
          { ...(title ? { title } : {}) },
          newlyRegisteredSynthetic,
          events,
          base,
        );
      }
      return;
    }

    if (kind === 'session_message' || kind === 'session_message_chunk') {
      const text = extractAcpText(update);
      if (childTarget) {
        let summary: string | undefined;
        if (kind === 'session_message_chunk') {
          if (text) childTarget.bufferedText += text;
          summary = childTarget.bufferedText
            ? truncateSubagentText(childTarget.bufferedText)
            : undefined;
        } else {
          childTarget.bufferedText = '';
          summary = text ? truncateSubagentText(text) : undefined;
        }
        if (summary) childTarget.message = summary;
        if (summary || newlyRegisteredSynthetic) {
          this.emitChildPatch(
            childTarget,
            { ...(summary ? { message: summary } : {}) },
            newlyRegisteredSynthetic,
            events,
            base,
          );
        }
      } else if (kind === 'session_message' && text) {
        const senderId = readFirstString(update, ['senderSessionId', 'fromSessionId']);
        const senderChild = senderId ? this.trackedSubagents.get(senderId) : undefined;
        if (senderChild) {
          const summary = truncateSubagentText(text);
          senderChild.message = summary;
          this.emitChildPatch(senderChild, { message: summary }, false, events, base);
        }
      }
      return;
    }

    if (kind === 'agent_message_chunk') {
      const delta = extractAcpText(update);
      if (childTarget) {
        if (delta) childTarget.bufferedText += delta;
        const summary = childTarget.bufferedText
          ? truncateSubagentText(childTarget.bufferedText)
          : undefined;
        if (summary) childTarget.message = summary;
        if (summary || newlyRegisteredSynthetic) {
          this.emitChildPatch(
            childTarget,
            { ...(summary ? { message: summary } : {}) },
            newlyRegisteredSynthetic,
            events,
            base,
          );
        }
        return;
      }
      if (delta) {
        this.ensureTurnStarted(events, base);
        this.streamedText += delta;
        events.push({
          ...base,
          type: 'text_delta',
          delta,
        });
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const delta = extractAcpText(update);
      if (childTarget) {
        const summary =
          delta && !childTarget.bufferedText ? truncateSubagentText(delta) : undefined;
        if (summary) childTarget.message = summary;
        if (summary || newlyRegisteredSynthetic) {
          this.emitChildPatch(
            childTarget,
            { ...(summary ? { message: summary } : {}) },
            newlyRegisteredSynthetic,
            events,
            base,
          );
        }
        return;
      }
      if (delta) {
        this.ensureTurnStarted(events, base);
        events.push({
          ...base,
          type: 'thinking',
          text: delta,
        });
      }
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = readFirstString(update, ['toolCallId', 'id']) ?? `acp_tool_${Date.now()}`;
      const rawInput = isRecord(update.rawInput) ? update.rawInput : undefined;
      const rawTitle = readFirstString(update, ['title']);
      const rawKind = readFirstString(update, ['kind']);
      const rawToolName = readFirstString(update, ['name']);
      const toolName =
        rawToolName ??
        (rawKind && rawKind !== 'other' ? rawKind : undefined) ??
        rawTitle ??
        rawKind ??
        'tool';
      const status = readFirstString(update, ['status']);
      const statusLower = status?.toLowerCase();

      if (childTarget) {
        const label = rawTitle ?? toolName;
        const summary =
          statusLower &&
          statusLower !== 'in_progress' &&
          statusLower !== 'running' &&
          statusLower !== 'pending'
            ? `${label}: ${statusLower}`
            : label;
        const truncated = truncateSubagentText(summary);
        childTarget.message = truncated;
        this.emitChildPatch(
          childTarget,
          { message: truncated },
          newlyRegisteredSynthetic,
          events,
          base,
        );
        return;
      }

      this.ensureTurnStarted(events, base);
      const taskTitle = readFirstString(rawInput, ['description', 'title']) ?? rawTitle;
      const taskDescription = readFirstString(rawInput, ['prompt']);
      const taskRole = readFirstString(rawInput, ['subagent_type', 'subagentType', 'role']);
      const taskModel = readFirstString(rawInput, ['model']);
      if (taskTitle || taskDescription || taskRole || taskModel) {
        const prev = this.parentToolMetaById.get(toolCallId);
        this.parentToolMetaById.set(toolCallId, {
          title: taskTitle ?? prev?.title,
          description: taskDescription ?? prev?.description,
          role: taskRole ?? prev?.role,
          model: taskModel ?? prev?.model,
        });
      }

      if (!this.startedToolSteps.has(toolCallId)) {
        this.startedToolSteps.add(toolCallId);
        events.push({
          ...base,
          type: 'tool_call',
          toolCallId,
          toolName,
          args: rawInput,
          summary: rawTitle ?? this.summarizeToolCall(toolName, rawInput),
        });
      }

      const isTerminal =
        statusLower === 'completed' ||
        statusLower === 'done' ||
        statusLower === 'failed' ||
        statusLower === 'error' ||
        statusLower === 'cancelled' ||
        statusLower === 'canceled';
      if (isTerminal && !this.completedToolSteps.has(toolCallId)) {
        this.completedToolSteps.add(toolCallId);
        this.toolActivityCount += 1;
        const ok = statusLower === 'completed' || statusLower === 'done';
        const output = extractAcpToolOutput(update);
        this.recordEditedFileIfApplicable(toolName, rawInput);
        events.push({
          ...base,
          type: 'tool_result',
          toolCallId,
          toolName,
          ok,
          output,
          summary: output ? output.slice(0, 140) : `${toolName}: ${statusLower}`,
        });

        const syntheticChild = this.trackedSubagents.get(toolCallId);
        if (syntheticChild?.synthetic) {
          const childStatus = ok
            ? 'completed'
            : statusLower === 'cancelled' || statusLower === 'canceled'
              ? 'cancelled'
              : 'errored';
          syntheticChild.status = childStatus;
          if (!ok && output) syntheticChild.error = truncateSubagentText(output);
          else if (ok && output) {
            syntheticChild.message = truncateSubagentText(output);
          }
          this.emitChildPatch(
            syntheticChild,
            {
              status: childStatus,
              ...(ok && output ? { message: truncateSubagentText(output) } : {}),
              ...(!ok && output ? { error: truncateSubagentText(output) } : {}),
            },
            false,
            events,
            base,
          );
        }
      }
      return;
    }

    if (kind === 'plan' && childTarget) {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      let activeStep: string | undefined;
      let completedCount = 0;
      let totalCount = 0;
      for (const entry of entries) {
        if (!isRecord(entry) || typeof entry.content !== 'string' || !entry.content.trim()) {
          continue;
        }
        totalCount += 1;
        const st = typeof entry.status === 'string' ? entry.status : '';
        if (st === 'completed') completedCount += 1;
        if (!activeStep && (st === 'in_progress' || st === 'inProgress')) {
          activeStep = entry.content.trim();
        }
      }
      const summary = activeStep
        ? truncateSubagentText(activeStep)
        : totalCount > 0
          ? `${completedCount}/${totalCount} plan steps completed`
          : undefined;
      if (summary) childTarget.message = summary;
      if (summary || newlyRegisteredSynthetic) {
        this.emitChildPatch(
          childTarget,
          { ...(summary ? { message: summary } : {}) },
          newlyRegisteredSynthetic,
          events,
          base,
        );
      }
    }
  }

  private handleStepUpdate(
    step: Record<string, unknown>,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
    outerMeta?: unknown,
  ): void {
    if (typeof step.conversation_id === 'string' && step.conversation_id.length > 0) {
      this.externalSessionRef = step.conversation_id;
    }
    this.ensureTurnStarted(events, base);

    const stepType = typeof step.step_type === 'string' ? step.step_type : '';
    const state = typeof step.state === 'string' ? step.state : '';
    const stepIndex =
      typeof step.step_index === 'number' ? String(step.step_index) : `${Date.now()}`;

    if (stepType === 'subagent_update' || stepType === 'subagent') {
      const payload = isRecord(step.subagent_update)
        ? step.subagent_update
        : isRecord(step.subagent)
          ? step.subagent
          : step;
      this.handleAcpSubagentUpdate(payload, null, events, base);
      return;
    }

    const parentToolUseId =
      extractClaudeParentToolUseId(step._meta) ?? extractClaudeParentToolUseId(outerMeta);
    if (parentToolUseId && parentToolUseId !== this.externalSessionRef) {
      const { subagent: child, created } = this.getOrCreateSyntheticSubagent(
        parentToolUseId,
        base.timestamp,
      );
      let summary: string | undefined;
      if (stepType === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
        child.bufferedText += step.text_delta;
        summary = truncateSubagentText(child.bufferedText);
      } else if ((stepType === 'thinking' || stepType === 'thought') && !child.bufferedText) {
        const text =
          (typeof step.text_delta === 'string' ? step.text_delta : null) ??
          (typeof step.thinking_delta === 'string' ? step.thinking_delta : null) ??
          (typeof step.text === 'string' ? step.text : null);
        if (text) summary = truncateSubagentText(text);
      } else if (stepType === 'tool') {
        const toolInfo = isRecord(step.tool_info) ? step.tool_info : null;
        const toolName =
          (typeof step.tool_name === 'string' ? step.tool_name : null) ??
          (toolInfo && typeof toolInfo.name === 'string' ? toolInfo.name : null) ??
          'tool';
        summary = truncateSubagentText(
          state ? `${toolName}: ${state.toLowerCase()}` : toolName,
        );
      }
      if (summary) child.message = summary;
      if (summary || created) {
        this.emitChildPatch(
          child,
          { ...(summary ? { message: summary } : {}) },
          created,
          events,
          base,
        );
      }
      return;
    }

    if (stepType === 'thinking' || stepType === 'thought') {
      const text =
        (typeof step.text_delta === 'string' ? step.text_delta : null) ??
        (typeof step.thinking_delta === 'string' ? step.thinking_delta : null) ??
        (typeof step.text === 'string' ? step.text : null);
      if (text && text.length > 0) {
        events.push({
          ...base,
          type: 'thinking',
          text,
        });
      }
      return;
    }

    if (stepType === 'agent_response') {
      if (typeof step.thinking_delta === 'string' && step.thinking_delta.length > 0) {
        events.push({
          ...base,
          type: 'thinking',
          text: step.thinking_delta,
        });
      }
      if (typeof step.text_delta === 'string' && step.text_delta.length > 0) {
        this.streamedText += step.text_delta;
        events.push({
          ...base,
          type: 'text_delta',
          delta: step.text_delta,
        });
      }
      return;
    }

    if (stepType === 'tool') {
      const toolInfo = isRecord(step.tool_info) ? step.tool_info : null;
      const toolName =
        (typeof step.tool_name === 'string' ? step.tool_name : null) ??
        (toolInfo && typeof toolInfo.name === 'string' ? toolInfo.name : null) ??
        'tool';
      const toolCallId = `agy_step_${stepIndex}`;
      const params = toolInfo?.parameters;

      if (!this.startedToolSteps.has(toolCallId)) {
        this.startedToolSteps.add(toolCallId);
        events.push({
          ...base,
          type: 'tool_call',
          toolCallId,
          toolName,
          args: params,
          summary: this.summarizeToolCall(toolName, params),
        });
      }

      if (
        (state === 'DONE' || state === 'FAILED' || state === 'ERROR' || state === 'CANCELLED') &&
        !this.completedToolSteps.has(toolCallId)
      ) {
        this.completedToolSteps.add(toolCallId);
        this.toolActivityCount += 1;
        const ok = state === 'DONE';
        const output =
          toolInfo && typeof toolInfo.output === 'string'
            ? truncateOutput(toolInfo.output)
            : toolInfo && typeof toolInfo.error === 'string'
              ? truncateOutput(toolInfo.error)
              : undefined;

        this.recordEditedFileIfApplicable(toolName, params);

        events.push({
          ...base,
          type: 'tool_result',
          toolCallId,
          toolName,
          ok,
          output,
          summary: output ? output.slice(0, 140) : `${toolName}: ${state.toLowerCase()}`,
        });
      }
    }
  }

  private handleResult(
    result: Record<string, unknown>,
    events: CanonicalRunEvent[],
    base: { runId: string; sessionId: string; timestamp: string },
  ): void {
    // result.usage already includes all step_update usage for this invocation.
    this.ctx.onUsage?.(readTokenUsage(result.usage));
    if (typeof result.conversation_id === 'string' && result.conversation_id.length > 0) {
      this.externalSessionRef = result.conversation_id;
    }
    this.ensureTurnStarted(events, base);

    const status = typeof result.status === 'string' ? result.status.toUpperCase() : 'SUCCESS';
    if (typeof result.response === 'string') {
      this.resultResponse = result.response;
    }

    if (status === 'SUCCESS') {
      if (this.diffFilesByPath.size > 0) {
        events.push({
          ...base,
          type: 'diff_summary',
          files: this.diffFiles,
          summary: `${this.diffFilesByPath.size} file(s) changed`,
        });
      }
      const durationMs =
        typeof result.duration_seconds === 'number'
          ? Math.round(result.duration_seconds * 1000)
          : Math.max(0, Date.now() - this.startedAtMs);
      this.emittedTurnTerminal = true;
      events.push({
        ...base,
        type: 'turn_completed',
        finalText: this.finalText,
        externalSessionRef: this.externalSessionRef,
        toolActivityCount: this.toolActivityCount,
        durationMs,
      });
    } else {
      const errMsg =
        (typeof result.error === 'string' ? result.error : null) ??
        (typeof result.message === 'string' ? result.message : null) ??
        `Antigravity CLI finished with status ${status}`;
      this.errorMessage = errMsg;
      this.emittedTurnTerminal = true;
      events.push({
        ...base,
        type: 'turn_failed',
        error: errMsg,
        code: status,
        recoverable: false,
      });
    }
  }

  private summarizeToolCall(toolName: string, params: unknown): string {
    if (isRecord(params)) {
      const filePath =
        (typeof params.Path === 'string' ? params.Path : null) ??
        (typeof params.TargetFile === 'string' ? params.TargetFile : null) ??
        (typeof params.AbsolutePath === 'string' ? params.AbsolutePath : null);
      if (filePath) {
        return `${toolName}: ${path.basename(filePath)}`;
      }
      if (typeof params.CommandLine === 'string') {
        return `${toolName}: ${params.CommandLine.slice(0, 120)}`;
      }
    }
    return toolName;
  }

  private recordEditedFileIfApplicable(toolName: string, params: unknown): void {
    if (!FILE_EDIT_TOOL_NAMES.has(toolName) || !isRecord(params)) {
      return;
    }
    const filePath =
      (typeof params.Path === 'string' ? params.Path : null) ??
      (typeof params.TargetFile === 'string' ? params.TargetFile : null);
    if (!filePath) return;

    const status: DiffFileEntry['status'] =
      toolName === 'write_file' || toolName === 'write_to_file' ? 'added' : 'modified';
    this.diffFilesByPath.set(filePath, { path: filePath, status });
  }
}

export function buildAgyTurnArgs(
  input: RunTurnInput,
  enrichedPrompt: string,
): {
  args: string[];
  envOverrides: Record<string, string>;
} {
  const effort = input.effort ?? 'medium';
  const sandboxMode = input.sandboxMode ?? 'workspace-write';
  const args: string[] = [];

  if (input.externalSessionRef) {
    args.push('--conversation', input.externalSessionRef);
  }

  if (sandboxMode === 'read-only') {
    args.push('--mode', 'plan', '--sandbox');
  } else {
    args.push('--mode', 'accept-edits', '--sandbox');
  }

  args.push('--effort', effort, '--output-format', 'stream-json');

  // IMPORTANT: In `agy`, `-p` consumes the immediately following token as the prompt value.
  // Always pass `-p` LAST so no subsequent flags are misinterpreted as the prompt.
  args.push('-p', enrichedPrompt);

  const envOverrides: Record<string, string> = {};
  if (input.mcpGateway) {
    envOverrides.TBOAT_MCP_URL = input.mcpGateway.url;
    envOverrides.TBOAT_MCP_TOKEN = input.mcpGateway.authToken;
    // agy print mode has no per-turn MCP registration. Never edit the user's global mcp_config.json.
    const suffix = path.extname(fileURLToPath(import.meta.url));
    envOverrides.TBOAT_MCP_CALLER = fileURLToPath(new URL(`./agy-mcp-tool${suffix}`, import.meta.url));
  }

  return { args, envOverrides };
}

export function buildAgyStructuredArgs(
  schemaFilePath: string,
  prompt: string,
  effort: 'low' | 'medium' = 'low',
): string[] {
  return [
    '--mode',
    'plan',
    '--effort',
    effort,
    '--sandbox',
    '--output-format',
    'json',
    '--json-schema',
    schemaFilePath,
    '-p',
    prompt,
  ];
}

async function resolveAgyExecutable(candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try next
    }
  }
  try {
    const { stdout } = await execFileAsync('which', ['agy'], {
      timeout: 3000,
      env: buildAugmentedEnv(),
    });
    const resolved = stdout.trim();
    if (resolved) return resolved;
  } catch {
    // Not on PATH
  }
  return null;
}

export class AgyAdapter implements AgentAdapter {
  public readonly id = 'antigravity' as const;
  private readonly explicitBinaryPath?: string;
  private readonly runtimeArgs: string[];
  private readonly useFileTokenStorage: boolean;

  constructor(options: AgyAdapterOptions = {}) {
    this.explicitBinaryPath = options.binaryPath;
    this.useFileTokenStorage = Boolean(options.useFileTokenStorage);
    const geminiDir = path.resolve(options.agyGeminiDir?.trim() || getStandaloneAgyGeminiDir());
    if (geminiDir === path.join(os.homedir(), '.gemini')) {
      throw new Error('TBoat requires a separate Antigravity directory.');
    }
    // The print CLI only accepts underscore spellings. Keep -p and its value last.
    this.runtimeArgs = [
      '--gemini_dir', geminiDir,
      '--app_data_dir', options.agyAppDataDirName || DEFAULT_AGY_APP_DATA_DIR,
    ];
  }

  private async getBinaryPath(): Promise<string> {
    const candidates = [
      this.explicitBinaryPath ?? '',
      process.env.TBOAT_AGY_BIN ?? '',
      path.join(os.homedir(), '.local/bin/agy'),
      '/usr/local/bin/agy',
      '/opt/homebrew/bin/agy',
    ];
    const resolved = await resolveAgyExecutable(candidates);
    if (!resolved) {
      throw new Error('Antigravity CLI (agy) binary not found (checked TBOAT_AGY_BIN, ~/.local/bin/agy, PATH)');
    }
    return resolved;
  }

  public async detectInstalled(): Promise<InstalledAgentInfo> {
    try {
      const binaryPath = await this.getBinaryPath();
      const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
        timeout: 5000,
        env: buildAugmentedEnv(),
      });
      const raw = `${stdout}\n${stderr}`.trim();
      const versionMatch = /(\d+\.\d+\.\d+[^\s]*)/.exec(raw);
      return {
        kind: 'antigravity',
        available: true,
        version: versionMatch ? versionMatch[1] : raw || null,
        binaryPath,
        supportsChat: true,
      };
    } catch {
      return {
        kind: 'antigravity',
        available: false,
        version: null,
        binaryPath: null,
        supportsChat: true,
      };
    }
  }

  public async runTurn(input: RunTurnInput): Promise<RunTurnResult> {
    const binaryPath = await this.getBinaryPath();
    const enrichedPrompt = buildEnrichedTurnPrompt(input, { includeMcpEnvHint: true });
    const { args, envOverrides } = buildAgyTurnArgs(input, enrichedPrompt);
    const parser = new AgyStreamJsonParser({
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
      envOverrides,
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
        ? `Antigravity turn timed out after ${Math.round(durationMs / 1000)}s`
        : 'Antigravity turn aborted';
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
        `Antigravity CLI exited with code ${exitCode ?? 'unknown'}`;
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
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-agy-schema-'));
    const schemaPath = path.join(tmpDir, 'schema.json');
    const startedAt = Date.now();

    try {
      await writeFile(schemaPath, JSON.stringify(input.jsonSchema, null, 2), 'utf8');
      const workspacePath = input.workspacePath || tmpDir;
      const args = buildAgyStructuredArgs(schemaPath, input.prompt, input.effort ?? 'low');

      const stdoutLines: string[] = [];
      const { exitCode, stderrText, aborted, timedOut } = await this.spawnAndStream({
        binaryPath,
        args,
        cwd: workspacePath,
        envOverrides: {},
        timeoutMs: input.timeoutMs ?? DEFAULT_STRUCTURED_TIMEOUT_MS,
        signal: input.signal,
        onStdoutLine: (line) => {
          stdoutLines.push(line);
        },
      });

      if (timedOut) {
        throw new Error('Antigravity structured prompt timed out');
      }
      if (aborted) {
        throw new Error('Antigravity structured prompt aborted');
      }

      const rawStdout = stdoutLines.join('\n').trim();
      if (exitCode !== 0 && !rawStdout) {
        throw new Error(
          stderrText.trim() ||
            `Antigravity structured prompt exited with code ${exitCode ?? 'unknown'}`,
        );
      }

      // Parse the JSON envelope (skipping any non-JSON warning lines)
      let envelope: Record<string, unknown> | null = null;
      for (let i = stdoutLines.length - 1; i >= 0; i -= 1) {
        try {
          const candidate = JSON.parse(stdoutLines[i]);
          if (isRecord(candidate)) {
            envelope = candidate;
            break;
          }
        } catch {
          // Skip warning line
        }
      }

      if (!envelope) {
        const parsed = extractJsonFromText(rawStdout);
        if (isRecord(parsed)) {
          envelope = parsed;
        }
      }

      if (!envelope) {
        throw new Error(`Unable to parse Antigravity JSON response: ${rawStdout.slice(0, 200)}`);
      }

      const conversationId =
        typeof envelope.conversation_id === 'string' ? envelope.conversation_id : null;
      const responseText =
        typeof envelope.response === 'string' ? envelope.response : rawStdout;

      if (envelope.structured_output !== undefined && envelope.structured_output !== null) {
        return {
          data: envelope.structured_output as T,
          rawText: responseText,
          externalSessionRef: conversationId,
          durationMs: Date.now() - startedAt,
        };
      }

      const data = extractJsonFromText(responseText) as T;
      return {
        data,
        rawText: responseText,
        externalSessionRef: conversationId,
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

      const child = spawn(opts.binaryPath, [...this.runtimeArgs, ...opts.args], {
        cwd: opts.cwd,
        env: buildAugmentedEnv(this.useFileTokenStorage
          ? { ...opts.envOverrides, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', GEMINI_API_KEY: '', AGY_ADC_AUTH: '' }
          : opts.envOverrides),
        stdio: ['ignore', 'pipe', 'pipe'],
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
    });
  }
}
