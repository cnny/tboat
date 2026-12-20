import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  STAGE_NOTE_AGENT_MAX_TOTAL_CHARS,
  STAGE_NOTE_MAX_HISTORY,
  STAGE_NOTE_MAX_SECTION_CHARS,
  STAGE_NOTE_MAX_TOTAL_CHARS,
  StageNoteStore
} from '../src/main/requirements/stage-note-store.js'
import {
  buildEnterpriseSpaceKey,
  PERSONAL_SPACE_KEY,
  SpaceManager
} from '../src/main/spaces/manager.js'
import {
  detectStageNoteStaleness,
  extractStageNotePreview,
  inferStageWorkRole,
  normalizeSectionKey,
  parseStageNoteMarkdown,
  renderStageNoteMarkdown,
  shouldDefaultIncludeCodeDiff,
  STAGE_NOTE_SECTION_DEFAULTS
} from '../src/shared/stage-note-utils.js'
import type { StageNoteUpdatedEvent } from '../src/shared/types.js'

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath)
    return true
  } catch {
    return false
  }
}

test('normalizeSectionKey maps standard aliases and sanitizes custom keys', () => {
  assert.equal(normalizeSectionKey('summary'), 'summary')
  assert.equal(normalizeSectionKey('API'), 'contracts')
  assert.equal(normalizeSectionKey('schema'), 'contracts')
  assert.equal(normalizeSectionKey('contract'), 'contracts')
  assert.equal(normalizeSectionKey('test'), 'verification')
  assert.equal(normalizeSectionKey('QA'), 'verification')
  assert.equal(normalizeSectionKey('verify'), 'verification')
  assert.equal(normalizeSectionKey('change'), 'changes')
  assert.equal(normalizeSectionKey('diff'), 'changes')
  assert.equal(normalizeSectionKey('risk'), 'risks')
  assert.equal(normalizeSectionKey('todo'), 'risks')
  assert.equal(normalizeSectionKey('caveat'), 'risks')
  assert.equal(normalizeSectionKey('decision'), 'decisions')
  assert.equal(normalizeSectionKey('design'), 'decisions')
  assert.equal(normalizeSectionKey('接口与数据结构'), 'contracts')
  assert.equal(normalizeSectionKey('测试与验证'), 'verification')
  assert.equal(normalizeSectionKey('1. 关键变更'), 'changes')
  assert.equal(normalizeSectionKey('Migration Plan!'), 'migration-plan')
  assert.equal(normalizeSectionKey('灰度发布策略'), '灰度发布策略')
  assert.equal(normalizeSectionKey('   '), 'notes')
  assert.equal(normalizeSectionKey('---'), 'notes')

  assert.equal(STAGE_NOTE_SECTION_DEFAULTS.summary.title, '当前结论与状态')
  assert.equal(STAGE_NOTE_SECTION_DEFAULTS.decisions.title, '最终方案与约束')
  assert.equal(STAGE_NOTE_SECTION_DEFAULTS.changes.title, '代码与接口变更')
  assert.equal(STAGE_NOTE_SECTION_DEFAULTS.verification.title, '验证结论')
  assert.equal(STAGE_NOTE_SECTION_DEFAULTS.risks.title, '阻塞项与待办')
})

test('inferStageWorkRole and shouldDefaultIncludeCodeDiff classify Chinese and English stages accurately', () => {
  // QA stages -> no code diff by default
  for (const name of [
    '测试',
    '联调测试',
    'QA',
    'QA 验收',
    '回归验证',
    '验收测试',
    'E2E Test',
    'Verify Release',
    'Regression Testing'
  ]) {
    const role = inferStageWorkRole(name)
    assert.equal(role, 'qa', `expected qa for "${name}", got ${role}`)
    assert.equal(shouldDefaultIncludeCodeDiff(role), false)
  }

  // Design / planning / investigation / review stages -> no code diff by default
  for (const name of [
    '方案设计',
    '产品 PRD',
    '需求分析',
    '迭代规划',
    '排查定位',
    '线上故障调查',
    '技术评审',
    'Code Review',
    'System Design',
    'Investigate Flaky Auth',
    'API Spec',
    'Sprint Plan'
  ]) {
    const role = inferStageWorkRole(name)
    assert.equal(role, 'design', `expected design for "${name}", got ${role}`)
    assert.equal(shouldDefaultIncludeCodeDiff(role), false)
  }

  // Code / dev stages -> include code diff by default
  for (const name of [
    '后端开发',
    '前端开发',
    '测试开发',
    '代码修复',
    '核心编码实现',
    '模块重构',
    '鸿蒙端适配',
    'iOS 客户端',
    'Android 端',
    '移动端开发',
    '桌面端',
    'Backend Implementation',
    'Frontend Dev',
    'Fix Payment Bug',
    'Build Worker'
  ]) {
    const role = inferStageWorkRole(name)
    assert.equal(role, 'code', `expected code for "${name}", got ${role}`)
    assert.equal(shouldDefaultIncludeCodeDiff(role), true)
  }

  // General fallback -> include code diff by default
  assert.equal(inferStageWorkRole('运营上线'), 'general')
  assert.equal(shouldDefaultIncludeCodeDiff('general'), true)
  assert.equal(inferStageWorkRole(null, null), 'general')

  // stageName takes precedence over handoffPromptHint so dev stages mentioning "测试验证" stay 'code'
  assert.equal(
    inferStageWorkRole('后端开发', '请列出接口变更与自测验证结果'),
    'code'
  )

  // When stageName is generic, handoffPromptHint disambiguates
  assert.equal(
    inferStageWorkRole('阶段三', '整理 QA 回归验证结果与缺陷闭环情况'),
    'qa'
  )
  assert.equal(
    inferStageWorkRole('', '输出技术方案评审与架构决策'),
    'design'
  )
})

test('parseStageNoteMarkdown ignores headings inside fenced code blocks and preserves preamble', () => {
  const md = [
    '整体已完成 90%，待最后联调。',
    '',
    '## 关键变更',
    '',
    '```markdown',
    '## Not A Section Heading',
    'some example',
    '```',
    '',
    '- 新增 `StageNoteStore`',
    '',
    '## 灰度发布策略',
    '',
    '- 先灰度 10% 流量'
  ].join('\n')

  const parsed = parseStageNoteMarkdown(md, [], '2026-12-11T10:00:00.000Z')
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0].key, 'summary')
  assert.equal(parsed[0].content, '整体已完成 90%，待最后联调。')
  assert.equal(parsed[1].key, 'changes')
  assert.ok(parsed[1].content.includes('## Not A Section Heading'))
  assert.equal(parsed[2].key, '灰度发布策略')
  assert.equal(parsed[2].title, '灰度发布策略')

  const rendered = renderStageNoteMarkdown(parsed)
  assert.ok(rendered.includes('## 当前结论与状态'))
  assert.ok(rendered.includes('## Not A Section Heading'))
  assert.ok(rendered.includes('## 灰度发布策略'))
})

test('StageNoteStore upsertSection supports replace, append, alias mapping, and section deletion', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()

    const events: StageNoteUpdatedEvent[] = []
    const store = new StageNoteStore({
      spaceManager,
      onUpdated: (ev) => events.push(ev)
    })

    // Initially missing
    assert.equal(await store.getNote(PERSONAL_SPACE_KEY, 'req-1', 'stage-1'), null)

    // Upsert summary + contracts (via alias 'api')
    const s1 = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req-1',
      stageId: 'stage-1',
      requirementCode: 'REQ-101',
      stageName: '后端开发',
      section: 'summary',
      content: '完成订单退款接口重构'
    })
    assert.equal(s1.revision, 1)
    assert.equal(s1.updatedBy, 'agent')
    assert.equal(s1.requirementCode, 'REQ-101')
    assert.equal(s1.stageName, '后端开发')
    assert.equal(s1.sections.length, 1)
    assert.ok(s1.filePath.startsWith(spaceManager.getPaths(PERSONAL_SPACE_KEY).requirementNotesDir))

    const s2 = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req-1',
      stageId: 'stage-1',
      section: 'api',
      content: '- POST /v1/refunds'
    })
    assert.equal(s2.revision, 2)
    assert.deepEqual(
      s2.sections.map((sec) => sec.key),
      ['summary', 'contracts']
    )

    // Append to contracts
    const s3 = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req-1',
      stageId: 'stage-1',
      section: 'contracts',
      mode: 'append',
      content: '- GET /v1/refunds/:id'
    })
    assert.equal(s3.revision, 3)
    const contractsSec = s3.sections.find((sec) => sec.key === 'contracts')
    assert.equal(contractsSec?.content, '- POST /v1/refunds\n- GET /v1/refunds/:id')

    // Insert 'changes' -> canonical order places it between summary and contracts
    const s4 = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req-1',
      stageId: 'stage-1',
      section: 'changes',
      content: '- 更新 refund service'
    })
    assert.deepEqual(
      s4.sections.map((sec) => sec.key),
      ['summary', 'changes', 'contracts']
    )

    // Replace with empty content deletes that section
    const s5 = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req-1',
      stageId: 'stage-1',
      section: 'changes',
      mode: 'replace',
      content: '   '
    })
    assert.equal(s5.revision, 5)
    assert.deepEqual(
      s5.sections.map((sec) => sec.key),
      ['summary', 'contracts']
    )
    assert.ok(!s5.markdown.includes('关键变更'))

    // Read back matches persisted snapshot
    const loaded = await store.getNote(PERSONAL_SPACE_KEY, 'req-1', 'stage-1')
    assert.deepEqual(loaded, s5)
    assert.equal(events.length, 5)
    assert.equal(events[4].note?.revision, 5)
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('StageNoteStore saveMarkdown preserves untouched metadata & custom sections across subsequent AI upserts', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-manual-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()
    const store = new StageNoteStore({ spaceManager })

    const initial = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req-2',
      stageId: 'stage-a',
      section: 'contracts',
      content: '- POST /v1/pay'
    })
    const originalContractsUpdatedAt = initial.sections[0].updatedAt

    // Ensure distinct timestamp for manual save
    await new Promise((resolve) => setTimeout(resolve, 15))

    const manualMarkdown = [
      '## 灰度发布检查表',
      '',
      '- [x] 配置降级开关',
      '',
      '## 接口与数据结构',
      '',
      '- POST /v1/pay',
      '',
      '## 阶段进展与结论',
      '',
      '人工补充：等待风控评审签字'
    ].join('\n')

    const saved = await store.saveMarkdown(PERSONAL_SPACE_KEY, {
      requirementId: 'req-2',
      stageId: 'stage-a',
      markdown: manualMarkdown
    })
    assert.equal(saved.updatedBy, 'user')
    assert.equal(saved.revision, 2)
    assert.deepEqual(
      saved.sections.map((s) => s.key),
      ['灰度发布检查表', 'contracts', 'summary']
    )
    // Untouched section keeps original updatedAt
    const preservedContracts = saved.sections.find((s) => s.key === 'contracts')
    assert.equal(preservedContracts?.updatedAt, originalContractsUpdatedAt)

    // Subsequent AI upsert on 'verification' does NOT clobber user's edits or custom section/order
    const afterAi = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req-2',
      stageId: 'stage-a',
      section: 'verification',
      content: '- 单元测试 42/42 通过'
    })
    assert.equal(afterAi.updatedBy, 'agent')
    assert.equal(afterAi.revision, 3)
    assert.deepEqual(
      afterAi.sections.map((s) => s.key),
      ['灰度发布检查表', 'contracts', 'summary', 'verification']
    )
    assert.equal(
      afterAi.sections.find((s) => s.key === '灰度发布检查表')?.content,
      '- [x] 配置降级开关'
    )
    assert.equal(
      afterAi.sections.find((s) => s.key === 'summary')?.content,
      '人工补充：等待风控评审签字'
    )
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('StageNoteStore handles external .md edits gracefully (with and without .meta.json)', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-ext-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()
    const store = new StageNoteStore({ spaceManager })

    const created = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req-ext',
      stageId: 'stage-ext',
      section: 'summary',
      content: 'AI initial summary'
    })

    // Simulate external editor modifying .md directly
    const editedMd = '## 阶段进展与结论\n\nExternal manual edit\n\n## Custom Note\n\nExtra details\n'
    await writeFile(created.filePath, editedMd, 'utf8')

    const readAfterEdit = await store.getNote(PERSONAL_SPACE_KEY, 'req-ext', 'stage-ext')
    assert.ok(readAfterEdit)
    assert.equal(readAfterEdit.updatedBy, 'user')
    assert.equal(readAfterEdit.sections.length, 2)
    assert.equal(readAfterEdit.sections[0].content, 'External manual edit')
    assert.equal(readAfterEdit.sections[1].key, 'custom-note')

    // Simulate .meta.json missing completely while .md exists
    const metaPath = created.filePath.replace(/\.md$/, '.meta.json')
    await rm(metaPath, { force: true })
    const readWithoutMeta = await store.getNote(PERSONAL_SPACE_KEY, 'req-ext', 'stage-ext')
    assert.ok(readWithoutMeta)
    assert.equal(readWithoutMeta.revision, 1)
    assert.equal(readWithoutMeta.sections.length, 2)
    assert.equal(readWithoutMeta.sections[0].content, 'External manual edit')
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('StageNoteStore serializes concurrent writes without losing updates', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-conc-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()
    const store = new StageNoteStore({ spaceManager })

    const appendCount = 12
    const tasks = Array.from({ length: appendCount }, (_, i) =>
      store.upsertSection(PERSONAL_SPACE_KEY, {
        requirementId: 'req-conc',
        stageId: 'stage-conc',
        section: 'verification',
        mode: 'append',
        content: `- case-${i + 1} passed`
      })
    )
    tasks.push(
      store.upsertSection(PERSONAL_SPACE_KEY, {
        requirementId: 'req-conc',
        stageId: 'stage-conc',
        section: 'summary',
        content: 'Concurrent summary'
      })
    )

    const results = await Promise.all(tasks)
    const revisions = results.map((r) => r.revision).sort((a, b) => a - b)
    assert.deepEqual(
      revisions,
      Array.from({ length: appendCount + 1 }, (_, i) => i + 1)
    )

    const finalNote = await store.getNote(PERSONAL_SPACE_KEY, 'req-conc', 'stage-conc')
    assert.ok(finalNote)
    assert.equal(finalNote.revision, appendCount + 1)
    const verSec = finalNote.sections.find((s) => s.key === 'verification')
    assert.ok(verSec)
    for (let i = 0; i < appendCount; i += 1) {
      assert.ok(verSec.content.includes(`- case-${i + 1} passed`), `missing case-${i + 1}`)
    }
    assert.equal(finalNote.sections.find((s) => s.key === 'summary')?.content, 'Concurrent summary')
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('StageNoteStore isolates notes per space, sanitizes traversal IDs, and avoids ID collisions', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-iso-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()

    const entA = buildEnterpriseSpaceKey('https://team-a.example.com', 'team-1')
    const entB = buildEnterpriseSpaceKey('https://team-b.example.com', 'team-2')
    await spaceManager.ensureSpaceDirs(entA)
    await spaceManager.ensureSpaceDirs(entB)

    assert.equal(await exists(spaceManager.getPaths(PERSONAL_SPACE_KEY).requirementNotesDir), true)
    assert.equal(await exists(spaceManager.getPaths(entA).requirementNotesDir), true)
    assert.equal(await exists(spaceManager.getPaths(entB).requirementNotesDir), true)

    const store = new StageNoteStore({ spaceManager })

    const pNote = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req-shared',
      stageId: 'stage-1',
      section: 'summary',
      content: 'Personal note'
    })
    const aNote = await store.upsertSection(entA, {
      requirementId: 'req-shared',
      stageId: 'stage-1',
      section: 'summary',
      content: 'Enterprise A note'
    })
    const bNote = await store.upsertSection(entB, {
      requirementId: 'req-shared',
      stageId: 'stage-1',
      section: 'summary',
      content: 'Enterprise B note'
    })

    assert.notEqual(pNote.filePath, aNote.filePath)
    assert.notEqual(aNote.filePath, bNote.filePath)
    assert.equal(
      (await store.getNote(PERSONAL_SPACE_KEY, 'req-shared', 'stage-1'))?.sections[0].content,
      'Personal note'
    )
    assert.equal(
      (await store.getNote(entA, 'req-shared', 'stage-1'))?.sections[0].content,
      'Enterprise A note'
    )
    assert.equal(
      (await store.getNote(entB, 'req-shared', 'stage-1'))?.sections[0].content,
      'Enterprise B note'
    )

    // Path traversal & collision safety
    const traversalNote = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: '../../etc/passwd',
      stageId: '../escape',
      section: 'summary',
      content: 'Safe inside space'
    })
    const personalNotesRoot = path.resolve(spaceManager.getPaths(PERSONAL_SPACE_KEY).requirementNotesDir)
    assert.ok(path.resolve(traversalNote.filePath).startsWith(`${personalNotesRoot}${path.sep}`))

    const slashId = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req/1',
      stageId: 'stage/a',
      section: 'summary',
      content: 'Slash ID'
    })
    const underscoreId = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req_1',
      stageId: 'stage_a',
      section: 'summary',
      content: 'Underscore ID'
    })
    assert.notEqual(slashId.filePath, underscoreId.filePath)
    assert.equal((await store.getNote(PERSONAL_SPACE_KEY, 'req/1', 'stage/a'))?.sections[0].content, 'Slash ID')
    assert.equal((await store.getNote(PERSONAL_SPACE_KEY, 'req_1', 'stage_a'))?.sections[0].content, 'Underscore ID')
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('StageNoteStore enforces per-section and total character caps cleanly and reports truncation metadata', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-caps-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()
    const store = new StageNoteStore({ spaceManager })

    assert.equal(STAGE_NOTE_AGENT_MAX_TOTAL_CHARS, 8_000)
    assert.equal(STAGE_NOTE_MAX_SECTION_CHARS, 5_000)
    assert.equal(STAGE_NOTE_MAX_TOTAL_CHARS, 16_000)

    const withinBudget = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-cap-ok',
      stageId: 'stage-cap',
      markdown: `## 关键文件与接口契约\n\n${'C'.repeat(4_800)}\n\n## 验证命令与结果\n\n- \`npm test\``
    })
    assert.equal(withinBudget.ok, true)
    assert.equal(withinBudget.truncated, false)
    assert.equal(withinBudget.maxChars, STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)
    assert.deepEqual(withinBudget.droppedSections, [])
    assert.ok((withinBudget.note?.markdown.length ?? 0) > 4_000)
    assert.ok((withinBudget.note?.markdown.length ?? 0) <= STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)

    // Single section > 5,000 chars triggers per-section truncation
    const hugeSection = 'A'.repeat(6_000)
    const s1 = await store.upsertSections(PERSONAL_SPACE_KEY, {
      requirementId: 'req-cap',
      stageId: 'stage-cap',
      sections: { summary: hugeSection }
    })
    assert.equal(s1.ok, true)
    assert.equal(s1.truncated, true)
    assert.equal(s1.maxChars, STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)
    assert.ok((s1.note?.sections[0]?.content.length ?? 0) <= STAGE_NOTE_MAX_SECTION_CHARS)
    assert.ok((s1.note?.markdown.length ?? 0) <= STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)

    // Fill multiple large agent sections (total > 8,000) + 1 short section
    for (const key of ['decisions', 'changes', 'contracts', 'verification']) {
      await store.upsertSection(PERSONAL_SPACE_KEY, {
        requirementId: 'req-cap',
        stageId: 'stage-cap',
        section: key,
        content: `${key}-`.repeat(350)
      })
    }
    const finalRes = await store.upsertSections(PERSONAL_SPACE_KEY, {
      requirementId: 'req-cap',
      stageId: 'stage-cap',
      sections: { risks: 'Short blocker preserved' }
    })
    assert.equal(finalRes.ok, true)
    assert.equal(finalRes.truncated, true)
    assert.equal(finalRes.maxChars, STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)
    const finalSnap = finalRes.note!
    assert.ok(finalSnap.markdown.length <= STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)
    // Water-filling cap preserves short section untouched
    assert.equal(
      finalSnap.sections.find((s) => s.key === 'risks')?.content,
      'Short blocker preserved'
    )

    // Excessive headings force dropping trailing sections and reporting `droppedSections`
    const manySectionsMd = Array.from(
      { length: 220 },
      (_, idx) => `## 非常长的章节标题编号_${String(idx + 1).padStart(3, '0')}_用于触发裁剪\n\n- item ${idx + 1}`
    ).join('\n\n')
    const droppedRes = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-cap-drop',
      stageId: 'stage-cap',
      markdown: manySectionsMd
    })
    assert.equal(droppedRes.ok, true)
    assert.equal(droppedRes.truncated, true)
    assert.ok((droppedRes.droppedSections?.length ?? 0) > 0)
    assert.ok((droppedRes.note?.markdown.length ?? 0) <= STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)

    // Manual user edits keep generous 5,000/section and 16,000/note limits
    const manualSnap = await store.saveFullNote(PERSONAL_SPACE_KEY, {
      requirementId: 'req-cap-manual',
      stageId: 'stage-cap',
      markdown: `## 当前结论与状态\n\n${'U'.repeat(4_600)}\n\n## 自定义笔记\n\n${'M'.repeat(4_600)}`
    })
    assert.ok(manualSnap.markdown.length > STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)
    assert.ok(manualSnap.markdown.length <= STAGE_NOTE_MAX_TOTAL_CHARS)
    assert.equal(manualSnap.sections[0]!.content.length, 4_600)
    assert.ok(manualSnap.sections[0]!.content.length <= STAGE_NOTE_MAX_SECTION_CHARS)
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('StageNoteStore clearNote deletes .md and .meta.json and emits null event', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-clear-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()

    const events: StageNoteUpdatedEvent[] = []
    const store = new StageNoteStore({
      spaceManager,
      onUpdated: (ev) => events.push(ev)
    })

    const created = await store.upsertSection(PERSONAL_SPACE_KEY, {
      requirementId: 'req-clr',
      stageId: 'stage-clr',
      section: 'summary',
      content: 'Will be cleared'
    })
    const metaPath = created.filePath.replace(/\.md$/, '.meta.json')
    assert.equal(await exists(created.filePath), true)
    assert.equal(await exists(metaPath), true)
    assert.ok((await readFile(created.filePath, 'utf8')).includes('Will be cleared'))

    await store.clearNote(PERSONAL_SPACE_KEY, 'req-clr', 'stage-clr')

    assert.equal(await exists(created.filePath), false)
    assert.equal(await exists(metaPath), false)
    assert.equal(await store.getNote(PERSONAL_SPACE_KEY, 'req-clr', 'stage-clr'), null)
    assert.equal(events.at(-1)?.note, null)

    // Clearing again when nonexistent does not throw
    await store.clearNote(PERSONAL_SPACE_KEY, 'req-clr', 'stage-clr')
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('StageNoteStore supports role-adaptive briefs & sections, protects user edits, locks, caps, and reverts via 5-entry history', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-v2-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()
    const store = new StageNoteStore({ spaceManager })

    // 1. Role-adaptive whole-brief replace works cleanly for non-dev roles (PM / Design / Ops)
    //    and has ZERO content-regex false positives (Ops paths + maintenance window timestamps accepted!)
    const opsBrief = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-ops',
      stageId: 'st-ops',
      requirementCode: 'REQ-85',
      stageName: '服务器升级 PHP 8.5',
      markdown: [
        '## 变更方案',
        '',
        '- **目标目录**：部署脚本统一迁至 `/home/deploy/php85`，FPM Socket 切换为 `/tmp/php-fpm.sock`。',
        '',
        '## 发布与回滚',
        '',
        '- **维护窗口**：02:00–04:00 灰度切流；若 5xx 升高则一键回切 PHP 8.3 systemd unit。',
        '',
        '## 风险依赖',
        '',
        '- **依赖项**：需先完成 Redis 扩展编译并通知值班群。'
      ].join('\n')
    })
    assert.equal(opsBrief.ok, true)
    assert.equal(opsBrief.note?.revision, 1)
    assert.deepEqual(
      opsBrief.note?.sections.map((s) => s.title),
      ['变更方案', '发布与回滚', '风险依赖']
    )
    assert.ok(opsBrief.note?.markdown.includes('/home/deploy/php85'))
    assert.ok(opsBrief.note?.markdown.includes('/tmp/php-fpm.sock'))
    assert.ok(opsBrief.note?.markdown.includes('02:00–04:00'))

    // 2. Atomic multi-section upsert preserves free role-appropriate headings in 1 revision
    const pmBatch = await store.upsertSections(PERSONAL_SPACE_KEY, {
      requirementId: 'req-v2',
      stageId: 'st-pm',
      requirementCode: 'REQ-3',
      stageName: '产品需求评审',
      sections: {
        核心结论: '- **定稿结论**：按单条 V2 商家规则配置锁态，共用 V3 白名单。',
        范围与验收口径: '- **一期范围**：仅覆盖后台规则保存与开关；前端展示锁图标。',
        待确认项: '- **权限归属**：运营主管是否默认具备解锁权限待确认。'
      }
    })
    assert.equal(pmBatch.ok, true)
    assert.equal(pmBatch.note?.revision, 1)
    assert.deepEqual(
      pmBatch.note?.sections.map((s) => s.title),
      ['核心结论', '范围与验收口径', '待确认项']
    )
    assert.equal(pmBatch.note?.sectionOwners?.['核心结论'], 'agent')

    // 3. Manual save marks ONLY edited sections as 'user', keeping untouched agent sections as 'agent'
    const manualMd = [
      '## 核心结论',
      '',
      '- **定稿结论**：人工确认：优先执行建表再放量。',
      '',
      '## 范围与验收口径',
      '',
      '- **一期范围**：仅覆盖后台规则保存与开关；前端展示锁图标。',
      '',
      '## 待确认项',
      '',
      '- **权限归属**：运营主管是否默认具备解锁权限待确认。'
    ].join('\n')
    const afterManual = await store.saveFullNote(PERSONAL_SPACE_KEY, {
      requirementId: 'req-v2',
      stageId: 'st-pm',
      markdown: manualMd
    })
    assert.equal(afterManual.revision, 2)
    assert.equal(afterManual.updatedBy, 'user')
    assert.equal(afterManual.sectionOwners?.['核心结论'], 'user')
    assert.equal(afterManual.sectionOwners?.['范围与验收口径'], 'agent')
    assert.equal(afterManual.historyCount, 1)

    // 4a. Whole-brief agent replace is blocked (`user_edited`) rather than clobbering manual edits
    const blockedWholeBrief = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-v2',
      stageId: 'st-pm',
      markdown: '## 核心结论\n\n- AI attempt to clobber manual edit'
    })
    assert.equal(blockedWholeBrief.ok, false)
    assert.equal(blockedWholeBrief.blocked, 'user_edited')
    assert.deepEqual(blockedWholeBrief.skippedUserSections, ['核心结论'])

    // 4b. Subsequent agent section upsert skips user-owned '核心结论' while updating '范围与验收口径' & deleting '待确认项'
    const afterAgent = await store.upsertSections(PERSONAL_SPACE_KEY, {
      requirementId: 'req-v2',
      stageId: 'st-pm',
      expectedRevision: 2,
      sections: {
        核心结论: '- AI attempt to overwrite user summary',
        范围与验收口径: '- **一期范围**：覆盖后台保存、开关与批量导入校验。',
        待确认项: ''
      }
    })
    assert.equal(afterAgent.ok, true)
    assert.equal(afterAgent.note?.revision, 3)
    assert.deepEqual(afterAgent.skippedUserSections, ['核心结论'])
    assert.deepEqual(afterAgent.updatedSections, ['范围与验收口径'])
    assert.deepEqual(afterAgent.deletedSections, ['待确认项'])
    assert.equal(
      afterAgent.note?.sections.find((s) => s.title === '核心结论')?.content,
      '- **定稿结论**：人工确认：优先执行建表再放量。'
    )
    assert.equal(afterAgent.note?.sections.find((s) => s.title === '待确认项'), undefined)

    // 5. Optimistic concurrency check rejects stale expectedRevision
    const staleRes = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-v2',
      stageId: 'st-pm',
      expectedRevision: 2,
      markdown: '## 核心结论\n\n- stale write'
    })
    assert.equal(staleRes.ok, false)
    assert.equal(staleRes.blocked, 'revision_conflict')

    // 6. Lock prevents agent updates until unlocked; `preserveUserSections: true` NEVER bypasses lock
    const lockedSnap = await store.setAiAutoUpdateLocked(PERSONAL_SPACE_KEY, 'req-v2', 'st-pm', true)
    assert.equal(lockedSnap?.aiAutoUpdateLocked, true)
    const blockedByLock = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-v2',
      stageId: 'st-pm',
      markdown: '## 核心结论\n\n- should be blocked'
    })
    assert.equal(blockedByLock.ok, false)
    assert.equal(blockedByLock.blocked, 'locked')

    const blockedPreserveWhileLocked = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-v2',
      stageId: 'st-pm',
      preserveUserSections: true,
      forceOverwriteUser: true,
      markdown: '## 范围与验收口径\n\n- compact must not bypass lock'
    })
    assert.equal(blockedPreserveWhileLocked.ok, false)
    assert.equal(blockedPreserveWhileLocked.blocked, 'locked')

    // Unlock and verify `preserveUserSections: true` preserves user-owned sections verbatim (even on heading collision or oversized agent body)
    await store.setAiAutoUpdateLocked(PERSONAL_SPACE_KEY, 'req-v2', 'st-pm', false)
    const preservedCompact = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-v2',
      stageId: 'st-pm',
      preserveUserSections: true,
      markdown: [
        '## 核心结论',
        '',
        '- AI 尝试覆盖人工章节（应被跳过）',
        '',
        '## 范围与验收口径',
        '',
        `- ${'B'.repeat(4_800)}`,
        '',
        '## 验收命令与清单',
        '',
        `- ${'C'.repeat(4_500)}`
      ].join('\n')
    })
    assert.equal(preservedCompact.ok, true)
    assert.equal(preservedCompact.note?.revision, 4)
    assert.deepEqual(preservedCompact.preservedUserSections, ['核心结论'])
    assert.deepEqual(preservedCompact.skippedUserSections, ['核心结论'])
    assert.equal(preservedCompact.truncated, true)
    assert.equal(preservedCompact.maxChars, STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)
    assert.equal(preservedCompact.note?.sectionOwners?.['核心结论'], 'user')
    assert.equal(preservedCompact.note?.sectionOwners?.['范围与验收口径'], 'agent')
    assert.equal(
      preservedCompact.note?.sections.find((s) => s.title === '核心结论')?.content,
      '- **定稿结论**：人工确认：优先执行建表再放量。'
    )

    // When incoming omits the user-owned section (as compact prompt instructs), user section is still preserved verbatim
    const preservedOmitted = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-v2',
      stageId: 'st-pm',
      preserveUserSections: true,
      markdown: '## 范围与验收口径\n\n- **校验规则**：保存与批量导入共用 `RuleValidator::check()`。'
    })
    assert.equal(preservedOmitted.ok, true)
    assert.equal(preservedOmitted.note?.revision, 5)
    assert.deepEqual(preservedOmitted.preservedUserSections, ['核心结论'])
    assert.deepEqual(preservedOmitted.skippedUserSections, [])
    assert.equal(preservedOmitted.truncated, false)
    assert.equal(preservedOmitted.note?.sectionOwners?.['核心结论'], 'user')
    assert.equal(
      preservedOmitted.note?.sections.find((s) => s.title === '核心结论')?.content,
      '- **定稿结论**：人工确认：优先执行建表再放量。'
    )
    assert.equal(preservedOmitted.note?.sections.find((s) => s.title === '验收命令与清单'), undefined)

    // 7. 5-revision history ring buffer + revertToPreviousRevision
    for (let i = 1; i <= 6; i += 1) {
      await store.replaceBrief(PERSONAL_SPACE_KEY, {
        requirementId: 'req-v2',
        stageId: 'st-pm',
        forceOverwriteUser: true,
        markdown: `## 核心结论\n\n- 评审轮次 ${i}`
      })
    }
    const beforeRevert = await store.getNote(PERSONAL_SPACE_KEY, 'req-v2', 'st-pm')
    assert.equal(beforeRevert?.revision, 11)
    assert.equal(beforeRevert?.historyCount, STAGE_NOTE_MAX_HISTORY)
    const history = await store.getHistory(PERSONAL_SPACE_KEY, 'req-v2', 'st-pm')
    assert.equal(history.length, STAGE_NOTE_MAX_HISTORY)
    assert.equal(history.at(-1)?.revision, 10)

    const reverted = await store.revertToPreviousRevision(PERSONAL_SPACE_KEY, 'req-v2', 'st-pm')
    assert.ok(reverted)
    assert.equal(reverted.revision, 12)
    assert.equal(reverted.historyCount, STAGE_NOTE_MAX_HISTORY - 1)
    assert.ok(reverted.markdown.includes('评审轮次 5'))
    assert.ok(!reverted.markdown.includes('评审轮次 6'))

    // 8. recordDelivery is a no-op and never creates blockquote receipt notes
    const deliveryRes = await store.recordDelivery(
      PERSONAL_SPACE_KEY,
      {
        id: 'req-del',
        teamId: 'team-1',
        code: 'REQ-99',
        stages: [{ id: 'st-qa', name: '自测交付' }],
        latestHandoffs: [
          {
            id: 'h-1',
            requirementId: 'req-del',
            teamId: 'team-1',
            fromStageId: 'st-qa',
            confirmedByUserId: 'u-1',
            handoffKind: 'stage_complete',
            markdownContent: '已完成「自测交付」。',
            createdAt: new Date().toISOString()
          }
        ]
      } as never,
      'h-1',
      'u-1'
    )
    assert.equal(deliveryRes, undefined)
    assert.equal(await store.getNote(PERSONAL_SPACE_KEY, 'req-del', 'st-qa'), null)
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('Role-agnostic extractStageNotePreview renders actual ## headings (up to 4) across PM/Design/Dev/QA/Ops & detectStageNoteStaleness stays objective', () => {
  const pmPreview = extractStageNotePreview(
    [
      '## 核心结论',
      '',
      '- **审批通过**：[PRD v2](https://feishu.cn/docx/123) 冻结一期范围。',
      '',
      '## 范围与验收口径',
      '',
      '- 支持规则锁态配置。',
      '',
      '## 待确认项',
      '',
      '- 灰度白名单人选。'
    ].join('\n')
  )
  assert.equal(pmPreview.leadBullet, '审批通过：PRD v2 冻结一期范围。')
  assert.deepEqual(pmPreview.sectionTags, ['核心结论', '范围与验收口径', '待确认项'])

  const designPreview = extractStageNotePreview(
    [
      '## 设计方案与链接',
      '',
      '- Figma 终稿已定版。',
      '',
      '## 关键交互决策',
      '',
      '- 锁定态禁用切换按钮。',
      '',
      '## 交付注意点',
      '',
      '- 兼容深色模式。',
      '',
      '## 超长章节标题测试超过十四个字符需要截断展示',
      '',
      '- 补充。',
      '',
      '## 第五个章节不应超出上限',
      '',
      '- 忽略。'
    ].join('\n')
  )
  assert.equal(designPreview.leadBullet, 'Figma 终稿已定版。')
  assert.equal(designPreview.sectionTags.length, 4)
  assert.deepEqual(designPreview.sectionTags.slice(0, 3), ['设计方案与链接', '关键交互决策', '交付注意点'])
  assert.ok(designPreview.sectionTags[3]!.endsWith('…'))
  assert.ok(designPreview.sectionTags[3]!.length <= 14)

  const fresh = detectStageNoteStaleness({
    noteUpdatedAt: '2026-10-01T10:15:00.000Z',
    sessions: [
      {
        messages: [
          { role: 'assistant', createdAt: '2026-10-01T10:20:00.000Z', text: 'small incremental follow-up' }
        ]
      }
    ]
  })
  assert.equal(fresh.stale, false)

  const staleByFile = detectStageNoteStaleness({
    noteUpdatedAt: '2026-10-01T10:15:00.000Z',
    sessions: [
      {
        messages: [
          {
            role: 'assistant',
            createdAt: '2026-10-01T10:20:00.000Z',
            blocks: [{ type: 'file_change' }]
          }
        ]
      }
    ]
  })
  assert.equal(staleByFile.stale, true)
  assert.equal(staleByFile.reason, 'post_note_file_changes')

  const staleByTurns = detectStageNoteStaleness({
    noteUpdatedAt: '2026-10-01T10:15:00.000Z',
    sessions: [
      {
        messages: [
          { role: 'user', createdAt: '2026-10-01T10:16:00.000Z', text: 'change schema' },
          { role: 'assistant', createdAt: '2026-10-01T10:17:00.000Z', text: 'updated schema' },
          { role: 'user', createdAt: '2026-10-01T10:18:00.000Z', text: 'run tests' },
          { role: 'assistant', createdAt: '2026-10-01T10:19:00.000Z', text: 'tests passed' }
        ]
      }
    ]
  })
  assert.equal(staleByTurns.stale, true)
  assert.equal(staleByTurns.reason, 'post_note_turns')
})

test('parseStageNoteMarkdown and extractStageNotePreview handle Markdown tables and fenced code blocks cleanly', () => {
  const tableAndCodeMd = [
    '## 验证命令与结果',
    '',
    '```bash',
    '## Not a heading inside bash block',
    'cd apps/desktop && node --import tsx --test test/stage-note-store.test.ts',
    '```',
    '',
    '## 关键文件与接口契约',
    '',
    '| 接口 | 文件与符号 | 关键返回字段 |',
    '| --- | :---: | ---: |',
    '| `GET /api/v1/orders/export` | `src/orders/export.ts::exportCsv()` | `cursor`, `rows[]` |',
    '',
    '## 阻塞与下一步',
    '',
    '- 复现命令：`curl -i http://127.0.0.1:8080/health`'
  ].join('\n')

  const parsed = parseStageNoteMarkdown(tableAndCodeMd, [], '2026-12-18T10:00:00.000Z')
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0]!.title, '验证命令与结果')
  assert.ok(parsed[0]!.content.includes('## Not a heading inside bash block'))
  assert.equal(parsed[1]!.title, '关键文件与接口契约')
  assert.ok(parsed[1]!.content.includes('| `GET /api/v1/orders/export` |'))

  // Section 1 has only a fenced code block -> preview falls back to section 2's table data row (skipping `| --- | :---: | ---: |` and header)
  const preview = extractStageNotePreview(tableAndCodeMd)
  assert.deepEqual(preview.sectionTags, ['验证命令与结果', '关键文件与接口契约', '阻塞与下一步'])
  assert.ok(!preview.leadBullet.includes('---'), `table separator must never be picked as leadBullet: ${preview.leadBullet}`)
  assert.ok(preview.leadBullet.includes('GET /api/v1/orders/export'))
  assert.ok(preview.leadBullet.includes('src/orders/export.ts::exportCsv()'))

  // Pipe-less table separator (`--- | ---`) is also skipped cleanly
  const pipelessTablePreview = extractStageNotePreview(
    [
      '## 契约表',
      '',
      '字段 | 类型',
      '--- | ---',
      '`expectedRevision` | `number`'
    ].join('\n')
  )
  assert.equal(pipelessTablePreview.leadBullet, 'expectedRevision · number')
})

test('StageNoteStore replaceBrief with preserveUserSections keeps user section order on out-of-order collisions and protects user sections under combined 16k budget', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-preserve-edge-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()
    const store = new StageNoteStore({ spaceManager })

    // (a) All-user-owned note [UserA, UserB] + out-of-order colliding incoming `## UserB` -> exact no-op, same revision, exact order preserved
    const manualSaved = await store.saveFullNote(PERSONAL_SPACE_KEY, {
      requirementId: 'req-all-user',
      stageId: 'st-user',
      markdown: [
        '## UserA',
        '',
        '- 人工段落 A 原文',
        '',
        '## UserB',
        '',
        '- 人工段落 B 原文'
      ].join('\n')
    })
    assert.equal(manualSaved.revision, 1)
    assert.deepEqual(
      manualSaved.sections.map((s) => s.title),
      ['UserA', 'UserB']
    )

    const noopCompact = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-all-user',
      stageId: 'st-user',
      preserveUserSections: true,
      markdown: '## UserB\n\n- AI attempted overwrite of UserB only'
    })
    assert.equal(noopCompact.ok, true)
    assert.equal(noopCompact.note?.revision, 1, 'must not write a spurious revision when only colliding user sections appear')
    assert.deepEqual(noopCompact.updatedSections, [])
    assert.deepEqual(noopCompact.deletedSections, [])
    assert.deepEqual(noopCompact.preservedUserSections, ['UserA', 'UserB'])
    assert.deepEqual(noopCompact.skippedUserSections, ['userb'])
    assert.deepEqual(
      noopCompact.note?.sections.map((s) => s.title),
      ['UserA', 'UserB'],
      'must keep user sections in original relative order'
    )
    assert.equal(noopCompact.note?.markdown, manualSaved.markdown)

    // (b) Combined user + agent sections exceeding 16,000 total cap: user sections remain 100% verbatim while agent sections truncate/drop
    const userSec1Body = `U1-${'a'.repeat(4_800)}`
    const userSec2Body = `U2-${'b'.repeat(4_800)}`
    const userSec3Body = `U3-${'c'.repeat(4_800)}`
    const heavyManual = await store.saveFullNote(PERSONAL_SPACE_KEY, {
      requirementId: 'req-budget-16k',
      stageId: 'st-budget',
      markdown: [
        '## 人工规范一',
        '',
        userSec1Body,
        '',
        '## 人工规范二',
        '',
        userSec2Body,
        '',
        '## 人工规范三',
        '',
        userSec3Body
      ].join('\n')
    })
    assert.equal(heavyManual.revision, 1)
    assert.ok(heavyManual.markdown.length > 14_000)
    assert.ok(heavyManual.markdown.length <= STAGE_NOTE_MAX_TOTAL_CHARS)

    const overflowCompact = await store.replaceBrief(PERSONAL_SPACE_KEY, {
      requirementId: 'req-budget-16k',
      stageId: 'st-budget',
      preserveUserSections: true,
      markdown: [
        '## AI 变更记录',
        '',
        `A1-${'x'.repeat(3_500)}`,
        '',
        '## AI 验证记录',
        '',
        `A2-${'y'.repeat(3_500)}`
      ].join('\n')
    })
    assert.equal(overflowCompact.ok, true)
    assert.equal(overflowCompact.truncated, true)
    assert.ok((overflowCompact.note?.markdown.length ?? 0) <= STAGE_NOTE_MAX_TOTAL_CHARS)
    assert.deepEqual(overflowCompact.preservedUserSections, ['人工规范一', '人工规范二', '人工规范三'])
    // Every user-owned section stays 100% verbatim and user-owned
    assert.equal(overflowCompact.note?.sections.find((s) => s.title === '人工规范一')?.content, userSec1Body)
    assert.equal(overflowCompact.note?.sections.find((s) => s.title === '人工规范二')?.content, userSec2Body)
    assert.equal(overflowCompact.note?.sections.find((s) => s.title === '人工规范三')?.content, userSec3Body)
    assert.equal(overflowCompact.note?.sectionOwners?.['人工规范一'], 'user')
    assert.equal(overflowCompact.note?.sectionOwners?.['人工规范二'], 'user')
    assert.equal(overflowCompact.note?.sectionOwners?.['人工规范三'], 'user')
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})
