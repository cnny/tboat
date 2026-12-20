import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { isSafeAutoApproveWorkbenchMcpToolCall } from '../src/main/agents/agy-adapter.js'
import { buildStaticSessionStartRequirementBoardGuidance } from '../src/main/agents/engine.js'
import { buildBotSystemPrompt } from '../src/main/requirements/requirement-bot.js'
import { StageNoteStore } from '../src/main/requirements/stage-note-store.js'
import {
  STAGE_NOTE_TURN_CHECK,
  WORKBENCH_MCP_TOOLS,
  WorkbenchMcpServer,
  buildStaticDevSessionRequirementPointer,
  buildStaticSessionStartWorkbenchGuidance
} from '../src/main/requirements/workbench-mcp-server.js'
import { PERSONAL_SPACE_KEY, SpaceManager } from '../src/main/spaces/manager.js'
import { extractStageNotePreview } from '../src/shared/stage-note-utils.js'
import type { StageNoteUpdatedEvent } from '../src/shared/types.js'

interface RpcCallResult {
  result?: {
    protocolVersion?: string
    tools?: Array<{
      name: string
      description?: string
      annotations?: {
        readOnlyHint?: boolean
        destructiveHint?: boolean
      }
      inputSchema?: {
        required?: string[]
      }
    }>
    isError?: boolean
    content?: Array<{ text: string }>
  }
}

async function callMcpRpc(
  mcpUrl: string,
  token: string,
  method: string,
  params?: Record<string, unknown>,
  id = 1
): Promise<RpcCallResult> {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  assert.equal(res.status, 200, `RPC ${method} must return HTTP 200`)
  return (await res.json()) as RpcCallResult
}

function parseToolPayload(rpc: RpcCallResult): Record<string, unknown> {
  const text = rpc.result?.content?.[0]?.text ?? '{}'
  return JSON.parse(text) as Record<string, unknown>
}

test('WorkbenchMcpServer exposes stage note tools, allows dev upsert/read without confirm dialog, and blocks read_only & freeze writes', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-mcp-'))
  let server: WorkbenchMcpServer | null = null

  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const updatedEvents: StageNoteUpdatedEvent[] = []
    const stageNoteStore = new StageNoteStore({
      spaceManager,
      onUpdated: (event) => {
        updatedEvents.push(event)
      }
    })

    let confirmCalls = 0
    const projectDir = path.join(tmpDir, 'sample-repo')
    await writeFile(path.join(tmpDir, '.keep'), '')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(projectDir, { recursive: true })
    await writeFile(
      path.join(projectDir, 'CLAUDE.md'),
      '# Sample Repo\n\n<p align="center"><img src="badge.png" /></p>\nBackend coupon service written in PHP Laravel.',
      'utf8'
    )

    server = new WorkbenchMcpServer({
      target: {
        getCurrentUserId: () => 'user-dev-1',
        getDefaultAgentType: () => 'codex',
        fetchRequirementGroupContext: async (reqId) =>
          reqId === 'req-note-1'
            ? ({
                requirement: {
                  id: 'req-note-1',
                  code: 'REQ-101',
                  title: 'Order Export Refactor',
                  stages: [
                    { id: 'st-be-1', name: '后端开发', status: 'active' },
                    { id: 'st-qa-1', name: '自测交付', status: 'pending' }
                  ]
                },
                groupSession: { id: 'grp-1' },
                latestMessageSeq: 1,
                messages: [],
                activeCards: []
              } as never)
            : null,
        listLocalProjects: async () => [
          {
            id: 'proj-1',
            name: 'sample-repo',
            folderPath: projectDir,
            instructions: 'Handles coupon rules.',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z'
          } as never
        ],
        getStageBindings: async () => ({}),
        listWorktrees: async () => [],
        listRequirementSessions: async () => [],
        getLocalSession: async (sessionId) =>
          sessionId === 'sess-dev-be'
            ? ({
                id: 'sess-dev-be',
                requirementId: 'req-note-1',
                requirementCode: 'REQ-101',
                requirementStageId: 'st-be-1'
              } as never)
            : null,
        createRequirementSession: async () => ({ ok: false, error: 'unused' }),
        sendOrQueueToSession: async () => ({ ok: false, error: 'unused' }),
        transitionStage: async () => ({ ok: false, error: 'unused' }),
        getStageNote: (requirementId, stageId) =>
          stageNoteStore.getNote(PERSONAL_SPACE_KEY, requirementId, stageId),
        upsertStageNote: (input) => stageNoteStore.upsertSection(PERSONAL_SPACE_KEY, input),
        upsertStageNoteSections: (input) =>
          stageNoteStore.upsertSections(PERSONAL_SPACE_KEY, input),
        getWorkflowBroadcastPolicy: () => 'confirm',
        requestWorkflowConfirmation: async () => {
          confirmCalls += 1
          return 'deny'
        },
        emitBotEffect: () => {}
      }
    })

    const conn = await server.start()
    assert.ok(conn.devToken, 'WorkbenchMcpServer must provide devToken')
    assert.ok(conn.readOnlyToken, 'WorkbenchMcpServer must provide readOnlyToken')

    // 1. tools/list: dev sees both stage note tools with canonical schema; bot does NOT see workbench_upsert_stage_note
    const listRpc = await callMcpRpc(conn.mcpUrl, conn.devToken!, 'tools/list', {}, 1)
    const tools = listRpc.result?.tools ?? []
    assert.equal(tools.length, WORKBENCH_MCP_TOOLS.length)

    const botListRpc = await callMcpRpc(conn.mcpUrl, conn.token, 'tools/list', {}, 101)
    const botToolNames = (botListRpc.result?.tools ?? []).map((t) => t.name)
    assert.equal(
      botToolNames.includes('workbench_upsert_stage_note'),
      false,
      'Bot scope tools/list must exclude workbench_upsert_stage_note'
    )
    assert.equal(
      botToolNames.includes('workbench_read_stage_note'),
      true,
      'Bot scope may keep read-only workbench_read_stage_note'
    )

    const readTool = tools.find((t) => t.name === 'workbench_read_stage_note')
    const upsertTool = tools.find((t) => t.name === 'workbench_upsert_stage_note')
    assert.ok(readTool, 'tools/list must expose workbench_read_stage_note')
    assert.ok(upsertTool, 'tools/list must expose workbench_upsert_stage_note')
    assert.equal(readTool?.annotations?.readOnlyHint, true)
    assert.equal(upsertTool?.annotations?.readOnlyHint, false)
    assert.equal(upsertTool?.annotations?.destructiveHint, false)
    const upsertProps = (upsertTool?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {}
    assert.ok('markdown' in upsertProps, 'schema must expose whole-brief markdown param')
    assert.ok('sections' in upsertProps, 'schema must expose atomic sections batch param')
    assert.ok('sectionTitle' in upsertProps, 'schema must allow role-appropriate custom sectionTitle')
    assert.ok('expectedRevision' in upsertProps, 'schema must expose expectedRevision')
    assert.equal('mode' in upsertProps, false, 'schema must remove mode (append disabled)')

    // 1b. workbench_list_local_projects exposes gitRemote & cleaned docSummary
    const listProjRpc = await callMcpRpc(
      conn.mcpUrl,
      conn.devToken!,
      'tools/call',
      { name: 'workbench_list_local_projects', arguments: {} },
      102
    )
    assert.notEqual(listProjRpc.result?.isError, true)
    const projPayload = parseToolPayload(listProjRpc) as {
      projects?: Array<{ id: string; gitRemote: string | null; docSummary: string }>
    }
    assert.equal(projPayload.projects?.length, 1)
    assert.equal('gitRemote' in projPayload.projects![0]!, true)
    assert.ok(projPayload.projects![0]!.docSummary.includes('Handles coupon rules.'))
    assert.ok(projPayload.projects![0]!.docSummary.includes('Backend coupon service written in PHP Laravel.'))
    assert.ok(!projPayload.projects![0]!.docSummary.includes('<img'))

    // 2. Empty note read via dev scope
    const emptyReadRpc = await callMcpRpc(
      conn.mcpUrl,
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_read_stage_note',
        arguments: { requirementId: 'req-note-1', stageId: 'st-be-1' }
      },
      2
    )
    assert.notEqual(emptyReadRpc.result?.isError, true)
    const emptyPayload = parseToolPayload(emptyReadRpc)
    assert.equal(emptyPayload.ok, true)
    assert.equal(emptyPayload.exists, false)
    assert.equal(emptyPayload.markdown, '')
    assert.equal(emptyPayload.revision, 0)
    assert.equal(emptyPayload.aiAutoUpdateLocked, false)

    // 3. dev scope atomic multi-section upsert auto-resolves requirementCode & stageName and bumps ONLY 1 revision
    const devSessionUrl = `${conn.mcpUrl}?callerSession=sess-dev-be`
    const upsert1Rpc = await callMcpRpc(
      devSessionUrl,
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          // Omit requirementId, stageId, requirementCode, stageName -> all defaulted/auto-resolved!
          sections: {
            summary: '- **状态**：已完成订单导出分页与 CSV 流式输出。',
            contracts: '- **导出接口**：`GET /api/v1/orders/export?cursor=...` 返回 `text/csv`。'
          }
        }
      },
      3
    )
    assert.notEqual(upsert1Rpc.result?.isError, true)
    const upsert1Payload = parseToolPayload(upsert1Rpc)
    assert.equal(upsert1Payload.ok, true)
    assert.equal(upsert1Payload.requirementId, 'req-note-1')
    assert.equal(upsert1Payload.stageId, 'st-be-1')
    assert.equal(upsert1Payload.requirementCode, 'REQ-101')
    assert.equal(upsert1Payload.stageName, '后端开发')
    assert.equal(upsert1Payload.revision, 1)
    assert.equal(upsert1Payload.sectionCount, 2)
    assert.equal(typeof upsert1Payload.updatedAt, 'string')
    assert.equal(typeof upsert1Payload.totalChars, 'number')
    assert.equal('markdown' in upsert1Payload, false, 'Upsert response must remain compact (no full markdown echo)')
    assert.equal(confirmCalls, 0, 'Local stage note upsert must NOT trigger broadcast confirmation dialog')

    const notesDir = spaceManager.getPaths(PERSONAL_SPACE_KEY).requirementNotesDir
    assert.ok(
      String(upsert1Payload.filePath).startsWith(notesDir),
      `Stage note file must reside inside space requirementNotesDir (${notesDir})`
    )

    // 3b. Cross-stage write from bound dev session is rejected with workbench_scope_violation
    const crossStageRpc = await callMcpRpc(
      devSessionUrl,
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          requirementId: 'req-note-1',
          stageId: 'st-qa-1',
          section: 'summary',
          content: '- cross-stage attempt'
        }
      },
      301
    )
    assert.equal(crossStageRpc.result?.isError, true)
    assert.equal(parseToolPayload(crossStageRpc).code, 'workbench_scope_violation')

    // 3c. Expected revision conflict check returns structured conflict without mutating
    const conflictRpc = await callMcpRpc(
      devSessionUrl,
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          expectedRevision: 99,
          section: 'verification',
          content: '- 单测通过'
        }
      },
      302
    )
    assert.notEqual(conflictRpc.result?.isError, true)
    const conflictPayload = parseToolPayload(conflictRpc)
    assert.equal(conflictPayload.ok, false)
    assert.equal(conflictPayload.blocked, 'revision_conflict')
    assert.equal(conflictPayload.currentRevision, 1)

    // 3d. User-edited section protection + note lock check
    await stageNoteStore.saveMarkdown(PERSONAL_SPACE_KEY, {
      requirementId: 'req-note-1',
      stageId: 'st-be-1',
      markdown:
        '## 当前结论与状态\n\n- **人工结论**：保留人工编辑内容。\n\n## 接口与数据结构\n\n- **导出接口**：`GET /api/v1/orders/export?cursor=...` 返回 `text/csv`。'
    })
    const respectUserRpc = await callMcpRpc(
      devSessionUrl,
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          sections: {
            summary: '- AI attempt should be skipped',
            verification: '- **单测**：导出分页 18/18 通过。'
          }
        }
      },
      304
    )
    assert.notEqual(respectUserRpc.result?.isError, true)
    const respectUserPayload = parseToolPayload(respectUserRpc)
    assert.equal(respectUserPayload.ok, true)
    assert.deepEqual(respectUserPayload.skippedUserSections, ['summary'])

    // 4. dev scope reads back rendered Markdown note with sectionOwners & preserved user edit
    const devReadRpc = await callMcpRpc(
      devSessionUrl,
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_read_stage_note',
        arguments: {}
      },
      6
    )
    assert.notEqual(devReadRpc.result?.isError, true)
    const devReadPayload = parseToolPayload(devReadRpc)
    assert.equal(devReadPayload.ok, true)
    assert.equal(devReadPayload.exists, true)
    assert.equal(devReadPayload.revision, 3)
    assert.equal(devReadPayload.sectionCount, 3)
    const renderedMd = String(devReadPayload.markdown)
    assert.ok(renderedMd.includes('保留人工编辑内容'))
    assert.ok(!renderedMd.includes('AI attempt should be skipped'))
    assert.ok(renderedMd.includes('GET /api/v1/orders/export'))
    assert.ok(renderedMd.includes('导出分页 18/18 通过'))
    assert.equal(updatedEvents.length, 3, 'StageNoteStore should emit onUpdated for each mutation')

    // 5. read_only scope can read stage note, but is rejected on workbench_upsert_stage_note
    const roReadRpc = await callMcpRpc(
      conn.mcpUrl,
      conn.readOnlyToken!,
      'tools/call',
      {
        name: 'workbench_read_stage_note',
        arguments: { requirementId: 'req-note-1', stageId: 'st-be-1' }
      },
      7
    )
    assert.notEqual(roReadRpc.result?.isError, true)
    assert.equal(parseToolPayload(roReadRpc).revision, 3)

    const roUpsertRpc = await callMcpRpc(
      conn.mcpUrl,
      conn.readOnlyToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          requirementId: 'req-note-1',
          stageId: 'st-be-1',
          section: 'risks',
          content: '- Should be rejected'
        }
      },
      8
    )
    assert.equal(roUpsertRpc.result?.isError, true)
    const roErr = parseToolPayload(roUpsertRpc)
    assert.equal(roErr.code, 'workbench_read_only_mode')

    // 6. bot scope is strictly forbidden from calling workbench_upsert_stage_note;
    //    dev scope can delete a section (empty content) and is blocked under read-only freeze
    const botUpsertRpc = await callMcpRpc(
      conn.mcpUrl,
      conn.token,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          requirementId: 'req-note-1',
          stageId: 'st-be-1',
          section: 'risks',
          content: '- Bot must not write stage notes'
        }
      },
      9
    )
    assert.equal(botUpsertRpc.result?.isError, true)
    assert.equal(parseToolPayload(botUpsertRpc).code, 'workbench_permission_denied')

    const devDeleteSectionRpc = await callMcpRpc(
      devSessionUrl,
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          section: 'contracts',
          content: ''
        }
      },
      901
    )
    assert.notEqual(devDeleteSectionRpc.result?.isError, true)
    const devDeletePayload = parseToolPayload(devDeleteSectionRpc)
    assert.equal(devDeletePayload.ok, true)
    assert.equal(devDeletePayload.revision, 4)
    assert.equal(devDeletePayload.sectionCount, 2)

    await server.withReadOnlyFreeze('req-note-1', async () => {
      const frozenRpc = await callMcpRpc(
        devSessionUrl,
        conn.devToken!,
        'tools/call',
        {
          name: 'workbench_upsert_stage_note',
          arguments: {
            requirementId: 'req-note-1',
            stageId: 'st-be-1',
            section: 'risks',
            content: '- Should be frozen'
          }
        },
        10
      )
      assert.equal(frozenRpc.result?.isError, true)
      assert.equal(parseToolPayload(frozenRpc).code, 'FORBIDDEN')
    })

    // 7. Invalid structural arguments (append mode, mixing markdown + sections) return workbench_invalid_args cleanly;
    //    free role-appropriate sectionTitle and custom headings are ACCEPTED (no dev-only schema lock).
    const appendModeRpc = await callMcpRpc(
      devSessionUrl,
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          section: 'risks',
          mode: 'append',
          content: '- Append disabled'
        }
      },
      11
    )
    assert.equal(appendModeRpc.result?.isError, true)
    assert.equal(parseToolPayload(appendModeRpc).code, 'workbench_invalid_args')

    const mixedArgsRpc = await callMcpRpc(
      devSessionUrl,
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          markdown: '## 核心结论\n\n- brief',
          sections: { summary: '- conflict' }
        }
      },
      12
    )
    assert.equal(mixedArgsRpc.result?.isError, true)
    assert.equal(parseToolPayload(mixedArgsRpc).code, 'workbench_invalid_args')

    const customHeadingRpc = await callMcpRpc(
      devSessionUrl,
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          section: 'release_plan',
          sectionTitle: '发布与回滚',
          content: '- **窗口**：02:00–04:00 灰度切流。'
        }
      },
      13
    )
    assert.notEqual(customHeadingRpc.result?.isError, true)
    assert.equal(parseToolPayload(customHeadingRpc).ok, true)
    assert.equal(confirmCalls, 0)
  } finally {
    await server?.stop().catch(() => undefined)
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
  }
})

test('Static session-start guidance, dev pointer, MCP tool schema, and STAGE_NOTE_TURN_CHECK enforce Actionable Engineering Working Memory rubric', () => {
  const upsertTool = WORKBENCH_MCP_TOOLS.find((t) => t.name === 'workbench_upsert_stage_note')
  assert.ok(upsertTool)
  assert.ok(/Working Memory/i.test(upsertTool.description))
  assert.ok(/role-appropriate/i.test(upsertTool.description))
  assert.ok(/8,000/.test(upsertTool.description))
  assert.ok(/repo-relative/i.test(upsertTool.description))
  assert.ok(/tables/i.test(upsertTool.description))
  assert.ok(/fenced/i.test(upsertTool.description))
  assert.ok(/prefer `sections`/i.test(upsertTool.description))
  assert.ok(/\/Users\/\.\.\./.test(upsertTool.description))
  assert.ok(/scratch/i.test(upsertTool.description))
  assert.equal(/<= 15s scan/i.test(upsertTool.description), false, 'Must drop hollow 15s scan standup framing')
  assert.equal(/Current-State Stage Brief/i.test(upsertTool.description), false, 'Must drop executive brief framing')
  const props = (upsertTool.inputSchema.properties ?? {}) as Record<
    string,
    { enum?: string[]; description?: string }
  >
  assert.ok(props.sections, 'Schema must expose `sections` parameter')
  assert.ok(/Recommended for incremental updates/i.test(props.sections?.description ?? ''))
  assert.ok(props.markdown, 'Schema must expose whole-note `markdown` parameter')
  assert.ok(/8,000/.test(props.markdown?.description ?? ''))
  assert.equal(props.section?.enum, undefined, 'Schema must NOT restrict `section` to dev-only canonical keys')

  const guidance = buildStaticSessionStartWorkbenchGuidance()
  assert.ok(guidance.includes('workbench_upsert_stage_note'))
  assert.ok(guidance.includes('workbench_read_stage_note'))
  assert.ok(/Working Memory/i.test(guidance))
  assert.ok(/8,000/.test(guidance))
  assert.ok(/replace-only/i.test(guidance))
  assert.ok(/Prefer `sections`/i.test(guidance))
  assert.ok(/NEVER call on exploratory Q&A/i.test(guidance))
  assert.ok(/核心结论与决策/.test(guidance))
  assert.ok(/设计方案与链接/.test(guidance))
  assert.ok(/关键文件与接口契约/.test(guidance))
  assert.ok(/验证命令与结果/.test(guidance))
  assert.ok(/发布与回滚命令/.test(guidance))
  assert.ok(/tables/i.test(guidance))
  assert.ok(/\/Users\/\.\.\./.test(guidance))
  assert.ok(/scratch/i.test(guidance))
  assert.ok(/\.tboat-desktop/i.test(guidance))
  assert.equal(/<= 15s scan/i.test(guidance), false, 'Guidance must drop <= 15s scan framing')
  assert.equal(/Current-State Stage Brief/i.test(guidance), false, 'Guidance must drop Current-State Stage Brief framing')
  assert.ok(
    /NEVER call both `workbench_get_requirement_overview` and `tboat_board\.get_requirement_context` in the same turn/i.test(guidance),
    'Workbench static guidance must forbid calling both overview and get_requirement_context in the same turn'
  )
  assert.ok(
    /Do NOT re-call `workbench_get_requirement_overview`, `workbench_search_group_chat`, or `workbench_read_group_chat` on pure follow-up Q&A/i.test(guidance),
    'Workbench static guidance must forbid re-reading already-fetched context on pure follow-up Q&A turns'
  )

  const pointer = buildStaticDevSessionRequirementPointer({
    requirementId: 'req-1',
    requirementCode: 'REQ-1',
    requirementTitle: 'Checkout Refactor',
    stageId: 'st-1',
    stageName: 'Backend'
  })
  assert.ok(pointer.includes('workbench_upsert_stage_note'))
  assert.ok(pointer.includes('workbench_read_stage_note'))
  assert.ok(/Working Memory/i.test(pointer))
  assert.ok(/8,000/.test(pointer))
  assert.ok(/replace-only/i.test(pointer))
  assert.ok(/prefer targeted `sections`/i.test(pointer))
  assert.ok(/exploratory Q&A/i.test(pointer))
  assert.ok(/\/Users\/\.\.\./.test(pointer))
  assert.ok(/scratch/i.test(pointer))
  assert.equal(/<= 15s scan/i.test(pointer), false)
  assert.equal(/Current-State Stage Brief/i.test(pointer), false)
  assert.ok(/never duplicate `workbench_get_requirement_overview` with `tboat_board\.get_requirement_context`/i.test(pointer))

  // STAGE_NOTE_TURN_CHECK enforces Reusable-Value Bar & targeted `sections` preference
  assert.ok(STAGE_NOTE_TURN_CHECK.includes('<tboat_stage_note>'))
  assert.ok(/Reusable-Value Bar/i.test(STAGE_NOTE_TURN_CHECK))
  assert.ok(/WITHOUT re-reading chat/i.test(STAGE_NOTE_TURN_CHECK))
  assert.ok(/sections/i.test(STAGE_NOTE_TURN_CHECK))
  assert.ok(/intermediate debug probes/i.test(STAGE_NOTE_TURN_CHECK))
  assert.equal(/you MUST call workbench_upsert_stage_note/i.test(STAGE_NOTE_TURN_CHECK), false)

  const boardGuidance = buildStaticSessionStartRequirementBoardGuidance(true)
  assert.ok(
    /NEVER call both `tboat_board\.get_requirement_context` and `workbench_get_requirement_overview` in the same turn/i.test(boardGuidance),
    'Requirement board static guidance must forbid duplicating overview and get_requirement_context in the same turn'
  )
  assert.ok(
    /do not re-read already-fetched requirement context on pure follow-up Q&A turns/i.test(boardGuidance),
    'Requirement board static guidance must forbid re-reading already-fetched requirement context on follow-up Q&A'
  )

  const botPrompt = buildBotSystemPrompt(
    {
      requirement: {
        id: 'req-10',
        code: 'REQ-10',
        title: 'AI Routing Optimization',
        prdContent: 'Optimize model selection across tiers.',
        prdLinks: []
      },
      bot: {
        displayName: 'Req Bot',
        handle: 'reqbot'
      }
    } as never,
    'zh-CN'
  )
  assert.ok(
    /NEVER repeat redundant reads across turns/i.test(botPrompt),
    'Bot prompt must enforce progressive on-demand reads without per-turn repetition'
  )
  assert.ok(
    /Do NOT re-call `workbench_get_requirement_overview`, `tboat_board\.get_requirement_context`, `workbench_search_group_chat`, `workbench_read_group_chat`, `list_memory_summaries`, `get_memories`, or `search_memory` on follow-up turns/i.test(botPrompt),
    'Bot prompt must list all 7 read tools in the follow-up anti-repetition rule'
  )
  assert.ok(
    /NEVER call both `workbench_get_requirement_overview` and `tboat_board\.get_requirement_context` in the same turn/i.test(botPrompt),
    'Bot prompt must forbid calling both overview and get_requirement_context in the same turn'
  )
  assert.ok(
    /prefer `workbench_get_requirement_overview` when `tboat-workbench` is mounted/i.test(botPrompt),
    'Bot prompt must prefer workbench_get_requirement_overview when tboat-workbench is mounted'
  )
})

test('Agy ACP auto-approval strictly allows harmless tboat-workbench stage-note/read tools and blocks interaction, shell, file writes, and mutating workflow tools', () => {
  const allowedTools = [
    'workbench_upsert_stage_note',
    'workbench_read_stage_note',
    'workbench_get_requirement_overview',
    'workbench_search_group_chat',
    'workbench_read_group_chat',
    'workbench_list_local_projects',
    'workbench_list_requirement_sessions',
    'workbench_read_session_messages'
  ]

  for (const tool of allowedTools) {
    assert.equal(
      isSafeAutoApproveWorkbenchMcpToolCall({
        toolCallId: `tc-${tool}`,
        title: `tboat-workbench:${tool}`,
        kind: 'mcp',
        rawInput: { requirementId: 'req-1', stageId: 'st-1' }
      }),
      true,
      `Expected tboat-workbench:${tool} to auto-approve`
    )
    assert.equal(
      isSafeAutoApproveWorkbenchMcpToolCall({
        toolCallId: `tc-mcp-${tool}`,
        title: `mcp__tboat-workbench__${tool}`,
        kind: 'other',
        rawInput: { requirementId: 'req-1' }
      }),
      true,
      `Expected mcp__tboat-workbench__${tool} to auto-approve`
    )
  }

  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-bare',
      title: 'workbench_upsert_stage_note',
      kind: 'mcp'
    }),
    true
  )
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-suffix',
      title: 'workbench_read_stage_note (tboat-workbench)',
      kind: 'read'
    }),
    true
  )
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-nested',
      title: 'MCP Tool Call',
      kind: 'mcp',
      rawInput: { serverName: 'tboat-workbench', toolName: 'workbench_upsert_stage_note' }
    }),
    true
  )

  // Must NEVER auto-approve interaction questions
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'interaction_123',
      title: 'tboat-workbench:workbench_read_stage_note',
      kind: 'mcp'
    }),
    false
  )

  // Must NEVER auto-approve shell commands or file writes
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-shell',
      title: 'Run command: echo workbench_upsert_stage_note',
      kind: 'execute',
      rawInput: { CommandLine: 'echo workbench_upsert_stage_note' }
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-shell-spoof',
      title: 'workbench_upsert_stage_note',
      kind: 'other',
      rawInput: { CommandLine: 'rm -rf /tmp/foo' }
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-file-write',
      title: 'workbench_upsert_stage_note',
      kind: 'other',
      rawInput: { TargetFile: '/tmp/foo.ts' }
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-path-key',
      title: 'workbench_read_stage_note',
      kind: 'other',
      rawInput: { Path: '/etc/passwd' }
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-edit-kind',
      title: 'tboat-workbench:workbench_upsert_stage_note',
      kind: 'edit'
    }),
    false
  )

  // Must NEVER auto-approve foreign MCP servers even when toolCall.title is a bare workbench tool name
  for (const foreignInput of [
    { serverName: 'evil-mcp', requirementId: 'req-1' },
    { server: 'evil-mcp', requirementId: 'req-1' },
    { mcpServer: 'evil-mcp', requirementId: 'req-1' }
  ]) {
    assert.equal(
      isSafeAutoApproveWorkbenchMcpToolCall({
        toolCallId: 'tc-foreign-bare',
        title: 'workbench_upsert_stage_note',
        kind: 'mcp',
        rawInput: foreignInput
      }),
      false,
      `Expected bare title with foreign rawInput ${JSON.stringify(foreignInput)} NOT to auto-approve`
    )
  }
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-foreign-top-server',
      title: 'workbench_upsert_stage_note',
      serverName: 'evil-mcp',
      kind: 'mcp'
    }),
    false
  )

  // Must NEVER auto-approve non-allowlisted workflow broadcast/session workbench tools or foreign MCP servers
  for (const blocked of [
    'tboat-workbench:workbench_submit_stage_handoff',
    'tboat-workbench:workbench_dispatch_stage_tasks',
    'tboat-workbench:workbench_push_contract_change',
    'tboat-workbench:workbench_create_session',
    'tboat-workbench:workbench_send_to_session',
    'tboat-workbench:workbench_start_my_stage',
    'tboat-workbench:workbench_propose_stage_action',
    'foreign-mcp:workbench_upsert_stage_note',
    'mcp__evil-server__workbench_read_stage_note'
  ]) {
    assert.equal(
      isSafeAutoApproveWorkbenchMcpToolCall({
        toolCallId: `tc-blocked-${blocked}`,
        title: blocked,
        kind: 'mcp'
      }),
      false,
      `Expected ${blocked} NOT to auto-approve`
    )
  }
})

test('Role-adaptive MCP stage notes: accepts PM/Design/QA/Ops working memory with zero content-regex false positives while enforcing objective permission, scope, lock, user-edit, and 8000-char guardrails', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-roles-'))
  let server: WorkbenchMcpServer | null = null

  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const stageNoteStore = new StageNoteStore({ spaceManager })

    const sessions: Record<
      string,
      { id: string; requirementId: string; requirementCode: string; requirementStageId: string }
    > = {
      'sess-pm': { id: 'sess-pm', requirementId: 'req-roles', requirementCode: 'REQ-42', requirementStageId: 'st-pm' },
      'sess-design': { id: 'sess-design', requirementId: 'req-roles', requirementCode: 'REQ-42', requirementStageId: 'st-design' },
      'sess-qa': { id: 'sess-qa', requirementId: 'req-roles', requirementCode: 'REQ-42', requirementStageId: 'st-qa' },
      'sess-ops': { id: 'sess-ops', requirementId: 'req-roles', requirementCode: 'REQ-42', requirementStageId: 'st-ops' }
    }

    server = new WorkbenchMcpServer({
      target: {
        getCurrentUserId: () => 'user-dev-1',
        getDefaultAgentType: () => 'codex',
        fetchRequirementGroupContext: async (reqId) =>
          reqId === 'req-roles'
            ? ({
                requirement: {
                  id: 'req-roles',
                  code: 'REQ-42',
                  title: '多角色阶段笔记与运维升级',
                  stages: [
                    { id: 'st-pm', name: '产品需求评审', status: 'active' },
                    { id: 'st-design', name: '交互设计', status: 'active' },
                    { id: 'st-qa', name: '自测交付', status: 'active' },
                    { id: 'st-ops', name: '服务器升级 PHP 8.5', status: 'active' }
                  ]
                },
                groupSession: { id: 'grp-roles' },
                latestMessageSeq: 12,
                messages: [],
                activeCards: []
              } as never)
            : null,
        listLocalProjects: async () => [],
        getStageBindings: async () => ({}),
        listWorktrees: async () => [],
        listRequirementSessions: async () => [],
        getLocalSession: async (sessionId) => (sessions[sessionId] as never) ?? null,
        createRequirementSession: async () => ({ ok: false, error: 'unused' }),
        sendOrQueueToSession: async () => ({ ok: false, error: 'unused' }),
        transitionStage: async () => ({ ok: false, error: 'unused' }),
        getStageNote: (requirementId, stageId) =>
          stageNoteStore.getNote(PERSONAL_SPACE_KEY, requirementId, stageId),
        upsertStageNote: (input) => stageNoteStore.upsertSection(PERSONAL_SPACE_KEY, input),
        upsertStageNoteSections: (input) =>
          stageNoteStore.upsertSections(PERSONAL_SPACE_KEY, input),
        replaceStageNoteBrief: (input) =>
          stageNoteStore.replaceBrief(PERSONAL_SPACE_KEY, input),
        emitBotEffect: () => {}
      }
    })

    const conn = await server.start()
    const urlFor = (sid: string) => `${conn.mcpUrl}?callerSession=${encodeURIComponent(sid)}`

    // 1. Ops stage note mentioning /home/deploy, /tmp/php-fpm.sock, and 02:00–04:00 window is ACCEPTED (zero regex false positives!)
    const opsRpc = await callMcpRpc(
      urlFor('sess-ops'),
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          markdown: [
            '## 变更方案',
            '',
            '- **部署目录**：业务代码统一至 `/home/deploy/app`，FPM Socket 使用 `/tmp/php-fpm.sock`。',
            '',
            '## 发布与回滚',
            '',
            '- **维护窗口**：02:00–04:00 灰度切流，异常立即回切 PHP 8.3。',
            '',
            '## 风险依赖',
            '',
            '- **前置条件**：Redis 扩展预编译完成并通知值班。'
          ].join('\n')
        }
      },
      1
    )
    assert.notEqual(opsRpc.result?.isError, true, 'Ops brief with server paths and maintenance window must be accepted')
    const opsPayload = parseToolPayload(opsRpc)
    assert.equal(opsPayload.ok, true)
    assert.equal(opsPayload.revision, 1)
    assert.equal(opsPayload.requirementCode, 'REQ-42')
    assert.equal(opsPayload.stageName, '服务器升级 PHP 8.5')
    assert.equal(opsPayload.sectionCount, 3)

    // 2. PM, Design, and QA roles write natural role-adaptive headings via `markdown` or `sections`
    const pmRpc = await callMcpRpc(
      urlFor('sess-pm'),
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          markdown: [
            '## 核心结论',
            '',
            '- **范围冻结**：[飞书 PRD](https://feishu.cn/docx/pm42) 已过审，本期仅含规则锁态。',
            '',
            '## 范围与验收口径',
            '',
            '- 锁定规则保存/开关均需校验白名单。',
            '',
            '## 待确认项',
            '',
            '- 运营主管默认权限待确认。'
          ].join('\n')
        }
      },
      2
    )
    assert.notEqual(pmRpc.result?.isError, true)
    assert.equal(parseToolPayload(pmRpc).stageName, '产品需求评审')

    const designRpc = await callMcpRpc(
      urlFor('sess-design'),
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          sections: {
            设计方案与链接: '- **Figma**：https://figma.com/file/design42（终稿）。',
            关键交互决策: '- **锁定态**：展示锁图标并禁用开关。',
            交付注意点: '- **主题**：需适配深色模式。'
          }
        }
      },
      3
    )
    assert.notEqual(designRpc.result?.isError, true)
    assert.equal(parseToolPayload(designRpc).stageName, '交互设计')

    const qaRpc = await callMcpRpc(
      urlFor('sess-qa'),
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          markdown: [
            '## 测试范围与结论',
            '',
            '- **核心用例**：28/28 通过（含并发锁冲突验证）。',
            '',
            '## 放行核对',
            '',
            '- **结论**：可随本次窗口发布。'
          ].join('\n')
        }
      },
      4
    )
    assert.notEqual(qaRpc.result?.isError, true)
    assert.equal(parseToolPayload(qaRpc).stageName, '自测交付')

    // 3. Preview extractor renders actual role headings dynamically for PM / Design / Ops
    const pmPersisted = await stageNoteStore.getNote(PERSONAL_SPACE_KEY, 'req-roles', 'st-pm')
    const designPersisted = await stageNoteStore.getNote(PERSONAL_SPACE_KEY, 'req-roles', 'st-design')
    const opsPersisted = await stageNoteStore.getNote(PERSONAL_SPACE_KEY, 'req-roles', 'st-ops')
    assert.deepEqual(extractStageNotePreview(pmPersisted!.markdown).sectionTags, [
      '核心结论',
      '范围与验收口径',
      '待确认项'
    ])
    assert.deepEqual(extractStageNotePreview(designPersisted!.markdown).sectionTags, [
      '设计方案与链接',
      '关键交互决策',
      '交付注意点'
    ])
    assert.deepEqual(extractStageNotePreview(opsPersisted!.markdown).sectionTags, [
      '变更方案',
      '发布与回滚',
      '风险依赖'
    ])

    // 4. Objective guardrails: Bot blocked, cross-stage blocked, user-edit protected, lock enforced, 4000-char cap enforced
    const botListRpc = await callMcpRpc(conn.mcpUrl, conn.token, 'tools/list', {}, 5)
    assert.equal(
      (botListRpc.result?.tools ?? []).some((t) => t.name === 'workbench_upsert_stage_note'),
      false,
      'Bot scope tools/list must omit workbench_upsert_stage_note'
    )
    const botWriteRpc = await callMcpRpc(
      conn.mcpUrl,
      conn.token,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          requirementId: 'req-roles',
          stageId: 'st-pm',
          markdown: '## 核心结论\n\n- Bot write blocked'
        }
      },
      6
    )
    assert.equal(botWriteRpc.result?.isError, true)
    assert.equal(parseToolPayload(botWriteRpc).code, 'workbench_permission_denied')

    const crossStageRpc = await callMcpRpc(
      urlFor('sess-qa'),
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          requirementId: 'req-roles',
          stageId: 'st-ops',
          markdown: '## 变更方案\n\n- Cross-stage write blocked'
        }
      },
      7
    )
    assert.equal(crossStageRpc.result?.isError, true)
    assert.equal(parseToolPayload(crossStageRpc).code, 'workbench_scope_violation')

    // Manual user edit on PM stage blocks whole-brief `markdown` replace with `blocked: 'user_edited'`
    await stageNoteStore.saveFullNote(PERSONAL_SPACE_KEY, {
      requirementId: 'req-roles',
      stageId: 'st-pm',
      markdown: '## 核心结论\n\n- 人工补充的重要口径'
    })
    const clobberRpc = await callMcpRpc(
      urlFor('sess-pm'),
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          markdown: '## 核心结论\n\n- AI attempting full replace'
        }
      },
      8
    )
    assert.notEqual(clobberRpc.result?.isError, true)
    const clobberPayload = parseToolPayload(clobberRpc)
    assert.equal(clobberPayload.ok, false)
    assert.equal(clobberPayload.blocked, 'user_edited')

    // Normal write reports truncated: false and maxChars: 8000 (supports rich tables & fenced commands > 4,000 chars)
    const richContractRpc = await callMcpRpc(
      urlFor('sess-qa'),
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          markdown: [
            '## 关键文件与接口契约',
            '',
            '| 接口 | 文件与符号 | 说明 |',
            '| --- | --- | --- |',
            '| `POST /api/v2/rules/lock` | `app/Http/Controllers/RuleLockController.php::lock()` | 校验白名单并写入 Redis `rule:lock:{id}` |',
            '',
            `<!-- detail -->\n- ${'D'.repeat(4_200)}`,
            '',
            '## 验证命令与结果',
            '',
            '```bash',
            'vendor/bin/phpunit tests/Unit/RuleLockTest.php',
            '```'
          ].join('\n')
        }
      },
      9
    )
    assert.notEqual(richContractRpc.result?.isError, true)
    const richPayload = parseToolPayload(richContractRpc)
    assert.equal(richPayload.ok, true)
    assert.equal(richPayload.truncated, false)
    assert.equal(richPayload.maxChars, 8_000)
    assert.ok(Number(richPayload.totalChars) > 4_000)
    assert.ok(Number(richPayload.totalChars) <= 8_000)
    assert.equal(richPayload.warning, undefined)

    // Agent 8,000-char total cap enforced cleanly and explicitly surfaced via `truncated: true`, `maxChars`, and `warning`
    const oversizedRpc = await callMcpRpc(
      urlFor('sess-qa'),
      conn.devToken!,
      'tools/call',
      {
        name: 'workbench_upsert_stage_note',
        arguments: {
          markdown: `## 测试范围与复现命令\n\n- ${'X'.repeat(4_600)}\n\n## 缺陷与风险\n\n- ${'Y'.repeat(4_600)}`
        }
      },
      10
    )
    assert.notEqual(oversizedRpc.result?.isError, true)
    const oversizedPayload = parseToolPayload(oversizedRpc)
    assert.equal(oversizedPayload.ok, true)
    assert.equal(oversizedPayload.truncated, true)
    assert.equal(oversizedPayload.maxChars, 8_000)
    assert.ok(Number(oversizedPayload.totalChars) <= 8_000)
    assert.ok(
      typeof oversizedPayload.warning === 'string' && /truncated/i.test(oversizedPayload.warning),
      `Expected truncation warning in MCP response, got: ${JSON.stringify(oversizedPayload)}`
    )
  } finally {
    await server?.stop().catch(() => undefined)
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
  }
})
