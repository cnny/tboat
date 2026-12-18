import { and, asc, desc, eq, exists, inArray, sql } from 'drizzle-orm';
import {
  SKILL_BUNDLE_ENTRY_PATH,
  canUserDispatchToNode,
  createLegacySingleFileBundle,
  expandSkillDependencies,
  filterDocsOnlyBundleFiles,
  isScriptBundleFile,
  matchesSkillVersionConstraint,
  type AgentKind,
  type MandatorySkillRef,
  type SkillBundleFile,
  type SkillBundlePayload,
  type SkillContentPayload,
  type SkillManifestEntry,
  type SkillManifestResponse,
  type SkillSyncPolicyMode,
  type TeamSkillSyncMode,
} from '@tboat/protocol';
import type { Database } from '../db/index.js';
import {
  departments,
  nodes,
  requirementStages,
  skillBlobs,
  skills,
  skillVersions,
  teamMembers,
} from '../db/schema.js';
import { getTeamSettings } from '../lib/auth.js';
import { sha256 } from '../lib/crypto.js';
import { computeEffectiveNodeStatus } from '../lib/serializers.js';
import type { ServerConfig } from '../config.js';
import {
  activePublishedSkill,
  currentPublication,
  sharedSkillFilter,
  visibleSkillFilter,
} from './skill-access.js';
import {
  SkillBundleError,
  resolveVersionBundleSnapshot,
} from './skill-bundles.js';
import type { SkillSigningService } from './skill-signing.js';

type SkillNode = Pick<typeof nodes.$inferSelect, 'teamId' | 'ownerUserId' | 'kind'> & {
  skillSyncMode?: SkillSyncPolicyMode | null;
};

/**
 * Evaluates 3-level server-side Docs-Only policy (Team -> Department -> Node).
 * Connector target-level `docsOnly` may further tighten 'full' -> 'docs_only' locally.
 */
export function resolveEffectiveDocsOnly(params: {
  teamSkillSyncMode: TeamSkillSyncMode;
  departmentSkillSyncMode?: SkillSyncPolicyMode | null;
  nodeSkillSyncMode?: SkillSyncPolicyMode | null;
}): boolean {
  const baseSkillMode =
    params.departmentSkillSyncMode && params.departmentSkillSyncMode !== 'inherit'
      ? params.departmentSkillSyncMode
      : params.teamSkillSyncMode;
  const effectiveMode =
    params.nodeSkillSyncMode && params.nodeSkillSyncMode !== 'inherit'
      ? params.nodeSkillSyncMode
      : baseSkillMode;
  return effectiveMode === 'docs_only';
}

// Nodes can outlive team membership. Return an empty manifest on removal so the
// connector can retire its managed copies. Admin rights never expand this list.
function nodeSkillFilter(db: Database, node: SkillNode) {
  const personal = node.kind === 'personal';
  return and(
    exists(
      db
        .select({ id: teamMembers.id })
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.teamId, node.teamId),
            eq(teamMembers.userId, node.ownerUserId),
            eq(teamMembers.status, 'active'),
          ),
        ),
    ),
    visibleSkillFilter({
      teamId: node.teamId,
      userId: node.ownerUserId,
      privateAllowed: personal,
      allowDepartmentSkills: personal,
    }),
    eq(skills.status, 'active'),
  );
}

const manifestFields = {
  skillId: skills.id,
  slug: skills.slug,
  name: skillVersions.name,
  description: skillVersions.description,
  scope: skills.scope,
  departmentId: skills.departmentId,
  enforcementMode: skills.enforcementMode,
  targetAgents: skills.targetAgents,
  status: skills.status,
  version: skillVersions.version,
  content: skillVersions.content,
  contentHash: skillVersions.contentHash,
  bundleHash: skillVersions.bundleHash,
  bundleFiles: skillVersions.bundleFiles,
  fileCount: skillVersions.fileCount,
  totalSizeBytes: skillVersions.totalSizeBytes,
  containsScripts: skillVersions.containsScripts,
  scriptCount: skillVersions.scriptCount,
  subSkills: skillVersions.subSkills,
  requires: skillVersions.requires,
  updatedAt: skills.updatedAt,
};

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function getNodeSkillManifest(
  db: Database,
  node: SkillNode,
  signing?: SkillSigningService | null,
): Promise<SkillManifestResponse> {
  const [teamSettings, deptRows, rows] = await Promise.all([
    getTeamSettings(db, node.teamId),
    db
      .select({
        id: departments.id,
        skillSyncMode: departments.skillSyncMode,
      })
      .from(departments)
      .where(eq(departments.teamId, node.teamId)),
    // Only publish discovery labels. Evidence and feedback stay on the server.
    db
      .select({
        ...manifestFields,
        urgentSyncAt: skills.urgentSyncAt,
        domains: sql<string[]>`coalesce(${skillVersions.learning}->'domains', '[]'::jsonb)`,
        tags: sql<string[]>`coalesce(${skillVersions.learning}->'tags', '[]'::jsonb)`,
        actions: sql<string[]>`coalesce(${skillVersions.learning}->'actions', '[]'::jsonb)`,
      })
      .from(skills)
      .innerJoin(skillVersions, currentPublication)
      .where(nodeSkillFilter(db, node))
      .orderBy(asc(skills.slug)),
  ]);

  const deptModeById = new Map<string, SkillSyncPolicyMode>();
  for (const d of deptRows) {
    deptModeById.set(d.id, d.skillSyncMode ?? 'inherit');
  }

  // Build visible dependency graph & propagate targetAgents + identify missingDependencies
  const visibleBySlug = new Map<string, (typeof rows)[number]>();
  const graph = new Map<string, string[]>();
  for (const r of rows) {
    visibleBySlug.set(r.slug, r);
    graph.set(
      r.slug,
      (r.requires ?? []).map((dep) => dep.slug),
    );
  }

  const propagatedAgentsBySlug = new Map<string, Set<AgentKind>>();
  const missingDepsBySlug = new Map<string, string[]>();

  for (const r of rows) {
    const reqs = r.requires ?? [];
    if (reqs.length === 0) continue;

    const missingSet = new Set<string>();
    for (const dep of reqs) {
      const target = visibleBySlug.get(dep.slug);
      if (!target || !matchesSkillVersionConstraint(target.version, dep.constraint)) {
        missingSet.add(dep.slug);
      }
    }

    const expanded = expandSkillDependencies([r.slug], graph);
    for (const missingSlug of expanded.missing) {
      missingSet.add(missingSlug);
    }

    const parentAgents = r.targetAgents ?? ['codex', 'antigravity'];
    for (const depSlug of expanded.ordered) {
      if (depSlug === r.slug) continue;
      let agentSet = propagatedAgentsBySlug.get(depSlug);
      if (!agentSet) {
        agentSet = new Set<AgentKind>();
        propagatedAgentsBySlug.set(depSlug, agentSet);
      }
      for (const ag of parentAgents) {
        agentSet.add(ag);
      }
    }

    if (missingSet.size > 0) {
      missingDepsBySlug.set(r.slug, Array.from(missingSet).sort(compareCodePoint));
    }
  }

  const mapped: SkillManifestEntry[] = rows.map((row) => {
    const snapshot = resolveVersionBundleSnapshot(row);
    const effectiveDocsOnly = resolveEffectiveDocsOnly({
      teamSkillSyncMode: teamSettings.skillSyncMode,
      departmentSkillSyncMode: row.departmentId
        ? deptModeById.get(row.departmentId) ?? 'inherit'
        : null,
      nodeSkillSyncMode: node.skillSyncMode ?? 'inherit',
    });

    let effectiveFiles: SkillBundleFile[] = snapshot.files;
    let effectiveBundleHash = snapshot.bundleHash;
    let effectiveTotalSize = snapshot.totalSize;
    let effectiveContainsScripts = snapshot.containsScripts;
    let effectiveScriptCount = snapshot.scriptCount;
    let effectiveSubSkills = snapshot.subSkills;

    if (effectiveDocsOnly) {
      const filtered = filterDocsOnlyBundleFiles(snapshot.files);
      effectiveFiles = filtered.files;
      effectiveBundleHash = filtered.bundleHash;
      effectiveTotalSize = filtered.totalSize;
      effectiveContainsScripts = false;
      effectiveScriptCount = 0;
      const effectivePathSet = new Set(effectiveFiles.map((f) => f.path));
      effectiveSubSkills = snapshot.subSkills.filter((sub) => effectivePathSet.has(sub.path));
    }

    const ownAgents = row.targetAgents ?? ['codex', 'antigravity'];
    const propagated = propagatedAgentsBySlug.get(row.slug);
    const dependencyTargetAgents = propagated
      ? Array.from(propagated)
          .filter((ag) => !ownAgents.includes(ag))
          .sort(compareCodePoint)
      : [];
    const missingDependencies = missingDepsBySlug.get(row.slug) ?? [];
    const urgentSyncAt = row.urgentSyncAt ? row.urgentSyncAt.toISOString() : null;

    const entry: SkillManifestEntry = {
      skillId: row.skillId,
      slug: row.slug,
      name: row.name,
      description: row.description,
      scope: row.scope,
      departmentId: row.departmentId,
      domains: row.domains ?? [],
      tags: row.tags ?? [],
      actions: row.actions ?? [],
      enforcementMode: row.enforcementMode,
      targetAgents: ownAgents,
      status: row.status,
      version: row.version,
      contentHash: row.contentHash,
      entry: SKILL_BUNDLE_ENTRY_PATH,
      bundleHash: effectiveBundleHash,
      files: effectiveFiles,
      fileCount: effectiveFiles.length,
      totalSize: effectiveTotalSize,
      containsScripts: effectiveContainsScripts,
      scriptCount: effectiveScriptCount,
      subSkills: effectiveSubSkills,
      requires: snapshot.requires,
      effectiveDocsOnly,
      ...(dependencyTargetAgents.length > 0 ? { dependencyTargetAgents } : {}),
      ...(missingDependencies.length > 0 ? { missingDependencies } : {}),
      urgent: Boolean(urgentSyncAt),
      urgentSyncAt,
      updatedAt: row.updatedAt.toISOString(),
    };

    return entry;
  });

  const manifestDocsOnly =
    node.skillSyncMode === 'docs_only' ||
    (node.skillSyncMode !== 'full' &&
      teamSettings.skillSyncMode === 'docs_only' &&
      mapped.every((entry) => entry.effectiveDocsOnly));

  // HARD CONSTRAINT (§6.2 #4): manifestHash MUST exclude volatile fields
  // (updatedAt, bundleSignature/signedAt, generatedAt, signature) so heartbeat polling stays stable!
  const stableHashInput = {
    docsOnly: manifestDocsOnly,
    skills: mapped.map((entry) => ({
      skillId: entry.skillId,
      slug: entry.slug,
      name: entry.name,
      description: entry.description,
      scope: entry.scope,
      departmentId: entry.departmentId ?? null,
      enforcementMode: entry.enforcementMode,
      targetAgents: entry.targetAgents,
      dependencyTargetAgents: entry.dependencyTargetAgents ?? [],
      status: entry.status,
      version: entry.version,
      contentHash: entry.contentHash,
      bundleHash: entry.bundleHash ?? null,
      files: entry.files ?? [],
      effectiveDocsOnly: Boolean(entry.effectiveDocsOnly),
      requires: entry.requires ?? [],
      subSkills: entry.subSkills ?? [],
      missingDependencies: entry.missingDependencies ?? [],
      urgent: Boolean(entry.urgent),
      urgentSyncAt: entry.urgentSyncAt ?? null,
      domains: entry.domains ?? [],
      tags: entry.tags ?? [],
      actions: entry.actions ?? [],
    })),
  };

  const manifestHash = sha256(JSON.stringify(stableHashInput));
  const generatedAt = new Date().toISOString();

  // Sign per-entry bundles and top-level manifest AFTER computing stable manifestHash
  if (signing) {
    for (const entry of mapped) {
      entry.bundleSignature = signing.signBundle({
        teamId: node.teamId,
        skillId: entry.skillId,
        slug: entry.slug,
        version: entry.version,
        bundleHash: entry.bundleHash ?? entry.contentHash,
        effectiveDocsOnly: Boolean(entry.effectiveDocsOnly),
      });
    }
  }

  const signature = signing
    ? signing.signManifest({
        teamId: node.teamId,
        manifestHash,
        docsOnly: manifestDocsOnly,
        generatedAt,
        skills: mapped,
      })
    : null;

  return {
    teamId: node.teamId,
    generatedAt,
    manifestHash,
    docsOnly: manifestDocsOnly,
    ...(signature ? { signature } : {}),
    skills: mapped,
  };
}

export interface NodeEffectiveSkillBundle {
  payload: SkillBundlePayload;
  rawFiles: SkillBundleFile[];
  effectiveFiles: SkillBundleFile[];
  effectiveFileHashes: Set<string>;
  strippedScriptHashes: Set<string>;
  effectiveDocsOnly: boolean;
  rootContent: string;
  rootContentHash: string;
}

export async function getNodeSkillEffectiveBundle(
  db: Database,
  node: SkillNode,
  skillId: string,
  options?: {
    version?: number;
    signing?: SkillSigningService | null;
  },
): Promise<NodeEffectiveSkillBundle | null> {
  const [row] = await db
    .select(manifestFields)
    .from(skills)
    .innerJoin(skillVersions, currentPublication)
    .where(and(nodeSkillFilter(db, node), eq(skills.id, skillId)))
    .limit(1);

  if (!row) {
    return null;
  }
  if (options?.version !== undefined && options.version !== row.version) {
    throw new SkillBundleError(
      404,
      'skill_version_not_found',
      `Requested skill version v${options.version} is not the active published version`,
    );
  }

  const [teamSettings, deptRow] = await Promise.all([
    getTeamSettings(db, node.teamId),
    row.departmentId
      ? db
          .select({ skillSyncMode: departments.skillSyncMode })
          .from(departments)
          .where(
            and(
              eq(departments.teamId, node.teamId),
              eq(departments.id, row.departmentId),
            ),
          )
          .limit(1)
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
  ]);

  const effectiveDocsOnly = resolveEffectiveDocsOnly({
    teamSkillSyncMode: teamSettings.skillSyncMode,
    departmentSkillSyncMode: deptRow?.skillSyncMode ?? null,
    nodeSkillSyncMode: node.skillSyncMode ?? 'inherit',
  });

  const snapshot = resolveVersionBundleSnapshot(row);
  const rawFiles = snapshot.files;

  let effectiveFiles = rawFiles;
  let effectiveBundleHash = snapshot.bundleHash;
  let effectiveTotalSize = snapshot.totalSize;
  let effectiveContainsScripts = snapshot.containsScripts;
  let effectiveScriptCount = snapshot.scriptCount;
  let effectiveSubSkills = snapshot.subSkills;

  if (effectiveDocsOnly) {
    const filtered = filterDocsOnlyBundleFiles(rawFiles);
    effectiveFiles = filtered.files;
    effectiveBundleHash = filtered.bundleHash;
    effectiveTotalSize = filtered.totalSize;
    effectiveContainsScripts = false;
    effectiveScriptCount = 0;
    const effectivePathSet = new Set(effectiveFiles.map((f) => f.path));
    effectiveSubSkills = snapshot.subSkills.filter((sub) => effectivePathSet.has(sub.path));
  }

  const effectiveFileHashes = new Set(
    effectiveFiles.map((f) => f.sha256.toLowerCase()),
  );
  const strippedScriptHashes = new Set<string>();
  if (effectiveDocsOnly) {
    for (const f of rawFiles) {
      if (isScriptBundleFile(f) && !effectiveFileHashes.has(f.sha256.toLowerCase())) {
        strippedScriptHashes.add(f.sha256.toLowerCase());
      }
    }
  }

  const signature = options?.signing
    ? options.signing.signBundle({
        teamId: node.teamId,
        skillId: row.skillId,
        slug: row.slug,
        version: row.version,
        bundleHash: effectiveBundleHash,
        effectiveDocsOnly,
      })
    : null;

  const payload: SkillBundlePayload = {
    skillId: row.skillId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    scope: row.scope,
    departmentId: row.departmentId,
    version: row.version,
    entry: SKILL_BUNDLE_ENTRY_PATH,
    content: row.content,
    contentHash: row.contentHash,
    bundleHash: effectiveBundleHash,
    files: effectiveFiles,
    fileCount: effectiveFiles.length,
    totalSize: effectiveTotalSize,
    containsScripts: effectiveContainsScripts,
    scriptCount: effectiveScriptCount,
    subSkills: effectiveSubSkills,
    requires: snapshot.requires,
    effectiveDocsOnly,
    enforcementMode: row.enforcementMode,
    targetAgents: row.targetAgents ?? ['codex', 'antigravity'],
    status: row.status,
    ...(signature ? { signature } : {}),
    updatedAt: row.updatedAt.toISOString(),
  };

  return {
    payload,
    rawFiles,
    effectiveFiles,
    effectiveFileHashes,
    strippedScriptHashes,
    effectiveDocsOnly,
    rootContent: row.content,
    rootContentHash: row.contentHash,
  };
}

export async function getNodeSkillContent(
  db: Database,
  node: SkillNode,
  skillId: string,
  signing?: SkillSigningService | null,
): Promise<SkillContentPayload | null> {
  const effective = await getNodeSkillEffectiveBundle(db, node, skillId, { signing });
  if (!effective) return null;
  const p = effective.payload;
  return {
    skillId: p.skillId,
    slug: p.slug,
    name: p.name,
    description: p.description,
    scope: p.scope,
    departmentId: p.departmentId,
    version: p.version,
    content: p.content,
    contentHash: p.contentHash,
    entry: p.entry,
    bundleHash: p.bundleHash,
    files: p.files,
    fileCount: p.fileCount,
    totalSize: p.totalSize,
    containsScripts: p.containsScripts,
    scriptCount: p.scriptCount,
    subSkills: p.subSkills,
    requires: p.requires,
    effectiveDocsOnly: p.effectiveDocsOnly,
    ...(p.signature ? { signature: p.signature } : {}),
    enforcementMode: p.enforcementMode,
    targetAgents: p.targetAgents,
    status: p.status,
    updatedAt: p.updatedAt,
  };
}

export async function readNodeSkillBlob(
  db: Database,
  node: SkillNode,
  skillId: string,
  requestedSha256: string,
  options?: { version?: number },
): Promise<{ sha256: string; content: Buffer; mimeType: string | null } | null> {
  const normalizedHash = requestedSha256.trim().toLowerCase();
  const effective = await getNodeSkillEffectiveBundle(db, node, skillId, {
    version: options?.version,
  });
  if (!effective) {
    return null;
  }

  if (effective.strippedScriptHashes.has(normalizedHash)) {
    throw new SkillBundleError(
      403,
      'script_blob_blocked_by_policy',
      'Script blob download is blocked by the active docs-only sync policy',
      { sha256: normalizedHash },
    );
  }

  if (!effective.effectiveFileHashes.has(normalizedHash)) {
    throw new SkillBundleError(
      404,
      'blob_not_found',
      'Requested blob is not part of this skill bundle version',
      { sha256: normalizedHash },
    );
  }

  const [blob] = await db
    .select({ content: skillBlobs.content, mimeType: skillBlobs.mimeType })
    .from(skillBlobs)
    .where(
      and(
        eq(skillBlobs.teamId, node.teamId),
        eq(skillBlobs.sha256, normalizedHash),
      ),
    )
    .limit(1);

  if (blob) {
    return {
      sha256: normalizedHash,
      content: blob.content,
      mimeType: blob.mimeType,
    };
  }

  // Backward compatibility: legacy single-file skill with no skill_blobs row
  const rootBuf = Buffer.from(effective.rootContent, 'utf8');
  const actualRootSha = sha256(rootBuf);
  const normalizedRootHash = effective.rootContentHash
    .trim()
    .replace(/^sha256:/i, '')
    .toLowerCase();
  if (normalizedHash === actualRootSha || normalizedHash === normalizedRootHash) {
    return {
      sha256: normalizedHash,
      content: rootBuf,
      mimeType: 'text/markdown',
    };
  }

  return null;
}

const MAX_BATCH_BLOB_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB per §7.2B

export async function readNodeSkillBlobsBatch(
  db: Database,
  node: SkillNode,
  skillId: string,
  hashes: ReadonlyArray<string>,
  options?: { version?: number },
): Promise<Record<string, { sha256: string; size: number; contentBase64: string }> | null> {
  const effective = await getNodeSkillEffectiveBundle(db, node, skillId, {
    version: options?.version,
  });
  if (!effective) {
    return null;
  }

  const uniqueHashes = Array.from(new Set(hashes.map((h) => h.trim().toLowerCase())));
  for (const h of uniqueHashes) {
    if (effective.strippedScriptHashes.has(h)) {
      throw new SkillBundleError(
        403,
        'script_blob_blocked_by_policy',
        'Script blob download is blocked by the active docs-only sync policy',
        { sha256: h },
      );
    }
    if (!effective.effectiveFileHashes.has(h)) {
      throw new SkillBundleError(
        404,
        'blob_not_found',
        `Requested blob "${h}" is not part of this skill bundle version`,
        { sha256: h },
      );
    }
  }

  const rows =
    uniqueHashes.length > 0
      ? await db
          .select({ sha256: skillBlobs.sha256, content: skillBlobs.content })
          .from(skillBlobs)
          .where(
            and(
              eq(skillBlobs.teamId, node.teamId),
              inArray(skillBlobs.sha256, uniqueHashes),
            ),
          )
      : [];

  const contentByHash = new Map<string, Buffer>();
  for (const r of rows) {
    contentByHash.set(r.sha256.toLowerCase(), r.content);
  }

  const rootBuf = Buffer.from(effective.rootContent, 'utf8');
  const actualRootSha = sha256(rootBuf);
  const normalizedRootHash = effective.rootContentHash
    .trim()
    .replace(/^sha256:/i, '')
    .toLowerCase();
  const blobs: Record<string, { sha256: string; size: number; contentBase64: string }> = {};
  let totalBytes = 0;
  for (const h of uniqueHashes) {
    let buf = contentByHash.get(h);
    if (!buf && (h === actualRootSha || h === normalizedRootHash)) {
      buf = rootBuf;
    }
    if (!buf) {
      throw new SkillBundleError(
        404,
        'blob_not_found',
        `Blob "${h}" is missing from team storage`,
        { sha256: h },
      );
    }
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_BATCH_BLOB_RESPONSE_BYTES) {
      throw new SkillBundleError(
        413,
        'batch_payload_too_large',
        `Batch blob download exceeded maximum payload limit of ${MAX_BATCH_BLOB_RESPONSE_BYTES} bytes; fetch large blobs individually`,
      );
    }
    blobs[h] = {
      sha256: h,
      size: buf.byteLength,
      contentBase64: buf.toString('base64'),
    };
  }

  return blobs;
}

export async function getMandatorySkillsForSession(
  db: Database,
  teamId: string,
  agentKind: AgentKind,
  requirementStageId?: string | null,
): Promise<{ mandatorySkills: MandatorySkillRef[]; stageName: string | null }> {
  const allSharedPublished = await db
    .select()
    .from(skills)
    .where(and(sharedSkillFilter(teamId), activePublishedSkill(db)));

  const byId = new Map<string, MandatorySkillRef>();
  const sharedBySlug = new Map<string, (typeof allSharedPublished)[number]>();
  const sharedById = new Map<string, (typeof allSharedPublished)[number]>();
  const graph = new Map<string, string[]>();

  const toMandatoryRef = (
    s: (typeof allSharedPublished)[number],
  ): MandatorySkillRef => ({
    id: s.id,
    slug: s.slug,
    name: s.name,
    version: s.publishedVersion!,
    contentHash: s.contentHash!,
    bundleHash:
      s.bundleHash ??
      (s.content
        ? createLegacySingleFileBundle(s.content, s.contentHash ?? undefined).bundleHash
        : null),
  });

  for (const s of allSharedPublished) {
    sharedBySlug.set(s.slug, s);
    sharedById.set(s.id, s);
    graph.set(
      s.slug,
      (s.requires ?? []).map((dep) => dep.slug),
    );
    if (
      s.enforcementMode === 'mandatory' &&
      s.publishedVersion &&
      s.contentHash &&
      (s.targetAgents ?? ['codex', 'antigravity']).includes(agentKind)
    ) {
      byId.set(s.id, toMandatoryRef(s));
    }
  }

  let stageName: string | null = null;
  if (requirementStageId) {
    const stageRows = await db
      .select({
        stageName: requirementStages.name,
        mandatorySkillIds: requirementStages.mandatorySkillIds,
      })
      .from(requirementStages)
      .where(
        and(
          eq(requirementStages.id, requirementStageId),
          eq(requirementStages.teamId, teamId),
        ),
      )
      .limit(1);

    if (stageRows.length > 0) {
      stageName = stageRows[0].stageName;
      const stageSkillIds = stageRows[0].mandatorySkillIds ?? [];
      for (const sid of stageSkillIds) {
        const s = sharedById.get(sid);
        if (s && s.publishedVersion && s.contentHash) {
          byId.set(s.id, toMandatoryRef(s));
        }
      }
    }
  }

  // Expand transitive `requires` dependencies so mandatory skills always have complete context (§3.2.3)
  if (byId.size > 0) {
    const seedSlugs = Array.from(byId.values()).map((s) => s.slug);
    const expanded = expandSkillDependencies(seedSlugs, graph);
    for (const depSlug of expanded.ordered) {
      const dep = sharedBySlug.get(depSlug);
      if (dep && dep.publishedVersion && dep.contentHash && !byId.has(dep.id)) {
        byId.set(dep.id, toMandatoryRef(dep));
      }
    }
  }

  return {
    mandatorySkills: Array.from(byId.values()),
    stageName,
  };
}

export async function pickOnlineNodeForTeam(
  db: Database,
  config: ServerConfig,
  teamId: string,
  options?: {
    actorUserId?: string | null;
    allowPersonalNodes?: boolean;
    preferredNodeId?: string | null;
    preferredOwnerUserId?: string | null;
  },
): Promise<typeof nodes.$inferSelect | null> {
  const allNodes = await db
    .select()
    .from(nodes)
    .where(eq(nodes.teamId, teamId))
    .orderBy(desc(nodes.lastHeartbeatAt));

  const onlineNodes = allNodes.filter((n) => {
    if (
      computeEffectiveNodeStatus(n, config.nodeOfflineThresholdMs) !== 'online'
    ) {
      return false;
    }
    if (options?.actorUserId && !canUserDispatchToNode(n, options.actorUserId)) {
      return false;
    }
    if (options?.allowPersonalNodes === false && n.kind !== 'team_headless') {
      return false;
    }
    return true;
  });

  if (onlineNodes.length === 0) {
    return null;
  }

  if (options?.preferredNodeId) {
    const preferred = onlineNodes.find((n) => n.id === options.preferredNodeId);
    if (preferred) return preferred;
  }

  if (options?.preferredOwnerUserId) {
    const ownerPersonal = onlineNodes.find(
      (n) =>
        n.kind === 'personal' && n.ownerUserId === options.preferredOwnerUserId,
    );
    if (ownerPersonal) return ownerPersonal;
  }

  const headless = onlineNodes.find((n) => n.kind === 'team_headless');
  if (headless) return headless;

  return onlineNodes[0] ?? null;
}
