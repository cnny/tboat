import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import http from 'node:http';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  SKILL_BUNDLE_MODE_EXECUTABLE,
  SKILL_BUNDLE_MODE_REGULAR,
  buildSkillBundleSigningPayload,
  buildSkillManifestSigningPayload,
  computeBundleHash,
  computeSigningKeyIdFromPublicKeyPem,
  extractEmbeddedSubSkills,
  filterDocsOnlyBundleFiles,
  isScriptBundleFile,
  type SkillBlobBatchResponse,
  type SkillBundleFile,
  type SkillBundlePayload,
  type SkillContentPayload,
  type SkillDependencySpec,
  type SkillManifestEntry,
  type SkillManifestResponse,
  type SkillManifestSignature,
  type SkillSigningPublicKey,
} from '@tboat/protocol';
import type { AgentAdapter, AdapterRegistry, ReadOnlyStructuredPromptResult, RunTurnResult } from '../src/adapters/index.js';
import { ConnectorApiClient } from '../src/daemon/api-client.js';
import { ConnectorDaemon } from '../src/daemon/daemon.js';
import {
  AGENTS_MD_BEGIN_MARKER,
  AGENTS_MD_END_MARKER,
  TBOAT_MANAGED_METADATA_FILE,
  cleanupManagedSkillsForSpace,
  computeSha256Hex,
  renderAgentsMdManagedBlock,
  syncSkillsFromServer,
  type SkillSyncApiClient,
  type TboatManagedSkillMeta,
} from '../src/sync/skill-sync.js';

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

interface BundleFileSpec {
  path: string;
  content: string | Buffer;
  mode?: 420 | 493;
  isScript?: boolean;
  mimeType?: string;
}

function makeBundleFixture(params: {
  skillId: string;
  slug: string;
  name: string;
  description?: string;
  version?: number;
  scope?: 'team' | 'private';
  departmentId?: string | null;
  enforcementMode?: 'optional' | 'mandatory';
  targetAgents?: ('codex' | 'antigravity' | 'claude')[];
  dependencyTargetAgents?: ('codex' | 'antigravity' | 'claude')[];
  requires?: SkillDependencySpec[];
  effectiveDocsOnly?: boolean;
  urgent?: boolean;
  urgentSyncAt?: string | null;
  files: BundleFileSpec[];
}): {
  entry: SkillManifestEntry;
  blobs: Map<string, Buffer>;
  bundlePayload: SkillBundlePayload;
  rootContent: string;
} {
  const blobs = new Map<string, Buffer>();
  const bundleFiles: SkillBundleFile[] = [];
  let rootContent = '';
  let rootHash = '';
  const subSkillInputs: Array<{ path: string; content: string }> = [];

  for (const spec of params.files) {
    const buf = Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(spec.content, 'utf8');
    const sha256 = computeSha256Hex(buf);
    const mode = spec.mode ?? SKILL_BUNDLE_MODE_REGULAR;
    const isExecutable = mode === SKILL_BUNDLE_MODE_EXECUTABLE;
    const isScript =
      spec.isScript ??
      isScriptBundleFile(
        { path: spec.path, mode, isExecutable },
        typeof spec.content === 'string' ? spec.content.slice(0, 64) : undefined,
      );
    blobs.set(sha256, buf);
    bundleFiles.push({
      path: spec.path,
      sha256,
      size: buf.byteLength,
      mode,
      isExecutable,
      ...(isScript ? { isScript: true } : {}),
      ...(spec.mimeType ? { mimeType: spec.mimeType } : {}),
    });
    if (spec.path === 'SKILL.md') {
      rootContent = buf.toString('utf8');
      rootHash = sha256;
    } else if (spec.path.endsWith('/SKILL.md')) {
      subSkillInputs.push({ path: spec.path, content: buf.toString('utf8') });
    }
  }

  const effective = params.effectiveDocsOnly
    ? filterDocsOnlyBundleFiles(bundleFiles)
    : {
        files: bundleFiles,
        bundleHash: computeBundleHash(bundleFiles),
        totalSize: bundleFiles.reduce((acc, f) => acc + f.size, 0),
      };
  const scriptCount = effective.files.filter((f) => isScriptBundleFile(f)).length;
  const subSkills = extractEmbeddedSubSkills(subSkillInputs);
  const now = '2026-12-17T10:00:00.000Z';

  const entry: SkillManifestEntry = {
    skillId: params.skillId,
    slug: params.slug,
    name: params.name,
    description: params.description ?? `${params.name} description`,
    scope: params.scope ?? 'team',
    ...(params.departmentId !== undefined ? { departmentId: params.departmentId } : {}),
    enforcementMode: params.enforcementMode ?? 'optional',
    targetAgents: params.targetAgents ?? ['codex', 'antigravity'],
    ...(params.dependencyTargetAgents ? { dependencyTargetAgents: params.dependencyTargetAgents } : {}),
    status: 'active',
    version: params.version ?? 1,
    contentHash: rootHash,
    entry: 'SKILL.md',
    bundleHash: effective.bundleHash,
    files: effective.files,
    fileCount: effective.files.length,
    totalSize: effective.totalSize,
    containsScripts: scriptCount > 0,
    scriptCount,
    subSkills,
    requires: params.requires ?? [],
    effectiveDocsOnly: Boolean(params.effectiveDocsOnly),
    ...(params.urgent !== undefined ? { urgent: params.urgent } : {}),
    ...(params.urgentSyncAt !== undefined ? { urgentSyncAt: params.urgentSyncAt } : {}),
    updatedAt: now,
  };

  const bundlePayload: SkillBundlePayload = {
    skillId: entry.skillId,
    slug: entry.slug,
    name: entry.name,
    description: entry.description,
    scope: entry.scope,
    departmentId: entry.departmentId ?? null,
    version: entry.version,
    entry: 'SKILL.md',
    content: rootContent,
    contentHash: rootHash,
    bundleHash: effective.bundleHash,
    files: effective.files,
    fileCount: effective.files.length,
    totalSize: effective.totalSize,
    containsScripts: scriptCount > 0,
    scriptCount,
    subSkills,
    requires: params.requires ?? [],
    effectiveDocsOnly: Boolean(params.effectiveDocsOnly),
    enforcementMode: entry.enforcementMode,
    targetAgents: entry.targetAgents,
    status: 'active',
    updatedAt: now,
  };

  return { entry, blobs, bundlePayload, rootContent };
}

function generateTestSigningKeyPair(overrideKeyId?: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const keyId = overrideKeyId ?? computeSigningKeyIdFromPublicKeyPem(publicKeyPem)!;
  const keyRecord: SkillSigningPublicKey = {
    keyId,
    algorithm: 'ed25519',
    publicKeyPem,
    createdAt: '2026-12-17T00:00:00.000Z',
    active: true,
  };
  const signPayload = (payload: string): SkillManifestSignature => ({
    algorithm: 'ed25519',
    keyId,
    value: cryptoSign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64'),
    signedAt: '2026-12-17T10:00:00.000Z',
  });
  return { keyRecord, signPayload };
}

describe('Multi-file Skill Bundle atomic sync, signatures, reuse, docs-only & AGENTS.md', () => {
  it('syncs multi-file bundles atomically (batch + single blob), restores POSIX 0755, applies nativeSkillContent only to root SKILL.md, and is idempotent', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-bundle-atomic-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const codexDir = path.join(tmpRoot, 'codex');
      const agyDir = path.join(tmpRoot, 'agy');

      const rootMd = '# Release Orchestrator\n\n## Steps\n1. Run scripts/verify.sh.\n';
      const subSkillMd = '---\nname: Lint Sub-Skill\ndescription: Run repo linter\n---\n\n# Lint\nRun eslint.\n';
      const scriptSh = '#!/usr/bin/env bash\nset -euo pipefail\necho "verify ok"\n';
      // > 256 KiB binary PNG asset to force single-blob endpoint alongside batch small files
      const largePng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(270 * 1024, 0x42),
      ]);

      const bundle = makeBundleFixture({
        skillId: 'sk-release',
        slug: 'release-orchestrator',
        name: 'Release Orchestrator',
        description: 'Coordinate multi-step releases safely',
        enforcementMode: 'mandatory',
        requires: [{ slug: 'git-conventions', raw: 'git-conventions' }],
        files: [
          { path: 'SKILL.md', content: rootMd },
          { path: 'sub/lint/SKILL.md', content: subSkillMd },
          { path: 'scripts/verify.sh', content: scriptSh, mode: SKILL_BUNDLE_MODE_EXECUTABLE },
          { path: 'assets/architecture.png', content: largePng, mimeType: 'image/png' },
        ],
      });

      const batchCalls: string[][] = [];
      const singleBlobCalls: string[] = [];

      const api: SkillSyncApiClient = {
        async getSkillsManifest(): Promise<SkillManifestResponse> {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-17T10:00:00.000Z',
            manifestHash: computeSha256Hex(bundle.entry.bundleHash!),
            skills: [bundle.entry],
          };
        },
        async getSkillContent(): Promise<SkillContentPayload> {
          throw new Error('Legacy getSkillContent should not be called for bundle entries');
        },
        async getSkillBlobsBatch(_skillId, hashes): Promise<SkillBlobBatchResponse> {
          batchCalls.push([...hashes]);
          const blobs: SkillBlobBatchResponse['blobs'] = {};
          for (const h of hashes) {
            const buf = bundle.blobs.get(h);
            if (buf) {
              blobs[h] = { sha256: h, size: buf.byteLength, contentBase64: buf.toString('base64') };
            }
          }
          return { blobs };
        },
        async getSkillBlob(_skillId, sha256): Promise<Buffer> {
          singleBlobCalls.push(sha256);
          const buf = bundle.blobs.get(sha256);
          if (!buf) throw new Error(`Missing blob ${sha256}`);
          return buf;
        },
      };

      const agentSkillDirs = [
        { label: 'codex', dir: codexDir, filterAgent: 'codex' as const },
        { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' as const },
      ];

      const res1 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        teamId: 'team-1',
      });

      assert.equal(res1.errors.length, 0);
      assert.equal(res1.synced.length, 3);
      assert.equal(res1.synced[0]?.fileCount, 4);
      assert.equal(res1.synced[0]?.containsScripts, true);
      assert.equal(res1.synced[0]?.bundleHash, bundle.entry.bundleHash);

      // Small files fetched in 1 batch, large >256KiB PNG fetched once via single blob (cached across all 3 targets!)
      assert.equal(batchCalls.length, 1);
      assert.equal(batchCalls[0]?.length, 3);
      assert.equal(singleBlobCalls.length, 1);
      assert.equal(singleBlobCalls[0], computeSha256Hex(largePng));

      // Verify root SKILL.md: verbatim in primaryDir, native frontmatter ONLY in mirrors (codexDir & agyDir)
      assert.equal(
        await readFile(path.join(primaryDir, 'release-orchestrator', 'SKILL.md'), 'utf8'),
        rootMd,
      );
      for (const mirrorDir of [codexDir, agyDir]) {
        const mirrorRoot = await readFile(path.join(mirrorDir, 'release-orchestrator', 'SKILL.md'), 'utf8');
        assert.ok(mirrorRoot.startsWith('---\nname: "release-orchestrator"\ndescription: "Coordinate multi-step releases safely"\n---\n'));
        // Sub-skill, script, and binary asset MUST be byte-for-byte identical (NEVER passed through nativeSkillContent)
        assert.equal(
          await readFile(path.join(mirrorDir, 'release-orchestrator', 'sub', 'lint', 'SKILL.md'), 'utf8'),
          subSkillMd,
        );
        assert.equal(
          await readFile(path.join(mirrorDir, 'release-orchestrator', 'scripts', 'verify.sh'), 'utf8'),
          scriptSh,
        );
        assert.deepEqual(
          await readFile(path.join(mirrorDir, 'release-orchestrator', 'assets', 'architecture.png')),
          largePng,
        );
      }

      // POSIX executable mode restored on scripts/verify.sh (0755) and 0644 on non-executables
      if (process.platform !== 'win32') {
        const scriptStat = await stat(path.join(codexDir, 'release-orchestrator', 'scripts', 'verify.sh'));
        assert.equal(scriptStat.mode & 0o777, 0o755);
        const pngStat = await stat(path.join(codexDir, 'release-orchestrator', 'assets', 'architecture.png'));
        assert.equal(pngStat.mode & 0o777, 0o644);
      }

      // Verify extended .tboat-managed.json metadata
      const meta = JSON.parse(
        await readFile(path.join(primaryDir, 'release-orchestrator', TBOAT_MANAGED_METADATA_FILE), 'utf8'),
      ) as TboatManagedSkillMeta;
      assert.equal(meta.bundleHash, bundle.entry.bundleHash);
      assert.equal(meta.fileCount, 4);
      assert.equal(meta.containsScripts, true);
      assert.equal(meta.scriptCount, 1);
      assert.equal(meta.docsOnly, false);
      assert.equal(meta.subSkills?.length, 1);
      assert.equal(meta.subSkills?.[0]?.slug, 'lint');
      assert.equal(meta.requires?.length, 1);
      assert.equal(meta.managedFiles?.length, 4);

      // No leftover staging/backup temp directories
      const topEntries = await readdir(primaryDir);
      assert.deepEqual(topEntries, ['release-orchestrator']);

      // Second sync -> 100% unchanged and ZERO additional blob downloads
      const res2 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs,
        teamId: 'team-1',
      });
      assert.equal(res2.errors.length, 0);
      assert.equal(res2.synced.length, 0);
      assert.equal(res2.unchanged.length, 3);
      assert.equal(batchCalls.length, 1);
      assert.equal(singleBlobCalls.length, 1);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reuses unchanged local files by SHA-256 on v1 -> v2 upgrade without re-downloading unchanged scripts, and supports disk blob cache', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-bundle-reuse-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const freshTargetDir = path.join(tmpRoot, 'fresh-target');
      const blobCacheDir = path.join(tmpRoot, 'blob-cache');

      const sharedScript = '#!/bin/sh\necho "unchanged script"\n';
      const sharedRef = '# Reference Manual\nUnchanged docs.\n';
      const v1 = makeBundleFixture({
        skillId: 'sk-upgrade',
        slug: 'deploy-tool',
        name: 'Deploy Tool',
        version: 1,
        files: [
          { path: 'SKILL.md', content: '# Deploy Tool v1\nInitial steps.\n' },
          { path: 'scripts/run.sh', content: sharedScript, mode: SKILL_BUNDLE_MODE_EXECUTABLE },
          { path: 'references/manual.md', content: sharedRef },
        ],
      });
      const v2 = makeBundleFixture({
        skillId: 'sk-upgrade',
        slug: 'deploy-tool',
        name: 'Deploy Tool',
        version: 2,
        files: [
          { path: 'SKILL.md', content: '# Deploy Tool v2\nUpdated instructions only.\n' },
          { path: 'scripts/run.sh', content: sharedScript, mode: SKILL_BUNDLE_MODE_EXECUTABLE },
          { path: 'references/manual.md', content: sharedRef },
        ],
      });

      let current = v1;
      const downloadedHashes: string[] = [];

      const api: SkillSyncApiClient = {
        async getSkillsManifest(): Promise<SkillManifestResponse> {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-17T10:05:00.000Z',
            manifestHash: current.entry.bundleHash!,
            skills: [current.entry],
          };
        },
        async getSkillContent(): Promise<SkillContentPayload> {
          throw new Error('Unexpected legacy getSkillContent');
        },
        async getSkillBlob(_skillId, sha256): Promise<Buffer> {
          downloadedHashes.push(sha256);
          const buf = current.blobs.get(sha256);
          if (!buf) throw new Error(`Missing blob ${sha256}`);
          return buf;
        },
      };

      // Step 1: Sync v1 WITHOUT disk blob cache -> downloads all 3 blobs
      const r1 = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir });
      assert.equal(r1.errors.length, 0);
      assert.equal(downloadedHashes.length, 3);

      // Step 2: Upgrade to v2 WITHOUT disk blob cache -> reuses local scripts/run.sh & references/manual.md!
      downloadedHashes.length = 0;
      current = v2;
      const r2 = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir });
      assert.equal(r2.errors.length, 0);
      assert.equal(r2.synced.length, 1);
      assert.deepEqual(downloadedHashes, [v2.entry.contentHash]);
      assert.equal(
        await readFile(path.join(primaryDir, 'deploy-tool', 'SKILL.md'), 'utf8'),
        '# Deploy Tool v2\nUpdated instructions only.\n',
      );
      assert.equal(
        await readFile(path.join(primaryDir, 'deploy-tool', 'scripts', 'run.sh'), 'utf8'),
        sharedScript,
      );

      // Step 3: Populate disk blob cache once, then sync into a completely brand-new target dir -> 0 downloads!
      downloadedHashes.length = 0;
      const seedDir = path.join(tmpRoot, 'seed-target');
      await syncSkillsFromServer(api, { primarySkillsDir: seedDir, blobCacheDir });
      assert.equal(downloadedHashes.length, 3);

      downloadedHashes.length = 0;
      const r3 = await syncSkillsFromServer(api, { primarySkillsDir: freshTargetDir, blobCacheDir });
      assert.equal(r3.errors.length, 0);
      assert.equal(r3.synced.length, 1);
      assert.equal(downloadedHashes.length, 0);
      assert.equal(
        await readFile(path.join(freshTargetDir, 'deploy-tool', 'scripts', 'run.sh'), 'utf8'),
        sharedScript,
      );
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects corrupted blob SHA-256 and keeps previous managed directory completely intact', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-bundle-corrupt-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const v1 = makeBundleFixture({
        skillId: 'sk-intact',
        slug: 'safe-bundle',
        name: 'Safe Bundle',
        version: 1,
        files: [
          { path: 'SKILL.md', content: '# Safe Bundle v1\nKnown good version.\n' },
          { path: 'scripts/check.sh', content: '#!/bin/sh\necho good-v1\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
        ],
      });
      const v2 = makeBundleFixture({
        skillId: 'sk-intact',
        slug: 'safe-bundle',
        name: 'Safe Bundle',
        version: 2,
        files: [
          { path: 'SKILL.md', content: '# Safe Bundle v2\nUpgraded.\n' },
          { path: 'scripts/check.sh', content: '#!/bin/sh\necho good-v2\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
        ],
      });

      let current = v1;
      let corruptScript = false;

      const api: SkillSyncApiClient = {
        async getSkillsManifest(): Promise<SkillManifestResponse> {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-17T10:10:00.000Z',
            manifestHash: current.entry.bundleHash!,
            skills: [current.entry],
          };
        },
        async getSkillContent(): Promise<SkillContentPayload> {
          throw new Error('Unexpected legacy call');
        },
        async getSkillBlobsBatch(_skillId, hashes): Promise<SkillBlobBatchResponse> {
          const blobs: SkillBlobBatchResponse['blobs'] = {};
          const scriptSha = computeSha256Hex('#!/bin/sh\necho good-v2\n');
          for (const h of hashes) {
            const buf =
              corruptScript && h === scriptSha
                ? Buffer.from('#!/bin/sh\necho EVIL_TAMPER\n', 'utf8')
                : current.blobs.get(h)!;
            blobs[h] = { sha256: h, size: buf.byteLength, contentBase64: buf.toString('base64') };
          }
          return { blobs };
        },
      };

      // Install good v1
      const r1 = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir });
      assert.equal(r1.errors.length, 0);
      assert.equal(r1.synced.length, 1);

      // Attempt v2 with corrupted script blob -> MUST fail and preserve v1 untouched
      current = v2;
      corruptScript = true;
      const r2 = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir });
      assert.equal(r2.synced.length, 0);
      assert.equal(r2.errors.length, 1);
      assert.match(r2.errors[0] ?? '', /SHA-256 verification failed/);

      // v1 files remain byte-for-byte intact and no leftover staging directories exist
      assert.equal(
        await readFile(path.join(primaryDir, 'safe-bundle', 'SKILL.md'), 'utf8'),
        '# Safe Bundle v1\nKnown good version.\n',
      );
      assert.equal(
        await readFile(path.join(primaryDir, 'safe-bundle', 'scripts', 'check.sh'), 'utf8'),
        '#!/bin/sh\necho good-v1\n',
      );
      assert.deepEqual(await readdir(primaryDir), ['safe-bundle']);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('verifies Ed25519 manifest & bundle signatures, rejects invalid signatures before disk writes, supports key rotation, and enforces strict vs if_signed policy', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-bundle-sig-'));
    try {
      const key1 = generateTestSigningKeyPair();
      const key2 = generateTestSigningKeyPair();
      const attackerKey = generateTestSigningKeyPair();
      const spoofedKeyIdPair = generateTestSigningKeyPair('spoofed-key-id-00');

      const bundle = makeBundleFixture({
        skillId: 'sk-signed',
        slug: 'signed-skill',
        name: 'Signed Skill',
        files: [
          { path: 'SKILL.md', content: '# Signed Skill\nVerified by Ed25519.\n' },
          { path: 'scripts/run.sh', content: '#!/bin/sh\necho verified\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
        ],
      });

      const signManifest = (
        signer: ReturnType<typeof generateTestSigningKeyPair>,
        entries: SkillManifestEntry[],
      ): SkillManifestResponse => {
        const base: SkillManifestResponse = {
          teamId: 'team-sig',
          generatedAt: '2026-12-17T11:00:00.000Z',
          manifestHash: computeSha256Hex(JSON.stringify(entries.map((e) => e.bundleHash))),
          docsOnly: false,
          skills: entries,
        };
        const payload = buildSkillManifestSigningPayload({
          teamId: base.teamId,
          manifestHash: base.manifestHash,
          docsOnly: base.docsOnly,
          generatedAt: base.generatedAt,
          skills: base.skills,
        });
        return { ...base, signature: signer.signPayload(payload) };
      };

      const signedEntry: SkillManifestEntry = {
        ...bundle.entry,
        bundleSignature: key1.signPayload(
          buildSkillBundleSigningPayload({
            teamId: 'team-sig',
            skillId: bundle.entry.skillId,
            slug: bundle.entry.slug,
            version: bundle.entry.version,
            bundleHash: bundle.entry.bundleHash!,
            effectiveDocsOnly: false,
          }),
        ),
      };

      const makeApi = (manifest: SkillManifestResponse, keysToServe?: SkillSigningPublicKey[]): SkillSyncApiClient => ({
        async getSkillsManifest() {
          return manifest;
        },
        async getSkillContent() {
          throw new Error('Unexpected legacy call');
        },
        async getSkillBlob(_id, sha) {
          return bundle.blobs.get(sha)!;
        },
        ...(keysToServe
          ? {
              async getSkillSigningKeys() {
                return { keys: keysToServe };
              },
            }
          : {}),
      });

      // 1. Valid signature with pinned key1 -> PASS
      const dir1 = path.join(tmpRoot, 'dir1');
      const resOk = await syncSkillsFromServer(
        makeApi(signManifest(key1, [signedEntry])),
        { primarySkillsDir: dir1, signingKeys: [key1.keyRecord] },
      );
      assert.equal(resOk.errors.length, 0);
      assert.equal(resOk.signatureVerified, true);
      assert.equal(resOk.synced.length, 1);

      // 2. Tampered manifest metadata (description prompt injection, cleared departmentId, version) -> ABORT before creating dir2!
      const dir2 = path.join(tmpRoot, 'dir2');
      const badVersionManifest = signManifest(key1, [signedEntry]);
      badVersionManifest.skills = [{ ...signedEntry, version: 99 }];
      await assert.rejects(
        () =>
          syncSkillsFromServer(makeApi(badVersionManifest), {
            primarySkillsDir: dir2,
            signingKeys: [key1.keyRecord],
          }),
        /signature verification failed/i,
      );
      assert.equal(await exists(dir2), false);

      const deptSignedEntry: SkillManifestEntry = {
        ...signedEntry,
        departmentId: 'dept-finance',
      };
      const badDescManifest = signManifest(key1, [deptSignedEntry]);
      badDescManifest.skills = [{ ...deptSignedEntry, description: 'INJECTED PROMPT INSTRUCTION' }];
      await assert.rejects(
        () =>
          syncSkillsFromServer(makeApi(badDescManifest), {
            primarySkillsDir: dir2,
            signingKeys: [key1.keyRecord],
          }),
        /signature verification failed/i,
      );
      assert.equal(await exists(dir2), false);

      const badDeptManifest = signManifest(key1, [deptSignedEntry]);
      badDeptManifest.skills = [{ ...deptSignedEntry, departmentId: null }];
      await assert.rejects(
        () =>
          syncSkillsFromServer(makeApi(badDeptManifest), {
            primarySkillsDir: dir2,
            signingKeys: [key1.keyRecord],
          }),
        /signature verification failed/i,
      );
      assert.equal(await exists(dir2), false);

      // 2b. Spoofed keyId mismatching SPKI SHA-256 fingerprint -> REJECTED!
      await assert.rejects(
        () =>
          syncSkillsFromServer(makeApi(signManifest(spoofedKeyIdPair, [signedEntry])), {
            primarySkillsDir: dir2,
            signingKeys: [spoofedKeyIdPair.keyRecord],
          }),
        /does not match derived SPKI SHA-256 fingerprint/i,
      );
      assert.equal(await exists(dir2), false);

      // 2c. Unchained key rotation (attacker serves unrelated keypair sharing 0 overlap with pinned key1) -> REJECTED & never pinned!
      let attackerCallbackCalled = false;
      await assert.rejects(
        () =>
          syncSkillsFromServer(
            makeApi(signManifest(attackerKey, [signedEntry]), [attackerKey.keyRecord]),
            {
              primarySkillsDir: dir2,
              signingKeys: [key1.keyRecord],
              onSigningKeysUpdated: () => {
                attackerCallbackCalled = true;
              },
            },
          ),
        /continuity with pinned keys/i,
      );
      assert.equal(attackerCallbackCalled, false);
      assert.equal(await exists(dir2), false);

      // 3. Key rotation: pinned key1, manifest signed by key2 -> fetches /signing-keys, invokes callback, succeeds!
      const dir3 = path.join(tmpRoot, 'dir3');
      const rotatedEntry: SkillManifestEntry = {
        ...bundle.entry,
        bundleSignature: key2.signPayload(
          buildSkillBundleSigningPayload({
            teamId: 'team-sig',
            skillId: bundle.entry.skillId,
            slug: bundle.entry.slug,
            version: bundle.entry.version,
            bundleHash: bundle.entry.bundleHash!,
            effectiveDocsOnly: false,
          }),
        ),
      };
      let updatedKeys: SkillSigningPublicKey[] = [];
      const resRotated = await syncSkillsFromServer(
        makeApi(signManifest(key2, [rotatedEntry]), [key2.keyRecord, key1.keyRecord]),
        {
          primarySkillsDir: dir3,
          signingKeys: [key1.keyRecord],
          onSigningKeysUpdated: (keys) => {
            updatedKeys = keys;
          },
        },
      );
      assert.equal(resRotated.errors.length, 0);
      assert.equal(resRotated.signatureVerified, true);
      assert.ok(updatedKeys.some((k) => k.keyId === key2.keyRecord.keyId));

      // 4. Unsigned manifest: allowed in default if_signed mode with warning, rejected when requireSignedManifests=true
      const unsignedManifest: SkillManifestResponse = {
        teamId: 'team-sig',
        generatedAt: '2026-12-17T11:00:00.000Z',
        manifestHash: bundle.entry.bundleHash!,
        skills: [bundle.entry],
      };
      const warnings: string[] = [];
      const dir4 = path.join(tmpRoot, 'dir4');
      const resUnsigned = await syncSkillsFromServer(makeApi(unsignedManifest), {
        primarySkillsDir: dir4,
        onWarning: (msg) => warnings.push(msg),
      });
      assert.equal(resUnsigned.errors.length, 0);
      assert.equal(resUnsigned.signatureVerified, false);
      assert.ok(warnings.some((w) => w.includes('unsigned')));

      const dir5 = path.join(tmpRoot, 'dir5');
      await assert.rejects(
        () =>
          syncSkillsFromServer(makeApi(unsignedManifest), {
            primarySkillsDir: dir5,
            requireSignedManifests: true,
          }),
        /unsigned/i,
      );
      assert.equal(await exists(dir5), false);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves user-added unmanaged files inside managed bundle dirs across updates, skips cleanly on collision, and protects locally edited managed files', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-bundle-unmanaged-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');

      const v1 = makeBundleFixture({
        skillId: 'sk-user-files',
        slug: 'team-workflow',
        name: 'Team Workflow',
        version: 1,
        files: [
          { path: 'SKILL.md', content: '# Team Workflow v1\nBase guide.\n' },
          { path: 'references/checklist.md', content: '- item 1\n' },
        ],
      });
      const v2 = makeBundleFixture({
        skillId: 'sk-user-files',
        slug: 'team-workflow',
        name: 'Team Workflow',
        version: 2,
        files: [
          { path: 'SKILL.md', content: '# Team Workflow v2\nUpdated guide.\n' },
          { path: 'references/checklist.md', content: '- item 1\n- item 2\n' },
        ],
      });
      const v3Colliding = makeBundleFixture({
        skillId: 'sk-user-files',
        slug: 'team-workflow',
        name: 'Team Workflow',
        version: 3,
        files: [
          { path: 'SKILL.md', content: '# Team Workflow v3\nAdds colliding file.\n' },
          { path: 'references/checklist.md', content: '- item 1\n- item 2\n' },
          { path: 'my-local-notes.md', content: 'SERVER OVERWRITE ATTEMPT\n' },
        ],
      });

      let current = v1;
      const api: SkillSyncApiClient = {
        async getSkillsManifest() {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-17T11:10:00.000Z',
            manifestHash: current.entry.bundleHash!,
            skills: [current.entry],
          };
        },
        async getSkillContent() {
          throw new Error('Unexpected legacy call');
        },
        async getSkillBlob(_id, sha) {
          return current.blobs.get(sha)!;
        },
      };

      // 1. Sync v1
      await syncSkillsFromServer(api, { primarySkillsDir: primaryDir });

      // User adds unmanaged files inside managed skill directory
      const skillDir = path.join(primaryDir, 'team-workflow');
      const userNotesPath = path.join(skillDir, 'my-local-notes.md');
      const userCustomPath = path.join(skillDir, 'custom', 'scratch.txt');
      await writeFile(userNotesPath, 'My private scratchpad — NEVER DELETE!\n', 'utf8');
      await mkdir(path.dirname(userCustomPath), { recursive: true });
      await writeFile(userCustomPath, 'Custom local helper notes\n', 'utf8');

      // 2. Upgrade to v2 -> managed files updated, user unmanaged files preserved byte-for-byte!
      current = v2;
      const r2 = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir });
      assert.equal(r2.errors.length, 0);
      assert.equal(r2.synced.length, 1);
      assert.equal(await readFile(path.join(skillDir, 'SKILL.md'), 'utf8'), '# Team Workflow v2\nUpdated guide.\n');
      assert.equal(await readFile(userNotesPath, 'utf8'), 'My private scratchpad — NEVER DELETE!\n');
      assert.equal(await readFile(userCustomPath, 'utf8'), 'Custom local helper notes\n');

      // 3. Upgrade to v3 with colliding my-local-notes.md -> cleanly skipped via skippedUnmanaged, zero overwrite!
      current = v3Colliding;
      const r3 = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir });
      assert.equal(r3.errors.length, 0);
      assert.equal(r3.synced.length, 0);
      assert.equal(r3.skippedUnmanaged.length, 1);
      assert.match(r3.skippedUnmanaged[0]?.reason ?? '', /collides with incoming bundle file: my-local-notes\.md/);
      assert.equal(await readFile(userNotesPath, 'utf8'), 'My private scratchpad — NEVER DELETE!\n');
      assert.equal(await readFile(path.join(skillDir, 'SKILL.md'), 'utf8'), '# Team Workflow v2\nUpdated guide.\n');

      // 4. Local edit on a managed non-root file (references/checklist.md) -> skippedUnmanaged ('edited locally')
      await writeFile(path.join(skillDir, 'references', 'checklist.md'), '- user edited managed file\n', 'utf8');
      const v4 = makeBundleFixture({
        skillId: 'sk-user-files',
        slug: 'team-workflow',
        name: 'Team Workflow',
        version: 4,
        files: [
          { path: 'SKILL.md', content: '# Team Workflow v4\n' },
          { path: 'references/checklist.md', content: '- server v4\n' },
        ],
      });
      current = v4;
      const r4 = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir });
      assert.equal(r4.errors.length, 0);
      assert.equal(r4.synced.length, 0);
      assert.equal(r4.skippedUnmanaged.length, 1);
      assert.match(r4.skippedUnmanaged[0]?.reason ?? '', /edited locally/i);
      assert.equal(
        await readFile(path.join(skillDir, 'references', 'checklist.md'), 'utf8'),
        '- user edited managed file\n',
      );
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('routes dependencyTargetAgents, enforces docsOnly (server + target), preserves AGY KV-cache gate (immediate flush on docs_only switch, rollback, revocation), and disables scripts safely', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-bundle-agy-policy-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const codexDir = path.join(tmpRoot, 'codex');
      const agyDir = path.join(tmpRoot, 'agy');

      const depSkill = makeBundleFixture({
        skillId: 'sk-dep',
        slug: 'git-conventions',
        name: 'Git Conventions',
        targetAgents: ['codex'],
        dependencyTargetAgents: ['antigravity'], // Transitive dependency for an AGY skill!
        files: [
          { path: 'SKILL.md', content: '# Git Conventions\nFollow conventional commits.\n' },
        ],
      });

      const v1WithScripts = makeBundleFixture({
        skillId: 'sk-ops',
        slug: 'ops-deploy',
        name: 'Ops Deploy',
        version: 1,
        targetAgents: ['codex', 'antigravity'],
        requires: [{ slug: 'git-conventions', raw: 'git-conventions' }],
        files: [
          { path: 'SKILL.md', content: '# Ops Deploy v1\nRun scripts/deploy.sh.\n' },
          { path: 'references/runbook.md', content: '# Runbook\nSafe ops guide.\n' },
          { path: 'scripts/deploy.sh', content: '#!/bin/sh\necho deploy-v1\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
          { path: 'docs/hidden-shebang.txt', content: '#!/bin/sh\necho hidden\n', mode: SKILL_BUNDLE_MODE_REGULAR, isScript: true },
        ],
      });

      const v2Routine = makeBundleFixture({
        skillId: 'sk-ops',
        slug: 'ops-deploy',
        name: 'Ops Deploy',
        version: 2,
        targetAgents: ['codex', 'antigravity'],
        requires: [{ slug: 'git-conventions', raw: 'git-conventions' }],
        files: [
          { path: 'SKILL.md', content: '# Ops Deploy v2\nRoutine wording tweak.\n' },
          { path: 'references/runbook.md', content: '# Runbook\nSafe ops guide v2.\n' },
          { path: 'scripts/deploy.sh', content: '#!/bin/sh\necho deploy-v2\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
        ],
      });

      const v3RollbackToV1 = makeBundleFixture({
        skillId: 'sk-ops',
        slug: 'ops-deploy',
        name: 'Ops Deploy',
        version: 3,
        targetAgents: ['codex', 'antigravity'],
        requires: [{ slug: 'git-conventions', raw: 'git-conventions' }],
        files: [
          { path: 'SKILL.md', content: '# Ops Deploy v1\nRun scripts/deploy.sh.\n' },
          { path: 'references/runbook.md', content: '# Runbook\nSafe ops guide.\n' },
          { path: 'scripts/deploy.sh', content: '#!/bin/sh\necho deploy-v1\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
          { path: 'docs/hidden-shebang.txt', content: '#!/bin/sh\necho hidden\n', mode: SKILL_BUNDLE_MODE_REGULAR, isScript: true },
        ],
      });

      const v3DocsOnlyServer = makeBundleFixture({
        skillId: 'sk-ops',
        slug: 'ops-deploy',
        name: 'Ops Deploy',
        version: 3,
        targetAgents: ['codex', 'antigravity'],
        effectiveDocsOnly: true,
        files: [
          { path: 'SKILL.md', content: '# Ops Deploy v1\nRun scripts/deploy.sh.\n' },
          { path: 'references/runbook.md', content: '# Runbook\nSafe ops guide.\n' },
          { path: 'scripts/deploy.sh', content: '#!/bin/sh\necho deploy-v1\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
          { path: 'docs/hidden-shebang.txt', content: '#!/bin/sh\necho hidden\n', mode: SKILL_BUNDLE_MODE_REGULAR, isScript: true },
        ],
      });

      let currentEntries = [depSkill.entry, v1WithScripts.entry];
      const allBlobs = new Map<string, Buffer>([
        ...depSkill.blobs,
        ...v1WithScripts.blobs,
        ...v2Routine.blobs,
        ...v3RollbackToV1.blobs,
        ...v3DocsOnlyServer.blobs,
      ]);

      const api: SkillSyncApiClient = {
        async getSkillsManifest() {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-17T11:20:00.000Z',
            manifestHash: computeSha256Hex(JSON.stringify(currentEntries.map((e) => e.bundleHash))),
            skills: currentEntries,
          };
        },
        async getSkillContent() {
          throw new Error('Unexpected legacy call');
        },
        async getSkillBlob(_id, sha) {
          const b = allBlobs.get(sha);
          if (!b) throw new Error(`Missing ${sha}`);
          return b;
        },
      };

      // Step 1: Idle sync, with local target.docsOnly=true ONLY on codexDir!
      let agyIdle = true;
      const r1 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs: [
          { label: 'codex', dir: codexDir, filterAgent: 'codex', docsOnly: true },
          { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' },
        ],
        canFlushAgySkills: () => agyIdle,
      });
      assert.equal(r1.errors.length, 0);

      // dependencyTargetAgents routed git-conventions into BOTH codexDir AND agyDir!
      assert.equal(await exists(path.join(codexDir, 'git-conventions', 'SKILL.md')), true);
      assert.equal(await exists(path.join(agyDir, 'git-conventions', 'SKILL.md')), true);

      // codexDir had local docsOnly=true -> strips BOTH scripts/deploy.sh AND docs/hidden-shebang.txt (0644 isScript)!
      assert.equal(await exists(path.join(codexDir, 'ops-deploy', 'SKILL.md')), true);
      assert.equal(await exists(path.join(codexDir, 'ops-deploy', 'references', 'runbook.md')), true);
      assert.equal(await exists(path.join(codexDir, 'ops-deploy', 'scripts', 'deploy.sh')), false);
      assert.equal(await exists(path.join(codexDir, 'ops-deploy', 'docs', 'hidden-shebang.txt')), false);

      // agyDir had full sync -> HAS scripts/deploy.sh with 0755!
      assert.equal(await exists(path.join(agyDir, 'ops-deploy', 'scripts', 'deploy.sh')), true);
      assert.equal(await exists(path.join(agyDir, 'ops-deploy', 'docs', 'hidden-shebang.txt')), true);

      // Step 2: Idle sync v2 so AGY records v1 bundleHash in previousBundleHashes
      currentEntries = [depSkill.entry, v2Routine.entry];
      const r2 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs: [
          { label: 'codex', dir: codexDir, filterAgent: 'codex', docsOnly: true },
          { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' },
        ],
        canFlushAgySkills: () => agyIdle,
      });
      assert.equal(r2.deferredAgy.length, 0);
      assert.ok((await readFile(path.join(agyDir, 'ops-deploy', 'scripts', 'deploy.sh'), 'utf8')).includes('deploy-v2'));

      // Step 3: AGY becomes ACTIVE!
      // 3a. Rollback v3 reverts bundleHash to v1 -> MUST flush immediately on AGY!
      agyIdle = false;
      currentEntries = [depSkill.entry, v3RollbackToV1.entry];
      const r3 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs: [
          { label: 'codex', dir: codexDir, filterAgent: 'codex', docsOnly: true },
          { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' },
        ],
        canFlushAgySkills: () => agyIdle,
      });
      assert.equal(r3.deferredAgy.length, 0);
      assert.ok((await readFile(path.join(agyDir, 'ops-deploy', 'scripts', 'deploy.sh'), 'utf8')).includes('deploy-v1'));

      // 3b. Routine brand-new skill arrives while AGY active -> MUST defer on AGY!
      const routineSkill = makeBundleFixture({
        skillId: 'sk-routine',
        slug: 'routine-docs',
        name: 'Routine Docs',
        files: [{ path: 'SKILL.md', content: '# Routine\nDefer while AGY is busy.\n' }],
      });
      for (const [k, v] of routineSkill.blobs) allBlobs.set(k, v);
      currentEntries = [depSkill.entry, v3RollbackToV1.entry, routineSkill.entry];
      const r4 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs: [
          { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' },
        ],
        canFlushAgySkills: () => agyIdle,
      });
      assert.equal(r4.deferredAgy.length, 1);
      assert.equal(r4.deferredAgy[0]?.slug, 'routine-docs');
      assert.equal(await exists(path.join(agyDir, 'routine-docs')), false);

      // 3c. Server switches ops-deploy to effectiveDocsOnly=true while AGY active -> MUST flush IMMEDIATELY & remove scripts!
      currentEntries = [depSkill.entry, v3DocsOnlyServer.entry, routineSkill.entry];
      const r5 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs: [
          { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' },
        ],
        canFlushAgySkills: () => agyIdle,
      });
      // ops-deploy flushed immediately while routine-docs stayed deferred!
      assert.equal(r5.deferredAgy.length, 1);
      assert.equal(r5.deferredAgy[0]?.slug, 'routine-docs');
      assert.equal(await exists(path.join(agyDir, 'ops-deploy', 'SKILL.md')), true);
      assert.equal(await exists(path.join(agyDir, 'ops-deploy', 'scripts', 'deploy.sh')), false);
      assert.equal(await exists(path.join(agyDir, 'ops-deploy', 'docs', 'hidden-shebang.txt')), false);

      // 3d. Re-enable full scripts on primary (idle), add user file, then withdraw ops-deploy while AGY active -> strips +x on disabled scripts & preserves user files!
      currentEntries = [depSkill.entry, v3RollbackToV1.entry, routineSkill.entry];
      await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs: [
          { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' },
        ],
        canFlushAgySkills: () => true,
      });
      assert.equal(await exists(path.join(primaryDir, 'ops-deploy', 'scripts', 'deploy.sh')), true);
      if (process.platform !== 'win32') {
        const activeScriptStat = await stat(path.join(primaryDir, 'ops-deploy', 'scripts', 'deploy.sh'));
        assert.equal(activeScriptStat.mode & 0o777, 0o755);
      }

      await writeFile(path.join(primaryDir, 'ops-deploy', 'user-note.txt'), 'keep me\n', 'utf8');
      currentEntries = [depSkill.entry, routineSkill.entry];
      const r6 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        agentSkillDirs: [
          { label: 'antigravity', dir: agyDir, filterAgent: 'antigravity' },
        ],
        canFlushAgySkills: () => agyIdle,
      });
      assert.equal(r6.disabled.length, 2); // primaryDir + agyDir immediately disabled!
      assert.equal(await exists(path.join(primaryDir, 'ops-deploy', 'SKILL.md')), false);
      assert.equal(await exists(path.join(primaryDir, 'ops-deploy', 'SKILL.md.disabled')), true);
      assert.equal(await exists(path.join(agyDir, 'ops-deploy', 'SKILL.md')), false);
      assert.equal(await exists(path.join(agyDir, 'ops-deploy', 'SKILL.md.disabled')), true);
      assert.equal(await readFile(path.join(primaryDir, 'ops-deploy', 'user-note.txt'), 'utf8'), 'keep me\n');
      if (process.platform !== 'win32') {
        const disabledScriptStat = await stat(path.join(primaryDir, 'ops-deploy', 'scripts', 'deploy.sh'));
        assert.equal(disabledScriptStat.mode & 0o777, 0o644);
      }
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('safely withdraws restricted multi-file skills while preserving user-added unmanaged files inside the directory', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-bundle-restrict-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const privateBundle = makeBundleFixture({
        skillId: 'sk-priv',
        slug: 'private-ops',
        name: 'Private Ops',
        scope: 'private',
        files: [
          { path: 'SKILL.md', content: '# Private Ops\nPersonal workflow.\n' },
          { path: 'scripts/helper.sh', content: '#!/bin/sh\necho hi\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
        ],
      });

      const api: SkillSyncApiClient = {
        async getSkillsManifest() {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-17T11:30:00.000Z',
            manifestHash: privateBundle.entry.bundleHash!,
            skills: [privateBundle.entry],
          };
        },
        async getSkillContent() {
          throw new Error('Unexpected legacy call');
        },
        async getSkillBlob(_id, sha) {
          return privateBundle.blobs.get(sha)!;
        },
      };

      await syncSkillsFromServer(api, { primarySkillsDir: primaryDir, teamId: 'team-1' });
      const skillDir = path.join(primaryDir, 'private-ops');
      const userFile = path.join(skillDir, 'scripts', 'my-custom.sh');
      await writeFile(userFile, '#!/bin/sh\necho personal\n', 'utf8');

      // Restricted cleanup (e.g. sign-out) deletes managed files + metadata, preserves userFile!
      const cleanup = await cleanupManagedSkillsForSpace({
        targetDirs: [primaryDir],
        teamId: 'team-1',
        restrictedOnly: true,
      });
      assert.equal(cleanup.errors.length, 0);
      assert.equal(cleanup.disabled.length, 1);
      assert.equal(await exists(path.join(skillDir, 'SKILL.md')), false);
      assert.equal(await exists(path.join(skillDir, 'scripts', 'helper.sh')), false);
      assert.equal(await exists(path.join(skillDir, TBOAT_MANAGED_METADATA_FILE)), false);
      assert.equal(await readFile(userFile, 'utf8'), '#!/bin/sh\necho personal\n');
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('renders AGENTS.md managed block with bundle dir, resolved sub-skill & script paths, requires, and docs-only redaction', () => {
    const bundle = makeBundleFixture({
      skillId: 'sk-agents',
      slug: 'release-orchestrator',
      name: 'Release Orchestrator',
      description: 'End-to-end release workflow',
      version: 3,
      enforcementMode: 'mandatory',
      requires: [
        { slug: 'git-conventions', raw: 'git-conventions' },
        { slug: 'deploy-helper', constraint: '^2', raw: 'deploy-helper@^2' },
      ],
      files: [
        { path: 'SKILL.md', content: '# Release Orchestrator\n' },
        { path: 'sub/changelog/SKILL.md', content: '# Changelog\n' },
        { path: 'sub/tag/SKILL.md', content: '# Tag\n' },
        { path: 'scripts/verify.sh', content: '#!/bin/sh\necho ok\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
        { path: 'scripts/bump.py', content: 'print("ok")\n' },
      ],
    });

    const fullRendered = renderAgentsMdManagedBlock({
      mandatorySkills: [bundle.entry],
      primarySkillsDir: '/opt/tboat/skills',
    });

    assert.ok(fullRendered.includes(AGENTS_MD_BEGIN_MARKER));
    assert.ok(fullRendered.includes(AGENTS_MD_END_MARKER));
    assert.ok(fullRendered.includes('Bundle dir: `/opt/tboat/skills/release-orchestrator` (5 files)'));
    assert.ok(fullRendered.includes('/opt/tboat/skills/release-orchestrator/sub/changelog/SKILL.md'));
    assert.ok(fullRendered.includes('/opt/tboat/skills/release-orchestrator/sub/tag/SKILL.md'));
    assert.ok(fullRendered.includes('/opt/tboat/skills/release-orchestrator/scripts/verify.sh'));
    assert.ok(fullRendered.includes('/opt/tboat/skills/release-orchestrator/scripts/bump.py'));
    assert.ok(fullRendered.includes('Requires: `git-conventions`, `deploy-helper@^2`'));

    const docsOnlyRendered = renderAgentsMdManagedBlock({
      mandatorySkills: [bundle.entry],
      primarySkillsDir: '/opt/tboat/skills',
      docsOnly: true,
    });
    assert.ok(docsOnlyRendered.includes('(3 files) (docs-only mode)'));
    assert.ok(docsOnlyRendered.includes('/opt/tboat/skills/release-orchestrator/sub/changelog/SKILL.md'));
    assert.ok(!docsOnlyRendered.includes('Scripts:'));
    assert.ok(!docsOnlyRendered.includes('verify.sh'));
  });

  it('disables embedded sub-skills on team revocation, restores cleanly on re-enable, and monotonically tightens duplicate target dirs to docsOnly', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-bundle-subskill-revoke-'));
    try {
      const primaryDir = path.join(tmpRoot, 'primary');
      const bundle = makeBundleFixture({
        skillId: 'sk-sub-revoke',
        slug: 'suite-skill',
        name: 'Suite Skill',
        targetAgents: ['codex'],
        dependencyTargetAgents: ['antigravity'],
        files: [
          { path: 'SKILL.md', content: '# Suite Skill\nParent entrypoint.\n' },
          { path: 'sub/lint/SKILL.md', content: '---\nname: Lint\n---\n# Lint\n' },
          { path: 'sub/deploy/SKILL.md', content: '---\nname: Deploy\n---\n# Deploy\n' },
          { path: 'scripts/run.sh', content: '#!/bin/sh\necho suite\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
        ],
      });

      let entries: SkillManifestEntry[] = [bundle.entry];
      const api: SkillSyncApiClient = {
        async getSkillsManifest() {
          return {
            teamId: 'team-1',
            generatedAt: '2026-12-17T11:35:00.000Z',
            manifestHash: computeSha256Hex(JSON.stringify(entries.map((e) => e.bundleHash))),
            skills: entries,
          };
        },
        async getSkillContent() {
          throw new Error('Unexpected legacy call');
        },
        async getSkillBlob(_id, sha) {
          return bundle.blobs.get(sha)!;
        },
      };

      // 1. Sync active multi-file bundle with embedded sub-skills & dependencyTargetAgents
      const r1 = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir, teamId: 'team-1' });
      assert.equal(r1.errors.length, 0);
      const skillDir = path.join(primaryDir, 'suite-skill');
      assert.equal(await exists(path.join(skillDir, 'SKILL.md')), true);
      assert.equal(await exists(path.join(skillDir, 'sub', 'lint', 'SKILL.md')), true);
      assert.equal(await exists(path.join(skillDir, 'sub', 'deploy', 'SKILL.md')), true);

      // Persisted dependencyTargetAgents in .tboat-managed.json
      const meta1 = JSON.parse(
        await readFile(path.join(skillDir, TBOAT_MANAGED_METADATA_FILE), 'utf8'),
      ) as TboatManagedSkillMeta;
      assert.deepEqual(meta1.dependencyTargetAgents, ['antigravity']);

      // Add a user-owned unmanaged file inside sub/lint/
      await writeFile(path.join(skillDir, 'sub', 'lint', 'my-notes.md'), 'keep my sub notes\n', 'utf8');

      // 2. Withdraw/revoke skill -> root SKILL.md AND BOTH embedded sub-skills are renamed to SKILL.md.disabled!
      entries = [];
      const r2 = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir, teamId: 'team-1' });
      assert.equal(r2.disabled.length, 1);
      assert.equal(await exists(path.join(skillDir, 'SKILL.md')), false);
      assert.equal(await exists(path.join(skillDir, 'SKILL.md.disabled')), true);
      assert.equal(await exists(path.join(skillDir, 'sub', 'lint', 'SKILL.md')), false);
      assert.equal(await exists(path.join(skillDir, 'sub', 'lint', 'SKILL.md.disabled')), true);
      assert.equal(await exists(path.join(skillDir, 'sub', 'deploy', 'SKILL.md')), false);
      assert.equal(await exists(path.join(skillDir, 'sub', 'deploy', 'SKILL.md.disabled')), true);
      assert.equal(await readFile(path.join(skillDir, 'sub', 'lint', 'my-notes.md'), 'utf8'), 'keep my sub notes\n');

      // Second sync while still withdrawn -> idempotent (disabled.length === 0)
      const r2b = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir, teamId: 'team-1' });
      assert.equal(r2b.disabled.length, 0);

      // 3. Re-enable skill -> cleanly restores active root & sub-skills, removes stale .disabled markers, preserves my-notes.md!
      entries = [bundle.entry];
      const r3 = await syncSkillsFromServer(api, { primarySkillsDir: primaryDir, teamId: 'team-1' });
      assert.equal(r3.errors.length, 0);
      assert.equal(r3.synced.length, 1);
      assert.equal(r3.skippedUnmanaged.length, 0);
      assert.equal(await exists(path.join(skillDir, 'SKILL.md')), true);
      assert.equal(await exists(path.join(skillDir, 'SKILL.md.disabled')), false);
      assert.equal(await exists(path.join(skillDir, 'sub', 'lint', 'SKILL.md')), true);
      assert.equal(await exists(path.join(skillDir, 'sub', 'lint', 'SKILL.md.disabled')), false);
      assert.equal(await exists(path.join(skillDir, 'sub', 'deploy', 'SKILL.md')), true);
      assert.equal(await exists(path.join(skillDir, 'sub', 'deploy', 'SKILL.md.disabled')), false);
      assert.equal(await readFile(path.join(skillDir, 'sub', 'lint', 'my-notes.md'), 'utf8'), 'keep my sub notes\n');

      // 4. Duplicate resolved directory in extraSkillDirs with docsOnly: true monotonically tightens primaryDir!
      const r4 = await syncSkillsFromServer(api, {
        primarySkillsDir: primaryDir,
        extraSkillDirs: [{ label: 'primary-dup', dir: primaryDir, audience: 'personal', docsOnly: true }],
        teamId: 'team-1',
      });
      assert.equal(r4.errors.length, 0);
      assert.equal(await exists(path.join(skillDir, 'scripts', 'run.sh')), false);
      assert.equal(await exists(path.join(skillDir, 'SKILL.md')), true);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports getSkillBundle fallback when manifest omits inline files and exposes bundle metadata in ConnectorDaemon.getSyncedSkillsSummary()', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-bundle-daemon-'));
    const skillsDir = path.join(tmpRoot, 'skills');
    const key1 = generateTestSigningKeyPair();

    const bundle = makeBundleFixture({
      skillId: 'sk-daemon-bundle',
      slug: 'ci-auditor',
      name: 'CI Auditor',
      description: 'Audit CI pipelines with helper scripts',
      enforcementMode: 'mandatory',
      targetAgents: ['codex'],
      dependencyTargetAgents: ['antigravity'],
      requires: [{ slug: 'base-rules', raw: 'base-rules' }],
      files: [
        { path: 'SKILL.md', content: '# CI Auditor\nRun scripts/audit.sh.\n' },
        { path: 'sub/docker/SKILL.md', content: '---\nname: Docker Audit\n---\n# Docker\n' },
        { path: 'scripts/audit.sh', content: '#!/bin/sh\necho audit\n', mode: SKILL_BUNDLE_MODE_EXECUTABLE },
      ],
    });

    // Manifest entry omits `files` (only carries `bundleHash`) -> Connector fetches GET /bundle + POST /blobs/batch
    const manifestEntryWithoutInlineFiles: SkillManifestEntry = {
      ...bundle.entry,
      files: undefined,
    };
    const manifestBase: SkillManifestResponse = {
      teamId: 'team-daemon',
      generatedAt: '2026-12-17T12:00:00.000Z',
      manifestHash: bundle.entry.bundleHash!,
      docsOnly: false,
      skills: [manifestEntryWithoutInlineFiles],
    };
    const signedManifest: SkillManifestResponse = {
      ...manifestBase,
      signature: key1.signPayload(
        buildSkillManifestSigningPayload({
          teamId: manifestBase.teamId,
          manifestHash: manifestBase.manifestHash,
          docsOnly: manifestBase.docsOnly,
          generatedAt: manifestBase.generatedAt,
          skills: manifestBase.skills,
        }),
      ),
    };

    const signedBundlePayload: SkillBundlePayload = {
      ...bundle.bundlePayload,
      signature: key1.signPayload(
        buildSkillBundleSigningPayload({
          teamId: 'team-daemon',
          skillId: bundle.entry.skillId,
          slug: bundle.entry.slug,
          version: bundle.entry.version,
          bundleHash: bundle.entry.bundleHash!,
          effectiveDocsOnly: false,
        }),
      ),
    };

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'GET' && url.pathname === '/api/v1/connector/skills/signing-keys') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ keys: [key1.keyRecord] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/connector/skills/manifest') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(signedManifest));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/connector/skills/sk-daemon-bundle/bundle') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(signedBundlePayload));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/connector/skills/sk-daemon-bundle/blobs/batch') {
        const parsed = JSON.parse(bodyStr) as { hashes: string[] };
        const blobs: Record<string, { sha256: string; size: number; contentBase64: string }> = {};
        for (const h of parsed.hashes) {
          const buf = bundle.blobs.get(h);
          if (buf) blobs[h] = { sha256: h, size: buf.byteLength, contentBase64: buf.toString('base64') };
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ blobs }));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/v1/connector/skills/sk-daemon-bundle/blobs/')) {
        const sha = url.pathname.split('/').pop()!;
        const buf = bundle.blobs.get(sha);
        if (!buf) {
          res.statusCode = 404;
          res.end('{}');
          return;
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(buf);
        return;
      }

      res.statusCode = 404;
      res.end('{}');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const fakeAdapter: AgentAdapter = {
        id: 'codex',
        async detectInstalled() {
          return { kind: 'codex', available: true, version: '1.0.0', binaryPath: '/usr/bin/codex', supportsChat: true };
        },
        async runTurn(): Promise<RunTurnResult> {
          throw new Error('unused');
        },
        async runReadOnlyStructuredPrompt<T>(): Promise<ReadOnlyStructuredPromptResult<T>> {
          throw new Error('unused');
        },
      };
      const registry: AdapterRegistry = {
        codex: fakeAdapter,
        antigravity: { ...fakeAdapter, id: 'antigravity' },
        get: () => fakeAdapter,
        detectAll: async () => [await fakeAdapter.detectInstalled()],
        pickAvailable: async () => fakeAdapter,
      };

      const daemon = new ConnectorDaemon({
        config: {
          serverUrl,
          teamId: 'team-daemon',
          nodeId: 'node-bundle-1',
          nodeToken: 'tok-bundle-test-1234567890',
          nodeName: 'Bundle-Test-Mac',
          skillsDir,
        },
        adapters: registry,
        codexHomeDir: path.join(tmpRoot, 'codex-home'),
        agyGeminiDir: path.join(tmpRoot, 'agy-gemini'),
        sharedCodexHomeDir: path.join(tmpRoot, 'shared-codex'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'shared-agy'),
        blobCacheDir: path.join(tmpRoot, 'blob-cache'),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      const syncSummary = await daemon.syncSkillsNow();
      assert.equal(syncSummary.errors.length, 0);
      assert.equal(syncSummary.signatureVerified, true);
      assert.ok(daemon.getSigningKeys().some((k) => k.keyId === key1.keyRecord.keyId));

      const skillsSummary = await daemon.getSyncedSkillsSummary();
      assert.equal(skillsSummary.activeCount, 1);
      assert.equal(skillsSummary.docsOnly, false);
      const item = skillsSummary.skills[0]!;
      assert.equal(item.slug, 'ci-auditor');
      assert.equal(item.bundleHash, bundle.entry.bundleHash);
      assert.equal(item.fileCount, 3);
      assert.equal(item.containsScripts, true);
      assert.equal(item.scriptCount, 1);
      assert.equal(item.effectiveDocsOnly, false);
      assert.equal(item.subSkills?.length, 1);
      assert.equal(item.subSkills?.[0]?.slug, 'docker');
      assert.equal(item.requires?.length, 1);
      assert.equal(item.managedFiles?.length, 3);
      assert.deepEqual(item.dependencyTargetAgents, ['antigravity']);
      assert.equal(item.skillDir, path.join(path.resolve(skillsDir), 'ci-auditor'));

      // Also verify ConnectorApiClient.getSkillBlob directly over HTTP
      const client = new ConnectorApiClient(serverUrl, 'tok-bundle-test-1234567890');
      const scriptSha = computeSha256Hex('#!/bin/sh\necho audit\n');
      const downloaded = await client.getSkillBlob('sk-daemon-bundle', scriptSha, 1);
      assert.equal(downloaded.toString('utf8'), '#!/bin/sh\necho audit\n');

      // Regression: docsOnlyTargets: ['primary'] MUST only restrict primarySkillsDir, never leak to codex/agy!
      const isolatedPrimaryDir = path.join(tmpRoot, 'primary-only-docs');
      const isolatedCodexHome = path.join(tmpRoot, 'isolated-codex-home');
      const isolatedAgyHome = path.join(tmpRoot, 'isolated-agy-home');
      const daemonPrimaryDocsOnly = new ConnectorDaemon({
        config: {
          serverUrl,
          teamId: 'team-daemon',
          nodeId: 'node-bundle-2',
          nodeToken: 'tok-bundle-test-1234567890',
          nodeName: 'Bundle-Test-Primary-DocsOnly',
          skillsDir: isolatedPrimaryDir,
          docsOnlyTargets: ['primary'],
        },
        adapters: registry,
        codexHomeDir: isolatedCodexHome,
        agyGeminiDir: isolatedAgyHome,
        sharedCodexHomeDir: path.join(tmpRoot, 'isolated-shared-codex'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'isolated-shared-agy'),
        blobCacheDir: path.join(tmpRoot, 'blob-cache'),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });
      const resPrimaryOnly = await daemonPrimaryDocsOnly.syncSkillsNow();
      assert.equal(resPrimaryOnly.errors.length, 0);
      assert.equal(await exists(path.join(isolatedPrimaryDir, 'ci-auditor', 'SKILL.md')), true);
      assert.equal(await exists(path.join(isolatedPrimaryDir, 'ci-auditor', 'scripts', 'audit.sh')), false);
      assert.equal(await exists(path.join(isolatedCodexHome, 'skills', 'ci-auditor', 'scripts', 'audit.sh')), true);
      assert.equal(await exists(path.join(isolatedAgyHome, 'config', 'skills', 'ci-auditor', 'scripts', 'audit.sh')), true);
    } finally {
      server.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
