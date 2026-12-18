import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { ProjectStore } from '../src/main/projects/store.js'
import { WorktreeManager } from '../src/main/worktrees/manager.js'
import {
  autoMatchAndEnsureWorktree,
  clearProjectProfileCache,
  matchLocalProject,
  scanProjectProfile
} from '../src/main/worktrees/project-matcher.js'
import type { Project } from '../src/shared/types.js'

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

function makeProject(overrides: Partial<Project> & { id: string; name: string; folderPath: string }): Project {
  const now = new Date().toISOString()
  return {
    id: overrides.id,
    name: overrides.name,
    folderPath: overrides.folderPath,
    instructions: overrides.instructions ?? '',
    color: overrides.color ?? '#2C2C2A',
    archived: overrides.archived ?? false,
    defaultAgentType: overrides.defaultAgentType ?? null,
    defaultModelId: overrides.defaultModelId ?? null,
    defaultReasoningEffort: overrides.defaultReasoningEffort ?? null,
    defaultPermissionMode: overrides.defaultPermissionMode ?? null,
    worktreeSetup: overrides.worktreeSetup ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now
  }
}

test('matchLocalProject directly hits when only one unarchived local Git project exists', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-single-'))
  try {
    clearProjectProfileCache()
    const repoDir = path.join(root, 'solo-app')
    await initGitRepo(repoDir, {
      'package.json': JSON.stringify({
        name: 'solo-app',
        dependencies: { react: '^19.0.0', vite: '^6.0.0' }
      })
    })

    const archivedDir = path.join(root, 'old-archived')
    await initGitRepo(archivedDir, {
      'package.json': JSON.stringify({ name: 'old-archived' })
    })

    const result = matchLocalProject({
      requirementTitle: '重构用户中心',
      prdContent: '优化登录体验与个人资料页',
      stageName: '方案设计',
      localProjects: [
        makeProject({ id: 'proj-solo', name: 'solo-app', folderPath: repoDir }),
        makeProject({ id: 'proj-arch', name: 'old-archived', folderPath: archivedDir, archived: true })
      ]
    })

    assert.equal(result.matchedProjectId, 'proj-solo')
    assert.equal(result.matchedProjectName, 'solo-app')
    assert.equal(result.confidence, 'high')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('matchLocalProject accurately distinguishes dual frontend/backend repos by stage role & tech stack', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-dual-'))
  try {
    clearProjectProfileCache()
    const feDir = path.join(root, 'fe-portal')
    const beDir = path.join(root, 'be-api')

    await initGitRepo(feDir, {
      'package.json': JSON.stringify({
        name: 'fe-portal',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', tailwindcss: '^4.0.0' },
        devDependencies: { vite: '^6.0.0' }
      }),
      'src/pages/Home.tsx': 'export function Home() { return null }\n'
    })

    await initGitRepo(beDir, {
      'package.json': JSON.stringify({
        name: 'be-api',
        dependencies: { fastify: '^5.0.0', '@prisma/client': '^6.0.0', ioredis: '^5.0.0' }
      }),
      'src/routes/health.ts': 'export const health = true\n'
    })

    const localProjects = [
      makeProject({ id: 'proj-fe', name: 'fe-portal', folderPath: feDir }),
      makeProject({ id: 'proj-be', name: 'be-api', folderPath: beDir })
    ]

    const beMatch = matchLocalProject({
      requirementTitle: '积分商城兑换功能',
      prdContent: '新增积分扣减与账本流水接口',
      stageName: '后端开发',
      localProjects
    })
    assert.equal(beMatch.matchedProjectId, 'proj-be')
    assert.equal(beMatch.confidence, 'high')

    const feMatch = matchLocalProject({
      requirementTitle: '积分商城兑换功能',
      prdContent: '完成兑换商城首页与兑换记录弹窗交互',
      stageName: '前端开发',
      localProjects
    })
    assert.equal(feMatch.matchedProjectId, 'proj-fe')
    assert.equal(feMatch.confidence, 'high')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('matchLocalProject verifies real file path evidence from PRD and upstream handoff docs (+80)', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-path-'))
  try {
    clearProjectProfileCache()
    const svcOrders = path.join(root, 'svc-orders')
    const svcBilling = path.join(root, 'svc-billing')

    await initGitRepo(svcOrders, {
      'go.mod': 'module example.com/svc-orders\n\ngo 1.23\nrequire github.com/gin-gonic/gin v1.10.0\n',
      'internal/handler/order_refund.go': 'package handler\n'
    })

    await initGitRepo(svcBilling, {
      'go.mod': 'module example.com/svc-billing\n\ngo 1.23\nrequire github.com/gin-gonic/gin v1.10.0\n',
      'internal/handler/invoice_ledger.go': 'package handler\n'
    })

    const localProjects = [
      makeProject({ id: 'proj-orders', name: 'Orders Service', folderPath: svcOrders }),
      makeProject({ id: 'proj-billing', name: 'Billing Service', folderPath: svcBilling })
    ]

    // Both repos are Go Gin backends; upstream handoff cites exact real file inside svc-billing
    const hit = matchLocalProject({
      requirementTitle: '发票冲红幂等优化',
      prdContent: '确保重复请求不会重复生成红字发票',
      stageName: '后端开发',
      upstreamHandoffMarkdown:
        '请重点检查 `internal/handler/invoice_ledger.go` 中的回调锁逻辑并补充单测。',
      localProjects
    })

    assert.equal(hit.matchedProjectId, 'proj-billing')
    assert.equal(hit.confidence, 'high')
    assert.ok(hit.reason.includes('invoice_ledger.go'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scanProjectProfile detects multi-language and mobile stacks (Go, Rust, PHP, Python, HarmonyOS)', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-stacks-'))
  try {
    clearProjectProfileCache()
    const harmonyDir = path.join(root, 'lumina-harmony')
    const phpDir = path.join(root, 'crm-laravel')

    await initGitRepo(harmonyDir, {
      'oh-package.json5': '{ "name": "lumina", "version": "1.0.0" }\n',
      'AppScope/app.json5': '{}\n'
    })
    await initGitRepo(phpDir, {
      'composer.json': JSON.stringify({ name: 'acme/crm', require: { 'laravel/framework': '^11.0' } })
    })

    const harmonyProfile = scanProjectProfile(
      makeProject({ id: 'p-hm', name: 'lumina-harmony', folderPath: harmonyDir })
    )
    assert.ok(harmonyProfile?.stacks.includes('harmony'))
    assert.ok(harmonyProfile?.stacks.includes('mobile'))

    const phpProfile = scanProjectProfile(
      makeProject({ id: 'p-php', name: 'crm-laravel', folderPath: phpDir })
    )
    assert.ok(phpProfile?.stacks.includes('php'))
    assert.ok(phpProfile?.stacks.includes('backend'))
    assert.ok(phpProfile?.frameworks.includes('laravel'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('autoMatchAndEnsureWorktree end-to-end auto-mounts dual Git repos, creates real worktrees, copies .env, and respects manual overrides', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-e2e-'))
  try {
    clearProjectProfileCache()
    const userDataPath = path.join(root, 'user-data')
    const worktreesRoot = path.join(root, 'worktrees')
    const feDir = path.join(root, 'fe-portal')
    const beDir = path.join(root, 'be-api')

    await initGitRepo(
      feDir,
      {
        'package.json': JSON.stringify({
          name: 'fe-portal',
          dependencies: { react: '^19.0.0', vite: '^6.0.0' }
        }),
        'src/App.tsx': 'export const App = () => null\n'
      },
      'git@github.com:acme/fe-portal.git'
    )
    await writeFile(path.join(feDir, '.env'), 'VITE_API=http://localhost:3100\n', 'utf8')

    await initGitRepo(
      beDir,
      {
        'package.json': JSON.stringify({
          name: 'be-api',
          dependencies: { fastify: '^5.0.0', prisma: '^6.0.0' }
        }),
        'src/routes/points.ts': 'export const pointsRoute = () => {}\n'
      },
      'git@github.com:acme/be-api.git'
    )
    await writeFile(path.join(beDir, '.env'), 'PORT=3100\n', 'utf8')

    const projectStore = new ProjectStore(userDataPath)
    const worktreeManager = new WorktreeManager({ userDataPath, worktreesRoot })

    const feProj = await projectStore.create({ name: 'fe-portal', folderPath: feDir })
    const beProj = await projectStore.create({
      name: 'be-api',
      folderPath: beDir,
      worktreeSetup: {
        copyFiles: ['.env'],
        setupCommand: 'echo "be-ready" > .tboat-setup-marker'
      }
    })

    // 1. Backend stage -> zero manual selection -> auto-matches be-api & creates real git worktree
    const beRes = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-42-id',
        requirementCode: 'REQ-42',
        requirementTitle: '积分商城兑换上线',
        prdContent: '后端在 src/routes/points.ts 实现扣减接口',
        stageId: 'stage-be',
        stageName: '后端开发'
      },
      { projectStore, worktreeManager }
    )

    assert.equal(beRes.matched, true)
    assert.equal(beRes.source, 'auto')
    assert.equal(beRes.projectId, beProj.id)
    assert.equal(beRes.projectName, 'be-api')
    assert.ok(beRes.worktree)
    assert.equal(beRes.worktree.isGitWorktree, true)
    assert.equal(beRes.worktree.created, true)
    assert.equal(beRes.worktree.branch, 'tboat/req-42')
    assert.equal(existsSync(beRes.worktree.worktreePath), true)
    assert.equal(await readFile(path.join(beRes.worktree.worktreePath, '.env'), 'utf8'), 'PORT=3100\n')
    assert.equal(
      await readFile(path.join(beRes.worktree.worktreePath, '.tboat-setup-marker'), 'utf8'),
      'be-ready\n'
    )

    // 2. Frontend stage -> auto-matches fe-portal & creates real git worktree + default .env copy
    const feRes = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-42-id',
        requirementCode: 'REQ-42',
        requirementTitle: '积分商城兑换上线',
        prdContent: '前端完成积分商城页面交互',
        stageId: 'stage-fe',
        stageName: '前端开发',
        upstreamHandoffMarkdown: '后端接口 POST /api/points/redeem 已就绪'
      },
      { projectStore, worktreeManager }
    )

    assert.equal(feRes.matched, true)
    assert.equal(feRes.source, 'auto')
    assert.equal(feRes.projectId, feProj.id)
    assert.equal(feRes.projectName, 'fe-portal')
    assert.ok(feRes.worktree)
    assert.equal(feRes.worktree.isGitWorktree, true)
    assert.equal(feRes.worktree.created, true)
    assert.equal(feRes.worktree.branch, 'tboat/req-42')
    assert.equal(existsSync(feRes.worktree.worktreePath), true)
    assert.equal(
      await readFile(path.join(feRes.worktree.worktreePath, '.env'), 'utf8'),
      'VITE_API=http://localhost:3100\n'
    )

    // 3. Respect manual override on automatic runs (never overwrite user's manual selection!)
    await worktreeManager.setStageBinding('stage-fe', 'req-42-id', beProj.id, { source: 'manual' })
    const manualRes = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-42-id',
        requirementCode: 'REQ-42',
        requirementTitle: '积分商城兑换上线',
        prdContent: '前端完成积分商城页面交互',
        stageId: 'stage-fe',
        stageName: '前端开发'
      },
      { projectStore, worktreeManager }
    )

    assert.equal(manualRes.matched, true)
    assert.equal(manualRes.source, 'manual')
    assert.equal(manualRes.projectId, beProj.id)

    // 4. Respect manual pure-discussion override (localProjectId = null) on automatic runs
    await worktreeManager.setStageBinding('stage-fe', 'req-42-id', null, { source: 'manual' })
    const pureRes = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-42-id',
        requirementCode: 'REQ-42',
        requirementTitle: '积分商城兑换上线',
        stageId: 'stage-fe',
        stageName: '前端开发'
      },
      { projectStore, worktreeManager }
    )

    assert.equal(pureRes.matched, false)
    assert.equal(pureRes.source, 'manual')
    assert.equal(pureRes.projectId, null)
    assert.equal(pureRes.worktree, null)

    // 5. Explicit user-initiated forceRematch re-analyzes and restores auto-matched fe-portal
    const rematchedRes = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-42-id',
        requirementCode: 'REQ-42',
        requirementTitle: '积分商城兑换上线',
        prdContent: '前端完成积分商城页面交互',
        stageId: 'stage-fe',
        stageName: '前端开发',
        forceRematch: true
      },
      { projectStore, worktreeManager }
    )

    assert.equal(rematchedRes.matched, true)
    assert.equal(rematchedRes.source, 'auto')
    assert.equal(rematchedRes.projectId, feProj.id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scanProjectProfile detects 1-level nested Flutter repo, reads CLAUDE.md/AGENTS.md, strips HTML boilerplate, and avoids Laravel Mix frontend false positives', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-profile-v2-'))
  try {
    clearProjectProfileCache()
    const flutterDir = path.join(root, 'coupert-flutter')
    const laravelApiDir = path.join(root, 'api.backend.coupert.com')
    const cpmAdminDir = path.join(root, 'cpm-backend-new')

    await initGitRepo(
      flutterDir,
      {
        'coupert/pubspec.yaml': 'name: coupert\ndescription: Coupert mobile Flutter app\n',
        'coupert/AGENTS.md':
          '<!-- Generated: 2026-04-17 -->\n# AGENTS.md — Coupert App\n\nAndroid accessibility module: `android/app/src/main/kotlin/com/example/accessibility/` and `at-cb.md`.\n',
        'coupert/android/app/src/main/AndroidManifest.xml': '<manifest />\n'
      },
      'git@git.example.com:team/coupert-flutter.git'
    )

    await initGitRepo(
      laravelApiDir,
      {
        'composer.json': JSON.stringify({
          name: 'laravel/laravel',
          description: 'The Laravel Framework.',
          require: { php: '^8.1', 'laravel/framework': '^10.0' }
        }),
        'package.json': JSON.stringify({
          devDependencies: {
            'laravel-mix': '^6.0.0',
            sass: '^1.60.0',
            'sass-loader': '^13.0.0',
            webpack: '^5.0.0'
          }
        }),
        'README.md':
          '<p align="center"><a href="https://laravel.com"><img src="https://raw.githubusercontent.com/laravel/art/master/logo.svg" width="400"></a></p>',
        'AGENTS.md':
          '# Coupert Laravel API\n\n## OVERVIEW\n\nLaravel-based API backend supporting cashback operations and merchant analytics.\n'
      },
      'git@git.example.com:cp/api.backend.coupert.com.git'
    )

    await initGitRepo(
      cpmAdminDir,
      {
        'composer.json': JSON.stringify({
          name: 'laravel/laravel',
          description: 'The Laravel Framework.',
          require: { php: '^7.4', 'dcat/laravel-admin': '^2.0' }
        }),
        'package.json': JSON.stringify({
          dependencies: { vue: '^2.6.0', 'element-ui': '^2.15.0' },
          devDependencies: { 'laravel-mix': '^6.0.0' }
        }),
        'README.md': 'cpm\n',
        'CLAUDE.md': '# cpm-backend-new\n\nCPM 运营管理后台。Laravel 8 + Dcat Admin 2.x，提供商家开关与定时任务管理。\n'
      },
      'git@git.example.com:cp/cpm-backend-new.git'
    )

    const flutterProfile = scanProjectProfile(
      makeProject({ id: 'p-fl', name: 'coupert-flutter', folderPath: flutterDir })
    )
    assert.ok(flutterProfile)
    assert.equal(flutterProfile.normalizedGitRemote, 'git.example.com/team/coupert-flutter')
    assert.ok(flutterProfile.stacks.includes('mobile'))
    assert.ok(flutterProfile.stacks.includes('android'))
    assert.ok(flutterProfile.stacks.includes('ios'))
    assert.ok(flutterProfile.frameworks.includes('flutter'))
    assert.ok(flutterProfile.docSummary.includes('accessibility'))
    assert.ok(flutterProfile.domainKeywords.includes('flutter'))

    const laravelProfile = scanProjectProfile(
      makeProject({ id: 'p-api', name: 'api.backend.coupert.com', folderPath: laravelApiDir })
    )
    assert.ok(laravelProfile)
    assert.ok(laravelProfile.stacks.includes('backend'))
    assert.ok(laravelProfile.stacks.includes('php'))
    assert.equal(laravelProfile.stacks.includes('frontend'), false)
    assert.equal(laravelProfile.docSummary.includes('<p align'), false)
    assert.ok(laravelProfile.docSummary.includes('cashback operations'))

    const cpmProfile = scanProjectProfile(
      makeProject({ id: 'p-cpm', name: 'cpm-backend-new', folderPath: cpmAdminDir })
    )
    assert.ok(cpmProfile)
    assert.ok(cpmProfile.stacks.includes('backend'))
    assert.ok(cpmProfile.stacks.includes('frontend'))
    assert.ok(cpmProfile.frameworks.includes('dcat-admin'))
    assert.ok(cpmProfile.docSummary.includes('CPM 运营管理后台'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('matchLocalProject leverages handoffGitRefs.gitRemote, siblingStageBindings, knowledgeTerms, and guards cross-discipline handoffs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-enriched-'))
  try {
    clearProjectProfileCache()
    const repoA = path.join(root, 'cpm-backend-new')
    const repoB = path.join(root, 'api-cpm-backend')
    const repoFe = path.join(root, 'web-portal')

    await initGitRepo(
      repoA,
      {
        'composer.json': JSON.stringify({ require: { 'laravel/framework': '^8.0', 'dcat/laravel-admin': '^2.0' } }),
        'CLAUDE.md': '# cpm-backend-new\nCPM 运营管理后台\n'
      },
      'git@git.example.com:cp/cpm-backend-new.git'
    )
    await initGitRepo(
      repoB,
      {
        'composer.json': JSON.stringify({ require: { 'laravel/framework': '^8.0' } }),
        'CLAUDE.md': '# api-cpm-backend\nCPM 业务后端，纯脚本项目，Cronicle 调度\n'
      },
      'git@git.example.com:cp/api-cpm-backend.git'
    )
    await initGitRepo(
      repoFe,
      {
        'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', vite: '^6.0.0' } })
      },
      'git@git.example.com:cp/web-portal.git'
    )

    const localProjects = [
      makeProject({ id: 'p-a', name: 'cpm-backend-new', folderPath: repoA }),
      makeProject({ id: 'p-b', name: 'api-cpm-backend', folderPath: repoB }),
      makeProject({ id: 'p-fe', name: 'web-portal', folderPath: repoFe })
    ]

    // 1. Exact gitRemote match from compatible handoff -> high confidence
    const remoteHit = matchLocalProject({
      requirementTitle: 'AT 拾荒排除过期券',
      stageName: '自测交付',
      localProjects,
      handoffGitRefs: [
        {
          gitRemote: 'https://git.example.com/cp/api-cpm-backend.git',
          branch: 'tboat/req-9',
          fromStageName: '后端开发'
        }
      ]
    })
    assert.equal(remoteHit.matchedProjectId, 'p-b')
    assert.equal(remoteHit.confidence, 'high')

    // 2. Cross-discipline handoff (后端开发 -> 前端开发) must NOT bind frontend stage to backend gitRemote
    const crossDisc = matchLocalProject({
      requirementTitle: 'AT 拾荒排除过期券',
      stageName: '前端开发',
      localProjects,
      handoffGitRefs: [
        {
          gitRemote: 'git@git.example.com:cp/api-cpm-backend.git',
          branch: 'tboat/req-9',
          fromStageName: '后端开发'
        }
      ]
    })
    assert.equal(crossDisc.matchedProjectId, 'p-fe')
    assert.equal(crossDisc.confidence, 'high')

    // 3. Sibling stage continuity for QA (后端开发 -> 自测交付)
    const qaHit = matchLocalProject({
      requirementTitle: 'AT 商家开关 3.3',
      stageName: '自测交付',
      localProjects,
      siblingStageBindings: [{ stageId: 'st-be', stageName: '后端开发', localProjectId: 'p-a', source: 'manual' }]
    })
    assert.equal(qaHit.matchedProjectId, 'p-a')
    assert.equal(qaHit.confidence, 'high')

    // 4. Admin knowledgeTerms + enterpriseProjects disambiguate same-stack PHP repos
    const termHit = matchLocalProject({
      requirementTitle: 'AT 商家开关 3.3 优化',
      prdContent: '调整商家自动重开策略与门槛校验',
      stageName: '后端开发',
      localProjects,
      enterpriseProjects: [
        {
          id: 'ep-a',
          name: 'CPM Admin',
          gitRemote: 'git.example.com/cp/cpm-backend-new',
          description: 'CPM 后台与商家开关治理'
        }
      ],
      knowledgeTerms: [
        { name: '商家开关', aliases: ['自动重开'], projectIds: ['ep-a'] }
      ]
    })
    assert.equal(termHit.matchedProjectId, 'p-a')
    assert.equal(termHit.confidence, 'high')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('matchLocalProject enforces anti-false-positive guard on multi-same-stack repos and reports honest noLocalRepoReason', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-realworld-'))
  try {
    clearProjectProfileCache()
    const cpmAdmin = path.join(root, 'cpm-backend-new')
    const cpmScript = path.join(root, 'api-cpm-backend')
    const mainPhp = path.join(root, 'coupert.com-aws')
    const flutter = path.join(root, 'coupert-flutter')
    const safariExt = path.join(root, 'safari-ios-extension')

    await initGitRepo(cpmAdmin, {
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^8.0', 'dcat/laravel-admin': '^2.0' } }),
      'CLAUDE.md': '# cpm-backend-new\nCPM 运营管理后台\n'
    }, 'git@git.example.com:cp/cpm-backend-new.git')

    await initGitRepo(cpmScript, {
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^8.0' } }),
      'CLAUDE.md': '# api-cpm-backend\nCPM 业务后端，纯脚本项目\n'
    }, 'git@git.example.com:cp/api-cpm-backend.git')

    await initGitRepo(mainPhp, {
      'composer.json': JSON.stringify({ require: { php: '^7.4' } }),
      'AGENTS.md': '# coupert.com-aws\nCoupert 主服务端仓库，包含 app/extension/webapi/user 四个 PHP MVC 应用\n'
    }, 'git@git.example.com:cp/coupert.com-aws.git')

    await initGitRepo(flutter, {
      'coupert/pubspec.yaml': 'name: coupert\ndescription: Coupert Flutter App\n',
      'coupert/AGENTS.md': '# Coupert Flutter\nAndroid accessibility `at-cb.md`\n'
    }, 'git@git.example.com:team/coupert-flutter.git')

    await initGitRepo(safariExt, {
      // Generic shared brand packageName ("coupert") MUST NOT hijack Coupert backend requirements
      'package.json': JSON.stringify({ name: 'coupert', dependencies: { react: '^18.0.0' } }),
      'AGENTS.md': '# Coupert Safari iOS Extension (SIE)\nSafari iOS 浏览器扩展\n'
    }, 'git@git.example.com:cp/safari-ios-extension.git')

    const phpOnly = [
      makeProject({ id: 'p-admin', name: 'cpm-backend-new', folderPath: cpmAdmin }),
      makeProject({ id: 'p-script', name: 'api-cpm-backend', folderPath: cpmScript }),
      makeProject({ id: 'p-main', name: 'coupert.com-aws', folderPath: mainPhp })
    ]
    const allFive = [
      ...phpOnly,
      makeProject({ id: 'p-flutter', name: 'coupert-flutter', folderPath: flutter }),
      makeProject({ id: 'p-sie', name: 'safari-ios-extension', folderPath: safariExt })
    ]

    // 1. Ambiguous PHP backend requirement (REQ-10 mentioning SIE & PHP) -> must NOT falsely bind safari-ios-extension or random PHP repo at high confidence
    const req10 = matchLocalProject({
      requirementTitle: '【12W3】SIE AT 测券失败后后台静默 AI 修复规则',
      prdContent: 'PHP 负责候选规则接收、校验、存储、转发及独立下发，与 Go、harness 联调。CPM 2026 年 12W3 · SIE',
      stageName: '后端开发',
      localProjects: allFive
    })
    assert.notEqual(req10.confidence, 'high')
    assert.notEqual(req10.matchedProjectId, 'p-sie')
    assert.ok(req10.candidates[0]!.stacks.includes('php'))

    // 2. REQ-3 style missing local repo (Next.js / Go backend when only PHP/Flutter/Safari exist)
    const req3 = matchLocalProject({
      requirementTitle: '【12W3】V2 规则后台治理：增加规则操作权限',
      prdContent: 'nextjs-front-backend.coupert.com 后台权限控制，V2 商家规则保存与同步走 Go 服务权限校验。',
      stageName: '后端开发',
      localProjects: allFive
    })
    assert.equal(req3.matchedProjectId, null)
    assert.equal(req3.confidence, 'low')
    assert.ok(req3.noLocalRepoReason?.includes('Next.js'))

    // 3. Android accessibility requirement against PHP-only repos -> honest noLocalRepoReason
    const androidMissing = matchLocalProject({
      requirementTitle: 'Android 无障碍跨 App 下发 CB',
      stageName: 'Android 开发',
      localProjects: phpOnly
    })
    assert.equal(androidMissing.matchedProjectId, null)
    assert.equal(androidMissing.confidence, 'low')
    assert.ok(androidMissing.noLocalRepoReason?.includes('Android'))

    // 4. Same Android requirement once coupert-flutter is added -> high confidence match on coupert-flutter
    const androidFound = matchLocalProject({
      requirementTitle: 'Android 无障碍跨 App 下发 CB',
      stageName: 'Android 开发',
      localProjects: allFive
    })
    assert.equal(androidFound.matchedProjectId, 'p-flutter')
    assert.equal(androidFound.confidence, 'high')

    // 5. Single-project contradiction guard: 1 PHP repo must NOT blindly high-match an Android stage
    const soloContradiction = matchLocalProject({
      requirementTitle: 'Android 无障碍跨 App 下发 CB',
      stageName: 'Android 开发',
      localProjects: [phpOnly[0]!]
    })
    assert.equal(soloContradiction.matchedProjectId, null)
    assert.equal(soloContradiction.confidence, 'low')
    assert.ok(soloContradiction.noLocalRepoReason)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('autoMatchAndEnsureWorktree supports deferWorktree, spaceKey isolation, Tier 1->2 escalation, and non-binding suggestions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-tier2-'))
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
      'AGENTS.md': '# coupert.com-aws\nCoupert 主服务端仓库\n'
    })

    const projectStore = new ProjectStore(userDataPath)
    const worktreeManager = new WorktreeManager({ userDataPath, worktreesRoot })
    const projA = await projectStore.create({
      name: 'cpm-backend-new',
      folderPath: phpA,
      spaceKey: 'enterprise/team-a'
    })
    const projB = await projectStore.create({
      name: 'coupert.com-aws',
      folderPath: phpB,
      spaceKey: 'enterprise/team-a'
    })

    // 1. Ambiguous Tier 1 -> Tier 2 returns medium -> MUST NOT bind, MUST persist non-binding suggestion
    const medRes = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-10',
        requirementCode: 'REQ-10',
        requirementTitle: 'SIE AT 测券失败后后台静默 AI 修复规则',
        prdContent: 'PHP 候选规则处理',
        stageId: 'st-10',
        stageName: '后端开发',
        spaceKey: 'enterprise/team-a'
      },
      {
        projectStore,
        worktreeManager,
        recommendTier2: async () => ({
          recommendedProjectId: projB.id,
          recommendedProjectName: projB.name,
          confidence: 'medium',
          reason: 'Coupert 主服务端最可能承载候选规则下发',
          source: 'fast_model'
        })
      }
    )
    assert.equal(medRes.matched, false)
    assert.equal(medRes.binding, null)
    assert.ok(medRes.suggestion)
    assert.equal(medRes.suggestion.recommendedProjectId, projB.id)
    assert.equal(medRes.suggestion.confidence, 'medium')
    const storedSug = await worktreeManager.getStageSuggestion('st-10', 'enterprise/team-a')
    assert.equal(storedSug?.recommendedProjectId, projB.id)
    // Isolated from another spaceKey
    assert.equal(await worktreeManager.getStageSuggestion('st-10', 'enterprise/team-b'), null)

    // 2. Tier 2 returns high with deferWorktree: true -> binds pending stage WITHOUT creating git worktree, and clears suggestion
    const deferredHigh = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-10',
        requirementCode: 'REQ-10',
        requirementTitle: 'SIE AT 测券失败后后台静默 AI 修复规则',
        prdContent: 'PHP 候选规则处理',
        stageId: 'st-10',
        stageName: '后端开发',
        spaceKey: 'enterprise/team-a',
        deferWorktree: true,
        forceRematch: true
      },
      {
        projectStore,
        worktreeManager,
        recommendTier2: async () => ({
          recommendedProjectId: projB.id,
          recommendedProjectName: projB.name,
          confidence: 'high',
          reason: 'Coupert 主服务端 extension 应用负责 SIE 规则下发',
          source: 'fast_model'
        })
      }
    )
    assert.equal(deferredHigh.matched, true)
    assert.equal(deferredHigh.source, 'auto')
    assert.equal(deferredHigh.projectId, projB.id)
    assert.equal(deferredHigh.worktree, null)
    assert.equal(deferredHigh.suggestion, null)
    assert.equal(await worktreeManager.getStageSuggestion('st-10', 'enterprise/team-a'), null)

    // Space isolation on stage bindings (and backward compatibility with legacy entries lacking spaceKey)
    await worktreeManager.setStageBinding('st-legacy', 'req-legacy', projA.id, { source: 'manual' })
    const teamABindings = await worktreeManager.getStageBindings('enterprise/team-a')
    const teamBBindings = await worktreeManager.getStageBindings('enterprise/team-b')
    assert.equal(teamABindings['st-10']?.localProjectId, projB.id)
    assert.equal(teamBBindings['st-10'], undefined)
    assert.equal(teamABindings['st-legacy']?.localProjectId, projA.id)
    assert.equal(teamBBindings['st-legacy']?.localProjectId, projA.id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('matchLocalProject preserves high confidence monotonically when domain keywords reinforce a unique stack match and prefers non-contradicted ties', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-monotonic-'))
  try {
    clearProjectProfileCache()
    const feDir = path.join(root, 'alpha-fe')
    const beDir = path.join(root, 'zeta-be')

    await initGitRepo(feDir, {
      'package.json': JSON.stringify({
        name: 'alpha-fe',
        dependencies: { react: '^19.0.0', vite: '^6.0.0' }
      }),
      'src/App.tsx': 'export const App = () => null\n'
    })
    await initGitRepo(beDir, {
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^10.0' } }),
      'CLAUDE.md': '# zeta-be\nLedger reconciliation and billing settlement backend.\n'
    })

    const localProjects = [
      makeProject({ id: 'p-fe', name: 'alpha-fe', folderPath: feDir }),
      makeProject({ id: 'p-be', name: 'zeta-be', folderPath: beDir })
    ]

    // 1. Adding a unique domain keyword ("reconciliation") on top of a unique backend stack match
    // raises score from 60 -> 78 and MUST stay 'high' (never downgrade to 'medium'!).
    const reinforced = matchLocalProject({
      requirementTitle: '优化 reconciliation 对账任务',
      prdContent: '优化账单对账逻辑',
      stageName: '后端开发',
      localProjects
    })
    assert.equal(reinforced.matchedProjectId, 'p-be')
    assert.equal(reinforced.confidence, 'high')
    assert.ok((reinforced.candidates[0]?.score ?? 0) >= 75)

    // 2. Non-contradicted candidate tying on score with an alphabetically earlier contradicted candidate
    // must sort first and win cleanly.
    const tieBreak = matchLocalProject({
      requirementTitle: '页面交互调整',
      stageName: '后端开发',
      upstreamHandoffMarkdown: '参考前端文件 src/App.tsx 交互逻辑',
      localProjects: [
        // alpha-fe is contradicted on 后端开发 (-25 + 20 upstream path = 0), zeta-be is backend (+60)
        ...localProjects
      ]
    })
    assert.equal(tieBreak.matchedProjectId, 'p-be')
    assert.equal(tieBreak.confidence, 'high')

    // Direct score-tie test where contradicted candidate gets exact score 60 via identifier + penalty (85 - 25 = 60)
    // while non-contradicted backend candidate gets score 60 via backend stack.
    const exactScoreTie = matchLocalProject({
      requirementTitle: 'alpha-fe 与接口联调',
      prdContent: '后端补充接口字段',
      stageName: '后端开发',
      localProjects
    })
    // alpha-fe: -25 (contradicted) + 75 (identifier) = 50; zeta-be: +60 (backend) -> zeta-be wins cleanly.
    // Even if alpha-fe reaches score 60 (e.g. +85 file path - 25 = 60) tying zeta-be (+60):
    const pathTie = matchLocalProject({
      requirementTitle: '接口联调',
      prdContent: '核对 src/App.tsx 调用参数',
      stageName: '后端开发',
      localProjects
    })
    assert.equal(pathTie.candidates[0]?.projectId, 'p-be')
    assert.equal(pathTie.candidates[0]?.score, 60)
    assert.equal(pathTie.candidates[1]?.projectId, 'p-fe')
    assert.equal(pathTie.candidates[1]?.score, 60)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('P0-2: soft missing-stack & stage-role signals never hard-veto real repos and non-deterministic heuristics escalate to Tier 2', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-matcher-p02-'))
  try {
    clearProjectProfileCache()
    const userDataPath = path.join(root, 'user-data')
    const worktreesRoot = path.join(root, 'worktrees')
    const beDir = path.join(root, 'be-api')
    const feDir = path.join(root, 'fe-portal')

    await initGitRepo(
      beDir,
      {
        'package.json': JSON.stringify({
          name: 'be-api',
          dependencies: { fastify: '^5.0.0', prisma: '^6.0.0' }
        }),
        'src/routes/orders.ts': 'export const orders = true\n',
        'CLAUDE.md': '# be-api\nBackend order service and Safari extension sync adapter.\n'
      },
      'git@github.com:acme/be-api.git'
    )
    await initGitRepo(
      feDir,
      {
        'package.json': JSON.stringify({
          name: 'fe-portal',
          dependencies: { react: '^19.0.0', vite: '^6.0.0' }
        }),
        'src/App.tsx': 'export const App = () => null\n'
      },
      'git@github.com:acme/fe-portal.git'
    )

    const projectStore = new ProjectStore(userDataPath)
    const worktreeManager = new WorktreeManager({ userDataPath, worktreesRoot })
    const beProj = await projectStore.create({ name: 'be-api', folderPath: beDir })
    const feProj = await projectStore.create({ name: 'fe-portal', folderPath: feDir })

    // 1. Stage name containing "Safari" / "扩展" / "插件" does NOT misclassify & hard-veto backend repo
    const safariBackend = matchLocalProject({
      requirementTitle: 'Safari 扩展同步接口改造',
      prdContent: '在服务端新增扩展配置同步接口',
      stageName: 'Safari 扩展后端开发',
      localProjects: [beProj, feProj]
    })
    assert.equal(safariBackend.matchedProjectId, beProj.id)
    assert.equal(safariBackend.hasDeterministicEvidence, false)

    // 2. PRD mentioning Next.js does NOT hard-veto real local backend repo; preserves candidate & soft hint for fast_model
    const withNextMention = matchLocalProject({
      requirementTitle: '订单接口升级',
      prdContent: '前端页面基于 Next.js 渲染，本阶段完成服务端订单状态查询接口。',
      stageName: '后端开发',
      localProjects: [beProj, feProj]
    })
    assert.equal(withNextMention.matchedProjectId, beProj.id)
    assert.equal(withNextMention.confidence, 'medium')
    assert.ok(withNextMention.softMissingStackHint?.includes('Next.js'))
    assert.ok(withNextMention.candidates.some((c) => c.projectId === beProj.id && c.score > 0))

    // 3. Heuristic-only high stack match MUST escalate to Tier 2 when recommendTier2 is provided (not short-circuit!)
    let tier2Calls = 0
    const escalated = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-p02-escalate',
        requirementCode: 'REQ-P02-1',
        requirementTitle: '订单详情优化',
        prdContent: '调整订单页面展示文案',
        stageId: 'st-p02-1',
        stageName: '前端开发',
        deferWorktree: true
      },
      {
        projectStore,
        worktreeManager,
        recommendTier2: async () => {
          tier2Calls += 1
          return {
            recommendedProjectId: feProj.id,
            recommendedProjectName: feProj.name,
            confidence: 'high',
            reason: 'LLM confirmed fe-portal owns order UI',
            source: 'fast_model'
          }
        }
      }
    )
    assert.equal(tier2Calls, 1, 'Heuristic-only high score must still consult Tier 2 fast_model')
    assert.equal(escalated.matched, true)
    assert.equal(escalated.projectId, feProj.id)

    // 4. Deterministic hard evidence (verified disk file path) DOES short-circuit Tier 2
    let tier2DeterministicCalls = 0
    const deterministicHit = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-p02-det',
        requirementCode: 'REQ-P02-2',
        requirementTitle: '订单路由修复',
        prdContent: '修改 src/routes/orders.ts 的幂等校验',
        stageId: 'st-p02-2',
        stageName: '后端开发',
        deferWorktree: true
      },
      {
        projectStore,
        worktreeManager,
        recommendTier2: async () => {
          tier2DeterministicCalls += 1
          return {
            recommendedProjectId: beProj.id,
            confidence: 'high',
            reason: 'should not be called',
            source: 'fast_model'
          }
        }
      }
    )
    assert.equal(tier2DeterministicCalls, 0, 'Verified real file path on disk should short-circuit Tier 2')
    assert.equal(deterministicHit.matched, true)
    assert.equal(deterministicHit.projectId, beProj.id)

    // 5. Explicit fast_model null decision is respected (heuristic must NOT override semantic null!)
    const semanticNull = await autoMatchAndEnsureWorktree(
      {
        requirementId: 'req-p02-null',
        requirementCode: 'REQ-P02-3',
        requirementTitle: '数据仓库离线数仓任务',
        prdContent: '新增 Spark ETL 离线报表任务',
        stageId: 'st-p02-3',
        stageName: '后端开发',
        deferWorktree: true
      },
      {
        projectStore,
        worktreeManager,
        recommendTier2: async () => ({
          recommendedProjectId: null,
          confidence: 'low',
          reason: '需要 Spark ETL 仓库，本地未添加',
          noLocalRepoReason: '本地缺少 Spark ETL 仓库',
          source: 'fast_model'
        })
      }
    )
    assert.equal(semanticNull.matched, false)
    assert.equal(semanticNull.projectId, null)
    assert.equal(semanticNull.noLocalRepoReason, '本地缺少 Spark ETL 仓库')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
