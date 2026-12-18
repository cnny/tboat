import { and, eq, inArray, or, sql } from 'drizzle-orm';
import {
  detectHighRiskSkillContent,
  hasMinimumRole,
  sanitizeKnowledgeText,
  scanKnowledgeSecrets,
  type Locale,
  type SecretFinding,
  type SkillDraftSubmitPayload,
  type SkillEnforcementMode,
} from '@tboat/protocol';
import type { DbTransaction } from '../db/index.js';
import { departmentMembers, departments, requirementStages, requirementTemplates, skills, skillVersions, teamMembers } from '../db/schema.js';
import { runDeterministicGate } from '../governance/structure-gate.js';
import { AppError, getTeamSettings, writeAuditLog } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { newId, sha256 } from '../lib/crypto.js';
import { tLocale, tServer } from '../lib/i18n.js';
import { serializeSkill, serializeSkillVersion } from '../lib/serializers.js';
import { embedMemoryDocument } from './embedding.js';
import { normalizeKnowledge } from './knowledge.js';
import { activePublishedSkill, checkSkillDependencies, skillDepartmentFilter } from './skill-access.js';
import {
  ensureBundleBlobsPersisted,
  insertSkillVersionFiles,
  prepareSkillBundle,
  validateSkillRequires,
} from './skill-bundles.js';

type SkillRow = typeof skills.$inferSelect;
type Version = typeof skillVersions.$inferSelect;

interface Submission {
  teamId: string;
  actorUserId: string;
  actorNodeId: string | null;
  actorNodeKind?: 'personal' | 'team_headless' | null;
  body: SkillDraftSubmitPayload;
  locale: Locale;
  automatic?: boolean;
  classificationOnly?: boolean;
  /**
   * Explicitly authorizes direct publication (subject to full governance + RBAC checks).
   * Never granted to `team_headless` nodes or automated/edge drafts.
   */
  allowDirectPublish?: boolean;
  publishImmediately?: boolean;
  /**
   * When true (`POST /api/v1/skills` and `upload-zip`), updates an existing active skill by slug.
   * When false (`/connector/skills/drafts`, `/teams/:teamId/skills/drafts`), honors explicit
   * `decision` and enforces `baseVersion` optimistic concurrency checks.
   */
  upsertBySlug?: boolean;
  /**
   * Selects manual-channel error copy, default changeSummary, and audit action without weakening
   * RBAC or optimistic concurrency controls.
   */
  manualChannel?: boolean;
}

export interface SkillReviewPolicyInput {
  content: string;
  enforcementMode: SkillEnforcementMode;
  departmentId: string | null;
  isAdmin: boolean;
  requireAdminReviewForCompanySkills: boolean;
  source?: 'autonomous' | 'pre_compact' | 'explicit';
  containsScripts?: boolean;
  scriptCount?: number;
  requireAdminReviewForScriptSkills?: boolean;
  extraHighRiskReasons?: ReadonlyArray<string>;
}

const POLICY_ONLY_REVIEW_REASONS = new Set([
  'mandatory_skill',
  'company_wide_admin_review_required',
  'company_wide_pre_compact',
]);

/**
 * Unified direct-publish review policy shared across HTTP (`POST /api/v1/skills`)
 * and MCP (`save_skill` / `update_skill`):
 * - High-risk content (`detectHighRiskSkillContent`) and executable script bundles
 *   (`containsScripts && requireAdminReviewForScriptSkills`) ALWAYS require draft review
 *   (even for team admins), enforcing explicit two-step approval via publish review.
 * - `mandatory` skills and company-wide skills (when `requireAdminReviewForCompanySkills`
 *   is enabled) can be directly published by admins (with audit logs), while members
 *   must submit a draft for admin review.
 * - Automated `pre_compact` company-wide proposals always land as drafts for review.
 */
export function computeSkillReviewReasons(params: SkillReviewPolicyInput): string[] {
  const reasons: string[] = [
    ...detectHighRiskSkillContent(params.content, { mode: 'markdown' }),
  ];
  if (params.extraHighRiskReasons) {
    for (const reason of params.extraHighRiskReasons) {
      if (!reasons.includes(reason)) {
        reasons.push(reason);
      }
    }
  }
  if (
    params.containsScripts &&
    (params.requireAdminReviewForScriptSkills ?? true)
  ) {
    reasons.push('contains_scripts');
  }
  if (params.enforcementMode === 'mandatory' && !params.isAdmin) {
    reasons.push('mandatory_skill');
  }
  const isCompanyWide = params.departmentId === null;
  if (isCompanyWide) {
    if (params.requireAdminReviewForCompanySkills && !params.isAdmin) {
      reasons.push('company_wide_admin_review_required');
    }
    if (params.source === 'pre_compact') {
      reasons.push('company_wide_pre_compact');
    }
  }
  return reasons;
}

function formatDirectPublishBlockedMessage(locale: Locale, reviewReasons: ReadonlyArray<string>): string {
  const mandatoryReviewReasons = reviewReasons.filter((r) => !POLICY_ONLY_REVIEW_REASONS.has(r));
  if (mandatoryReviewReasons.length > 0) {
    const onlyScripts =
      mandatoryReviewReasons.length === 1 && mandatoryReviewReasons[0] === 'contains_scripts';
    if (onlyScripts) {
      return tLocale(
        locale,
        'Direct publish blocked because this Skill Bundle contains executable scripts; submit a draft and approve it after reviewing the multi-file diff.',
        '该 Skill 包含可执行脚本，禁止跳过审核直接发布，请先提交草稿并在审核多文件 Diff 后发布。',
      );
    }
    const joined = mandatoryReviewReasons.join(', ');
    return tLocale(
      locale,
      `Direct publish blocked because this Skill contains high-risk operations or scripts (${joined}); submit a draft and approve it via review.`,
      `该 Skill 包含高危操作或脚本（${joined}），禁止跳过审核直接发布，请先提交草稿并在审核后发布。`,
    );
  }
  const policyLabels = reviewReasons.map((reason) => {
    if (reason === 'mandatory_skill') {
      return tLocale(locale, 'mandatory enforcement requires admin approval', '强制执行 Skill 需管理员审核');
    }
    if (reason === 'company_wide_admin_review_required') {
      return tLocale(locale, 'company-wide Skills require admin review', '全公司 Skill 已开启管理员审核');
    }
    return reason;
  });
  return tLocale(
    locale,
    `Direct publish blocked (${policyLabels.join('; ')}); submit a draft for admin review instead.`,
    `无法直接发布（${policyLabels.join('；')}），请提交草稿等待管理员审核。`,
  );
}

export function skillVersionConflict() {
  return new AppError(409, 'version_conflict', 'Skill 或待合并版本已变更，请重新核对');
}

// Serialize creation of new slugs and overlapping merges in one team's catalog.
export async function lockSkillCatalog(tx: DbTransaction, teamId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'skills:' + teamId}, 0))`);
}

export async function checkMergeSources(
  tx: DbTransaction,
  target: SkillRow,
  ids: string[],
  versions?: Record<string, number>,
  submittedAt?: Date,
) {
  if (!ids.length || ids.includes(target.id) || ids.length !== new Set(ids).size)
    throw new AppError(422, 'invalid_merge', '合并必须指定不同的来源 Skill');
  const sources = await tx.select({ skill: skills, version: skillVersions })
    .from(skills).innerJoin(skillVersions, and(
      eq(skillVersions.skillId, skills.id), eq(skillVersions.version, skills.currentVersion),
    ))
    .where(and(eq(skills.teamId, target.teamId), eq(skills.scope, target.scope),
      skillDepartmentFilter(target.departmentId),
      target.scope === 'private' ? eq(skills.ownerUserId, target.ownerUserId!) : undefined,
      inArray(skills.id, ids), activePublishedSkill(tx))).for('update');
  if (sources.length !== ids.length)
    throw new AppError(403, 'forbidden', '不能跨可见范围合并 Skill');
  for (const { skill, version } of sources) {
    if (skill.enforcementMode === 'mandatory' && target.enforcementMode !== 'mandatory')
      throw new AppError(422, 'mandatory_source', '请保留强制 Skill 为合并目标，避免取消必用流程');
    if (skill.status !== 'active' || !skill.publishedVersion || version.status === 'draft' ||
        (versions && skill.currentVersion !== versions[skill.id]) ||
        (submittedAt && version.createdAt > submittedAt)) throw skillVersionConflict();
  }
  return Object.fromEntries(sources.map(({ skill }) => [skill.id, skill.currentVersion]));
}

// The approved replacement must still run in stages which explicitly required a source.
export async function relinkMandatorySkills(tx: DbTransaction, target: SkillRow, sources: string[]) {
  if (target.scope !== 'team' || target.departmentId) return;
  const replace = (ids: string[]) => [...new Set(ids.map(id => sources.includes(id) ? target.id : id))];
  const stages = await tx.select().from(requirementStages).where(and(
    eq(requirementStages.teamId, target.teamId),
    or(...sources.map(id => sql`${requirementStages.mandatorySkillIds} @> ${JSON.stringify([id])}::jsonb`)),
  )).for('update');
  for (const stage of stages) {
    await tx.update(requirementStages).set({ mandatorySkillIds: replace(stage.mandatorySkillIds), updatedAt: new Date() })
      .where(eq(requirementStages.id, stage.id));
  }
  const templates = await tx.select().from(requirementTemplates).where(and(
    eq(requirementTemplates.teamId, target.teamId),
    or(...sources.map(id => sql`${requirementTemplates.stages} @> ${JSON.stringify([{ mandatorySkillIds: [id] }])}::jsonb`)),
  )).for('update');
  for (const template of templates) {
    await tx.update(requirementTemplates).set({
      stages: template.stages.map(stage => stage.mandatorySkillIds?.length
        ? { ...stage, mandatorySkillIds: replace(stage.mandatorySkillIds) } : stage),
      updatedAt: new Date(),
    }).where(eq(requirementTemplates.id, template.id));
  }
}

function sameSet(a: string[] = [], b: string[] = []) {
  return JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());
}

function sameLabels(a: Version['learning'], b: Version['learning']) {
  return sameSet(a?.domains, b?.domains) && sameSet(a?.tags, b?.tags) && sameSet(a?.actions, b?.actions);
}

function sameReferences(a: Version['learning'], b: Version['learning']) {
  return sameSet(a?.memoryIds, b?.memoryIds) && (a?.memoryIds ?? [])
    .every(id => a?.memoryFingerprints?.[id] === b?.memoryFingerprints?.[id]);
}

function response(skill: SkillRow, version: Version, statusCode = 201) {
  return {
    statusCode,
    body: { skill: serializeSkill(skill, version.status), version: serializeSkillVersion(version) },
  };
}

export async function submitSkillDraft(ctx: ServerContext, params: Submission): Promise<{
  statusCode: number;
  body: object;
}> {
  const {
    teamId,
    actorUserId,
    actorNodeId,
    actorNodeKind = null,
    locale,
    automatic,
    upsertBySlug = false,
    manualChannel = false,
  } = params;
  const isHeadlessNode = actorNodeKind === 'team_headless';
  const requestedDirectPublish = Boolean(params.publishImmediately);
  const canDirectPublish = Boolean(
    params.allowDirectPublish && requestedDirectPublish && !isHeadlessNode && !automatic,
  );
  let body = params.body;
  if (automatic && (!body.learning?.reason.trim() || manualChannel || requestedDirectPublish))
    throw new AppError(422, 'missing_basis', '自动提议需说明已验证的工作方法或纠正依据');
  if (!automatic && body.learning)
    throw new AppError(422, 'invalid_source', '学习依据只能由已绑定会话提交');
  if (isHeadlessNode && (requestedDirectPublish || body.publishImmediately)) {
    throw new AppError(
      403,
      'forbidden',
      tLocale(
        locale,
        'Shared team_headless nodes cannot directly publish skills; submit a draft for review.',
        '共享 team_headless 节点不能直接发布 Skill，请提交草稿等待审核。',
      ),
    );
  }
  if (body.scope === 'private') {
    throw new AppError(
      400,
      'private_local_only',
      'Personal/private skills are stored locally on your device and are not uploaded to the team server.',
    );
  }
  const departmentId = body.departmentId ?? null;
  if (departmentId && body.scope !== 'team')
    throw new AppError(422, 'scope_mismatch', '个人 Skill 不能指定部门');
  if (departmentId && isHeadlessNode) {
    throw new AppError(
      403,
      'forbidden',
      tLocale(
        locale,
        'Shared team_headless nodes cannot submit department-scoped skills.',
        '共享 team_headless 节点不能提交部门级 Skill。',
      ),
    );
  }

  // Unified L0+L1 sanitization honoring team allowedEmailDomains BEFORE structure gate & DB persistence.
  const preTeamSettings = await getTeamSettings(ctx.db, teamId);
  const sanitizeOpts = { allowedEmailDomains: preTeamSettings.allowedEmailDomains };
  const l0Findings: SecretFinding[] = [];
  const sanitizeStr = (value: string): string => {
    const res = sanitizeKnowledgeText(value, sanitizeOpts);
    if (res.blocked) {
      l0Findings.push(...res.secretFindings);
      return value;
    }
    return res.text;
  };
  const sanitizeArr = (values: string[] | undefined): string[] | undefined =>
    values?.map((v) => sanitizeStr(v).trim()).filter(Boolean);

  body = {
    ...body,
    name: sanitizeStr(body.name),
    description: sanitizeStr(body.description),
    ...(body.changeSummary !== undefined
      ? { changeSummary: body.changeSummary === null ? null : sanitizeStr(body.changeSummary) }
      : {}),
    ...(body.domains !== undefined ? { domains: sanitizeArr(body.domains) } : {}),
    ...(body.tags !== undefined ? { tags: sanitizeArr(body.tags) } : {}),
    ...(body.actions !== undefined ? { actions: sanitizeArr(body.actions) } : {}),
    ...(body.learning
      ? {
          learning: {
            ...body.learning,
            reason: sanitizeStr(body.learning.reason),
            domains: sanitizeArr(body.learning.domains) ?? [],
            tags: sanitizeArr(body.learning.tags) ?? [],
            actions: sanitizeArr(body.learning.actions) ?? [],
          },
        }
      : {}),
  };

  // Authoritative multi-file bundle validation, blob resolution, L0/L1 sanitization & L2 risk scan
  const preparedBundle = await prepareSkillBundle(ctx.db, {
    teamId,
    rootContent: body.content,
    bundleFilesInput: body.bundleFiles,
    declaredBundleHash: body.bundleHash,
    explicitRequires: body.requires,
    allowedEmailDomains: preTeamSettings.allowedEmailDomains,
  });

  body = {
    ...body,
    content: preparedBundle.rootContent,
  };

  // Single-pass L0 secret scan across metadata + all bundle text/script files + slug
  const slugFindings = scanKnowledgeSecrets(body.slug, { mode: 'plain' });
  const allSecretFindings = [
    ...l0Findings,
    ...preparedBundle.secretFindings,
    ...slugFindings,
  ];
  const gateReport = runDeterministicGate(body, locale, {
    precomputedSecretFindings: allSecretFindings,
  });
  if (!gateReport.passed) {
    const secret = !gateReport.secretScanPassed;
    const messageKey = secret
      ? manualChannel ? 'skills.secret_detected_submit' : 'skills.secret_detected_draft'
      : manualChannel ? 'skills.structure_gate_failed' : 'skills.structure_gate_failed_draft';
    return { statusCode: 422, body: {
      error: secret ? 'secret_scan_failed' : 'structure_gate_failed',
      message: tServer(locale, messageKey),
      gateReport,
      ...(secret ? { findings: gateReport.secretFindings } : {}),
    } };
  }

  const contentHash = preparedBundle.rootContentHash;
  const name = body.name.trim();
  const description = body.description.trim();
  return ctx.db.transaction(async tx => {
    const [actor] = await tx.select({ role: teamMembers.role }).from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, actorUserId), eq(teamMembers.status, 'active'))).for('share');
    if (!actor || !hasMinimumRole(actor.role, 'member'))
      throw new AppError(403, 'forbidden', tServer(locale, 'skills.viewer_cannot_submit_draft'));
    const teamSettings = await getTeamSettings(tx, teamId);
    // Shared team_headless nodes never carry their registering admin's interactive privileges.
    const isAdmin = isHeadlessNode ? false : hasMinimumRole(actor.role, 'admin');

    if (departmentId) {
      const [department] = await tx.select({ id: departments.id }).from(departments)
        .where(and(eq(departments.teamId, teamId), eq(departments.id, departmentId))).for('share');
      if (!department) throw new AppError(404, 'department_not_found', '部门不存在');
      // Any node-authenticated submission (even by a personal node of a team admin) must belong to the department.
      if (automatic || actorNodeId !== null || !isAdmin) {
        const [member] = await tx.select({ id: departmentMembers.id }).from(departmentMembers)
          .where(and(eq(departmentMembers.teamId, teamId), eq(departmentMembers.departmentId, departmentId),
            eq(departmentMembers.userId, actorUserId))).for('share');
        if (!member) throw new AppError(403, 'forbidden', '只能提交自己所在部门的 Skill');
      }
    }

    await lockSkillCatalog(tx, teamId);
    const unchanged = (skill: SkillRow, version: Version) => response(skill, version, 200);
    const [target] = await tx.select().from(skills).where(and(eq(skills.teamId, teamId),
      body.targetSkillId
        ? eq(skills.id, body.targetSkillId)
        : and(eq(skills.slug, body.slug), eq(skills.status, 'active')))).for('update');
    if (body.targetSkillId && !target)
      throw new AppError(404, 'skill_not_found', tServer(locale, 'skills.not_found'));
    if (target && target.departmentId !== departmentId)
      throw new AppError(403, 'scope_mismatch', '不能跨部门或可见范围修改 Skill');
    if (target && (target.scope !== body.scope || target.slug !== body.slug ||
        (target.scope === 'private' && target.ownerUserId !== actorUserId)))
      throw new AppError(403, 'forbidden', tServer(locale, 'skills.private_edit_forbidden'));

    const decision = upsertBySlug ? (target ? 'update' : 'create') : body.decision;
    const merge = decision === 'merge';
    const ids = body.mergeSourceSkillIds;
    const [latest] = target ? await tx.select().from(skillVersions).where(and(
      eq(skillVersions.skillId, target.id), eq(skillVersions.version, target.currentVersion),
    )) : [];
    const [published] = target?.publishedVersion ? await tx.select().from(skillVersions).where(and(
      eq(skillVersions.skillId, target.id), eq(skillVersions.version, target.publishedVersion),
    )) : [];
    const checkUnpublished = (v: Version) => {
      if (!v.publishedAt && v.createdByUserId !== actorUserId && !isAdmin)
        throw skillVersionConflict();
    };
    if (latest) checkUnpublished(latest);
    const effectiveCurrentEnforcement: SkillEnforcementMode | null = target
      ? target.enforcementMode === 'mandatory' ||
        latest?.enforcementMode === 'mandatory' ||
        published?.enforcementMode === 'mandatory'
        ? 'mandatory'
        : latest?.enforcementMode ?? target.enforcementMode
      : null;
    if (!isAdmin && effectiveCurrentEnforcement === 'mandatory' && body.enforcementMode === 'optional') {
      throw new AppError(
        403,
        'forbidden',
        tLocale(
          locale,
          'Only team admins can downgrade a mandatory skill to optional.',
          '仅团队管理员可将强制执行 Skill 降级为可选。',
        ),
      );
    }
    const effectiveEnforcement: SkillEnforcementMode =
      effectiveCurrentEnforcement === 'mandatory' || body.enforcementMode === 'mandatory'
        ? 'mandatory'
        : body.enforcementMode;
    if (canDirectPublish && body.scope === 'team') {
      const reviewReasons = computeSkillReviewReasons({
        content: body.content,
        enforcementMode: effectiveEnforcement,
        departmentId,
        isAdmin,
        requireAdminReviewForCompanySkills: teamSettings.requireAdminReviewForCompanySkills,
        containsScripts: preparedBundle.containsScripts,
        scriptCount: preparedBundle.scriptCount,
        requireAdminReviewForScriptSkills: teamSettings.requireAdminReviewForScriptSkills,
        extraHighRiskReasons: preparedBundle.highRiskReasons,
      });
      if (reviewReasons.length > 0) {
        return {
          statusCode: 403,
          body: {
            error: 'direct_publish_requires_review',
            message: formatDirectPublishBlockedMessage(locale, reviewReasons),
            reviewReasons,
          },
        };
      }
    }
    if (params.classificationOnly && (!published || published.content !== body.content ||
        target.name !== name || target.description !== description)) throw skillVersionConflict();
    let learning = body.learning ?? published?.learning ?? null;
    if (body.learning || body.domains || body.tags || body.actions) {
      const labels = await normalizeKnowledge(tx, teamId, {
        domains: body.domains ?? learning?.domains ?? [],
        tags: body.tags ?? learning?.tags ?? [],
        actions: body.actions ?? learning?.actions ?? published?.learning?.actions ?? [],
      });
      if (params.classificationOnly && published?.learning) {
        for (const field of ['domains', 'tags', 'actions'] as const) {
          const existing = published.learning[field];
          if (existing?.length) labels[field] = existing;
        }
      }
      // Label edits on a published procedure keep its evidence, trigger and provenance.
      learning = {
        ...(learning ?? {
          memoryIds: [], feedbackIds: [], mergeVersions: {},
          trigger: target ? 'improvement' : 'reusable_workflow',
          reason: body.changeSummary?.trim() || tServer(locale,
            target ? 'skills.change_summary_manual_update' : 'skills.change_summary_initial_create'),
        }),
        ...labels,
      };
    }

    // Retries of a model proposal do not create another draft or resurrect a rejection.
    if (automatic && target && latest && latest.contentHash === contentHash &&
        (latest.bundleHash ?? null) === preparedBundle.bundleHash &&
        latest.name === name &&
        latest.description === description && sameLabels(latest.learning, learning) &&
        sameReferences(latest.learning, learning) &&
        sameSet(latest.mergedSkillIds, ids) &&
        ids.every(id => latest.learning?.mergeVersions[id] === learning?.mergeVersions[id]) &&
        sameSet(latest.targetAgents, body.targetAgents) &&
        latest.enforcementMode === body.enforcementMode) {
      return unchanged(target, latest);
    }
    const buildVersionConflict = (t: SkillRow, baseVersion: number) => ({
      statusCode: 409,
      body: {
        error: 'version_conflict',
        message: tServer(locale, 'skills.version_conflict', {
          slug: t.slug,
          currentVersion: t.currentVersion,
          baseVersion,
        }),
        latestSkill: {
          id: t.id,
          slug: t.slug,
          name: latest?.name ?? t.name,
          version: t.currentVersion,
          content: latest?.content ?? t.content ?? '',
          contentHash: latest?.contentHash ?? t.contentHash ?? sha256(''),
        },
      },
    });
    const hasExplicitBaseVersion =
      body.baseVersion !== undefined && body.baseVersion !== null;
    if (target && hasExplicitBaseVersion && target.currentVersion !== body.baseVersion) {
      return buildVersionConflict(target, body.baseVersion!);
    }
    if (target && !upsertBySlug && !manualChannel && target.currentVersion !== (body.baseVersion ?? 0)) {
      return buildVersionConflict(target, body.baseVersion ?? 0);
    }
    if (target && !upsertBySlug && decision === 'create') {
      return buildVersionConflict(target, body.baseVersion ?? 0);
    }
    if (target && target.status !== 'active') throw skillVersionConflict();
    if ((decision === 'create') !== !target || (!target && (body.baseVersion || body.targetSkillId)) ||
        (!merge && ids.length)) throw skillVersionConflict();
    if (automatic) {
      if (target ? !published || !body.targetSkillId || body.enforcementMode !== target.enforcementMode ||
          !sameSet(body.targetAgents, target.targetAgents) : body.enforcementMode !== 'optional')
        throw new AppError(403, 'forbidden', '自动提议不能改变适用的 Agent 或强制执行设置');
      if (!target) {
        // Exact duplicate submitted under a different slug. Semantic overlap is decided by the agent.
        const [match] = await tx.select({ skill: skills, version: skillVersions }).from(skills)
          .innerJoin(skillVersions, and(eq(skillVersions.skillId, skills.id),
            eq(skillVersions.version, skills.currentVersion)))
          .where(and(eq(skills.teamId, teamId), eq(skills.scope, body.scope),
            skillDepartmentFilter(departmentId),
            body.scope === 'private' ? eq(skills.ownerUserId, actorUserId) : undefined,
            eq(skillVersions.contentHash, contentHash), eq(skills.status, 'active'))).limit(1);
        if (match) {
          checkUnpublished(match.version);
          return unchanged(match.skill, match.version);
        }
      }
    }
    if (merge) {
      const mergeVersions = await checkMergeSources(tx, { ...target, enforcementMode: body.enforcementMode }, ids, body.learning?.mergeVersions);
      if (learning) learning = { ...learning, mergeVersions };
    }

    // Ordinary model drafts may only auto-publish a private label edit.
    const labelsOnly = automatic && decision === 'update' && target?.scope === 'private' &&
      published && target.contentHash === contentHash && published.content === body.content &&
      target.name === name && target.description === description &&
      sameReferences(published.learning, learning) && !sameLabels(published.learning, learning);
    const publish = Boolean(canDirectPublish || labelsOnly);

    // Cross-skill dependency scope, existence, version constraint & 3-color DFS cycle check
    await validateSkillRequires(tx, {
      teamId,
      skillSlug: body.slug,
      skillScope: body.scope,
      departmentId,
      actorUserId,
      requires: preparedBundle.requires,
      mode: publish ? 'publish' : 'draft',
    });

    // Ensure all content-addressed blobs exist in tenant storage before linking version files
    await ensureBundleBlobsPersisted(
      tx,
      teamId,
      actorUserId,
      preparedBundle.blobsToPersist,
    );

    const now = new Date();
    const nextVersion = (target?.currentVersion ?? 0) + 1;
    const fields = { name, description, enforcementMode: body.enforcementMode, targetAgents: body.targetAgents };
    const embeddingJson = await embedMemoryDocument({
      title: `${name} — ${description}`,
      content: body.content,
      tags: [
        ...(learning?.domains ?? []),
        ...(learning?.tags ?? []),
        ...(learning?.actions ?? []),
      ],
    });
    const bundleSummary = {
      bundleHash: preparedBundle.bundleHash,
      fileCount: preparedBundle.fileCount,
      totalSizeBytes: preparedBundle.totalSizeBytes,
      containsScripts: preparedBundle.containsScripts,
      scriptCount: preparedBundle.scriptCount,
      subSkills: preparedBundle.subSkills,
      requires: preparedBundle.requires,
    };
    const publication = publish ? {
      ...fields,
      ...bundleSummary,
      publishedVersion: nextVersion,
      content: body.content,
      contentHash,
      embeddingJson,
      urgentSyncAt: null,
    } : {};
    // Rolling draft: atomically supersede any prior pending draft for this skill so drafts never deadlock.
    if (target) {
      await tx.update(skillVersions)
        .set({ status: 'superseded' })
        .where(and(eq(skillVersions.skillId, target.id), eq(skillVersions.status, 'draft')));
    }
    if (publish && published) await tx.update(skillVersions)
      .set({ status: 'superseded' }).where(eq(skillVersions.id, published.id));

    const [skill] = target
      ? await tx.update(skills).set({ ...publication, currentVersion: nextVersion, updatedAt: now })
          .where(eq(skills.id, target.id)).returning()
      : await tx.insert(skills).values({
          id: newId(), teamId, ownerUserId: actorUserId, scope: body.scope, departmentId, slug: body.slug,
          ...fields, ...publication, embeddingJson, currentVersion: nextVersion,
        }).returning();
    const [version] = await tx.insert(skillVersions).values({
      id: newId(), teamId, skillId: skill.id, version: nextVersion, baseVersion: nextVersion - 1,
      decision, ...fields, status: publish ? 'published' : 'draft', content: body.content, contentHash,
      ...bundleSummary,
      bundleFiles: preparedBundle.files,
      sourceSessionId: body.sourceSessionId ?? null, sourceTaskId: body.sourceTaskId ?? null,
      sourceNodeId: params.classificationOnly ? published?.sourceNodeId : actorNodeId,
      mergedSkillIds: ids, createdByUserId: actorUserId,
      reviewedByUserId: publish && manualChannel ? actorUserId : null, publishedAt: publish ? now : null,
      changeSummary: manualChannel
        ? body.changeSummary?.trim() || tServer(locale, target ? 'skills.change_summary_manual_update' : 'skills.change_summary_initial_create')
        : body.changeSummary?.trim() || body.learning?.reason || null,
      gateReport, learning,
    }).returning();
    await insertSkillVersionFiles(tx, teamId, version.id, preparedBundle.files);
    if (skill.scope === 'team' && learning?.memoryIds.length)
      await checkSkillDependencies(tx, version.id);

    const action = manualChannel
      ? publish ? target ? 'skill.published' : 'skill.created_and_published' : 'skill.draft_created'
      : labelsOnly ? 'skill.labels_updated' : 'skill.edge_draft_submitted';
    await writeAuditLog(tx, {
      teamId, actorUserId, actorNodeId, action, resourceType: 'skill', resourceId: skill.id,
      metadata: {
        slug: skill.slug,
        scope: skill.scope,
        enforcementMode: skill.enforcementMode,
        decision,
        version: nextVersion,
        baseVersion: nextVersion - 1,
        automatic: !!automatic,
        containsScripts: preparedBundle.containsScripts,
        scriptCount: preparedBundle.scriptCount,
        bundleHash: preparedBundle.bundleHash,
        scriptFiles: preparedBundle.scriptFiles,
        selfReviewed: Boolean(publish && manualChannel),
      },
    });
    return response(skill, version);
  });
}
