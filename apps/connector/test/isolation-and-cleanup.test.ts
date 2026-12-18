import assert from 'node:assert/strict';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  SkillContentPayload,
  SkillManifestEntry,
  SkillManifestResponse,
} from '@tboat/protocol';
import {
  DEFAULT_AGY_APP_DATA_DIR,
  prepareIsolatedAgyGeminiDir,
  prepareIsolatedCodexHome,
  syncBackRefreshedCodexAuth,
} from '../src/adapters/isolation.js';
import {
  AGENTS_MD_BEGIN_MARKER,
  AGENTS_MD_END_MARKER,
  TBOAT_MANAGED_METADATA_FILE,
  cleanupManagedSkillsForSpace,
  computeSha256Hex,
  syncSkillsFromServer,
  type SkillSyncApiClient,
} from '../src/sync/skill-sync.js';

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

describe('Isolated Codex / Antigravity runtimes & space-scoped skill cleanup', () => {
  it('prepareIsolatedCodexHome isolates home without inheriting system auth, sessions, or config', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-iso-codex-'));
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const nativeCodex = path.join(fakeHome, '.codex');
      await mkdir(path.join(nativeCodex, 'sessions'), { recursive: true });
      await writeFile(path.join(nativeCodex, 'auth.json'), '{"token":"v1"}', 'utf8');
      await writeFile(path.join(nativeCodex, 'config.toml'), 'model = "gpt-5"\n', 'utf8');
      await writeFile(path.join(nativeCodex, 'sessions', 'native-1.jsonl'), '{}\n', 'utf8');

      const isolatedCodex = path.join(tmpRoot, 'tboat-workspace', 'codex-home');
      const res1 = await prepareIsolatedCodexHome(isolatedCodex, fakeHome);
      assert.equal(res1.codexHomeDir, path.resolve(isolatedCodex));
      assert.equal(res1.authBridged, 'none');
      assert.equal(await exists(path.join(isolatedCodex, 'skills')), true);
      // Must NOT inherit system auth.json, config.toml, or sessions!
      assert.equal(await exists(path.join(isolatedCodex, 'auth.json')), false);
      assert.equal(await exists(path.join(isolatedCodex, 'config.toml')), false);
      assert.equal(await exists(path.join(isolatedCodex, 'sessions')), false);

      // Keep a standalone login regular file already written inside the isolated home
      await writeFile(path.join(isolatedCodex, 'auth.json'), '{"token":"v2-fresh"}', 'utf8');
      const future = new Date(Date.now() + 60_000);
      await utimes(path.join(isolatedCodex, 'auth.json'), future, future);
      const res2 = await prepareIsolatedCodexHome(isolatedCodex, fakeHome);
      assert.equal(res2.authBridged, 'kept');
      assert.equal(
        await readFile(path.join(isolatedCodex, 'auth.json'), 'utf8'),
        '{"token":"v2-fresh"}',
      );

      // Remove a legacy symlink pointing to system ~/.codex/auth.json
      await rm(path.join(isolatedCodex, 'auth.json'), { force: true });
      await symlink(path.join(nativeCodex, 'auth.json'), path.join(isolatedCodex, 'auth.json'));
      const res3 = await prepareIsolatedCodexHome(isolatedCodex, fakeHome);
      assert.equal(res3.authBridged, 'none');
      const hasLeftover = await lstat(path.join(isolatedCodex, 'auth.json'))
        .then(() => true)
        .catch(() => false);
      assert.equal(hasLeftover, false);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('prepareIsolatedCodexHome supports custom sourceAuthFilePath, forceSync account switching, and syncBackRefreshedCodexAuth', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-iso-codex-switch-'));
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const accADir = path.join(tmpRoot, 'accounts', 'a');
      const accBDir = path.join(tmpRoot, 'accounts', 'b');
      const isolatedCodex = path.join(tmpRoot, 'workspace', 'codex-home');
      await mkdir(accADir, { recursive: true });
      await mkdir(accBDir, { recursive: true });
      const accAAuth = path.join(accADir, 'auth.json');
      const accBAuth = path.join(accBDir, 'auth.json');
      await writeFile(accAAuth, '{"account":"A-v1"}', 'utf8');
      await writeFile(accBAuth, '{"account":"B-v1"}', 'utf8');

      // Bridge Account A
      const r1 = await prepareIsolatedCodexHome(isolatedCodex, fakeHome, {
        sourceAuthFilePath: accAAuth,
        forceSync: true,
      });
      assert.ok(r1.authBridged === 'symlink' || r1.authBridged === 'copied');
      assert.equal(await readFile(path.join(isolatedCodex, 'auth.json'), 'utf8'), '{"account":"A-v1"}');

      // Simulate Codex atomically writing a fresher regular file during token refresh
      await rm(path.join(isolatedCodex, 'auth.json'), { force: true });
      await writeFile(path.join(isolatedCodex, 'auth.json'), '{"account":"A-refreshed"}', 'utf8');
      const future = new Date(Date.now() + 60_000);
      await utimes(path.join(isolatedCodex, 'auth.json'), future, future);

      // Write back refreshed token to Account A before switching to Account B
      const syncedBack = await syncBackRefreshedCodexAuth(isolatedCodex, accAAuth);
      assert.equal(syncedBack, true);
      assert.equal(await readFile(accAAuth, 'utf8'), '{"account":"A-refreshed"}');

      // Switch to Account B with forceSync: must replace even the fresher regular file
      const r2 = await prepareIsolatedCodexHome(isolatedCodex, fakeHome, {
        sourceAuthFilePath: accBAuth,
        forceSync: true,
      });
      assert.ok(r2.authBridged === 'symlink' || r2.authBridged === 'copied');
      assert.equal(await readFile(path.join(isolatedCodex, 'auth.json'), 'utf8'), '{"account":"B-v1"}');
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('prepareIsolatedAgyGeminiDir creates isolated skills & app-data dirs', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-iso-agy-'));
    try {
      const agyDir = path.join(tmpRoot, 'agy-gemini');
      const res = await prepareIsolatedAgyGeminiDir(agyDir);
      assert.equal(res.appDataDirName, DEFAULT_AGY_APP_DATA_DIR);
      assert.equal(await exists(path.join(agyDir, 'config', 'skills')), true);
      assert.equal(await exists(path.join(agyDir, DEFAULT_AGY_APP_DATA_DIR)), true);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('syncs team skills into isolated extraSkillDirs and cleans up only matching team on logout', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-space-cleanup-'));
    try {
      const primaryDir = path.join(tmpRoot, 'enterprise-a', 'skills');
      const isolatedCodexSkills = path.join(tmpRoot, 'enterprise-a', 'codex-home', 'skills');
      const externalNativeDir = path.join(tmpRoot, 'native-codex-skills');
      const workspaceDir = path.join(tmpRoot, 'company-repo');
      await mkdir(externalNativeDir, { recursive: true });
      await mkdir(workspaceDir, { recursive: true });

      // Put an unmanaged user skill AND another team's managed skill in externalNativeDir
      await mkdir(path.join(externalNativeDir, 'my-personal-skill'), { recursive: true });
      await writeFile(
        path.join(externalNativeDir, 'my-personal-skill', 'SKILL.md'),
        '# Personal Skill\n',
        'utf8',
      );
      await mkdir(path.join(externalNativeDir, 'other-team-skill'), { recursive: true });
      await writeFile(
        path.join(externalNativeDir, 'other-team-skill', 'SKILL.md'),
        '# Other Team\n',
        'utf8',
      );
      await writeFile(
        path.join(externalNativeDir, 'other-team-skill', TBOAT_MANAGED_METADATA_FILE),
        JSON.stringify({
          managedBy: 'tboat',
          skillId: 'sk-other',
          slug: 'other-team-skill',
          name: 'Other Team',
          description: 'Other',
          version: 1,
          contentHash: computeSha256Hex('# Other Team\n'),
          enforcementMode: 'optional',
          targetAgents: ['codex'],
          status: 'active',
          syncedAt: new Date().toISOString(),
          serverUrl: 'https://other.example.com',
          teamId: 'team-b',
        }),
        'utf8',
      );

      // Existing user AGENTS.md
      await writeFile(
        path.join(workspaceDir, 'AGENTS.md'),
        '# Repo Rules\nKeep commits clean.\n',
        'utf8',
      );

      const content = '# Team A Mandatory Rule\nAlways run lint.\n';
      const hash = computeSha256Hex(content);
      const entry: SkillManifestEntry = {
        skillId: 'sk-team-a',
        slug: 'team-a-rule',
        name: 'Team A Rule',
        description: 'Mandatory team A rule',
        scope: 'team',
        enforcementMode: 'mandatory',
        targetAgents: ['codex', 'antigravity'],
        status: 'active',
        version: 1,
        contentHash: hash,
        updatedAt: '2026-12-08T10:00:00.000Z',
      };
      const payload: SkillContentPayload = {
        ...entry,
        content,
      };
      const api: SkillSyncApiClient = {
        async getSkillsManifest(): Promise<SkillManifestResponse> {
          return {
            teamId: 'team-a',
            generatedAt: '2026-12-08T10:00:00.000Z',
            manifestHash: hash,
            skills: [entry],
          };
        },
        async getSkillContent(): Promise<SkillContentPayload> {
          return payload;
        },
      };

      await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        extraSkillDirs: [{ label: 'tboat-codex', dir: isolatedCodexSkills, filterAgent: 'codex' }],
        agentSkillDirs: [{ label: 'native-codex', dir: externalNativeDir, filterAgent: 'codex' }],
        workspacePaths: [workspaceDir],
        serverUrl: 'https://corp.example.com',
        teamId: 'team-a',
      });

      assert.equal(await exists(path.join(isolatedCodexSkills, 'team-a-rule', 'SKILL.md')), true);
      assert.equal(await exists(path.join(externalNativeDir, 'team-a-rule', 'SKILL.md')), true);
      const agentsBefore = await readFile(path.join(workspaceDir, 'AGENTS.md'), 'utf8');
      assert.ok(agentsBefore.includes(AGENTS_MD_BEGIN_MARKER));
      assert.ok(agentsBefore.includes(AGENTS_MD_END_MARKER));

      // Cleanup for team-a on logout: disables ONLY team-a skill & removes AGENTS.md managed block
      const cleanup = await cleanupManagedSkillsForSpace({
        targetDirs: [externalNativeDir],
        workspacePaths: [workspaceDir],
        teamId: 'team-a',
        serverUrl: 'https://corp.example.com',
      });

      assert.equal(cleanup.errors.length, 0);
      assert.equal(cleanup.disabled.length, 1);
      assert.equal(cleanup.disabled[0]?.slug, 'team-a-rule');
      assert.equal(await exists(path.join(externalNativeDir, 'team-a-rule', 'SKILL.md')), false);
      assert.equal(
        await exists(path.join(externalNativeDir, 'team-a-rule', 'SKILL.md.disabled')),
        true,
      );
      // Unmanaged personal skill and team-b skill MUST remain intact!
      assert.equal(
        await exists(path.join(externalNativeDir, 'my-personal-skill', 'SKILL.md')),
        true,
      );
      assert.equal(
        await exists(path.join(externalNativeDir, 'other-team-skill', 'SKILL.md')),
        true,
      );

      // User's AGENTS.md rules preserved; managed block removed
      const agentsAfter = await readFile(path.join(workspaceDir, 'AGENTS.md'), 'utf8');
      assert.ok(agentsAfter.includes('Keep commits clean.'));
      assert.ok(!agentsAfter.includes(AGENTS_MD_BEGIN_MARKER));
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
