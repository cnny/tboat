import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import type { FastUtilityTurnInput, FastUtilityTurnResult } from '../src/main/agents/engine.js'
import { ProjectStore } from '../src/main/projects/store.js'
import {
  buildStaticRecommenderSystemContext,
  FAST_RECOMMEND_TIMEOUT_MS,
  RequirementProjectRecommender
} from '../src/main/requirements/project-recommender.js'
import { WorktreeManager } from '../src/main/worktrees/manager.js'
import {
  autoMatchAndEnsureWorktree,
  clearProjectProfileCache
} from '../src/main/worktrees/project-matcher.js'
import type { AppSettings } from '../src/shared/types.js'

const execFileAsync = promisify(execFile)

async function initGitRepo(
  repoDir: string,
  files: Record<string, string>,
  remoteUrl?: string
): Promise<void> {
  await mkdir(repoDir, { recursive: true })
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir })
  await execFileAsync('git', ['config', 'user.email', 'test@tboat.dev'], { cwd: repoDir })
  await execFileAsync('git', ['config', 'user.name', 'TBoat Test'], { cwd: repoDir })
  if (remoteUrl) {
    await execFileAsync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: repoDir })
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repoDir, rel)
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
  await execFileAsync('git', ['add', '-A'], { cwd: repoDir })
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir })
}

function makeSettings(overrides?: Partial<AppSettings>): AppSettings {
  return {
    language: 'zh-CN',
    enabledAgents: { codex: true, antigravity: false, claude: false },
    defaultAgentType: 'codex',
    defaultModelByAgent: { codex: 'gpt-6.3-astra' },
    defaultEffortByAgent: { codex: 'high' },
    defaultPermissionMode: 'accept_edits',
    defaultServiceTier: 'default',
    ...overrides
  } as AppSettings
}

test('buildStaticRecommenderSystemContext enriches catalog with CLAUDE.md/AGENTS.md, enterprise description, knowledgeTerms, and historical bindings', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-rec-catalog-'))
  try {
    clearProjectProfileCache()
    assert.equal(FAST_RECOMMEND_TIMEOUT_MS, 20_000)

    const userDataPath = path.join(root, 'user-data')
    const cpmDir = path.join(root, 'cpm-backend-new')
    const awsDir = path.join(root, 'coupert.com-aws')

    await initGitRepo(
      cpmDir,
      {
        'composer.json': JSON.stringify({ require: { 'laravel/framework': '^8.0', 'dcat/laravel-admin': '^2.0' } }),
        'README.md': 'cpm\n',
        'CLAUDE.md': '# cpm-backend-new\nCPM 运营管理后台。Dcat Admin 管理页面与定时任务。\n'
      },
      'git@git.example.com:cp/cpm-backend-new.git'
    )
    await initGitRepo(
      awsDir,
      {
        'composer.json': JSON.stringify({ require: { php: '^7.4' } }),
        'README.md': 'docker up\n',
        'AGENTS.md': '# coupert.com-aws\nCoupert 主服务端，包含 app/extension/webapi/user 模块。\n'
      },
      'git@git.example.com:cp/coupert.com-aws.git'
    )

    const projectStore = new ProjectStore(userDataPath)
    const cpm = await projectStore.create({ name: 'cpm-backend-new', folderPath: cpmDir })
    const aws = await projectStore.create({ name: 'coupert.com-aws', folderPath: awsDir })

    const ctx = buildStaticRecommenderSystemContext({
      projects: [cpm, aws],
      locale: 'zh-CN',
      enterpriseProjects: [
        {
          id: 'ep-cpm',
          name: 'CPM Admin',
          gitRemote: 'https://git.example.com/cp/cpm-backend-new.git',
          description: '商家运营后台与 AT 开关管理'
        }
      ],
      knowledgeTerms: [
        { name: 'AT商家开关', aliases: ['自动重开'], projectIds: ['ep-cpm'] }
      ],
      historicalBindings: [
        {
          requirementCode: 'REQ-11',
          requirementTitle: 'AT 商家开关 3.3：一键放开计入 CP 收入',
          localProjectId: cpm.id,
          updatedAt: '2026-12-14T02:54:00Z'
        }
      ]
    })

    assert.ok(ctx.includes('CPM 运营管理后台'))
    assert.ok(ctx.includes('商家运营后台与 AT 开关管理'))
    assert.ok(ctx.includes('git.example.com/cp/cpm-backend-new'))
    assert.ok(ctx.includes('AT商家开关'))
    assert.ok(ctx.includes('REQ-11 AT 商家开关 3.3'))
    assert.ok(ctx.includes('noLocalRepoReason'))
    assert.ok(ctx.includes('Coupert 主服务端'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('RequirementProjectRecommender uses 20s timeout, returns honest noLocalRepoReason, surfaces fallbackReason without caching timeouts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-rec-behavior-'))
  try {
    clearProjectProfileCache()
    const userDataPath = path.join(root, 'user-data')
    const worktreesRoot = path.join(root, 'worktrees')
    const phpA = path.join(root, 'cpm-backend-new')
    const phpB = path.join(root, 'coupert.com-aws')

    await initGitRepo(phpA, {
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^8.0' } }),
      'CLAUDE.md': '# cpm-backend-new\nCPM 运营管理后台\n'
    })
    await initGitRepo(phpB, {
      'composer.json': JSON.stringify({ require: { php: '^7.4' } }),
      'AGENTS.md': '# coupert.com-aws\nCoupert 主服务端\n'
    })

    const projectStore = new ProjectStore(userDataPath)
    const worktreeManager = new WorktreeManager({ userDataPath, worktreesRoot })
    await projectStore.create({ name: 'cpm-backend-new', folderPath: phpA })
    await projectStore.create({ name: 'coupert.com-aws', folderPath: phpB })

    const observedInputs: FastUtilityTurnInput[] = []
    let mode: 'timeout' | 'no_local' = 'timeout'

    const recommender = new RequirementProjectRecommender({
      projectStore,
      worktreeManager,
      getSettings: () => makeSettings(),
      runFastUtilityTurn: async (turnInput): Promise<FastUtilityTurnResult> => {
        observedInputs.push(turnInput)
        if (mode === 'timeout') {
          return {
            ok: false,
            text: '',
            agentType: 'codex',
            modelId: 'gpt-6.3-astra',
            reasoningEffort: 'low',
            latencyMs: 20_000,
            error: 'Fast utility turn timed out after 20000ms'
          }
        }
        return {
          ok: true,
          text: JSON.stringify({
            recommendedProjectId: null,
            confidence: 'low',
            reason: '该需求对应 Go/Next.js 权限后台，当前未绑定该仓库',
            noLocalRepoReason: '需要 nextjs-front-backend / Go 权限仓库，本地项目中未找到',
            suggestedSessionTitle: 'V2 规则权限控制',
            alternatives: []
          }),
          agentType: 'codex',
          modelId: 'gpt-6.3-astra',
          reasoningEffort: 'low',
          latencyMs: 900
        }
      }
    })

    // 1. Timeout surfaces fallbackReason and uses 20_000ms timeout
    const timedOut = await recommender.recommend({
      requirementId: 'req-3',
      requirementCode: 'REQ-3',
      requirementTitle: '【12W3】V2 规则后台治理：增加规则操作权限',
      prdContent: '为后台 V2 规则增加权限控制',
      stageId: 'st-3',
      stageName: '后端开发',
      requirementUpdatedAt: '2026-12-16T08:00:00Z'
    })
    assert.equal(observedInputs[0]?.timeoutMs, 20_000)
    assert.equal(timedOut.source, 'heuristic_fallback')
    assert.ok(timedOut.fallbackReason?.includes('timed out'))

    // 2. Retry immediately (timeout was NOT cached) -> honest null + noLocalRepoReason
    mode = 'no_local'
    const noLocal = await recommender.recommend({
      requirementId: 'req-3',
      requirementCode: 'REQ-3',
      requirementTitle: '【12W3】V2 规则后台治理：增加规则操作权限',
      prdContent: '为后台 V2 规则增加权限控制',
      stageId: 'st-3',
      stageName: '后端开发',
      requirementUpdatedAt: '2026-12-16T08:00:00Z'
    })
    assert.equal(observedInputs.length, 2)
    assert.equal(noLocal.source, 'fast_model')
    assert.equal(noLocal.recommendedProjectId, null)
    assert.equal(noLocal.confidence, 'low')
    assert.ok(noLocal.noLocalRepoReason?.includes('Go'))
    assert.equal(noLocal.fallbackReason, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('RequirementProjectRecommender serializes background calls (concurrency=1), caches by requirementUpdatedAt/stageId/projectsSignature, and clears cache', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-rec-serial-'))
  try {
    clearProjectProfileCache()
    const userDataPath = path.join(root, 'user-data')
    const worktreesRoot = path.join(root, 'worktrees')
    const phpA = path.join(root, 'cpm-backend-new')
    const phpB = path.join(root, 'coupert.com-aws')

    await initGitRepo(phpA, {
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^8.0' } })
    })
    await initGitRepo(phpB, {
      'composer.json': JSON.stringify({ require: { php: '^7.4' } })
    })

    const projectStore = new ProjectStore(userDataPath)
    const worktreeManager = new WorktreeManager({ userDataPath, worktreesRoot })
    const projA = await projectStore.create({ name: 'cpm-backend-new', folderPath: phpA })
    const projB = await projectStore.create({ name: 'coupert.com-aws', folderPath: phpB })

    let activeCalls = 0
    let maxConcurrentCalls = 0
    let totalCalls = 0

    const recommender = new RequirementProjectRecommender({
      projectStore,
      worktreeManager,
      getSettings: () => makeSettings(),
      runFastUtilityTurn: async (turnInput): Promise<FastUtilityTurnResult> => {
        activeCalls += 1
        totalCalls += 1
        maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls)
        await new Promise((r) => setTimeout(r, 35))
        activeCalls -= 1
        const pick = turnInput.prompt.includes('REQ-10') ? projB.id : projA.id
        return {
          ok: true,
          text: JSON.stringify({
            recommendedProjectId: pick,
            confidence: 'high',
            reason: '匹配对应业务仓库',
            noLocalRepoReason: null,
            alternatives: []
          }),
          agentType: 'codex',
          modelId: 'gpt-6.3-astra',
          reasoningEffort: 'low',
          latencyMs: 35
        }
      }
    })

    // Fire 3 concurrent background recommendations for 3 distinct stages
    const [r1, r2, r3] = await Promise.all([
      recommender.recommend({
        requirementId: 'req-10',
        requirementCode: 'REQ-10',
        requirementTitle: 'SIE 静默修规则',
        stageId: 'st-10',
        stageName: '后端开发',
        requirementUpdatedAt: '2026-12-16T01:00:00Z',
        background: true
      }),
      recommender.recommend({
        requirementId: 'req-11',
        requirementCode: 'REQ-11',
        requirementTitle: 'AT 商家开关',
        stageId: 'st-11',
        stageName: '后端开发',
        requirementUpdatedAt: '2026-12-16T01:00:00Z',
        background: true
      }),
      recommender.recommend({
        requirementId: 'req-12',
        requirementCode: 'REQ-12',
        requirementTitle: 'Google 登录认证',
        stageId: 'st-12',
        stageName: '后端开发',
        requirementUpdatedAt: '2026-12-16T01:00:00Z',
        background: true
      })
    ])

    assert.equal(maxConcurrentCalls, 1)
    assert.equal(totalCalls, 3)
    assert.equal(r1.recommendedProjectId, projB.id)
    assert.equal(r2.recommendedProjectId, projA.id)
    assert.equal(r3.recommendedProjectId, projA.id)

    // Repeat REQ-10 with same requirementUpdatedAt -> cache hit (no new LLM call)
    const r1Cached = await recommender.recommend({
      requirementId: 'req-10',
      requirementCode: 'REQ-10',
      requirementTitle: 'SIE 静默修规则',
      stageId: 'st-10',
      stageName: '后端开发',
      requirementUpdatedAt: '2026-12-16T01:00:00Z',
      background: true
    })
    assert.equal(totalCalls, 3)
    assert.equal(r1Cached.recommendedProjectId, projB.id)

    // Clear cache -> invokes LLM again
    recommender.clearCache()
    await recommender.recommend({
      requirementId: 'req-10',
      requirementCode: 'REQ-10',
      requirementTitle: 'SIE 静默修规则',
      stageId: 'st-10',
      stageName: '后端开发',
      requirementUpdatedAt: '2026-12-16T01:00:00Z',
      background: true
    })
    assert.equal(totalCalls, 4)

    // End-to-end Tier 1 -> Tier 2 escalation via recommendForAutoMatch
    const autoRes = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-10',
        requirementCode: 'REQ-10',
        requirementTitle: 'SIE 静默修规则',
        stageId: 'st-10',
        stageName: '后端开发',
        requirementUpdatedAt: '2026-12-16T01:00:00Z'
      },
      {
        projectStore,
        worktreeManager,
        recommendTier2: (inp, t1) => recommender.recommendForAutoMatch(inp, t1)
      }
    )
    assert.equal(autoRes.matched, true)
    assert.equal(autoRes.source, 'auto')
    assert.equal(autoRes.projectId, projB.id)
    assert.ok(autoRes.worktree?.isGitWorktree)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('RequirementProjectRecommender only short-circuits fast_model on deterministic hard evidence and degrades gracefully on timeout', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-rec-det-'))
  try {
    clearProjectProfileCache()
    const userDataPath = path.join(root, 'user-data')
    const worktreesRoot = path.join(root, 'worktrees')
    const feDir = path.join(root, 'fe-portal')
    const beDir = path.join(root, 'be-api')

    await initGitRepo(
      feDir,
      {
        'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', vite: '^6.0.0' } }),
        'src/pages/Order.tsx': 'export const Order = () => null\n'
      },
      'git@github.com:acme/fe-portal.git'
    )
    await initGitRepo(
      beDir,
      {
        'package.json': JSON.stringify({ dependencies: { fastify: '^5.0.0', prisma: '^6.0.0' } }),
        'src/routes/order.ts': 'export const orderRoute = true\n'
      },
      'git@github.com:acme/be-api.git'
    )

    const projectStore = new ProjectStore(userDataPath)
    const worktreeManager = new WorktreeManager({ userDataPath, worktreesRoot })
    const feProj = await projectStore.create({ name: 'fe-portal', folderPath: feDir })
    const beProj = await projectStore.create({ name: 'be-api', folderPath: beDir })

    let fastModelCalls = 0
    let failMode = false
    const recommender = new RequirementProjectRecommender({
      projectStore,
      worktreeManager,
      getSettings: () => makeSettings(),
      runFastUtilityTurn: async (): Promise<FastUtilityTurnResult> => {
        fastModelCalls += 1
        if (failMode) {
          return {
            ok: false,
            text: '',
            agentType: 'codex',
            modelId: 'gpt-6.3-astra',
            reasoningEffort: 'low',
            latencyMs: 20_000,
            error: 'timeout'
          }
        }
        return {
          ok: true,
          text: JSON.stringify({
            recommendedProjectId: beProj.id,
            confidence: 'high',
            reason: 'LLM confirmed backend repo',
            noLocalRepoReason: null,
            alternatives: []
          }),
          agentType: 'codex',
          modelId: 'gpt-6.3-astra',
          reasoningEffort: 'low',
          latencyMs: 120
        }
      }
    })

    // 1. Heuristic-only high score (stage stack match without disk path or gitRemote) MUST invoke fast_model
    const heuristicHighCase = await recommender.recommend({
      requirementId: 'req-det-1',
      requirementCode: 'REQ-D1',
      requirementTitle: 'be-api 接口改造',
      prdContent: '在 be-api 增加状态字段',
      stageId: 'st-det-1',
      stageName: '后端开发'
    })
    assert.equal(fastModelCalls, 1, 'Heuristic-only high score (even with repo name in title & PRD) must NOT bypass fast_model')
    assert.equal(heuristicHighCase.source, 'fast_model')
    assert.equal(heuristicHighCase.recommendedProjectId, beProj.id)

    // 2. When fast_model times out on heuristic-high case, gracefully falls back to heuristic result
    failMode = true
    const fallbackCase = await recommender.recommend({
      requirementId: 'req-det-2',
      requirementCode: 'REQ-D2',
      requirementTitle: '新增支付接口',
      prdContent: '服务端增加支付回调接口',
      stageId: 'st-det-2',
      stageName: '后端开发'
    })
    assert.equal(fastModelCalls, 2)
    assert.equal(fallbackCase.source, 'heuristic_fallback')
    assert.equal(fallbackCase.recommendedProjectId, beProj.id)
    assert.equal(fallbackCase.confidence, 'high')
    assert.equal(fallbackCase.fallbackReason, 'timeout')

    // 3. Deterministic hard evidence: verified disk file path DOES short-circuit fast_model
    failMode = false
    const fileEvidence = await recommender.recommend({
      requirementId: 'req-det-3',
      requirementCode: 'REQ-D3',
      requirementTitle: '订单页交互优化',
      prdContent: '调整 src/pages/Order.tsx 中的提交按钮状态',
      stageId: 'st-det-3',
      stageName: '前端开发'
    })
    assert.equal(fastModelCalls, 2, 'Verified disk file path hit should short-circuit fast_model')
    assert.equal(fileEvidence.recommendedProjectId, feProj.id)
    assert.equal(fileEvidence.confidence, 'high')

    // 4. Deterministic hard evidence: exact handoff gitRemote match DOES short-circuit fast_model
    const remoteEvidence = await recommender.recommend({
      requirementId: 'req-det-4',
      requirementCode: 'REQ-D4',
      requirementTitle: '回归测试',
      stageId: 'st-det-4',
      stageName: '自测交付',
      handoffGitRefs: [
        { gitRemote: 'https://github.com/acme/be-api.git', branch: 'tboat/req-d4', fromStageName: '后端开发' }
      ]
    })
    assert.equal(fastModelCalls, 2, 'Exact gitRemote match should short-circuit fast_model')
    assert.equal(remoteEvidence.recommendedProjectId, beProj.id)
    assert.equal(remoteEvidence.confidence, 'high')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
