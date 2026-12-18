import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CanonicalRunEventSchema, type CanonicalRunEvent } from '@tboat/protocol';
import {
  buildAugmentedEnv,
  buildAugmentedPath,
  detectInstalledAgents,
} from '../src/adapters/index.js';
import {
  AgyStreamJsonParser,
  buildAgyStructuredArgs,
  buildAgyTurnArgs,
} from '../src/adapters/agy-adapter.js';
import {
  CodexJsonlParser,
  buildCodexStructuredArgs,
  buildCodexTurnArgs,
} from '../src/adapters/codex-adapter.js';
import {
  createNdjsonLineSplitter,
  extractJsonFromText,
} from '../src/adapters/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

describe('NDJSON splitter & JSON extractor', () => {
  it('handles partial chunk boundaries, CRLF, and trailing lines', () => {
    const lines: string[] = [];
    const splitter = createNdjsonLineSplitter((line) => lines.push(line));
    splitter.push('{"a":1}\r\n{"b":');
    splitter.push('2}\n\n{"c":3}');
    splitter.flush();
    assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('extracts JSON from plain, fenced, and prose-wrapped output', () => {
    assert.deepEqual(extractJsonFromText('{"ok":true}'), { ok: true });
    assert.deepEqual(
      extractJsonFromText('Here is the result:\n```json\n{"status":"ok","answer":42}\n```'),
      { status: 'ok', answer: 42 },
    );
    assert.deepEqual(
      extractJsonFromText('Result -> {"decision":"none","reason":"trivial"} done.'),
      { decision: 'none', reason: 'trivial' },
    );
  });
});

describe('CodexJsonlParser (golden fixture)', () => {
  it('parses real Codex JSONL stream into valid CanonicalRunEvents', async () => {
    const raw = await readFile(path.join(FIXTURES_DIR, 'codex-turn.jsonl'), 'utf8');
    const parser = new CodexJsonlParser({
      runId: 'run-codex-1',
      sessionId: 'sess-1',
      now: () => '2026-12-07T14:00:00.000Z',
    });

    const events: CanonicalRunEvent[] = [];
    const splitter = createNdjsonLineSplitter((line) => {
      events.push(...parser.parseLine(line));
    });

    // Feed in awkward small chunks to prove chunk-boundary resilience
    for (let i = 0; i < raw.length; i += 37) {
      splitter.push(raw.slice(i, i + 37));
    }
    splitter.flush();

    // Every emitted event must conform to @tboat/protocol CanonicalRunEventSchema
    for (const ev of events) {
      assert.doesNotThrow(() => CanonicalRunEventSchema.parse(ev));
    }

    assert.equal(parser.externalSessionRef, '01a250c9-2fb7-7991-bd8c-a6ba50c08fae');
    assert.equal(parser.toolActivityCount, 2);
    assert.equal(parser.nonJsonLines.length, 1);
    assert.match(parser.finalText, /hello tboat/);
    assert.equal(parser.diffFiles.length, 1);
    assert.equal(parser.diffFiles[0]?.path, 'src/hello.ts');
    assert.equal(parser.diffFiles[0]?.status, 'added');

    const types = events.map((e) => e.type);
    assert.ok(types.includes('turn_started'));
    assert.ok(types.includes('thinking'));
    assert.ok(types.includes('text_delta'));
    assert.ok(types.includes('tool_call'));
    assert.ok(types.includes('tool_result'));
    assert.ok(types.includes('diff_summary'));
    assert.equal(types[types.length - 1], 'turn_completed');
  });

  it('constructs clean per-invocation MCP args for new & resumed Codex turns', () => {
    const fresh = buildCodexTurnArgs({
      runId: 'r1',
      sessionId: 's1',
      workspacePath: '/tmp/ws',
      prompt: 'hi',
      useWorktree: true,
      mcpGateway: { url: 'http://localhost:3100/mcp', authToken: 'tok-123' },
    });
    assert.equal(fresh.args[0], 'exec');
    assert.ok(fresh.args.includes('--worktree'));
    assert.ok(fresh.args.includes('mcp_servers.tboat.url="http://localhost:3100/mcp"'));
    assert.ok(fresh.args.includes('mcp_servers.tboat.bearer_token_env_var="TBOAT_MCP_TOKEN"'));
    assert.equal(fresh.envOverrides.TBOAT_MCP_TOKEN, 'tok-123');
    assert.equal(fresh.args[fresh.args.length - 1], '-');

    const resumed = buildCodexTurnArgs({
      runId: 'r2',
      sessionId: 's1',
      workspacePath: '/tmp/ws',
      prompt: 'follow up',
      externalSessionRef: 'thread-abc',
    });
    assert.deepEqual(resumed.args.slice(0, 2), ['exec', 'resume']);
    assert.equal(resumed.args[resumed.args.length - 2], 'thread-abc');
    assert.equal(resumed.args[resumed.args.length - 1], '-');

    const structured = buildCodexStructuredArgs('/tmp/s.json', '/tmp/ws', 'low');
    assert.ok(structured.includes('--ephemeral'));
    assert.ok(structured.includes('read-only'));
    assert.ok(structured.includes('--output-schema'));
  });

  it('parses Codex thread/started (thread_spawn), collabAgentToolCall, subAgentActivity, and child lifecycle without polluting parent turn', () => {
    let usageCalls = 0;
    const parser = new CodexJsonlParser({
      runId: 'run-codex-sub',
      sessionId: 'sess-codex-sub',
      now: () => '2026-12-16T10:00:00.000Z',
      onUsage: () => {
        usageCalls += 1;
      },
    });

    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-parent' }),
      JSON.stringify({ type: 'turn.started' }),
      // Non-spawn / forked threads must be ignored and never overwrite externalSessionRef
      JSON.stringify({
        method: 'thread/started',
        params: { thread: { id: 'thread-compact', source: { subAgent: 'compact' } } },
      }),
      JSON.stringify({
        method: 'thread/started',
        params: { thread: { id: 'thread-mem', source: { subAgent: 'memory_consolidation' } } },
      }),
      JSON.stringify({
        method: 'thread/started',
        params: { thread: { id: 'thread-review', source: { subAgent: 'review' } } },
      }),
      JSON.stringify({
        method: 'thread/started',
        params: {
          thread: {
            id: 'thread-fork',
            forkedFromId: 'thread-parent',
            source: { subAgent: { thread_spawn: { parent_thread_id: 'thread-parent' } } },
          },
        },
      }),
      JSON.stringify({
        method: 'thread/started',
        params: {
          thread: {
            id: 'thread-stray',
            source: { subAgent: { thread_spawn: { parent_thread_id: 'thread-unrelated' } } },
          },
        },
      }),
      // Valid spawned child thread
      JSON.stringify({
        method: 'thread/started',
        params: {
          thread: {
            id: 'thread-child-1',
            model: 'gpt-5.4',
            cwd: '/tmp/ws',
            status: { type: 'active', activeFlags: [] },
            source: {
              subAgent: {
                thread_spawn: {
                  parent_thread_id: 'thread-parent',
                  agent_nickname: 'Explorer',
                  agent_role: 'explorer',
                },
              },
            },
          },
        },
      }),
      // collabAgentToolCall (camelCase app-server shape)
      JSON.stringify({
        type: 'item.started',
        item: {
          id: 'item-collab-1',
          type: 'collabAgentToolCall',
          tool: 'spawnAgent',
          prompt: 'Verify protocol schema',
          model: 'gpt-5.4',
          receiverThreadIds: ['thread-child-2'],
          agentsStates: {
            'thread-child-2': { status: 'running', message: 'Reading events.ts' },
          },
        },
      }),
      // collab_agent_tool_call (snake_case exec JSONL shape)
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item-collab-2',
          type: 'collab_agent_tool_call',
          tool: 'wait',
          agents_states: {
            'thread-child-2': { status: 'completed', message: 'Schema looks valid' },
          },
        },
      }),
      // subAgentActivity (camelCase & snake_case)
      JSON.stringify({
        type: 'item.started',
        item: {
          id: 'item-act-1',
          type: 'subAgentActivity',
          agentThreadId: 'thread-child-3',
          kind: 'started',
          agentPath: 'src/adapters',
          model: 'gpt-5.4',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item-act-2',
          type: 'sub_agent_activity',
          agent_thread_id: 'thread-child-3',
          kind: 'interrupted',
        },
      }),
      // Child thread status transition -> requires_action
      JSON.stringify({
        method: 'thread/status/changed',
        params: {
          threadId: 'thread-child-1',
          status: { type: 'active', activeFlags: ['waitingOnApproval'] },
        },
      }),
      // Nested grandchild spawned from child thread
      JSON.stringify({
        method: 'item/started',
        params: {
          threadId: 'thread-child-1',
          item: {
            id: 'item-nested-1',
            type: 'collabAgentToolCall',
            tool: 'spawnAgent',
            prompt: 'Inspect helper',
            receiverThreadIds: ['thread-grandchild-1'],
          },
        },
      }),
      // Child agentMessage summary must NOT pollute parent finalText
      JSON.stringify({
        method: 'item/completed',
        params: {
          threadId: 'thread-child-1',
          item: { id: 'child-msg-1', type: 'agentMessage', text: 'Child findings ready' },
        },
      }),
      // Child tokenUsage must be ignored
      JSON.stringify({
        method: 'thread/tokenUsage/updated',
        params: { threadId: 'thread-child-1', usage: { input_tokens: 999, output_tokens: 10 } },
      }),
      // Child turn/completed must NOT terminate parent turn
      JSON.stringify({
        method: 'turn/completed',
        params: { threadId: 'thread-child-1', turn: { id: 'child-turn-1', status: 'completed' } },
      }),
      JSON.stringify({
        method: 'thread/closed',
        params: { threadId: 'thread-child-1' },
      }),
      // Parent answer & terminal completion
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'parent-msg-1', type: 'agent_message', text: 'Parent final answer' },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 100, output_tokens: 20 },
      }),
    ];

    const events: CanonicalRunEvent[] = [];
    for (const line of lines) {
      events.push(...parser.parseLine(line));
    }

    for (const ev of events) {
      assert.doesNotThrow(() => CanonicalRunEventSchema.parse(ev));
    }

    assert.equal(parser.externalSessionRef, 'thread-parent');
    assert.equal(parser.finalText, 'Parent final answer');
    assert.equal(parser.toolActivityCount, 0);
    assert.equal(parser.hasTerminalEvent, true);
    assert.equal(usageCalls, 1);

    const subEvents = events.filter((e) => e.type === 'subagent_updated');
    const seenIds = new Set(subEvents.map((e) => e.agent.id));
    assert.deepEqual(
      Array.from(seenIds).sort(),
      ['thread-child-1', 'thread-child-2', 'thread-child-3', 'thread-grandchild-1'],
    );

    const child1Events = subEvents.filter((e) => e.agent.id === 'thread-child-1');
    assert.equal(child1Events[0]?.agent.title, 'Explorer');
    assert.equal(child1Events[0]?.agent.role, 'explorer');
    assert.equal(child1Events[0]?.agent.model, 'gpt-5.4');
    assert.equal(child1Events[0]?.agent.cwd, '/tmp/ws');
    assert.equal(child1Events[0]?.agent.status, 'running');
    assert.ok(child1Events.some((e) => e.agent.status === 'requires_action'));
    assert.ok(child1Events.some((e) => e.agent.message === 'Child findings ready'));
    assert.ok(child1Events.some((e) => e.agent.status === 'completed'));
    assert.ok(child1Events.some((e) => e.agent.status === 'shutdown'));

    const child2Events = subEvents.filter((e) => e.agent.id === 'thread-child-2');
    assert.equal(child2Events[0]?.agent.description, 'Verify protocol schema');
    assert.equal(child2Events[0]?.agent.status, 'running');
    assert.equal(child2Events[0]?.agent.message, 'Reading events.ts');
    assert.equal(child2Events[1]?.agent.status, 'completed');
    assert.equal(child2Events[1]?.agent.message, 'Schema looks valid');

    const child3Events = subEvents.filter((e) => e.agent.id === 'thread-child-3');
    assert.equal(child3Events[0]?.agent.title, 'src/adapters');
    assert.equal(child3Events[0]?.agent.status, 'running');
    assert.equal(child3Events[1]?.agent.status, 'interrupted');

    const grandchild = subEvents.find((e) => e.agent.id === 'thread-grandchild-1');
    assert.equal(grandchild?.agent.parentSubagentId, 'thread-child-1');
    assert.equal(grandchild?.agent.status, 'pendingInit');

    const textDeltas = events.filter((e) => e.type === 'text_delta');
    assert.equal(textDeltas.length, 1);
    assert.equal(textDeltas[0]?.delta, 'Parent final answer');
    assert.equal(events.filter((e) => e.type === 'turn_completed').length, 1);
  });

  it('prevents sibling interacted/sendInput/followupTask from corrupting parentSubagentId, flipping terminal child back to running, or leaking Fernet ciphertext', () => {
    const cipherPaddedSingle = 'gAAAAABn8x7kL9pQ2rS4tU6vW8xY0zA1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tU=';
    const cipherPaddedDouble = 'gAAAAABn8x7kL9pQ2rS4tU6vW8xY0zA1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tU==';
    const cipherTruncatedEllipsis = 'gAAAAABn8x7kL9pQ2rS4tU6vW8xY0zA1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tU…';
    const cipherTruncatedDots = 'gAAAAABn8x7kL9pQ2rS4tU6vW8xY0zA1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tU...';
    const parser = new CodexJsonlParser({
      runId: 'run-codex-sib',
      sessionId: 'sess-codex-sib',
      now: () => '2026-12-16T10:30:00.000Z',
    });

    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-parent' }),
      JSON.stringify({ type: 'turn.started' }),
      // Register two top-level siblings
      JSON.stringify({
        method: 'thread/started',
        params: {
          thread: {
            id: 'thread-preview',
            name: '/root/preview_vue',
            status: { type: 'active', activeFlags: [] },
            source: { subAgent: { thread_spawn: { parent_thread_id: 'thread-parent' } } },
          },
        },
      }),
      JSON.stringify({
        method: 'thread/started',
        params: {
          thread: {
            id: 'thread-mcp',
            name: '/root/mcp_verify',
            status: { type: 'active', activeFlags: [] },
            source: { subAgent: { thread_spawn: { parent_thread_id: 'thread-parent' } } },
          },
        },
      }),
      // thread-preview runs and completes via live lifecycle
      JSON.stringify({
        method: 'turn/started',
        params: { threadId: 'thread-preview', turn: { id: 'pv-1' } },
      }),
      JSON.stringify({
        method: 'turn/completed',
        params: { threadId: 'thread-preview', turn: { id: 'pv-1', status: 'completed' } },
      }),
      // Sibling thread-mcp emits interacted + sendInput + followupTask targeting completed thread-preview
      JSON.stringify({
        method: 'item/started',
        params: {
          threadId: 'thread-mcp',
          item: {
            id: 'sib-act-1',
            type: 'subAgentActivity',
            agentThreadId: 'thread-preview',
            kind: 'interacted',
            agentPath: '/root/preview_vue',
            message: cipherTruncatedEllipsis,
          },
        },
      }),
      JSON.stringify({
        method: 'item/completed',
        params: {
          threadId: 'thread-mcp',
          item: {
            id: 'sib-send-1',
            type: 'collabAgentToolCall',
            tool: 'sendInput',
            prompt: cipherPaddedSingle,
            receiverThreadIds: ['thread-preview'],
            agentsStates: {
              'thread-preview': { status: 'running', message: cipherPaddedDouble },
            },
          },
        },
      }),
      JSON.stringify({
        method: 'item/completed',
        params: {
          threadId: 'thread-mcp',
          item: {
            id: 'sib-send-2',
            type: 'collabAgentToolCall',
            tool: 'sendInput',
            prompt: cipherTruncatedDots,
            receiverThreadIds: ['thread-preview'],
            agentsStates: {
              'thread-preview': { status: 'running', message: cipherTruncatedDots },
            },
          },
        },
      }),
      JSON.stringify({
        method: 'item/completed',
        params: {
          threadId: 'thread-mcp',
          item: {
            id: 'sib-follow-1',
            type: 'collabAgentToolCall',
            tool: 'followupTask',
            receiverThreadIds: ['thread-preview'],
            agentsStates: {
              'thread-preview': { status: 'running', message: 'Clean summary' },
            },
          },
        },
      }),
      // Real live turn/started on thread-preview still transitions it to running
      JSON.stringify({
        method: 'turn/started',
        params: { threadId: 'thread-preview', turn: { id: 'pv-2' } },
      }),
      JSON.stringify({
        method: 'turn/completed',
        params: { threadId: 'thread-preview', turn: { id: 'pv-2', status: 'completed' } },
      }),
    ];

    const events: CanonicalRunEvent[] = [];
    for (const line of lines) {
      events.push(...parser.parseLine(line));
    }

    for (const ev of events) {
      assert.doesNotThrow(() => CanonicalRunEventSchema.parse(ev));
    }

    const previewEvents = events.filter(
      (e): e is Extract<CanonicalRunEvent, { type: 'subagent_updated' }> =>
        e.type === 'subagent_updated' && e.agent.id === 'thread-preview',
    );
    assert.equal(
      previewEvents.some((e) => Boolean(e.agent.parentSubagentId)),
      false,
      'Completed sibling must not be reparented under messaging sibling',
    );
    assert.equal(
      previewEvents.some(
        (e) =>
          Boolean(e.agent.message?.includes('gAAAAAB')) ||
          Boolean(e.agent.description?.includes('gAAAAAB')),
      ),
      false,
      'Fernet ciphertext must be stripped in connector CodexJsonlParser',
    );
    // Status transitions: initial running -> turn/started running -> turn/completed completed
    // -> Clean summary update (NO status regression!) -> pv-2 turn/started running -> pv-2 completed
    const statuses = previewEvents.map((e) => e.agent.status);
    assert.deepEqual(statuses, ['running', 'running', 'completed', undefined, 'running', 'completed']);
    assert.equal(previewEvents[3]?.agent.message, 'Clean summary');
  });
});

describe('AgyStreamJsonParser (golden fixture)', () => {
  it('parses real Agy stream-json output into valid CanonicalRunEvents', async () => {
    const raw = await readFile(path.join(FIXTURES_DIR, 'agy-turn.jsonl'), 'utf8');
    const parser = new AgyStreamJsonParser({
      runId: 'run-agy-1',
      sessionId: 'sess-2',
      now: () => '2026-12-07T14:00:00.000Z',
    });

    const events: CanonicalRunEvent[] = [];
    const splitter = createNdjsonLineSplitter((line) => {
      events.push(...parser.parseLine(line));
    });

    for (let i = 0; i < raw.length; i += 41) {
      splitter.push(raw.slice(i, i + 41));
    }
    splitter.flush();

    for (const ev of events) {
      assert.doesNotThrow(() => CanonicalRunEventSchema.parse(ev));
    }

    assert.equal(parser.externalSessionRef, 'fe914193-094b-4940-b15a-2ccc8fccf30e');
    assert.equal(parser.toolActivityCount, 2);
    assert.equal(parser.nonJsonLines.length, 1);
    assert.equal(parser.finalText, 'The exact content of note.txt is: hello agy world');
    assert.equal(parser.diffFiles.length, 1);
    assert.equal(parser.diffFiles[0]?.path, '/tmp/tboat_agy_ws/note.txt');
    assert.equal(parser.diffFiles[0]?.status, 'modified');

    const types = events.map((e) => e.type);
    assert.equal(types[0], 'turn_started');
    assert.ok(types.includes('text_delta'));
    assert.ok(types.includes('tool_call'));
    assert.ok(types.includes('tool_result'));
    assert.ok(types.includes('diff_summary'));
    assert.equal(types[types.length - 1], 'turn_completed');
  });

  it('handles failed Agy result status cleanly', () => {
    const parser = new AgyStreamJsonParser({
      runId: 'run-fail',
      sessionId: 'sess-fail',
    });
    const evs = parser.parseLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-err',
          status: 'FAILED',
          error: 'Sandbox denied execution',
        },
      }),
    );
    const terminal = evs.find((e) => e.type === 'turn_failed');
    assert.ok(terminal);
    assert.equal(parser.errorMessage, 'Sandbox denied execution');
  });

  it('places -p <prompt> last in agy args and supports --conversation resume', () => {
    const fresh = buildAgyTurnArgs(
      {
        runId: 'r1',
        sessionId: 's1',
        workspacePath: '/tmp/ws',
        prompt: 'hello',
        mcpGateway: { url: 'http://localhost:3100/mcp', authToken: 'tok-xyz' },
      },
      'enriched prompt',
    );
    assert.equal(fresh.args[fresh.args.length - 2], '-p');
    assert.equal(fresh.args[fresh.args.length - 1], 'enriched prompt');
    assert.ok(fresh.args.includes('--mode'));
    assert.ok(fresh.args.includes('accept-edits'));
    assert.ok(!fresh.args.includes('--settings'));
    assert.equal(fresh.envOverrides.TBOAT_MCP_TOKEN, 'tok-xyz');

    const resumed = buildAgyTurnArgs(
      {
        runId: 'r2',
        sessionId: 's1',
        workspacePath: '/tmp/ws',
        prompt: 'again',
        externalSessionRef: 'conv-123',
        sandboxMode: 'read-only',
      },
      'again',
    );
    assert.deepEqual(resumed.args.slice(0, 2), ['--conversation', 'conv-123']);
    assert.ok(resumed.args.includes('plan'));

    const structured = buildAgyStructuredArgs('/tmp/schema.json', 'extract', 'low');
    assert.equal(structured[structured.length - 2], '-p');
    assert.equal(structured[structured.length - 1], 'extract');
    assert.ok(structured.includes('--json-schema'));
    assert.ok(structured.includes('--sandbox'));
  });

  it('parses ACP subagent_update, nested grandchild, and child session/update summaries without polluting parent turn', () => {
    let usageCalls = 0;
    const parser = new AgyStreamJsonParser({
      runId: 'run-acp-sub',
      sessionId: 'sess-acp-sub',
      now: () => '2026-12-16T10:00:00.000Z',
      onUsage: () => {
        usageCalls += 1;
      },
    });

    const lines = [
      JSON.stringify({ event: 'init', conversation_id: 'parent-acp-1' }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'parent-acp-1',
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'Parent intro.',
        },
      }),
      // Register child subagent via ACP `subagent_update`
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'parent-acp-1',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 'child-acp-1',
            title: 'Auditor',
            description: 'Inspect auth middleware',
            role: 'reviewer',
            model: 'gemini-2.5-pro',
            cwd: '/tmp/ws',
            state: { state: 'running' },
          },
        },
      }),
      // Nested grandchild spawned by child-acp-1
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'child-acp-1',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 'grandchild-acp-1',
            title: 'Helper',
            state: { state: 'running' },
          },
        },
      }),
      // Child session_info_update, thinking, message chunks, tool call, and ignored usage_update
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'child-acp-1',
          update: { sessionUpdate: 'session_info_update', title: 'Auth Auditor' },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'child-acp-1',
          update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'Checking tokens' } },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'child-acp-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Checked ' } },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'child-acp-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { text: 'tokens.' } },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'child-acp-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'child-tc-1',
            name: 'read_file',
            title: 'Read auth.ts',
            status: 'completed',
          },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'child-acp-1',
          update: { sessionUpdate: 'usage_update', used: 5000, size: 100000 },
        },
      }),
      // Unregistered / abandoned fork session must be dropped completely
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'abandoned-fork-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Leaked fork text' } },
        },
      }),
      // Child state_update -> idle with stopReason maps to stopReason
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'child-acp-1',
          update: { sessionUpdate: 'state_update', state: { state: 'idle', stopReason: 'end_turn' } },
        },
      }),
      // Parent session_message referencing senderSessionId
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'parent-acp-1',
          update: {
            sessionUpdate: 'session_message',
            senderSessionId: 'child-acp-1',
            content: { text: 'Audit complete: 0 issues' },
          },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'parent-acp-1',
          status: 'SUCCESS',
          duration_seconds: 1.2,
          usage: { input_tokens: 100, output_tokens: 25 },
        },
      }),
    ];

    const events: CanonicalRunEvent[] = [];
    for (const line of lines) {
      events.push(...parser.parseLine(line));
    }

    for (const ev of events) {
      assert.doesNotThrow(() => CanonicalRunEventSchema.parse(ev));
    }

    assert.equal(parser.externalSessionRef, 'parent-acp-1');
    assert.equal(parser.finalText, 'Parent intro.');
    assert.equal(parser.toolActivityCount, 0);
    assert.equal(usageCalls, 1);

    assert.equal(events.filter((e) => e.type === 'thinking').length, 0);
    assert.equal(events.filter((e) => e.type === 'tool_call').length, 0);
    assert.equal(events.filter((e) => e.type === 'text_delta').length, 1);

    const subEvents = events.filter((e) => e.type === 'subagent_updated');
    assert.equal(
      subEvents.some((e) => e.agent.id === 'abandoned-fork-1'),
      false,
    );

    const child1Events = subEvents.filter((e) => e.agent.id === 'child-acp-1');
    assert.equal(child1Events[0]?.agent.title, 'Auditor');
    assert.equal(child1Events[0]?.agent.description, 'Inspect auth middleware');
    assert.equal(child1Events[0]?.agent.role, 'reviewer');
    assert.equal(child1Events[0]?.agent.model, 'gemini-2.5-pro');
    assert.equal(child1Events[0]?.agent.cwd, '/tmp/ws');
    assert.equal(child1Events[0]?.agent.status, 'running');
    assert.ok(child1Events.some((e) => e.agent.title === 'Auth Auditor'));
    assert.ok(child1Events.some((e) => e.agent.message === 'Checked tokens.'));
    assert.ok(child1Events.some((e) => e.agent.message === 'Read auth.ts: completed'));
    assert.ok(child1Events.some((e) => e.agent.status === 'end_turn'));
    assert.ok(child1Events.some((e) => e.agent.message === 'Audit complete: 0 issues'));

    const grandchild = subEvents.find((e) => e.agent.id === 'grandchild-acp-1');
    assert.equal(grandchild?.agent.parentSubagentId, 'child-acp-1');
    assert.equal(grandchild?.agent.title, 'Helper');
  });

  it('routes Claude _meta.claudeCode.parent_tool_use_id updates into synthetic subagent summaries', () => {
    const parser = new AgyStreamJsonParser({
      runId: 'run-claude-sub',
      sessionId: 'sess-claude-sub',
      agentKind: 'claude',
      now: () => '2026-12-16T10:05:00.000Z',
    });

    const lines = [
      // Parent Task/Agent tool call supplies metadata for the synthetic subagent
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'claude-parent-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'toolu_task_1',
            name: 'Agent',
            title: 'Explore connector',
            rawInput: {
              description: 'Inspect connector adapters',
              prompt: 'Check ACP and Codex parsers',
              subagent_type: 'Explore',
              model: 'claude-sonnet',
            },
          },
        },
      }),
      // Child message chunk tagged with _meta.claudeCode.parent_tool_use_id
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'claude-parent-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { text: 'Scanning adapters...' },
            _meta: { claudeCode: { parent_tool_use_id: 'toolu_task_1' } },
          },
        },
      }),
      // Child nested tool call tagged with parent_tool_use_id must NOT emit parent tool_call
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'claude-parent-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'toolu_inner_1',
            name: 'read_file',
            title: 'Read agy-adapter.ts',
            _meta: { claudeCode: { parent_tool_use_id: 'toolu_task_1' } },
          },
        },
      }),
      // Parent tool_call_update completes the Task tool and marks synthetic subagent completed
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'claude-parent-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'toolu_task_1',
            name: 'Agent',
            status: 'completed',
            rawOutput: { output: 'Both adapters support subagents' },
          },
        },
      }),
      // Parent text chunk remains clean
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'claude-parent-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { text: 'Summary from parent.' },
          },
        },
      }),
    ];

    const events: CanonicalRunEvent[] = [];
    for (const line of lines) {
      events.push(...parser.parseLine(line));
    }

    for (const ev of events) {
      assert.doesNotThrow(() => CanonicalRunEventSchema.parse(ev));
    }

    assert.equal(parser.finalText, 'Summary from parent.');
    assert.equal(parser.toolActivityCount, 1);
    assert.equal(events.filter((e) => e.type === 'tool_call').length, 1);
    assert.equal(events.filter((e) => e.type === 'tool_result').length, 1);
    assert.equal(events.filter((e) => e.type === 'text_delta').length, 1);

    const subEvents = events.filter((e) => e.type === 'subagent_updated');
    assert.equal(subEvents.length, 3);
    assert.equal(subEvents[0]?.agent.id, 'toolu_task_1');
    assert.equal(subEvents[0]?.agent.agentKind, 'claude');
    assert.equal(subEvents[0]?.agent.title, 'Inspect connector adapters');
    assert.equal(subEvents[0]?.agent.description, 'Check ACP and Codex parsers');
    assert.equal(subEvents[0]?.agent.role, 'Explore');
    assert.equal(subEvents[0]?.agent.model, 'claude-sonnet');
    assert.equal(subEvents[0]?.agent.status, 'running');
    assert.equal(subEvents[0]?.agent.message, 'Scanning adapters...');

    assert.equal(subEvents[1]?.agent.message, 'Read agy-adapter.ts');
    assert.equal(subEvents[2]?.agent.status, 'completed');
    assert.equal(subEvents[2]?.agent.message, 'Both adapters support subagents');
  });
});

describe('macOS GUI PATH augmentation', () => {
  it('prepends Homebrew, /usr/local/bin, and ~/.local/bin with deduplication', () => {
    const augmented = buildAugmentedPath('/usr/bin:/bin:/usr/local/bin', '/Users/demo');
    const parts = augmented.split(path.delimiter);
    assert.equal(parts[0], '/usr/local/bin');
    assert.equal(parts[1], '/opt/homebrew/bin');
    assert.equal(parts[2], path.join('/Users/demo', '.local', 'bin'));
    assert.equal(parts.filter((p) => p === '/usr/local/bin').length, 1);
    assert.ok(parts.includes('/usr/bin'));
    assert.ok(parts.includes('/bin'));

    const env = buildAugmentedEnv(
      { TBOAT_MCP_TOKEN: 'secret' },
      { PATH: '/usr/bin:/bin' },
      '/Users/demo',
    );
    assert.equal(env.TBOAT_MCP_TOKEN, 'secret');
    assert.ok(env.PATH?.startsWith('/usr/local/bin'));
  });

  it('detectInstalledAgents works even with minimal macOS GUI PATH (/usr/bin:/bin)', async () => {
    const prevPath = process.env.PATH;
    process.env.PATH = '/usr/bin:/bin';
    try {
      const detected = await detectInstalledAgents();
      assert.equal(detected.length, 2);
      const kinds = detected.map((a) => a.kind).sort();
      assert.deepEqual(kinds, ['antigravity', 'codex']);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });
});
