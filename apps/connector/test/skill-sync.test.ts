import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  SkillContentPayload,
  SkillManifestEntry,
  SkillManifestResponse,
} from '@tboat/protocol';
import {
  AGENTS_MD_BEGIN_MARKER,
  AGENTS_MD_END_MARKER,
  TBOAT_MANAGED_METADATA_FILE,
  computeSha256Hex,
  renderAgentsMdManagedBlock,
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

function makeSkillFixture(params: {
  skillId: string;
  slug: string;
  name: string;
  description?: string;
  content: string;
  version?: number;
  enforcementMode?: 'optional' | 'mandatory';
  targetAgents?: ('codex' | 'antigravity')[];
  status?: 'active' | 'deprecated';
  domains?: string[];
  tags?: string[];
  actions?: string[];
}): { entry: SkillManifestEntry; payload: SkillContentPayload } {
  const hash = computeSha256Hex(params.content);
  const now = '2026-12-07T14:00:00.000Z';
  const entry: SkillManifestEntry = {
    skillId: params.skillId,
    slug: params.slug,
    name: params.name,
    description: params.description ?? `${params.name} description`,
    scope: 'team',
    ...(params.domains ? { domains: params.domains } : {}),
    ...(params.tags ? { tags: params.tags } : {}),
    ...(params.actions ? { actions: params.actions } : {}),
    enforcementMode: params.enforcementMode ?? 'optional',
    targetAgents: params.targetAgents ?? ['codex', 'antigravity'],
    status: params.status ?? 'active',
    version: params.version ?? 1,
    contentHash: hash,
    updatedAt: now,
  };
  const payload: SkillContentPayload = {
    skillId: entry.skillId,
    slug: entry.slug,
    name: entry.name,
    description: entry.description,
    version: entry.version,
    content: params.content,
    contentHash: hash,
    enforcementMode: entry.enforcementMode,
    targetAgents: entry.targetAgents,
    status: entry.status,
    updatedAt: now,
  };
  return { entry, payload };
}

describe('Multi-directory atomic skill sync & AGENTS.md managed block', () => {
  it('syncs multi-dir skills, protects unmanaged user skills, disables withdrawn skills, and updates AGENTS.md safely', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-sync-test-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary-skills');
      const codexDir = path.join(tmpRoot, 'codex-skills');
      const agyDir = path.join(tmpRoot, 'agy-skills');
      const workspaceDir = path.join(tmpRoot, 'workspace');
      await mkdir(workspaceDir, { recursive: true });

      // Pre-populate an UNMANAGED user skill in codexDir with the same slug "deploy-guard"
      const unmanagedDir = path.join(codexDir, 'deploy-guard');
      await mkdir(unmanagedDir, { recursive: true });
      const userSkillContent = '# My Custom Unmanaged Skill\nNever touch this!\n';
      await writeFile(path.join(unmanagedDir, 'SKILL.md'), userSkillContent, 'utf8');

      // Pre-populate custom AGENTS.md user rules
      const agentsMdPath = path.join(workspaceDir, 'AGENTS.md');
      const customUserAgentsMd = '# Team Repo Rules\n\nAlways run `npm test` before PR.\n';
      await writeFile(agentsMdPath, customUserAgentsMd, 'utf8');

      const skillA = makeSkillFixture({
        skillId: 'sk-a',
        slug: 'deploy-guard',
        name: 'Deploy Guard',
        content: '# Deploy Guard\n\n## Steps\n1. Verify migrations.\n',
        enforcementMode: 'mandatory',
        targetAgents: ['codex', 'antigravity'],
      });
      const skillB = makeSkillFixture({
        skillId: 'sk-b',
        slug: 'codex-only-lint',
        name: 'Codex Lint',
        content: '# Codex Lint\n\n## Steps\n1. Run lint.\n',
        enforcementMode: 'optional',
        targetAgents: ['codex'],
      });

      let currentEntries = [skillA.entry, skillB.entry];
      const payloadMap = new Map<string, SkillContentPayload>([
        [skillA.entry.skillId, skillA.payload],
        [skillB.entry.skillId, skillB.payload],
      ]);

      const mockApi: SkillSyncApiClient = {
        async getSkillsManifest(): Promise<SkillManifestResponse> {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-07T14:00:00.000Z',
            manifestHash: computeSha256Hex(JSON.stringify(currentEntries)),
            skills: currentEntries,
          };
        },
        async getSkillContent(skillId: string): Promise<SkillContentPayload> {
          const found = payloadMap.get(skillId);
          if (!found) throw new Error(`Missing skill ${skillId}`);
          return found;
        },
      };

      const agentSkillDirs = [
        { label: 'codex', dir: codexDir, filterAgent: 'codex' as const },
        { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' as const },
      ];

      // First sync
      const res1 = await syncSkillsFromServer(mockApi, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        workspacePaths: [workspaceDir],
        stageContext: {
          stageName: 'review',
          mandatorySkills: [
            {
              id: skillB.entry.skillId,
              slug: skillB.entry.slug,
              name: skillB.entry.name,
              version: 1,
              contentHash: skillB.entry.contentHash,
            },
          ],
        },
      });

      assert.equal(res1.errors.length, 0);
      // Primary gets both A & B; codex gets B (skips unmanaged A); agy gets A only (B is codex-only)
      assert.equal(res1.synced.length, 4);
      assert.equal(res1.skippedUnmanaged.length, 1);
      assert.equal(res1.skippedUnmanaged[0]?.slug, 'deploy-guard');
      assert.equal(res1.skippedUnmanaged[0]?.directory, codexDir);

      // Unmanaged skill MUST remain untouched byte-for-byte!
      const untouched = await readFile(path.join(unmanagedDir, 'SKILL.md'), 'utf8');
      assert.equal(untouched, userSkillContent);
      assert.equal(await exists(path.join(unmanagedDir, TBOAT_MANAGED_METADATA_FILE)), false);

      // Primary & Agy got managed deploy-guard with matching SHA-256
      const primarySkillA = await readFile(path.join(primaryDir, 'deploy-guard', 'SKILL.md'), 'utf8');
      assert.equal(computeSha256Hex(primarySkillA), skillA.entry.contentHash);
      const metaA = JSON.parse(
        await readFile(path.join(primaryDir, 'deploy-guard', TBOAT_MANAGED_METADATA_FILE), 'utf8'),
      );
      assert.equal(metaA.managedBy, 'tboat');
      assert.equal(metaA.skillId, 'sk-a');
      assert.equal(metaA.status, 'active');

      // Agy dir should NOT have codex-only-lint
      assert.equal(await exists(path.join(agyDir, 'codex-only-lint')), false);
      // Codex dir SHOULD have codex-only-lint
      assert.equal(await exists(path.join(codexDir, 'codex-only-lint', 'SKILL.md')), true);

      // AGENTS.md must preserve custom user content AND include managed block + stage skill
      const agentsMd1 = await readFile(agentsMdPath, 'utf8');
      assert.ok(agentsMd1.includes('Always run `npm test` before PR.'));
      assert.ok(agentsMd1.includes(AGENTS_MD_BEGIN_MARKER));
      assert.ok(agentsMd1.includes(AGENTS_MD_END_MARKER));
      assert.ok(agentsMd1.includes('deploy-guard'));
      assert.ok(agentsMd1.includes('Current Stage Mandatory Skills (review)'));
      assert.ok(agentsMd1.includes('codex-only-lint'));

      // Second sync with identical manifest -> unchanged & AGENTS.md untouched
      const res2 = await syncSkillsFromServer(mockApi, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        workspacePaths: [workspaceDir],
        stageContext: {
          stageName: 'review',
          mandatorySkills: [
            {
              id: skillB.entry.skillId,
              slug: skillB.entry.slug,
              name: skillB.entry.name,
              version: 1,
              contentHash: skillB.entry.contentHash,
            },
          ],
        },
      });
      assert.equal(res2.synced.length, 0);
      assert.equal(res2.unchanged.length, 4);
      assert.equal(res2.updatedAgentsMd.length, 0);

      // Withdraw skillA (deprecate/remove from manifest) -> managed SKILL.md becomes SKILL.md.disabled!
      currentEntries = [skillB.entry];
      const res3 = await syncSkillsFromServer(mockApi, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        workspacePaths: [workspaceDir],
      });

      assert.equal(res3.disabled.length, 2); // primaryDir + agyDir
      assert.equal(await exists(path.join(primaryDir, 'deploy-guard', 'SKILL.md')), false);
      assert.equal(await exists(path.join(primaryDir, 'deploy-guard', 'SKILL.md.disabled')), true);
      assert.equal(await exists(path.join(agyDir, 'deploy-guard', 'SKILL.md')), false);
      assert.equal(await exists(path.join(agyDir, 'deploy-guard', 'SKILL.md.disabled')), true);

      // Unmanaged skill in codexDir STILL completely untouched!
      assert.equal(await readFile(path.join(unmanagedDir, 'SKILL.md'), 'utf8'), userSkillContent);

      // AGENTS.md preserves custom text while clearing withdrawn mandatory skill
      const agentsMd3 = await readFile(agentsMdPath, 'utf8');
      assert.ok(agentsMd3.includes('Always run `npm test` before PR.'));
      assert.ok(!agentsMd3.includes('deploy-guard'));
      assert.ok(agentsMd3.includes('_No active mandatory team skills'));
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects tampered content when SHA-256 hash mismatches', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-sync-hash-'));
    try {
      const primaryDir = path.join(tmpRoot, 'skills');
      const good = makeSkillFixture({
        skillId: 'sk-tamper',
        slug: 'secure-skill',
        name: 'Secure Skill',
        content: '# Original Safe Content\n',
      });

      const tamperedApi: SkillSyncApiClient = {
        async getSkillsManifest() {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-07T14:00:00.000Z',
            manifestHash: 'm1',
            skills: [good.entry],
          };
        },
        async getSkillContent() {
          return {
            ...good.payload,
            content: '# TAMPERED MALICIOUS CONTENT\n',
          };
        },
      };

      const res = await syncSkillsFromServer(tamperedApi, {
        primarySkillsDir: primaryDir,
      });

      assert.equal(res.synced.length, 0);
      assert.equal(res.errors.length, 1);
      assert.match(res.errors[0] ?? '', /SHA-256 verification failed/);
      assert.equal(await exists(path.join(primaryDir, 'secure-skill', 'SKILL.md')), false);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('renders AGENTS.md managed block instructing relevance-based SKILL.md reads instead of upfront bulk reads', () => {
    const skill = makeSkillFixture({
      skillId: 'sk-rel',
      slug: 'db-migration-guard',
      name: 'DB Migration Guard',
      content: '# DB Migration Guard\n',
      enforcementMode: 'mandatory',
    });
    const rendered = renderAgentsMdManagedBlock({
      mandatorySkills: [skill.entry],
      primarySkillsDir: '/tmp/tboat-skills',
    });

    assert.ok(rendered.includes(AGENTS_MD_BEGIN_MARKER));
    assert.ok(rendered.includes(AGENTS_MD_END_MARKER));
    assert.ok(rendered.includes('db-migration-guard'));
    assert.ok(rendered.includes('/tmp/tboat-skills/db-migration-guard/SKILL.md'));
    assert.match(rendered, /do \*\*NOT\*\* blindly read every `SKILL\.md`/i);
    assert.match(rendered, /match skills by name and description/i);
    assert.match(rendered, /only when it is relevant/i);
  });

  it('emits clean SKILL.md frontmatter without [domains=... | tags=... | actions=...] suffixes', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-sync-frontmatter-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const codexDir = path.join(tmpRoot, 'codex');
      const agyDir = path.join(tmpRoot, 'agy');

      const skill = makeSkillFixture({
        skillId: 'sk-clean',
        slug: 'refund-sop',
        name: 'Refund SOP',
        description: 'Handle VIP refund requests cleanly.',
        content: '# Refund SOP\n\n1. Verify receipt.\n',
        domains: ['customer-support', 'finance'],
        tags: ['vip', 'refund'],
        actions: ['approve_refund'],
      });

      const api: SkillSyncApiClient = {
        async getSkillsManifest(): Promise<SkillManifestResponse> {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-15T00:00:00.000Z',
            manifestHash: skill.entry.contentHash,
            skills: [skill.entry],
          };
        },
        async getSkillContent(): Promise<SkillContentPayload> {
          return skill.payload;
        },
      };

      const res = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs: [
          { label: 'codex', dir: codexDir, filterAgent: 'codex' },
          { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' },
        ],
      });

      assert.equal(res.errors.length, 0);
      assert.equal(res.synced.length, 3);

      for (const mirrorDir of [codexDir, agyDir]) {
        const md = await readFile(path.join(mirrorDir, 'refund-sop', 'SKILL.md'), 'utf8');
        assert.ok(md.startsWith('---\nname: "refund-sop"\ndescription: "Handle VIP refund requests cleanly."\n---\n'));
        assert.ok(!md.includes('[domains='));
        assert.ok(!md.includes('tags='));
        assert.ok(!md.includes('actions='));
      }
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('defers routine AGY skill writes while active, preserves unmanaged local personal skills, flushes when idle/forced, and flushes revocations & rollbacks immediately', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-sync-agy-defer-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const codexDir = path.join(tmpRoot, 'codex');
      const agyDir = path.join(tmpRoot, 'agy');

      // Pre-populate an unmanaged local personal skill inside AGY dir (no .tboat-managed.json)
      const personalSkillDir = path.join(agyDir, 'my-personal-notes');
      await mkdir(personalSkillDir, { recursive: true });
      const personalContent = '---\nname: "my-personal-notes"\ndescription: "Local personal skill"\n---\n\nKeep forever.\n';
      await writeFile(path.join(personalSkillDir, 'SKILL.md'), personalContent, 'utf8');

      const skillV1 = makeSkillFixture({
        skillId: 'sk-policy',
        slug: 'policy-check',
        name: 'Policy Check',
        description: 'Safe policy checklist v1',
        content: '# Policy Check v1\n\nSafe steps.\n',
        version: 1,
      });
      const skillV2 = makeSkillFixture({
        skillId: 'sk-policy',
        slug: 'policy-check',
        name: 'Policy Check',
        description: 'Broken policy checklist v2',
        content: '# Policy Check v2\n\nBad broken step!\n',
        version: 2,
      });
      // Server rollback creates v3 with v1's contentHash
      const skillV3Rollback = makeSkillFixture({
        skillId: 'sk-policy',
        slug: 'policy-check',
        name: 'Policy Check',
        description: 'Safe policy checklist v1',
        content: '# Policy Check v1\n\nSafe steps.\n',
        version: 3,
      });
      const routineNew = makeSkillFixture({
        skillId: 'sk-new',
        slug: 'weekly-report',
        name: 'Weekly Report',
        description: 'Generate weekly ops summary',
        content: '# Weekly Report\n\nSummarize metrics.\n',
        version: 1,
      });
      const toRevoke = makeSkillFixture({
        skillId: 'sk-revoke',
        slug: 'deprecated-sop',
        name: 'Deprecated SOP',
        description: 'Old SOP to revoke immediately',
        content: '# Old SOP\n\nOutdated.\n',
        version: 1,
      });

      let entries = [skillV1.entry, toRevoke.entry];
      const payloads = new Map<string, SkillContentPayload>([
        [skillV1.entry.skillId, skillV1.payload],
        [toRevoke.entry.skillId, toRevoke.payload],
      ]);

      const api: SkillSyncApiClient = {
        async getSkillsManifest(): Promise<SkillManifestResponse> {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-15T00:00:00.000Z',
            manifestHash: computeSha256Hex(JSON.stringify(entries)),
            skills: entries,
          };
        },
        async getSkillContent(skillId: string): Promise<SkillContentPayload> {
          const found = payloads.get(skillId);
          if (!found) throw new Error(`Missing ${skillId}`);
          return found;
        },
      };

      const agentSkillDirs = [
        { label: 'codex', dir: codexDir, filterAgent: 'codex' as const },
        { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' as const },
      ];

      // Step 1: Idle -> initial sync writes v1 + toRevoke everywhere (primary, codex, agy)
      let agyIdle = true;
      const r1 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        canFlushAgySkills: () => agyIdle,
      });
      assert.equal(r1.errors.length, 0);
      assert.equal(r1.deferredAgy.length, 0);
      assert.equal(await exists(path.join(agyDir, 'policy-check', 'SKILL.md')), true);
      assert.equal(await exists(path.join(agyDir, 'deprecated-sop', 'SKILL.md')), true);

      // Step 2: Idle -> v2 syncs everywhere so AGY records v1's contentHash in previousContentHashes
      entries = [skillV2.entry, toRevoke.entry];
      payloads.set(skillV2.entry.skillId, skillV2.payload);
      const r2 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        canFlushAgySkills: () => agyIdle,
      });
      assert.equal(r2.deferredAgy.length, 0);
      assert.ok((await readFile(path.join(agyDir, 'policy-check', 'SKILL.md'), 'utf8')).includes('Bad broken step!'));

      // Step 3: AGY becomes ACTIVE (canFlushAgySkills -> false).
      // Simultaneously:
      // - routineNew is added (MUST defer on AGY, immediate on primary + codex)
      // - toRevoke is withdrawn/revoked (MUST disable on AGY IMMEDIATELY!)
      // - skillV3Rollback reverts policy-check back to v1 content (MUST flush on AGY IMMEDIATELY!)
      agyIdle = false;
      entries = [skillV3Rollback.entry, routineNew.entry];
      payloads.set(skillV3Rollback.entry.skillId, skillV3Rollback.payload);
      payloads.set(routineNew.entry.skillId, routineNew.payload);

      const r3 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        canFlushAgySkills: () => agyIdle,
      });
      assert.equal(r3.errors.length, 0);

      // Primary and Codex got routineNew immediately
      assert.equal(await exists(path.join(primaryDir, 'weekly-report', 'SKILL.md')), true);
      assert.equal(await exists(path.join(codexDir, 'weekly-report', 'SKILL.md')), true);

      // AGY DEFERRED routineNew
      assert.equal(r3.deferredAgy.length, 1);
      assert.equal(r3.deferredAgy[0]?.slug, 'weekly-report');
      assert.equal(await exists(path.join(agyDir, 'weekly-report', 'SKILL.md')), false);

      // AGY IMMEDIATELY disabled revoked skill
      assert.equal(await exists(path.join(agyDir, 'deprecated-sop', 'SKILL.md')), false);
      assert.equal(await exists(path.join(agyDir, 'deprecated-sop', 'SKILL.md.disabled')), true);

      // AGY IMMEDIATELY flushed rolled-back safe v1 content!
      const agyPolicyAfterRollback = await readFile(path.join(agyDir, 'policy-check', 'SKILL.md'), 'utf8');
      assert.ok(agyPolicyAfterRollback.includes('Safe steps.'));
      assert.ok(!agyPolicyAfterRollback.includes('Bad broken step!'));

      // Unmanaged local personal skill in AGY remains completely untouched
      assert.equal(await readFile(path.join(personalSkillDir, 'SKILL.md'), 'utf8'), personalContent);
      assert.equal(await exists(path.join(personalSkillDir, TBOAT_MANAGED_METADATA_FILE)), false);

      // Step 4: Force flush while still active -> routineNew now lands in AGY
      const r4 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        canFlushAgySkills: () => agyIdle,
        forceFlushAgy: true,
      });
      assert.equal(r4.deferredAgy.length, 0);
      assert.equal(await exists(path.join(agyDir, 'weekly-report', 'SKILL.md')), true);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('smoothly takes over a deprecated managed skill slug without deadlocking while still protecting unmanaged and locally-edited dirs (P0-12)', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-sync-slug-reuse-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const codexDir = path.join(tmpRoot, 'codex');
      const agyDir = path.join(tmpRoot, 'agy');

      // Pre-populate an unmanaged user skill in codexDir with slug "deploy-reuse" to ensure it is NEVER overwritten
      const unmanagedCodexDir = path.join(codexDir, 'deploy-reuse');
      await mkdir(unmanagedCodexDir, { recursive: true });
      const personalBody = '# User Unmanaged Deploy\nDo not touch.\n';
      await writeFile(path.join(unmanagedCodexDir, 'SKILL.md'), personalBody, 'utf8');

      const skillA = makeSkillFixture({
        skillId: 'sk-old-a',
        slug: 'deploy-reuse',
        name: 'Deploy Old A',
        description: 'Old deploy workflow',
        content: '# Deploy Old A\nOld steps.\n',
        version: 1,
      });
      const skillB = makeSkillFixture({
        skillId: 'sk-new-b',
        slug: 'deploy-reuse',
        name: 'Deploy New B',
        description: 'New replacement deploy workflow',
        content: '# Deploy New B\nBrand new steps.\n',
        version: 1,
      });

      let entries: SkillManifestEntry[] = [skillA.entry];
      const payloads = new Map<string, SkillContentPayload>([
        [skillA.entry.skillId, skillA.payload],
        [skillB.entry.skillId, skillB.payload],
      ]);

      const api: SkillSyncApiClient = {
        async getSkillsManifest(): Promise<SkillManifestResponse> {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-15T16:00:00.000Z',
            manifestHash: computeSha256Hex(JSON.stringify(entries)),
            skills: entries,
          };
        },
        async getSkillContent(skillId: string): Promise<SkillContentPayload> {
          const found = payloads.get(skillId);
          if (!found) throw new Error(`Missing ${skillId}`);
          return found;
        },
      };

      const agentSkillDirs = [
        { label: 'codex', dir: codexDir, filterAgent: 'codex' as const },
        { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' as const },
      ];

      // 1. Sync Skill A into primary + agy (codex skipped because unmanaged)
      const r1 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        teamId: 'team-1',
      });
      assert.equal(r1.errors.length, 0);
      assert.equal(r1.skippedUnmanaged.length, 1);
      assert.equal(await exists(path.join(primaryDir, 'deploy-reuse', 'SKILL.md')), true);
      assert.equal(await exists(path.join(agyDir, 'deploy-reuse', 'SKILL.md')), true);

      // 2. Deprecate Skill A -> leaves SKILL.md.disabled + .tboat-managed.json (skillId: sk-old-a) on disk
      entries = [];
      const r2 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        teamId: 'team-1',
      });
      assert.equal(r2.disabled.length, 2);
      assert.equal(await exists(path.join(primaryDir, 'deploy-reuse', 'SKILL.md')), false);
      assert.equal(await exists(path.join(primaryDir, 'deploy-reuse', 'SKILL.md.disabled')), true);
      assert.equal(await exists(path.join(agyDir, 'deploy-reuse', 'SKILL.md.disabled')), true);

      // 3. Create Skill B reusing slug "deploy-reuse" -> MUST take over primary & agy cleanly, NEVER overwrite unmanaged codex!
      entries = [skillB.entry];
      const r3 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        teamId: 'team-1',
      });
      assert.equal(r3.errors.length, 0);
      assert.equal(r3.synced.length, 2); // primary + agy took over!
      assert.equal(r3.skippedUnmanaged.length, 1); // ONLY unmanaged codex skipped
      assert.equal(r3.skippedUnmanaged[0]?.directory, codexDir);

      const primaryMd = await readFile(path.join(primaryDir, 'deploy-reuse', 'SKILL.md'), 'utf8');
      assert.ok(primaryMd.includes('Brand new steps.'));
      assert.equal(await exists(path.join(primaryDir, 'deploy-reuse', 'SKILL.md.disabled')), false);
      const primaryMeta = JSON.parse(
        await readFile(path.join(primaryDir, 'deploy-reuse', TBOAT_MANAGED_METADATA_FILE), 'utf8'),
      );
      assert.equal(primaryMeta.skillId, 'sk-new-b');
      assert.equal(primaryMeta.status, 'active');

      const agyMd = await readFile(path.join(agyDir, 'deploy-reuse', 'SKILL.md'), 'utf8');
      assert.ok(agyMd.includes('Brand new steps.'));
      assert.equal(await exists(path.join(agyDir, 'deploy-reuse', 'SKILL.md.disabled')), false);

      // Unmanaged codex user skill stayed 100% untouched!
      assert.equal(await readFile(path.join(unmanagedCodexDir, 'SKILL.md'), 'utf8'), personalBody);
      assert.equal(await exists(path.join(unmanagedCodexDir, TBOAT_MANAGED_METADATA_FILE)), false);

      // 4. Direct swap while AGY is active (Skill B active -> replaced by Skill C without intermediate empty sync):
      //    Step 2 disables Skill B immediately on AGY while deferring routine Skill C until idle!
      const skillC = makeSkillFixture({
        skillId: 'sk-new-c',
        slug: 'deploy-reuse',
        name: 'Deploy New C',
        description: 'Third deploy workflow',
        content: '# Deploy New C\nThird generation.\n',
        version: 1,
      });
      payloads.set(skillC.entry.skillId, skillC.payload);
      entries = [skillC.entry];

      const r4 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        teamId: 'team-1',
        canFlushAgySkills: () => false,
      });
      assert.equal(r4.errors.length, 0);
      assert.equal(r4.deferredAgy.length, 1);
      // Primary immediately took over Skill C
      assert.ok((await readFile(path.join(primaryDir, 'deploy-reuse', 'SKILL.md'), 'utf8')).includes('Third generation.'));
      // AGY disabled deprecated Skill B immediately and did not write routine Skill C yet
      assert.equal(await exists(path.join(agyDir, 'deploy-reuse', 'SKILL.md')), false);
      assert.equal(await exists(path.join(agyDir, 'deploy-reuse', 'SKILL.md.disabled')), true);

      // Once AGY becomes idle, AGY cleanly takes over Skill C
      const r5 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        teamId: 'team-1',
        canFlushAgySkills: () => true,
      });
      assert.equal(r5.deferredAgy.length, 0);
      assert.ok((await readFile(path.join(agyDir, 'deploy-reuse', 'SKILL.md'), 'utf8')).includes('Third generation.'));
      assert.equal(await exists(path.join(agyDir, 'deploy-reuse', 'SKILL.md.disabled')), false);

      // 5. If a deprecated managed skill WAS locally edited by the user, takeover MUST NOT overwrite local edits!
      const editedBody = '# Deploy New C (User Local Customization)\nKeep my local tweak!\n';
      await writeFile(path.join(primaryDir, 'deploy-reuse', 'SKILL.md'), editedBody, 'utf8');
      const skillD = makeSkillFixture({
        skillId: 'sk-new-d',
        slug: 'deploy-reuse',
        name: 'Deploy New D',
        description: 'Fourth deploy workflow',
        content: '# Deploy New D\nFourth generation.\n',
        version: 1,
      });
      payloads.set(skillD.entry.skillId, skillD.payload);
      entries = [skillD.entry];

      const r6 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        teamId: 'team-1',
        canFlushAgySkills: () => true,
      });
      assert.equal(r6.errors.length, 0);
      // Primary was locally edited -> skipped for Skill D takeover; deprecated Skill C renamed to SKILL.md.disabled preserving local edits byte-for-byte!
      assert.ok(r6.skippedUnmanaged.some((s) => s.directory === primaryDir && s.reason.includes('edited locally')));
      assert.equal(await exists(path.join(primaryDir, 'deploy-reuse', 'SKILL.md')), false);
      assert.equal(await readFile(path.join(primaryDir, 'deploy-reuse', 'SKILL.md.disabled'), 'utf8'), editedBody);
      // AGY was NOT locally edited -> smoothly took over Skill D!
      assert.ok((await readFile(path.join(agyDir, 'deploy-reuse', 'SKILL.md'), 'utf8')).includes('Fourth generation.'));
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('flushes AGY immediately on entry.urgent / entry.urgentSyncAt even without prior hash history, and deduplicates via lastUrgentSyncAt (P0-13)', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-sync-urgent-at-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const agyDir = path.join(tmpRoot, 'agy');

      // Machine first syncs directly at toxic v2 (never saw v1 -> previousContentHashes is empty!)
      const v2Toxic = makeSkillFixture({
        skillId: 'sk-urgent',
        slug: 'billing-sop',
        name: 'Billing SOP',
        description: 'Toxic billing v2',
        content: '# Billing SOP v2\nWrong refund rule!\n',
        version: 2,
      });
      const v3Rollback = makeSkillFixture({
        skillId: 'sk-urgent',
        slug: 'billing-sop',
        name: 'Billing SOP',
        description: 'Safe billing v1 (rolled back)',
        content: '# Billing SOP v1\nSafe refund rule.\n',
        version: 3,
      });
      const v4Routine = makeSkillFixture({
        skillId: 'sk-urgent',
        slug: 'billing-sop',
        name: 'Billing SOP',
        description: 'Routine typo fix v4',
        content: '# Billing SOP v4\nSafe refund rule with footnote.\n',
        version: 4,
      });
      const v5SecondRollback = makeSkillFixture({
        skillId: 'sk-urgent',
        slug: 'billing-sop',
        name: 'Billing SOP',
        description: 'Second rollback v5',
        content: '# Billing SOP v5\nEmergency reverted rule.\n',
        version: 5,
      });

      const urgentT1 = '2026-12-15T16:10:00.000Z';
      const urgentT2 = '2026-12-15T16:45:00.000Z';

      let entries: Array<SkillManifestEntry & { urgent?: boolean; urgentSyncAt?: string | null }> = [
        v2Toxic.entry,
      ];
      const payloads = new Map<string, SkillContentPayload>([
        [v2Toxic.entry.skillId, v2Toxic.payload],
      ]);

      const api: SkillSyncApiClient = {
        async getSkillsManifest(): Promise<SkillManifestResponse> {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-15T16:10:00.000Z',
            manifestHash: computeSha256Hex(JSON.stringify(entries)),
            skills: entries,
          };
        },
        async getSkillContent(skillId: string): Promise<SkillContentPayload> {
          const found = payloads.get(skillId);
          if (!found) throw new Error(`Missing ${skillId}`);
          return found;
        },
      };

      const agentSkillDirs = [{ label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' as const }];

      // 1. Initial idle install at v2 (no v1 history!)
      const r1 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        canFlushAgySkills: () => true,
      });
      assert.equal(r1.errors.length, 0);
      assert.ok((await readFile(path.join(agyDir, 'billing-sop', 'SKILL.md'), 'utf8')).includes('Wrong refund rule!'));

      // 2. AGY becomes active; rollback v3 arrives via poll (WS missed -> urgentAgyFlush=false) with urgentSyncAt=T1
      entries = [{ ...v3Rollback.entry, urgent: true, urgentSyncAt: urgentT1 }];
      payloads.set(v3Rollback.entry.skillId, v3Rollback.payload);

      const r2 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        canFlushAgySkills: () => false,
      });
      assert.equal(r2.errors.length, 0);
      assert.equal(r2.deferredAgy.length, 0);
      assert.ok((await readFile(path.join(agyDir, 'billing-sop', 'SKILL.md'), 'utf8')).includes('Safe refund rule.'));
      const metaAfterT1 = JSON.parse(
        await readFile(path.join(agyDir, 'billing-sop', TBOAT_MANAGED_METADATA_FILE), 'utf8'),
      );
      assert.equal(metaAfterT1.lastUrgentSyncAt, urgentT1);

      // 3. Routine v4 arrives while AGY is still active with the SAME old urgentSyncAt=T1 -> MUST defer (not re-bust cache!)
      entries = [{ ...v4Routine.entry, urgent: true, urgentSyncAt: urgentT1 }];
      payloads.set(v4Routine.entry.skillId, v4Routine.payload);

      const r3 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        canFlushAgySkills: () => false,
      });
      assert.equal(r3.deferredAgy.length, 1);
      assert.ok((await readFile(path.join(agyDir, 'billing-sop', 'SKILL.md'), 'utf8')).includes('Safe refund rule.'));
      assert.ok(!(await readFile(path.join(agyDir, 'billing-sop', 'SKILL.md'), 'utf8')).includes('footnote'));

      // 4. New emergency rollback v5 arrives with NEW urgentSyncAt=T2 while AGY is active -> MUST flush immediately!
      entries = [{ ...v5SecondRollback.entry, urgent: true, urgentSyncAt: urgentT2 }];
      payloads.set(v5SecondRollback.entry.skillId, v5SecondRollback.payload);

      const r4 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        canFlushAgySkills: () => false,
      });
      assert.equal(r4.deferredAgy.length, 0);
      assert.ok((await readFile(path.join(agyDir, 'billing-sop', 'SKILL.md'), 'utf8')).includes('Emergency reverted rule.'));
      const metaAfterT2 = JSON.parse(
        await readFile(path.join(agyDir, 'billing-sop', TBOAT_MANAGED_METADATA_FILE), 'utf8'),
      );
      assert.equal(metaAfterT2.lastUrgentSyncAt, urgentT2);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces SKILL_SLUG_REGEX on synced slugs and preserves ZWJ compound emojis in native descriptions', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-sync-slug-zwj-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const codexDir = path.join(tmpRoot, 'codex');

      const validEmojiSkill = makeSkillFixture({
        skillId: 'sk-emoji',
        slug: 'team-emoji-guide',
        name: 'Team Emoji Guide',
        description: 'Backend 👨‍💻 & Inclusion 🏳️‍🌈\u200B hidden\nnewline',
        content: '# Team Emoji Guide\n\nFollow engineering checklists.\n',
      });
      const uppercaseSlugSkill = makeSkillFixture({
        skillId: 'sk-upper',
        slug: 'Upper-Case-Slug',
        name: 'Uppercase Slug',
        content: '# Invalid Uppercase\n',
      });
      const singleCharSlugSkill = makeSkillFixture({
        skillId: 'sk-short',
        slug: 'a',
        name: 'Too Short Slug',
        content: '# Invalid Single Char\n',
      });

      const entries = [
        validEmojiSkill.entry,
        uppercaseSlugSkill.entry,
        singleCharSlugSkill.entry,
      ];
      const payloads = new Map<string, SkillContentPayload>([
        [validEmojiSkill.entry.skillId, validEmojiSkill.payload],
        [uppercaseSlugSkill.entry.skillId, uppercaseSlugSkill.payload],
        [singleCharSlugSkill.entry.skillId, singleCharSlugSkill.payload],
      ]);

      const api: SkillSyncApiClient = {
        async getSkillsManifest(): Promise<SkillManifestResponse> {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-16T00:00:00.000Z',
            manifestHash: computeSha256Hex(JSON.stringify(entries)),
            skills: entries,
          };
        },
        async getSkillContent(skillId: string): Promise<SkillContentPayload> {
          const found = payloads.get(skillId);
          if (!found) throw new Error(`Missing ${skillId}`);
          return found;
        },
      };

      const res = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs: [{ label: 'codex', dir: codexDir, filterAgent: 'codex' }],
      });

      assert.equal(res.errors.length, 0);
      // Only the valid SKILL_SLUG_REGEX slug is synced
      assert.equal(await exists(path.join(primaryDir, 'team-emoji-guide', 'SKILL.md')), true);
      assert.equal(await exists(path.join(primaryDir, 'Upper-Case-Slug')), false);
      assert.equal(await exists(path.join(primaryDir, 'a')), false);

      // Native mirror frontmatter preserves ZWJ compound emojis while stripping \u200B and newlines
      const nativeCodex = await readFile(path.join(codexDir, 'team-emoji-guide', 'SKILL.md'), 'utf8');
      assert.ok(nativeCodex.includes('👨‍💻'), `Expected ZWJ emoji preserved: ${nativeCodex}`);
      assert.ok(nativeCodex.includes('🏳️‍🌈'), `Expected ZWJ flag preserved: ${nativeCodex}`);
      assert.ok(!nativeCodex.includes('\u200B'), `Expected zero-width space stripped: ${nativeCodex}`);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
