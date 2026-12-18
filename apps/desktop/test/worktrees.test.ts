import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { ProjectStore } from '../src/main/projects/store.js'
import { SpaceManager } from '../src/main/spaces/manager.js'
import { isNoiseDiffPath, WorktreeManager } from '../src/main/worktrees/manager.js'
import { protectedWorktreePath } from '../src/main/worktrees/personal.js'

const execFileAsync = promisify(execFile)

async function initTempGitRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true })
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir })
  await execFileAsync('git', ['config', 'user.email', 'test@tboat.dev'], { cwd: repoDir })
  await execFileAsync('git', ['config', 'user.name', 'TBoat Test'], { cwd: repoDir })
  await writeFile(path.join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8')
  await writeFile(path.join(repoDir, 'index.ts'), 'export const version = 1\n', 'utf8')
  await execFileAsync('git', ['add', '-A'], { cwd: repoDir })
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir })
}

test('WorktreeManager lazily creates, reuses, copies files, runs setupCommand, computes diff, and blocks dirty cleanup', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-worktree-test-'))
  try {
    const userDataPath = path.join(root, 'user-data')
    const worktreesRoot = path.join(root, 'worktrees')
    const repoDir = path.join(root, 'web-portal')

    await initTempGitRepo(repoDir)
    await writeFile(path.join(repoDir, '.env'), 'API_BASE=http://localhost:3100\n', 'utf8')
    await writeFile(path.join(repoDir, '.env.local'), 'DEBUG=1\n', 'utf8')
    await writeFile(path.join(root, 'secret-outside.txt'), 'nope\n', 'utf8')

    const manager = new WorktreeManager({ userDataPath, worktreesRoot })

    // 1. First ensure creates worktree, copies whitelisted files, ignores path traversal, runs setupCommand
    const wt1 = await manager.ensureWorktree({
      requirementId: 'req-uuid-42',
      requirementCode: 'REQ-42',
      projectId: 'proj-web',
      projectName: 'web-portal',
      projectFolderPath: repoDir,
      worktreeSetup: {
        copyFiles: ['.env', '.env.local', '../secret-outside.txt'],
        setupCommand: 'echo "setup-ok" > .setup-ran'
      }
    })

    assert.equal(wt1.isGitWorktree, true)
    assert.equal(wt1.created, true)
    assert.equal(wt1.branch, 'tboat/req-42')
    assert.equal(wt1.worktreePath, path.join(worktreesRoot, 'web-portal', 'req-42'))
    assert.deepEqual(wt1.copiedFiles, ['.env', '.env.local'])
    assert.equal(wt1.setupRan, true)
    assert.equal(wt1.setupError, null)

    assert.equal(await readFile(path.join(wt1.worktreePath, '.env'), 'utf8'), 'API_BASE=http://localhost:3100\n')
    assert.equal(await readFile(path.join(wt1.worktreePath, '.setup-ran'), 'utf8'), 'setup-ok\n')

    // 2. Second ensure for same (requirementId, projectId) reuses existing worktree idempotently
    const wt2 = await manager.ensureWorktree({
      requirementId: 'req-uuid-42',
      requirementCode: 'REQ-42',
      projectId: 'proj-web',
      projectName: 'web-portal',
      projectFolderPath: repoDir
    })
    assert.equal(wt2.created, false)
    assert.equal(wt2.worktreePath, wt1.worktreePath)
    assert.equal(wt2.branch, 'tboat/req-42')

    // 3. Modify tracked file + add untracked file and inspect full worktree diff
    await writeFile(path.join(wt1.worktreePath, 'index.ts'), 'export const version = 2\n', 'utf8')
    await writeFile(path.join(wt1.worktreePath, 'points.ts'), 'export const redeem = true\n', 'utf8')

    const diff = await manager.getWorktreeDiff(wt1.worktreePath, 'main')
    assert.equal(diff.ok, true)
    assert.equal(diff.branch, 'tboat/req-42')
    assert.ok(diff.changedFiles.includes('index.ts'))
    assert.ok(diff.changedFiles.includes('points.ts'))
    assert.ok(diff.diffText.includes('export const version = 2'))
    assert.ok(diff.diffText.includes('export const redeem = true'))

    // 4. Dirty cleanup MUST be blocked unless force: true
    const blocked = await manager.cleanupWorktree(wt1.worktreePath)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.removed, false)
    assert.equal(blocked.blockedDirty, true)
    assert.ok((blocked.dirtyCount ?? 0) >= 2)

    // 5. Commit changes -> clean worktree removes without force
    await execFileAsync('git', ['add', '-A'], { cwd: wt1.worktreePath })
    await execFileAsync('git', ['commit', '-m', 'Implement REQ-42'], { cwd: wt1.worktreePath })

    const cleaned = await manager.cleanupWorktree(wt1.worktreePath)
    assert.equal(cleaned.ok, true)
    assert.equal(cleaned.removed, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('WorktreeManager persists per-stage local project bindings and gracefully handles non-git folders', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-worktree-bindings-'))
  try {
    const userDataPath = path.join(root, 'user-data')
    const worktreesRoot = path.join(root, 'worktrees')
    const nonGitDir = path.join(root, 'design-docs')
    await mkdir(nonGitDir, { recursive: true })

    const mgr1 = new WorktreeManager({ userDataPath, worktreesRoot })
    await mgr1.setStageBinding('stage-1', 'req-1', 'local-proj-a')
    await mgr1.setStageBinding('stage-2', 'req-1', null)

    const mgr2 = new WorktreeManager({ userDataPath, worktreesRoot })
    const loaded = await mgr2.getStageBindings()
    assert.equal(loaded['stage-1']?.localProjectId, 'local-proj-a')
    assert.equal(loaded['stage-2']?.localProjectId, null)

    const nonGitRes = await mgr2.ensureWorktree({
      requirementId: 'req-1',
      requirementCode: 'REQ-1',
      projectId: 'local-proj-docs',
      projectFolderPath: nonGitDir
    })
    assert.equal(nonGitRes.isGitWorktree, false)
    assert.equal(nonGitRes.worktreePath, nonGitDir)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ProjectStore persists optional worktreeSetup config', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-proj-wtsetup-'))
  try {
    const spaceMgr = new SpaceManager(root)
    const store1 = new ProjectStore(spaceMgr)
    const created = await store1.create({
      name: 'api-server',
      folderPath: path.join(root, 'api-server'),
      worktreeSetup: {
        copyFiles: ['.env', '.env.local', '.env'],
        setupCommand: 'npm ci'
      }
    })
    assert.deepEqual(created.worktreeSetup, {
      copyFiles: ['.env', '.env.local'],
      setupCommand: 'npm ci'
    })

    const store2 = new ProjectStore(new SpaceManager(root))
    const fetched = await store2.get(created.id)
    assert.deepEqual(fetched?.worktreeSetup, {
      copyFiles: ['.env', '.env.local'],
      setupCommand: 'npm ci'
    })

    const cleared = await store2.update(created.id, { worktreeSetup: null })
    assert.equal(cleared?.worktreeSetup, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('WorktreeManager.getWorktreeDiff filters noise by default, supports statsOnly, recentCommits, and maxDiffChars cap', async () => {
  assert.equal(isNoiseDiffPath('package-lock.json'), true)
  assert.equal(isNoiseDiffPath('apps/web/pnpm-lock.yaml'), true)
  assert.equal(isNoiseDiffPath('dist/bundle.js'), true)
  assert.equal(isNoiseDiffPath('dist/'), true)
  assert.equal(isNoiseDiffPath('packages/ui/build/index.js'), true)
  assert.equal(isNoiseDiffPath('static/vendor.min.js'), true)
  assert.equal(isNoiseDiffPath('static/styles.min.css'), true)
  assert.equal(isNoiseDiffPath('assets/logo.png'), true)
  assert.equal(isNoiseDiffPath('fonts/inter.woff2'), true)
  assert.equal(isNoiseDiffPath('archives/release.tar.gz'), true)
  assert.equal(isNoiseDiffPath('src/service.ts'), false)
  assert.equal(isNoiseDiffPath('apps/desktop/src/main/worktrees/manager.ts'), false)

  const root = await mkdtemp(path.join(os.tmpdir(), 'tboat-worktree-diff-opts-'))
  try {
    const userDataPath = path.join(root, 'user-data')
    const worktreesRoot = path.join(root, 'worktrees')
    const repoDir = path.join(root, 'diff-repo')

    await initTempGitRepo(repoDir)
    const manager = new WorktreeManager({ userDataPath, worktreesRoot })
    const wt = await manager.ensureWorktree({
      requirementId: 'req-diff-1',
      requirementCode: 'REQ-DIFF-1',
      projectId: 'proj-diff',
      projectName: 'diff-repo',
      projectFolderPath: repoDir
    })

    // 1. Noise-only changes must not error and must report filteredNoiseCount cleanly
    await writeFile(path.join(wt.worktreePath, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8')
    await mkdir(path.join(wt.worktreePath, 'dist'), { recursive: true })
    await writeFile(path.join(wt.worktreePath, 'dist', 'bundle.js'), 'console.log("dist");\n', 'utf8')
    await writeFile(path.join(wt.worktreePath, 'app.min.js'), 'var a=1;\n', 'utf8')

    const noiseOnly = await manager.getWorktreeDiff(wt.worktreePath, 'main')
    assert.equal(noiseOnly.ok, true)
    assert.deepEqual(noiseOnly.changedFiles, [])
    assert.ok((noiseOnly.filteredNoiseCount ?? 0) >= 3)
    assert.equal(noiseOnly.diffText, '')
    assert.equal(noiseOnly.statsSummary, '')

    // Commit noise files + meaningful code commits so recentCommits and tracked noise filtering are exercised
    await execFileAsync('git', ['add', '-A'], { cwd: wt.worktreePath })
    await execFileAsync('git', ['commit', '-m', 'Add lockfile and build artifacts'], { cwd: wt.worktreePath })

    await mkdir(path.join(wt.worktreePath, 'src'), { recursive: true })
    const largeSourceLines = Array.from({ length: 120 }, (_, i) => `export const line_${i} = 'value_${i}_payload_padding_abcdef'`).join('\n')
    await writeFile(path.join(wt.worktreePath, 'src', 'feature.ts'), `${largeSourceLines}\n`, 'utf8')
    await execFileAsync('git', ['add', '-A'], { cwd: wt.worktreePath })
    await execFileAsync('git', ['commit', '-m', 'Implement core feature module'], { cwd: wt.worktreePath })

    // Also add an untracked meaningful file + untracked noise file
    await writeFile(path.join(wt.worktreePath, 'src', 'helper.ts'), 'export const helperFlag = "UNTRACKED_HELPER_SENTINEL"\n', 'utf8')
    await writeFile(path.join(wt.worktreePath, 'diagram.svg'), '<svg></svg>\n', 'utf8')

    // 2. statsOnly: true -> returns changedFiles, statsSummary, recentCommits, filteredNoiseCount, with empty diffText
    const statsRes = await manager.getWorktreeDiff(wt.worktreePath, 'main', { statsOnly: true })
    assert.equal(statsRes.ok, true)
    assert.equal(statsRes.diffText, '')
    assert.equal(statsRes.truncated, false)
    assert.ok(statsRes.changedFiles.includes('src/feature.ts'))
    assert.ok(statsRes.changedFiles.includes('src/helper.ts'))
    assert.ok(!statsRes.changedFiles.includes('package-lock.json'))
    assert.ok(!statsRes.changedFiles.includes('dist/bundle.js'))
    assert.ok(!statsRes.changedFiles.includes('app.min.js'))
    assert.ok(!statsRes.changedFiles.includes('diagram.svg'))
    assert.equal(statsRes.filteredNoiseCount, 4)
    assert.ok(statsRes.statsSummary.includes('src/feature.ts'))
    assert.ok(!statsRes.statsSummary.includes('package-lock.json'))
    assert.ok(!statsRes.statsSummary.includes('dist/bundle.js'))
    assert.ok((statsRes.recentCommits ?? []).length >= 2)
    assert.ok(statsRes.recentCommits?.some((c) => c.includes('Implement core feature module')))

    // 3. Default excludeNoise=true + small maxDiffChars caps diffText cleanly
    const cappedRes = await manager.getWorktreeDiff(wt.worktreePath, 'main', { maxDiffChars: 600 })
    assert.equal(cappedRes.ok, true)
    assert.equal(cappedRes.truncated, true)
    assert.ok(cappedRes.diffText.includes('[diff truncated at 600 chars]'))
    assert.ok(!cappedRes.diffText.includes('lockfileVersion'))
    assert.ok(!cappedRes.diffText.includes('<svg>'))
    assert.equal(cappedRes.filteredNoiseCount, 4)

    // 4. excludeNoise: false includes lockfiles/dist/minified/svg
    const unfilteredRes = await manager.getWorktreeDiff(wt.worktreePath, 'main', { excludeNoise: false })
    assert.equal(unfilteredRes.ok, true)
    assert.equal(unfilteredRes.filteredNoiseCount, 0)
    assert.ok(unfilteredRes.changedFiles.includes('package-lock.json'))
    assert.ok(unfilteredRes.changedFiles.includes('dist/bundle.js'))
    assert.ok(unfilteredRes.changedFiles.includes('app.min.js'))
    assert.ok(unfilteredRes.changedFiles.includes('diagram.svg'))
    assert.ok(unfilteredRes.diffText.includes('UNTRACKED_HELPER_SENTINEL'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('protectedWorktreePath guards secret files & dirs without false-blocking credentials/ source dirs or .env templates', () => {
  // Allowed source paths and safe .env templates
  assert.equal(protectedWorktreePath('src/credentials/auth.ts'), false)
  assert.equal(protectedWorktreePath('packages/auth/credentials/index.ts'), false)
  assert.equal(protectedWorktreePath('.env.example'), false)
  assert.equal(protectedWorktreePath('apps/server/.env.example'), false)
  assert.equal(protectedWorktreePath('.env.sample'), false)
  assert.equal(protectedWorktreePath('config/.env.template'), false)
  assert.equal(protectedWorktreePath('apps/desktop/.env.dist'), false)
  assert.equal(protectedWorktreePath('src/service.ts'), false)

  // Blocked sensitive files and directories
  assert.equal(protectedWorktreePath('.env'), true)
  assert.equal(protectedWorktreePath('.env.local'), true)
  assert.equal(protectedWorktreePath('apps/server/.env.production'), true)
  assert.equal(protectedWorktreePath('.env.example.local'), true)
  assert.equal(protectedWorktreePath('credentials'), true)
  assert.equal(protectedWorktreePath('credentials.json'), true)
  assert.equal(protectedWorktreePath('config/credentials.json'), true)
  assert.equal(protectedWorktreePath('.ssh/id_rsa'), true)
  assert.equal(protectedWorktreePath('.ssh/.env.example'), true)
  assert.equal(protectedWorktreePath('.aws/credentials'), true)
  assert.equal(protectedWorktreePath('.gnupg/trustdb.gpg'), true)
  assert.equal(protectedWorktreePath('certs/server.pem'), true)
  assert.equal(protectedWorktreePath('keys/private.key'), true)
  assert.equal(protectedWorktreePath('.npmrc'), true)
})
