import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, desc, eq, getTableColumns, inArray, isNotNull, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AgentKindSchema,
  CreateSkillRequestSchema,
  RejectSkillVersionRequestSchema,
  RollbackSkillRequestSchema,
  SKILL_BUNDLE_ENTRY_PATH,
  SkillBlobBatchRequestSchema,
  SkillBlobCheckRequestSchema,
  SkillDraftSubmitPayloadSchema,
  SkillEnforcementModeSchema,
  UpdateSkillSettingsRequestSchema,
  hasMinimumRole,
  sanitizeKnowledgeText,
  type AgentKind,
  type SecretFinding,
  type SkillBundleFileInput,
  type SkillEnforcementMode,
  type TeamWithRole,
} from '@tboat/protocol';
import { skillVersions, skills, teamMembers } from '../db/schema.js';
import {
  AppError,
  assertTeamRole,
  getTeamSettings,
  requireNodeAuth,
  resolveUserOrNodeTeamAuth,
  requireUserAuth,
  resolveTeamContext,
  writeAuditLog,
} from '../lib/auth.js';
import { newId, slugify } from '../lib/crypto.js';
import { getRequestLocale, tServer } from '../lib/i18n.js';
import { serializeSkill, serializeSkillVersion } from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';
import {
  checkMergeSources,
  computeSkillReviewReasons,
  lockSkillCatalog,
  relinkMandatorySkills,
  skillVersionConflict,
  submitSkillDraft,
} from '../services/skill-drafts.js';
import { attachSkillInsights, attachVersionInsights } from '../services/skill-learning.js';
import { activePublishedSkill, checkSkillDependencies, visibleSkillFilter } from '../services/skill-access.js';
import {
  getNodeSkillContent,
  getNodeSkillEffectiveBundle,
  getNodeSkillManifest,
  readNodeSkillBlob,
  readNodeSkillBlobsBatch,
} from '../services/node-skills.js';
import {
  SkillBundleError,
  buildSkillBundleDiffResponse,
  checkTeamBlobs,
  copySkillVersionFilesForRollback,
  extractSkillBundleZip,
  inspectSkillBundleZip,
  putTeamBlob,
  readVersionFileBytes,
  resolveVersionBundleSnapshot,
  validateSkillRequires,
} from '../services/skill-bundles.js';
import { getUserDepartmentIds } from '../services/memory-governance.js';
import { computeSkillEmbedding } from '../services/team-skill-service.js';

const JsonBlobUploadSchema = z.object({
  contentBase64: z.string(),
  mimeType: z.string().max(120).optional(),
  teamId: z.string().min(1).optional(),
});

const JsonInspectZipSchema = z.object({
  zipBase64: z.string().min(1),
  teamId: z.string().min(1).optional(),
});

const JsonUploadZipSchema = z.object({
  zipBase64: z.string().min(1),
  teamId: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().min(1).max(600).optional(),
  departmentId: z.string().min(1).nullable().optional(),
  enforcementMode: SkillEnforcementModeSchema.optional(),
  targetAgents: z.array(AgentKindSchema).min(1).optional(),
  publishImmediately: z.boolean().optional(),
  changeSummary: z.string().max(1000).nullable().optional(),
});

function extractSkillMdDefaults(markdown: string): {
  name?: string;
  description?: string;
} {
  const cleaned = markdown.replace(/^\uFEFF/, '');
  const fmMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(cleaned);
  let name: string | undefined;
  let description: string | undefined;
  const unquote = (raw: string) => {
    const trimmed = raw.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
    ) {
      return trimmed.slice(1, -1).trim();
    }
    return trimmed;
  };
  if (fmMatch) {
    for (const line of fmMatch[1]!.split(/\r?\n/)) {
      const n = /^["']?name["']?[ \t]*:[ \t]*(.+)$/.exec(line);
      if (n && !name) name = unquote(n[1]!).slice(0, 200);
      const d = /^["']?description["']?[ \t]*:[ \t]*(.+)$/.exec(line);
      if (d && !description) description = unquote(d[1]!).slice(0, 600);
    }
  }
  if (!name) {
    const heading = /^#[ \t]+(.+)$/m.exec(cleaned);
    if (heading) name = heading[1]!.trim().slice(0, 200);
  }
  return { name, description };
}

const ACTIVE_WEB_MIME_TYPES = new Set([
  'text/html',
  'image/svg+xml',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'text/javascript',
  'application/javascript',
]);

function safeRawContentType(mimeType: string | null | undefined): string {
  if (!mimeType) return 'application/octet-stream';
  const base = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  if (!base || ACTIVE_WEB_MIME_TYPES.has(base)) {
    return 'application/octet-stream';
  }
  return base;
}

function sanitizeDownloadFilename(filePath: string): string {
  const slashIdx = filePath.lastIndexOf('/');
  const base = slashIdx === -1 ? filePath : filePath.slice(slashIdx + 1);
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned || 'download';
}

function parseBoolParam(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return false;
  const lower = value.trim().toLowerCase();
  return lower === 'true' || lower === '1' || lower === 'yes';
}

function parseAgentsParam(value: unknown): AgentKind[] | undefined {
  if (Array.isArray(value)) {
    const parsed = z.array(AgentKindSchema).safeParse(value);
    return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parts = value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const parsed = z.array(AgentKindSchema).safeParse(parts);
    return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
  }
  return undefined;
}

function catalogFilter(team: TeamWithRole, userId: string, manage?: string) {
  const reviewer = hasMinimumRole(team.role, 'admin');
  return and(
    visibleSkillFilter({
      teamId: team.id, userId, privateAllowed: true, allowDepartmentSkills: true,
      manageDepartments: manage === '1' && reviewer,
    }),
    // Before first publication even the catalog name and description are draft data.
    reviewer ? undefined : or(isNotNull(skills.publishedVersion), eq(skills.ownerUserId, userId)),
  );
}

// A revision may be proposed by someone other than the original Skill owner.
function versionFilter(team: TeamWithRole, userId: string) {
  return hasMinimumRole(team.role, 'admin') ? undefined
    : or(isNotNull(skillVersions.publishedAt), eq(skillVersions.createdByUserId, userId));
}

export async function registerSkillRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  const catalogColumns = {
    ...getTableColumns(skills),
    available: sql<boolean>`${activePublishedSkill(ctx.db)}`,
  };

  // ============================================================
  // Web Governance Endpoints (User-authenticated)
  // ============================================================

  app.get<{
    Querystring: {
      teamId?: string;
      manage?: string;
      scope?: string;
      status?: string;
      enforcementMode?: string;
    };
  }>('/api/v1/skills', async (req, reply) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, req.query.teamId ?? null, req);

    const rows = await ctx.db
      .select(catalogColumns)
      .from(skills)
      .where(catalogFilter(team, auth.user.id, req.query.manage))
      .orderBy(desc(skills.updatedAt));

    const skillIds = rows.map((r) => r.id);
    const latestVersionStatusBySkill = new Map<
      string,
      typeof skillVersions.$inferSelect.status
    >();

    let pendingDraftCount = 0;
    if (skillIds.length > 0) {
      const vers = await ctx.db
        .select({
          skillId: skillVersions.skillId,
          version: skillVersions.version,
          status: skillVersions.status,
        })
        .from(skillVersions)
        .where(and(inArray(skillVersions.skillId, skillIds), versionFilter(team, auth.user.id)))
        .orderBy(desc(skillVersions.version));

      for (const v of vers) {
        if (v.status === 'draft') pendingDraftCount++;
        if (!latestVersionStatusBySkill.has(v.skillId)) {
          latestVersionStatusBySkill.set(v.skillId, v.status);
        }
      }
    }

    const filtered = rows.filter((r) => {
      if (req.query.scope && r.scope !== req.query.scope) return false;
      if (req.query.status && r.status !== req.query.status) return false;
      if (
        req.query.enforcementMode &&
        r.enforcementMode !== req.query.enforcementMode
      ) {
        return false;
      }
      return true;
    });

    const publishedSkills = rows.filter(
      (r) => r.publishedVersion !== null && r.status === 'active',
    );
    const stats = {
      publishedCount: publishedSkills.length,
      mandatoryCount: publishedSkills.filter(
        (r) => r.enforcementMode === 'mandatory',
      ).length,
      pendingDraftCount,
      totalUseCount: rows.reduce((sum, r) => sum + r.useCount, 0),
    };

    return reply.send({
      skills: await attachSkillInsights(ctx, filtered.map(r => ({
        ...serializeSkill(r, latestVersionStatusBySkill.get(r.id) ?? null), available: r.available,
      }))),
      stats,
    });
  });

  app.get<{ Querystring: { teamId?: string; manage?: string } }>(
    '/api/v1/skills/drafts',
    async (req, reply) => {
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.query.teamId ?? null, req);

      const rows = await ctx.db
        .select({
          version: skillVersions,
          skill: skills,
        })
        .from(skillVersions)
        .innerJoin(skills, eq(skillVersions.skillId, skills.id))
        .where(
          and(
            catalogFilter(team, auth.user.id, req.query.manage),
            eq(skills.status, 'active'),
            eq(skillVersions.status, 'draft'),
            versionFilter(team, auth.user.id),
          ),
        )
        .orderBy(desc(skillVersions.createdAt));

      const drafts = await attachVersionInsights(ctx, rows.map(r => serializeSkillVersion(r.version)));
      return reply.send({
        drafts: rows.map((r, index) => ({
          ...drafts[index],
          skillSlug: r.skill.slug,
          skillScope: r.skill.scope,
          departmentId: r.skill.departmentId,
          skillStatus: r.skill.status,
          currentPublishedVersion: r.skill.publishedVersion,
          currentPublishedContent: r.skill.content,
        })),
      });
    },
  );

  // ============================================================
  // Content-Addressed Blobs & Zip Upload / Inspect (User-authenticated)
  // ============================================================

  app.post<{ Querystring: { teamId?: string } }>(
    '/api/v1/skills/blobs/check',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = SkillBlobCheckRequestSchema.parse(req.body ?? {});
      const team = resolveTeamContext(
        auth,
        body.teamId ?? req.query.teamId ?? null,
        req,
      );
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'skills.viewer_cannot_create'),
      );
      return reply.send(await checkTeamBlobs(ctx.db, team.id, body.hashes));
    },
  );

  app.put<{
    Params: { sha256: string };
    Querystring: { teamId?: string; mimeType?: string };
  }>(
    '/api/v1/skills/blobs/:sha256',
    { bodyLimit: 4 * 1024 * 1024 },
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);

      let content: Buffer;
      const headerMime =
        typeof req.headers['x-original-content-type'] === 'string'
          ? req.headers['x-original-content-type'].trim() || undefined
          : undefined;
      let mimeType: string | undefined = req.query.mimeType?.trim() || headerMime;
      let requestedTeamId: string | undefined = req.query.teamId;

      if (Buffer.isBuffer(req.body)) {
        content = req.body;
      } else {
        const parsed = JsonBlobUploadSchema.parse(req.body ?? {});
        content = Buffer.from(parsed.contentBase64, 'base64');
        mimeType = parsed.mimeType ?? mimeType;
        requestedTeamId = parsed.teamId ?? requestedTeamId;
      }

      const team = resolveTeamContext(auth, requestedTeamId ?? null, req);
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'skills.viewer_cannot_create'),
      );

      const res = await putTeamBlob(ctx.db, {
        teamId: team.id,
        expectedSha256: req.params.sha256,
        content,
        mimeType,
        createdByUserId: auth.user.id,
      });
      return reply.code(res.created ? 201 : 200).send(res);
    },
  );

  app.post<{ Querystring: { teamId?: string } }>(
    '/api/v1/skills/bundles/inspect-zip',
    { bodyLimit: 16 * 1024 * 1024 },
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);

      let zipBuffer: Buffer;
      let requestedTeamId: string | undefined = req.query.teamId;

      if (Buffer.isBuffer(req.body)) {
        zipBuffer = req.body;
      } else {
        const parsed = JsonInspectZipSchema.parse(req.body ?? {});
        zipBuffer = Buffer.from(parsed.zipBase64, 'base64');
        requestedTeamId = parsed.teamId ?? requestedTeamId;
      }

      const team = resolveTeamContext(auth, requestedTeamId ?? null, req);
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'skills.viewer_cannot_create'),
      );
      const teamSettings = await getTeamSettings(ctx.db, team.id);

      const inspected = await inspectSkillBundleZip(ctx.db, {
        teamId: team.id,
        zipBuffer,
        allowedEmailDomains: teamSettings.allowedEmailDomains,
      });
      return reply.send(inspected);
    },
  );

  app.post<{
    Querystring: {
      teamId?: string;
      slug?: string;
      name?: string;
      description?: string;
      departmentId?: string;
      enforcementMode?: string;
      targetAgents?: string;
      publishImmediately?: string;
      changeSummary?: string;
    };
  }>(
    '/api/v1/skills/bundles/upload-zip',
    { bodyLimit: 16 * 1024 * 1024 },
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);

      let zipBuffer: Buffer;
      let meta: {
        teamId?: string;
        slug?: string;
        name?: string;
        description?: string;
        departmentId?: string | null;
        enforcementMode?: SkillEnforcementMode;
        targetAgents?: AgentKind[];
        publishImmediately?: boolean;
        changeSummary?: string | null;
      };

      if (Buffer.isBuffer(req.body)) {
        zipBuffer = req.body;
        meta = {
          teamId: req.query.teamId,
          slug: req.query.slug,
          name: req.query.name,
          description: req.query.description,
          departmentId: req.query.departmentId || null,
          enforcementMode: req.query.enforcementMode
            ? SkillEnforcementModeSchema.parse(req.query.enforcementMode)
            : undefined,
          targetAgents: parseAgentsParam(req.query.targetAgents),
          publishImmediately: parseBoolParam(req.query.publishImmediately),
          changeSummary: req.query.changeSummary ?? null,
        };
      } else {
        const parsed = JsonUploadZipSchema.parse(req.body ?? {});
        zipBuffer = Buffer.from(parsed.zipBase64, 'base64');
        meta = {
          teamId: parsed.teamId ?? req.query.teamId,
          slug: parsed.slug ?? req.query.slug,
          name: parsed.name ?? req.query.name,
          description: parsed.description ?? req.query.description,
          departmentId:
            parsed.departmentId !== undefined
              ? parsed.departmentId
              : req.query.departmentId || null,
          enforcementMode: parsed.enforcementMode,
          targetAgents: parsed.targetAgents,
          publishImmediately: parsed.publishImmediately ?? false,
          changeSummary: parsed.changeSummary ?? null,
        };
      }

      const team = resolveTeamContext(auth, meta.teamId ?? null, req);
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'skills.viewer_cannot_create'),
      );

      const extracted = await extractSkillBundleZip(zipBuffer);
      const rootEntry = extracted.find((e) => e.path === SKILL_BUNDLE_ENTRY_PATH);
      const rootText = rootEntry ? rootEntry.content.toString('utf8') : '';
      const inferred = rootText ? extractSkillMdDefaults(rootText) : {};

      const resolvedName = (meta.name?.trim() || inferred.name || meta.slug || 'Skill Bundle').slice(0, 200);
      const resolvedDescription = (
        meta.description?.trim() ||
        inferred.description ||
        `Multi-file Skill Bundle: ${resolvedName}`
      ).slice(0, 600);
      const resolvedSlug = (meta.slug?.trim().toLowerCase() || slugify(resolvedName, 'skill')).slice(0, 100);

      const bundleFiles: SkillBundleFileInput[] = extracted.map((e) => ({
        path: e.path,
        contentBase64: e.content.toString('base64'),
        mode: e.mode,
        isExecutable: e.isExecutable,
      }));

      const payload = SkillDraftSubmitPayloadSchema.parse({
        decision: 'create',
        scope: 'team',
        departmentId: meta.departmentId ?? null,
        slug: resolvedSlug,
        name: resolvedName,
        description: resolvedDescription,
        content: rootText || ' ',
        bundleFiles,
        enforcementMode: meta.enforcementMode ?? 'optional',
        targetAgents: meta.targetAgents ?? ['codex', 'antigravity'],
        changeSummary: meta.changeSummary ?? null,
        publishImmediately: Boolean(meta.publishImmediately),
        sourceOrigin: 'manual',
      });

      const result = await submitSkillDraft(ctx, {
        teamId: team.id,
        actorUserId: auth.user.id,
        actorNodeId: null,
        actorNodeKind: null,
        body: payload,
        allowDirectPublish: true,
        publishImmediately: Boolean(meta.publishImmediately),
        upsertBySlug: true,
        manualChannel: true,
        locale,
      });
      return reply.code(result.statusCode).send(result.body);
    },
  );

  app.post<{ Querystring: { teamId?: string } }>(
    '/api/v1/skills',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.query.teamId ?? null, req);
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'skills.viewer_cannot_create'),
      );

      const body = CreateSkillRequestSchema.parse(req.body);
      if (body.scope === 'private') {
        throw new AppError(
          400,
          'private_local_only',
          'Personal/private skills are stored locally on your device and are not uploaded to the team server.',
        );
      }
      const result = await submitSkillDraft(ctx, {
        teamId: team.id,
        actorUserId: auth.user.id,
        actorNodeId: null,
        actorNodeKind: null,
        body: SkillDraftSubmitPayloadSchema.parse({ ...body, decision: 'create' }),
        allowDirectPublish: true,
        publishImmediately: body.publishImmediately,
        upsertBySlug: true,
        manualChannel: true,
        locale,
      });
      return reply.code(result.statusCode).send(result.body);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { manage?: string } }>('/api/v1/skills/:id', async (req, reply) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const [skillRow] = await ctx.db
      .select(catalogColumns)
      .from(skills)
      .where(eq(skills.id, req.params.id))
      .limit(1);

    if (!skillRow) {
      throw new AppError(
        404,
        'skill_not_found',
        tServer(locale, 'skills.not_found'),
      );
    }
    const team = resolveTeamContext(auth, skillRow.teamId, req);
    if (skillRow.departmentId || (skillRow.scope === 'team' && skillRow.publishedVersion === null)) {
      const [visible] = await ctx.db.select({ id: skills.id }).from(skills)
        .where(and(eq(skills.id, skillRow.id), catalogFilter(team, auth.user.id, req.query.manage)));
      if (!visible) throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
    }
    if (skillRow.scope === 'private' && skillRow.ownerUserId !== auth.user.id) {
      throw new AppError(
        403,
        'forbidden',
        tServer(locale, 'skills.private_view_forbidden'),
      );
    }

    const vers = await ctx.db
      .select()
      .from(skillVersions)
      .where(and(eq(skillVersions.skillId, skillRow.id), versionFilter(team, auth.user.id)))
      .orderBy(desc(skillVersions.version));

    const [[skill], versions] = await Promise.all([
      attachSkillInsights(ctx, [serializeSkill(skillRow, vers[0]?.status ?? null)]),
      attachVersionInsights(ctx, vers.map(serializeSkillVersion)),
    ]);
    return reply.send({ skill: { ...skill, available: skillRow.available }, versions });
  });

  // Helper to verify skill & version access consistently for bundle file inspection & diffs
  const loadVisibleSkill = async (
    req: FastifyRequest,
    skillId: string,
    requestedTeamId?: string,
    manage?: string,
  ) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const [skillRow] = await ctx.db
      .select()
      .from(skills)
      .where(eq(skills.id, skillId))
      .limit(1);

    if (!skillRow) {
      throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
    }
    if (requestedTeamId && skillRow.teamId !== requestedTeamId) {
      throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
    }
    const team = resolveTeamContext(auth, skillRow.teamId, req);
    if (
      skillRow.departmentId ||
      (skillRow.scope === 'team' && skillRow.publishedVersion === null)
    ) {
      const [visible] = await ctx.db
        .select({ id: skills.id })
        .from(skills)
        .where(and(eq(skills.id, skillRow.id), catalogFilter(team, auth.user.id, manage)));
      if (!visible) {
        throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
      }
    }
    if (skillRow.scope === 'private' && skillRow.ownerUserId !== auth.user.id) {
      throw new AppError(403, 'forbidden', tServer(locale, 'skills.private_view_forbidden'));
    }
    return { locale, auth, team, skillRow };
  };

  app.get<{
    Params: { id: string; version: string };
    Querystring: { teamId?: string; manage?: string };
  }>('/api/v1/skills/:id/versions/:version/files', async (req, reply) => {
    const { locale, auth, team, skillRow } = await loadVisibleSkill(
      req,
      req.params.id,
      req.query.teamId,
      req.query.manage,
    );
    const versionNum = Number(req.params.version);
    if (!Number.isInteger(versionNum) || versionNum <= 0) {
      throw new AppError(400, 'invalid_version', tServer(locale, 'skills.invalid_version'));
    }

    const [ver] = await ctx.db
      .select()
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.skillId, skillRow.id),
          eq(skillVersions.version, versionNum),
          versionFilter(team, auth.user.id),
        ),
      )
      .limit(1);
    if (!ver) {
      throw new AppError(
        404,
        'skill_version_not_found',
        tServer(locale, 'skills.version_not_found'),
      );
    }

    const snapshot = resolveVersionBundleSnapshot(ver);
    return reply.send({
      skillId: skillRow.id,
      version: ver.version,
      bundleHash: snapshot.bundleHash,
      fileCount: snapshot.fileCount,
      totalSize: snapshot.totalSize,
      containsScripts: snapshot.containsScripts,
      scriptCount: snapshot.scriptCount,
      subSkills: snapshot.subSkills,
      requires: snapshot.requires,
      files: snapshot.files,
    });
  });

  app.get<{
    Params: { id: string; version: string; '*': string };
    Querystring: { teamId?: string; manage?: string; raw?: string };
  }>('/api/v1/skills/:id/versions/:version/files/*', async (req, reply) => {
    const { locale, auth, team, skillRow } = await loadVisibleSkill(
      req,
      req.params.id,
      req.query.teamId,
      req.query.manage,
    );
    const versionNum = Number(req.params.version);
    if (!Number.isInteger(versionNum) || versionNum <= 0) {
      throw new AppError(400, 'invalid_version', tServer(locale, 'skills.invalid_version'));
    }

    const [ver] = await ctx.db
      .select()
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.skillId, skillRow.id),
          eq(skillVersions.version, versionNum),
          versionFilter(team, auth.user.id),
        ),
      )
      .limit(1);
    if (!ver) {
      throw new AppError(
        404,
        'skill_version_not_found',
        tServer(locale, 'skills.version_not_found'),
      );
    }

    // Fastify 5 wildcard route params are already URL-decoded once; do NOT call
    // decodeURIComponent() a second time or literal `%XX` filenames break.
    const filePath = req.params['*'] ?? '';

    const found = await readVersionFileBytes(ctx.db, {
      teamId: skillRow.teamId,
      version: ver,
      filePath,
    });
    if (!found) {
      throw new AppError(404, 'file_not_found', `Bundle file "${filePath}" not found`);
    }

    if (parseBoolParam(req.query.raw)) {
      reply.header('Content-Type', safeRawContentType(found.file.mimeType));
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
      reply.header(
        'Content-Disposition',
        `attachment; filename="${sanitizeDownloadFilename(found.file.path)}"`,
      );
      reply.header('X-Content-SHA256', found.file.sha256);
      return reply.send(found.bytes);
    }

    return reply.send({
      path: found.file.path,
      sha256: found.file.sha256,
      size: found.file.size,
      mode: found.file.mode,
      isExecutable: found.file.isExecutable,
      isScript: Boolean(found.file.isScript),
      mimeType: found.file.mimeType ?? null,
      isBinary: found.isBinary,
      ...(found.isBinary
        ? { contentBase64: found.bytes.toString('base64') }
        : { contentText: found.bytes.toString('utf8') }),
    });
  });

  app.get<{
    Params: { id: string };
    Querystring: { from?: string; to?: string; teamId?: string; manage?: string };
  }>('/api/v1/skills/:id/diff', async (req, reply) => {
    const { locale, auth, team, skillRow } = await loadVisibleSkill(
      req,
      req.params.id,
      req.query.teamId,
      req.query.manage,
    );

    const toVersionNum =
      req.query.to !== undefined ? Number(req.query.to) : skillRow.currentVersion;
    if (!Number.isInteger(toVersionNum) || toVersionNum <= 0) {
      throw new AppError(400, 'invalid_version', tServer(locale, 'skills.invalid_version'));
    }

    const defaultFromVersion =
      skillRow.publishedVersion && skillRow.publishedVersion !== toVersionNum
        ? skillRow.publishedVersion
        : toVersionNum > 1
          ? toVersionNum - 1
          : 0;
    const fromVersionNum =
      req.query.from !== undefined ? Number(req.query.from) : defaultFromVersion;
    if (!Number.isInteger(fromVersionNum) || fromVersionNum < 0) {
      throw new AppError(400, 'invalid_version', tServer(locale, 'skills.invalid_version'));
    }

    const [toVer] = await ctx.db
      .select()
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.skillId, skillRow.id),
          eq(skillVersions.version, toVersionNum),
          versionFilter(team, auth.user.id),
        ),
      )
      .limit(1);
    if (!toVer) {
      throw new AppError(
        404,
        'skill_version_not_found',
        tServer(locale, 'skills.version_not_found'),
      );
    }

    let fromVer: typeof skillVersions.$inferSelect | null = null;
    if (fromVersionNum > 0) {
      const [foundFrom] = await ctx.db
        .select()
        .from(skillVersions)
        .where(
          and(
            eq(skillVersions.skillId, skillRow.id),
            eq(skillVersions.version, fromVersionNum),
            versionFilter(team, auth.user.id),
          ),
        )
        .limit(1);
      if (!foundFrom) {
        throw new AppError(
          404,
          'skill_version_not_found',
          tServer(locale, 'skills.version_not_found'),
        );
      }
      fromVer = foundFrom;
    }

    const diff = await buildSkillBundleDiffResponse(ctx.db, {
      teamId: skillRow.teamId,
      skill: skillRow,
      fromVersion: fromVer,
      toVersion: toVer,
    });
    return reply.send(diff);
  });

  app.patch<{ Params: { id: string } }>(
    '/api/v1/skills/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = UpdateSkillSettingsRequestSchema.parse(req.body);
      if (body.scope === 'private') {
        throw new AppError(
          400,
          'private_local_only',
          'Personal/private skills are stored locally on your device and cannot be stored on the team server.',
        );
      }

      const [skillRow] = await ctx.db
        .select()
        .from(skills)
        .where(eq(skills.id, req.params.id))
        .limit(1);

      if (!skillRow) {
        throw new AppError(
          404,
          'skill_not_found',
          tServer(locale, 'skills.not_found'),
        );
      }

      const team = resolveTeamContext(auth, skillRow.teamId, req);
      if (skillRow.scope === 'team') {
        assertTeamRole(
          team,
          'admin',
          tServer(locale, 'skills.admin_only_update_settings'),
        );
      } else if (skillRow.ownerUserId !== auth.user.id) {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'skills.private_edit_forbidden'),
        );
      }

      if ((body.departmentId !== undefined && body.departmentId !== skillRow.departmentId) ||
          (body.scope !== undefined && body.scope !== skillRow.scope))
        throw new AppError(422, 'scope_mismatch', '已创建的 Skill 不能更改可见范围');

      // Sanitize updated name & description with team allowedEmailDomains before persisting.
      const teamSettings = await getTeamSettings(ctx.db, team.id);
      const sanitizeOpts = { allowedEmailDomains: teamSettings.allowedEmailDomains };
      const findings: SecretFinding[] = [];
      const sanitizeStr = (value: string): string => {
        const res = sanitizeKnowledgeText(value, sanitizeOpts);
        if (res.blocked) {
          findings.push(...res.secretFindings);
          return value;
        }
        return res.text;
      };
      const nextName = body.name !== undefined ? sanitizeStr(body.name.trim()).trim() : undefined;
      const nextDescription =
        body.description !== undefined ? sanitizeStr(body.description.trim()).trim() : undefined;
      if (findings.length > 0) {
        return reply.code(422).send({
          error: 'secret_scan_failed',
          message: tServer(locale, 'skills.secret_detected_submit'),
          findings,
        });
      }

      const updated = await ctx.db.transaction(async (tx) => {
        await lockSkillCatalog(tx, team.id);
        const [fresh] = await tx
          .select()
          .from(skills)
          .where(and(eq(skills.id, skillRow.id), eq(skills.teamId, team.id)))
          .for('update');
        if (!fresh) {
          throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
        }

        if (body.status === 'active' && fresh.status !== 'active') {
          const [collision] = await tx
            .select({ id: skills.id })
            .from(skills)
            .where(
              and(
                eq(skills.teamId, team.id),
                eq(skills.slug, fresh.slug),
                eq(skills.status, 'active'),
                ne(skills.id, fresh.id),
              ),
            )
            .limit(1);
          if (collision) {
            throw new AppError(
              409,
              'skill_slug_conflict',
              `Another active skill with slug "${fresh.slug}" already exists.`,
            );
          }
        }

        const now = new Date();
        const retiring =
          fresh.status === 'active' &&
          (body.status === 'deprecated' || body.status === 'archived');
        if (retiring) {
          await tx
            .update(skillVersions)
            .set({ status: 'superseded' })
            .where(and(eq(skillVersions.skillId, fresh.id), eq(skillVersions.status, 'draft')));
        }

        const [latestVer] = await tx
          .select()
          .from(skillVersions)
          .where(
            and(
              eq(skillVersions.skillId, fresh.id),
              eq(skillVersions.version, fresh.currentVersion),
            ),
          )
          .limit(1);

        const resolvedName = nextName ?? fresh.name;
        const resolvedDescription = nextDescription ?? fresh.description;
        const resolvedEnforcement = body.enforcementMode ?? fresh.enforcementMode;
        const resolvedTargetAgents = body.targetAgents ?? fresh.targetAgents;

        // Recompute embedding when name or description changed.
        const embeddingJson =
          nextName !== undefined || nextDescription !== undefined
            ? await computeSkillEmbedding({
                name: resolvedName,
                description: resolvedDescription,
                content: latestVer?.content ?? fresh.content ?? '',
                domains: latestVer?.learning?.domains ?? [],
                tags: latestVer?.learning?.tags ?? [],
                actions: latestVer?.learning?.actions ?? [],
              })
            : fresh.embeddingJson;

        // Sync metadata updates to latest and published skill_versions rows so manifest, read, and patch stay consistent.
        const versionsToSync = Array.from(
          new Set(
            [fresh.currentVersion, fresh.publishedVersion].filter(
              (v): v is number => typeof v === 'number' && v > 0,
            ),
          ),
        );
        if (
          versionsToSync.length > 0 &&
          (nextName !== undefined ||
            nextDescription !== undefined ||
            body.enforcementMode !== undefined ||
            body.targetAgents !== undefined)
        ) {
          await tx
            .update(skillVersions)
            .set({
              ...(nextName !== undefined ? { name: nextName } : {}),
              ...(nextDescription !== undefined ? { description: nextDescription } : {}),
              ...(body.enforcementMode !== undefined ? { enforcementMode: body.enforcementMode } : {}),
              ...(body.targetAgents !== undefined ? { targetAgents: body.targetAgents } : {}),
            })
            .where(
              and(
                eq(skillVersions.skillId, fresh.id),
                inArray(skillVersions.version, versionsToSync),
              ),
            );
        }

        const [nextSkill] = await tx
          .update(skills)
          .set({
            name: resolvedName,
            description: resolvedDescription,
            enforcementMode: resolvedEnforcement,
            targetAgents: resolvedTargetAgents,
            ...(body.status !== undefined ? { status: body.status } : {}),
            ...(retiring ? { urgentSyncAt: now } : body.status === 'active' ? { urgentSyncAt: null } : {}),
            embeddingJson,
            updatedAt: now,
          })
          .where(eq(skills.id, fresh.id))
          .returning();

        if (fresh.scope !== 'private') {
          await writeAuditLog(tx, {
            teamId: fresh.teamId,
            actorUserId: auth.user.id,
            action: 'skill.settings_updated',
            resourceType: 'skill',
            resourceId: fresh.id,
            metadata: {
              ...body,
              ...(nextName !== undefined ? { name: nextName } : {}),
              ...(nextDescription !== undefined ? { description: nextDescription } : {}),
            } as Record<string, unknown>,
          });
        }
        return nextSkill;
      });

      return reply.send({ skill: serializeSkill(updated) });
    },
  );

  // Publication, rejection and rollback all operate on a locked catalog. No draft can
  // race a newer decision or deprecate another author's private Skill.
  const reviewVersion = async (
    req: FastifyRequest<{ Params: { id: string; version?: string } }>,
    action: 'publish' | 'reject' | 'rollback',
  ) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const rollback = action === 'rollback' ? RollbackSkillRequestSchema.parse(req.body ?? {}) : null;
    const rejection = action === 'reject' ? RejectSkillVersionRequestSchema.parse(req.body) : null;
    const explicitVersion = rollback?.targetVersion ?? (req.params.version ? Number(req.params.version) : undefined);
    if (action !== 'rollback' && (!explicitVersion || !Number.isInteger(explicitVersion) || explicitVersion <= 0))
      throw new AppError(400, 'invalid_version', tServer(locale, 'skills.invalid_version'));

    const [entry] = await ctx.db.select({ teamId: skills.teamId }).from(skills)
      .where(eq(skills.id, req.params.id));
    if (!entry) throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
    const team = resolveTeamContext(auth, entry.teamId, req);

    return ctx.db.transaction(async tx => {
      await lockSkillCatalog(tx, team.id);
      const [skill] = await tx.select().from(skills)
        .where(and(eq(skills.id, req.params.id), eq(skills.teamId, team.id))).for('update');
      if (!skill) throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));

      const isAdmin = hasMinimumRole(team.role, 'admin');
      const teamSettings = await getTeamSettings(tx, team.id);
      let memberNonOwnerRollback = false;
      if (skill.scope === 'team') {
        assertTeamRole(
          team,
          'member',
          tServer(
            locale,
            rollback ? 'skills.admin_only_rollback'
              : rejection ? 'skills.admin_only_reject' : 'skills.admin_only_publish',
          ),
        );
        if (rollback && !isAdmin) {
          // Option C real undo: only the skill owner or the author of the CURRENT PUBLISHED
          // version (NEVER an unpublished pending draft!) may roll back an optional, safe skill.
          if (skill.publishedVersion === null) {
            assertTeamRole(team, 'admin', tServer(locale, 'skills.admin_only_rollback'));
          }
          const [publishedVer] = await tx
            .select({ createdByUserId: skillVersions.createdByUserId })
            .from(skillVersions)
            .where(
              and(
                eq(skillVersions.skillId, skill.id),
                eq(skillVersions.version, skill.publishedVersion!),
              ),
            )
            .limit(1);
          const isOwner = skill.ownerUserId === auth.user.id;
          const authoredPublished = publishedVer?.createdByUserId === auth.user.id;
          memberNonOwnerRollback = !isOwner && authoredPublished;
          let inDept = true;
          if (skill.departmentId) {
            const deptIds = await getUserDepartmentIds(tx, team.id, auth.user.id);
            inDept = deptIds.includes(skill.departmentId);
          }
          if (
            (!isOwner && !authoredPublished) ||
            skill.enforcementMode !== 'optional' ||
            !inDept
          ) {
            assertTeamRole(team, 'admin', tServer(locale, 'skills.admin_only_rollback'));
          }
        } else {
          const denied = rollback ? 'skills.admin_only_rollback'
            : rejection ? 'skills.admin_only_reject' : 'skills.admin_only_publish';
          assertTeamRole(team, 'admin', tServer(locale, denied));
        }
      } else if (skill.ownerUserId !== auth.user.id) {
        throw new AppError(403, 'forbidden', tServer(locale, 'skills.private_publish_forbidden'));
      }

      let version = explicitVersion;
      if (rollback && !version) {
        // If a pending draft sits above the current published version (e.g. v2 draft over published v1),
        // rolling back without targetVersion restores published v1 and supersedes the pending draft.
        if (skill.publishedVersion !== null && skill.currentVersion > skill.publishedVersion) {
          version = skill.publishedVersion;
        } else {
          const pivot = skill.publishedVersion ?? skill.currentVersion;
          const [prevPublished] = await tx
            .select({ version: skillVersions.version })
            .from(skillVersions)
            .where(
              and(
                eq(skillVersions.skillId, skill.id),
                lt(skillVersions.version, pivot),
                isNotNull(skillVersions.publishedAt),
              ),
            )
            .orderBy(desc(skillVersions.version))
            .limit(1);
          if (!prevPublished) {
            throw new AppError(404, 'skill_version_not_found', tServer(locale, 'skills.version_not_found'));
          }
          version = prevPublished.version;
        }
      }

      if (!version || !Number.isInteger(version) || version <= 0) {
        throw new AppError(400, 'invalid_version', tServer(locale, 'skills.invalid_version'));
      }

      // Non-owner contributor who only authored the latest published version can only undo
      // their own latest edit (restore publishedVersion when a draft sits above it, or step
      // back to the immediately preceding published version), never jump to arbitrary older versions.
      if (rollback && memberNonOwnerRollback && explicitVersion !== undefined) {
        const restoringCurrentOverDraft =
          skill.publishedVersion !== null &&
          skill.currentVersion > skill.publishedVersion &&
          version === skill.publishedVersion;
        if (!restoringCurrentOverDraft) {
          const [prevPublished] = await tx
            .select({ version: skillVersions.version })
            .from(skillVersions)
            .where(
              and(
                eq(skillVersions.skillId, skill.id),
                lt(skillVersions.version, skill.publishedVersion!),
                isNotNull(skillVersions.publishedAt),
              ),
            )
            .orderBy(desc(skillVersions.version))
            .limit(1);
          if (!prevPublished || version !== prevPublished.version) {
            assertTeamRole(team, 'admin', tServer(locale, 'skills.admin_only_rollback'));
          }
        }
      }

      const [source] = await tx.select().from(skillVersions)
        .where(and(eq(skillVersions.skillId, skill.id), eq(skillVersions.version, version))).for('update');
      if (!source)
        throw new AppError(404, 'skill_version_not_found', tServer(locale, 'skills.version_not_found'));
      if (rollback ? !source.publishedAt : source.status !== 'draft')
        throw skillVersionConflict();

      if (rejection) {
        const [rejected] = await tx.update(skillVersions).set({
          status: 'rejected', reviewedByUserId: auth.user.id, rejectionReason: rejection.reason.trim(),
        }).where(eq(skillVersions.id, source.id)).returning();
        if (skill.scope !== 'private') {
          await writeAuditLog(tx, {
            teamId: team.id, actorUserId: auth.user.id, action: 'skill.version_rejected',
            resourceType: 'skill', resourceId: skill.id,
            metadata: { slug: skill.slug, version, reason: rejected.rejectionReason },
          });
        }
        return { version: serializeSkillVersion(rejected) };
      }

      if (!source.gateReport.passed)
        throw new AppError(422, 'gate_failed', tServer(locale, 'skills.gate_failed_publish'));
      if (skill.status !== 'active' || (!rollback && source.version !== skill.currentVersion))
        throw skillVersionConflict();

      const sourceSnap = resolveVersionBundleSnapshot(source);

      // Route non-admin rollback through the exact same governance policy as direct publish
      // (blocks script skills, company-wide skills under review toggle, mandatory, and high-risk versions).
      if (rollback && skill.scope === 'team' && !isAdmin) {
        const rollbackEnforcement: SkillEnforcementMode =
          source.enforcementMode === 'mandatory' || skill.enforcementMode === 'mandatory'
            ? 'mandatory'
            : 'optional';
        const rollbackReviewReasons = computeSkillReviewReasons({
          content: source.content,
          enforcementMode: rollbackEnforcement,
          departmentId: skill.departmentId,
          isAdmin: false,
          requireAdminReviewForCompanySkills: teamSettings.requireAdminReviewForCompanySkills,
          containsScripts: sourceSnap.containsScripts || skill.containsScripts,
          scriptCount: Math.max(sourceSnap.scriptCount, skill.scriptCount ?? 0),
          requireAdminReviewForScriptSkills: teamSettings.requireAdminReviewForScriptSkills,
        });
        if (rollbackReviewReasons.length > 0) {
          assertTeamRole(team, 'admin', tServer(locale, 'skills.admin_only_rollback'));
        }
      }

      // Optional Four-Eyes policy for script-containing skills (§6.1) — enforced on BOTH publish and rollback
      let singleAdminFallback = false;
      if (skill.scope === 'team' && sourceSnap.containsScripts) {
        if (
          teamSettings.requireSeparateScriptReviewer &&
          source.createdByUserId &&
          source.createdByUserId === auth.user.id
        ) {
          const [adminCountRow] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(teamMembers)
            .where(
              and(
                eq(teamMembers.teamId, team.id),
                eq(teamMembers.status, 'active'),
                inArray(teamMembers.role, ['owner', 'admin']),
              ),
            );
          const adminCount = Number(adminCountRow?.count ?? 0);
          if (adminCount > 1) {
            throw new SkillBundleError(
              403,
              'separate_reviewer_required',
              'Four-eyes policy requires a different team admin/owner to review and publish or roll back Skills containing scripts',
              { createdByUserId: source.createdByUserId },
            );
          }
          singleAdminFallback = true;
        }
      }

      // Re-validate cross-skill `requires` dependencies (existence, scope, version constraints & cycles)
      await validateSkillRequires(tx, {
        teamId: team.id,
        skillSlug: skill.slug,
        skillScope: skill.scope,
        departmentId: skill.departmentId,
        actorUserId: skill.scope === 'private' ? (skill.ownerUserId ?? auth.user.id) : auth.user.id,
        requires: sourceSnap.requires,
        mode: 'publish',
      });

      if (skill.scope === 'team' && source.learning?.memoryIds.length)
        await checkSkillDependencies(tx, source.id);
      const toDeprecate = !rollback && source.decision === 'merge' ? source.mergedSkillIds : [];
      if (toDeprecate.length) {
        await checkMergeSources(tx, { ...skill, enforcementMode: source.enforcementMode },
          toDeprecate, source.learning?.mergeVersions, source.createdAt);
      }
      const now = new Date();
      // Rolling draft cleanup: on rollback, supersede any pending draft cleanly (never 409 deadlock!).
      if (rollback) {
        await tx.update(skillVersions).set({ status: 'superseded' })
          .where(and(eq(skillVersions.skillId, skill.id), eq(skillVersions.status, 'draft')));
      }
      await tx.update(skillVersions).set({ status: 'superseded' })
        .where(and(eq(skillVersions.skillId, skill.id), eq(skillVersions.status, 'published')));

      const canonicalContentHash =
        rollback
          ? sourceSnap.files.find((f) => f.path === SKILL_BUNDLE_ENTRY_PATH)?.sha256 ?? source.contentHash
          : source.contentHash;
      const fields = {
        name: source.name, description: source.description, content: source.content,
        contentHash: canonicalContentHash, targetAgents: source.targetAgents, enforcementMode: source.enforcementMode,
      };
      const embeddingJson = await computeSkillEmbedding({
        name: source.name,
        description: source.description,
        content: source.content,
        domains: source.learning?.domains ?? [],
        tags: source.learning?.tags ?? [],
        actions: source.learning?.actions ?? [],
      });
      const publication = { status: 'published' as const, reviewedByUserId: auth.user.id, publishedAt: now };

      let published: typeof skillVersions.$inferSelect;
      let mirroredBundle = {
        bundleHash: sourceSnap.bundleHash,
        fileCount: sourceSnap.fileCount,
        totalSizeBytes: sourceSnap.totalSize,
        containsScripts: sourceSnap.containsScripts,
        scriptCount: sourceSnap.scriptCount,
        subSkills: sourceSnap.subSkills,
        requires: sourceSnap.requires,
      };

      if (rollback) {
        const newVersionId = newId();
        const [insertedRollback] = await tx.insert(skillVersions).values({
          id: newVersionId,
          teamId: skill.teamId,
          skillId: skill.id,
          version: skill.currentVersion + 1,
          baseVersion: skill.currentVersion,
          decision: 'update',
          ...fields,
          ...publication,
          bundleHash: sourceSnap.bundleHash,
          bundleFiles: sourceSnap.files,
          fileCount: sourceSnap.fileCount,
          totalSizeBytes: sourceSnap.totalSize,
          containsScripts: sourceSnap.containsScripts,
          scriptCount: sourceSnap.scriptCount,
          subSkills: sourceSnap.subSkills,
          requires: sourceSnap.requires,
          learning: source.learning,
          createdByUserId: auth.user.id,
          gateReport: source.gateReport,
          changeSummary: rollback.reason?.trim() || tServer(locale, 'skills.change_summary_rollback', { version }),
        }).returning();

        const copied = await copySkillVersionFilesForRollback(tx, {
          teamId: skill.teamId,
          sourceVersion: source,
          targetVersionId: insertedRollback.id,
          actorUserId: auth.user.id,
        });
        mirroredBundle = {
          bundleHash: copied.bundleHash,
          fileCount: copied.fileCount,
          totalSizeBytes: copied.totalSizeBytes,
          containsScripts: copied.containsScripts,
          scriptCount: copied.scriptCount,
          subSkills: copied.subSkills,
          requires: copied.requires,
        };
        published = insertedRollback;
      } else {
        const [updatedVersion] = await tx
          .update(skillVersions)
          .set(publication)
          .where(eq(skillVersions.id, source.id))
          .returning();
        published = updatedVersion;
      }

      const [updated] = await tx.update(skills).set({
        ...fields,
        ...mirroredBundle,
        publishedVersion: published.version,
        currentVersion: published.version,
        embeddingJson,
        urgentSyncAt: rollback ? now : null,
        updatedAt: now,
      }).where(eq(skills.id, skill.id)).returning();
      if (toDeprecate.length) {
        await relinkMandatorySkills(tx, updated, toDeprecate);
        await tx.update(skillVersions).set({ status: 'superseded' })
          .where(and(inArray(skillVersions.skillId, toDeprecate), eq(skillVersions.status, 'draft')));
        await tx.update(skills).set({ status: 'deprecated', urgentSyncAt: now, updatedAt: now })
          .where(and(eq(skills.teamId, team.id), inArray(skills.id, toDeprecate)));
      }
      if (skill.scope !== 'private') {
        const scriptFiles = sourceSnap.files
          .filter((f) => Boolean(f.isScript))
          .map((f) => ({ path: f.path, sha256: f.sha256, mode: f.mode }));
        await writeAuditLog(tx, {
          teamId: team.id, actorUserId: auth.user.id,
          action: rollback ? 'skill.rolled_back' : 'skill.version_published',
          resourceType: 'skill', resourceId: skill.id,
          metadata: rollback
            ? {
                slug: skill.slug,
                targetVersion: version,
                newVersion: published.version,
                bundleHash: mirroredBundle.bundleHash,
                containsScripts: mirroredBundle.containsScripts,
                scriptCount: mirroredBundle.scriptCount,
                scriptFiles,
                selfReviewed: source.createdByUserId === auth.user.id,
                ...(singleAdminFallback ? { singleAdminFallback: true } : {}),
              }
            : {
                slug: skill.slug,
                version,
                decision: source.decision,
                deprecatedMergedIds: toDeprecate,
                bundleHash: mirroredBundle.bundleHash,
                containsScripts: mirroredBundle.containsScripts,
                scriptCount: mirroredBundle.scriptCount,
                scriptFiles,
                selfReviewed: source.createdByUserId === auth.user.id,
                ...(singleAdminFallback ? { singleAdminFallback: true } : {}),
              },
        });
      }
      return { skill: serializeSkill(updated, 'published'), version: serializeSkillVersion(published) };
    });
  };

  app.post<{ Params: { id: string; version: string } }>(
    '/api/v1/skills/:id/versions/:version/publish',
    async req => reviewVersion(req, 'publish'),
  );
  app.post<{ Params: { id: string; version: string } }>(
    '/api/v1/skills/:id/versions/:version/reject',
    async req => reviewVersion(req, 'reject'),
  );
  app.post<{ Params: { id: string } }>(
    '/api/v1/skills/:id/rollback',
    async req => reviewVersion(req, 'rollback'),
  );

  app.post<{ Params: { id: string; version: string } }>(
    '/api/v1/skills/:id/drafts/:version/withdraw',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const versionNum = Number(req.params.version);
      if (!Number.isInteger(versionNum) || versionNum <= 0) {
        throw new AppError(400, 'invalid_version', tServer(locale, 'skills.invalid_version'));
      }

      const [entry] = await ctx.db
        .select({ teamId: skills.teamId })
        .from(skills)
        .where(eq(skills.id, req.params.id))
        .limit(1);
      if (!entry) {
        throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
      }
      const team = resolveTeamContext(auth, entry.teamId, req);
      assertTeamRole(team, 'member', tServer(locale, 'skills.viewer_cannot_submit_draft'));
      const isAdmin = hasMinimumRole(team.role, 'admin');

      const result = await ctx.db.transaction(async (tx) => {
        await lockSkillCatalog(tx, team.id);
        const [skill] = await tx
          .select()
          .from(skills)
          .where(and(eq(skills.id, req.params.id), eq(skills.teamId, team.id)))
          .for('update');
        if (!skill) {
          throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
        }

        const [draftVer] = await tx
          .select()
          .from(skillVersions)
          .where(and(eq(skillVersions.skillId, skill.id), eq(skillVersions.version, versionNum)))
          .for('update');
        if (!draftVer) {
          throw new AppError(404, 'skill_version_not_found', tServer(locale, 'skills.version_not_found'));
        }
        if (draftVer.status !== 'draft') {
          throw skillVersionConflict();
        }

        if (!isAdmin) {
          const isAuthor =
            draftVer.createdByUserId === auth.user.id || skill.ownerUserId === auth.user.id;
          let inDept = true;
          if (skill.departmentId) {
            const deptIds = await getUserDepartmentIds(tx, team.id, auth.user.id);
            inDept = deptIds.includes(skill.departmentId);
          }
          if (!isAuthor || !inDept) {
            throw new AppError(403, 'forbidden', 'Only the draft author or a team admin can withdraw a pending draft.');
          }
        }

        const now = new Date();
        await tx
          .update(skillVersions)
          .set({ status: 'superseded' })
          .where(eq(skillVersions.id, draftVer.id));

        if (skill.publishedVersion === null) {
          await tx
            .update(skills)
            .set({ status: 'deprecated', updatedAt: now })
            .where(eq(skills.id, skill.id));
        } else {
          await tx
            .update(skills)
            .set({ updatedAt: now })
            .where(eq(skills.id, skill.id));
        }

        if (skill.scope !== 'private') {
          await writeAuditLog(tx, {
            teamId: team.id,
            actorUserId: auth.user.id,
            action: 'skill.draft_withdrawn',
            resourceType: 'skill',
            resourceId: skill.id,
            metadata: {
              slug: skill.slug,
              version: draftVer.version,
              unpublishedSkillDeprecated: skill.publishedVersion === null,
            },
          });
        }

        return { ok: true, withdrawn: true, skillId: skill.id, version: draftVer.version };
      });

      return reply.send(result);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/skills/:id/deprecate',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const [skillRow] = await ctx.db
        .select()
        .from(skills)
        .where(eq(skills.id, req.params.id))
        .limit(1);

      if (!skillRow) {
        throw new AppError(
          404,
          'skill_not_found',
          tServer(locale, 'skills.not_found'),
        );
      }
      const team = resolveTeamContext(auth, skillRow.teamId, req);
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'skills.admin_only_deprecate'),
      );
      const isAdmin = hasMinimumRole(team.role, 'admin');
      // Option C real undo: member authors of their own optional company or department skill may deprecate it without 403!
      let ownerCanUndo =
        skillRow.ownerUserId === auth.user.id &&
        skillRow.enforcementMode === 'optional';
      if (ownerCanUndo && !isAdmin && skillRow.departmentId) {
        const deptIds = await getUserDepartmentIds(ctx.db, team.id, auth.user.id);
        if (!deptIds.includes(skillRow.departmentId)) {
          ownerCanUndo = false;
        }
      }
      if (skillRow.scope === 'team' && !ownerCanUndo) {
        assertTeamRole(
          team,
          'admin',
          tServer(locale, 'skills.admin_only_deprecate'),
        );
      } else if (skillRow.scope === 'private' && skillRow.ownerUserId !== auth.user.id) {
        throw new AppError(403, 'forbidden', tServer(locale, 'skills.private_edit_forbidden'));
      }

      const updated = await ctx.db.transaction(async (tx) => {
        await lockSkillCatalog(tx, team.id);
        const now = new Date();
        // Supersede any pending draft versions so deprecated skills never leave orphan drafts in review queues.
        await tx
          .update(skillVersions)
          .set({ status: 'superseded' })
          .where(and(eq(skillVersions.skillId, skillRow.id), eq(skillVersions.status, 'draft')));

        const [deprecated] = await tx
          .update(skills)
          .set({ status: 'deprecated', urgentSyncAt: now, updatedAt: now })
          .where(eq(skills.id, skillRow.id))
          .returning();

        if (skillRow.scope !== 'private') {
          await writeAuditLog(tx, {
            teamId: skillRow.teamId,
            actorUserId: auth.user.id,
            action: 'skill.deprecated',
            resourceType: 'skill',
            resourceId: skillRow.id,
            metadata: { slug: skillRow.slug },
          });
        }
        return deprecated;
      });

      return reply.send({ skill: serializeSkill(updated) });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/skills/:id/restore',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const [skillRow] = await ctx.db
        .select()
        .from(skills)
        .where(eq(skills.id, req.params.id))
        .limit(1);

      if (!skillRow) {
        throw new AppError(
          404,
          'skill_not_found',
          tServer(locale, 'skills.not_found'),
        );
      }
      const team = resolveTeamContext(auth, skillRow.teamId, req);
      if (skillRow.scope === 'team') {
        assertTeamRole(
          team,
          'admin',
          tServer(locale, 'skills.admin_only_restore'),
        );
      } else if (skillRow.ownerUserId !== auth.user.id) {
        throw new AppError(403, 'forbidden', tServer(locale, 'skills.private_edit_forbidden'));
      }

      const updated = await ctx.db.transaction(async (tx) => {
        await lockSkillCatalog(tx, team.id);
        const [fresh] = await tx
          .select()
          .from(skills)
          .where(and(eq(skills.id, skillRow.id), eq(skills.teamId, team.id)))
          .for('update');
        if (!fresh) {
          throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
        }
        const [collision] = await tx
          .select({ id: skills.id })
          .from(skills)
          .where(
            and(
              eq(skills.teamId, team.id),
              eq(skills.slug, fresh.slug),
              eq(skills.status, 'active'),
              ne(skills.id, fresh.id),
            ),
          )
          .limit(1);
        if (collision) {
          throw new AppError(
            409,
            'skill_slug_conflict',
            `Cannot restore skill "${fresh.slug}": another active skill with the same slug already exists.`,
          );
        }

        const [restored] = await tx
          .update(skills)
          .set({ status: 'active', urgentSyncAt: null, updatedAt: new Date() })
          .where(eq(skills.id, fresh.id))
          .returning();

        if (fresh.scope !== 'private') {
          await writeAuditLog(tx, {
            teamId: fresh.teamId,
            actorUserId: auth.user.id,
            action: 'skill.restored',
            resourceType: 'skill',
            resourceId: fresh.id,
            metadata: { slug: fresh.slug },
          });
        }
        return restored;
      });

      return reply.send({ skill: serializeSkill(updated) });
    },
  );

  // ============================================================
  // Connector Sync & Explicit Skill Submission Endpoints (Bearer nodeToken)
  // ============================================================

  app.get('/api/v1/connector/skills/signing-keys', async (req, reply) => {
    await requireNodeAuth(req, ctx.db);
    return reply.send({ keys: ctx.skillSigning.getPublicKeys() });
  });

  app.get('/api/v1/connector/skills/manifest', async (req, reply) => {
    const { node } = await requireNodeAuth(req, ctx.db);
    return reply.send(await getNodeSkillManifest(ctx.db, node, ctx.skillSigning));
  });

  app.get<{ Params: { id: string }; Querystring: { version?: string } }>(
    '/api/v1/connector/skills/:id/content',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const { node } = await requireNodeAuth(req, ctx.db);
      const content = await getNodeSkillContent(ctx.db, node, req.params.id, ctx.skillSigning);
      if (!content) {
        throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
      }
      if (req.query.version !== undefined && req.query.version !== String(content.version)) {
        throw new AppError(404, 'skill_version_not_found', tServer(locale, 'skills.no_available_version'));
      }
      return reply.send(content);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { version?: string } }>(
    '/api/v1/connector/skills/:id/bundle',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const { node } = await requireNodeAuth(req, ctx.db);
      const version =
        req.query.version !== undefined ? Number(req.query.version) : undefined;
      if (version !== undefined && (!Number.isInteger(version) || version <= 0)) {
        throw new AppError(400, 'invalid_version', tServer(locale, 'skills.invalid_version'));
      }
      const effective = await getNodeSkillEffectiveBundle(ctx.db, node, req.params.id, {
        version,
        signing: ctx.skillSigning,
      });
      if (!effective) {
        throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
      }
      return reply.send(effective.payload);
    },
  );

  app.get<{
    Params: { id: string; sha256: string };
    Querystring: { version?: string };
  }>('/api/v1/connector/skills/:id/blobs/:sha256', async (req, reply) => {
    const locale = getRequestLocale(req);
    const { node } = await requireNodeAuth(req, ctx.db);
    const version =
      req.query.version !== undefined ? Number(req.query.version) : undefined;
    if (version !== undefined && (!Number.isInteger(version) || version <= 0)) {
      throw new AppError(400, 'invalid_version', tServer(locale, 'skills.invalid_version'));
    }

    const blob = await readNodeSkillBlob(
      ctx.db,
      node,
      req.params.id,
      req.params.sha256,
      { version },
    );
    if (!blob) {
      throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
    }

    reply.header('Content-Type', 'application/octet-stream');
    reply.header('ETag', `"${blob.sha256}"`);
    reply.header('X-Content-SHA256', blob.sha256);
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    return reply.send(blob.content);
  });

  app.post<{ Params: { id: string } }>(
    '/api/v1/connector/skills/:id/blobs/batch',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const { node } = await requireNodeAuth(req, ctx.db);
      const body = SkillBlobBatchRequestSchema.parse(req.body ?? {});
      const blobs = await readNodeSkillBlobsBatch(
        ctx.db,
        node,
        req.params.id,
        body.hashes,
        { version: body.version },
      );
      if (!blobs) {
        throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
      }
      return reply.send({ blobs });
    },
  );

  app.post('/api/v1/connector/skills/blobs/check', async (req, reply) => {
    const locale = getRequestLocale(req);
    const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config, {
      minimumRole: 'member',
      roleDeniedMessage: tServer(locale, 'skills.viewer_cannot_submit_draft'),
    });
    if (actor.kind !== 'node') {
      throw new AppError(401, 'node_unauthorized', tServer(locale, 'auth.node_token_missing'));
    }
    const body = SkillBlobCheckRequestSchema.parse(req.body ?? {});
    return reply.send(await checkTeamBlobs(ctx.db, actor.teamId, body.hashes));
  });

  app.put<{
    Params: { sha256: string };
    Querystring: { mimeType?: string };
  }>(
    '/api/v1/connector/skills/blobs/:sha256',
    { bodyLimit: 4 * 1024 * 1024 },
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config, {
        minimumRole: 'member',
        roleDeniedMessage: tServer(locale, 'skills.viewer_cannot_submit_draft'),
      });
      if (actor.kind !== 'node') {
        throw new AppError(401, 'node_unauthorized', tServer(locale, 'auth.node_token_missing'));
      }

      let content: Buffer;
      const headerMime =
        typeof req.headers['x-original-content-type'] === 'string'
          ? req.headers['x-original-content-type'].trim() || undefined
          : undefined;
      let mimeType: string | undefined = req.query.mimeType?.trim() || headerMime;
      if (Buffer.isBuffer(req.body)) {
        content = req.body;
      } else {
        const parsed = JsonBlobUploadSchema.parse(req.body ?? {});
        content = Buffer.from(parsed.contentBase64, 'base64');
        mimeType = parsed.mimeType ?? mimeType;
      }

      const res = await putTeamBlob(ctx.db, {
        teamId: actor.teamId,
        expectedSha256: req.params.sha256,
        content,
        mimeType,
        createdByUserId: actor.userId,
      });
      return reply.code(res.created ? 201 : 200).send(res);
    },
  );

  const handleSubmitSkillDraft = async (
    req: FastifyRequest,
    reply: FastifyReply,
    teamId?: string,
  ) => {
    const locale = getRequestLocale(req);
    const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config, {
      requestedTeamId: teamId, minimumRole: 'member',
      roleDeniedMessage: tServer(locale, 'skills.viewer_cannot_submit_draft'),
    });
    if (!teamId && actor.kind !== 'node')
      throw new AppError(401, 'node_unauthorized', tServer(locale, 'auth.node_token_missing'));
    const body = SkillDraftSubmitPayloadSchema.parse(req.body);
    const isHeadlessNode = actor.kind === 'node' && actor.nodeKind === 'team_headless';
    const isPersonalNode = actor.kind === 'node' && actor.nodeKind === 'personal';
    const isUserActor = actor.kind === 'user';
    if (body.departmentId) {
      if (isHeadlessNode) {
        throw new AppError(
          403,
          'forbidden',
          'Shared team_headless nodes cannot submit department-scoped skills.',
        );
      }
      if (isPersonalNode && body.sourceOrigin !== 'manual') {
        throw new AppError(403, 'forbidden', '部门 Skill 需通过个人工作会话或管理页面提交');
      }
    }
    if (body.scope === 'private' && !actor.privateAllowed)
      throw new AppError(403, 'forbidden', tServer(locale, 'skills.node_private_forbidden'));
    if (isHeadlessNode && body.publishImmediately) {
      throw new AppError(
        403,
        'forbidden',
        'Shared team_headless nodes cannot directly publish skills; submit a draft for review.',
      );
    }
    // Default/edge connector drafts strictly land as drafts.
    // Direct publish is only available to authenticated users or personal-node manual CLI
    // submissions (`tboat skill publish --publish`), always subject to full governance + RBAC
    // and strict `decision`/`baseVersion` concurrency checks.
    const isManualCli = isPersonalNode && body.sourceOrigin === 'manual';
    const allowDirectPublish = isUserActor || isManualCli;
    const result = await submitSkillDraft(ctx, {
      teamId: actor.teamId,
      actorUserId: actor.userId,
      actorNodeId: actor.nodeId,
      actorNodeKind: actor.nodeKind,
      body,
      locale,
      allowDirectPublish,
      publishImmediately: allowDirectPublish && Boolean(body.publishImmediately),
      upsertBySlug: false,
      manualChannel: isManualCli || (isUserActor && body.sourceOrigin === 'manual'),
    });
    return reply.code(result.statusCode).send(result.body);
  };

  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/skills/drafts',
    (req, reply) => handleSubmitSkillDraft(req, reply, req.params.teamId),
  );
  app.post('/api/v1/connector/skills/drafts', (req, reply) => handleSubmitSkillDraft(req, reply));
}
