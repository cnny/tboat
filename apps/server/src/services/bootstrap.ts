import {
  DEFAULT_LOCALE,
  isValidCompanyCode,
  type Locale,
  type RequirementTemplateStageDef,
} from '@tboat/protocol';
import { eq, sql } from 'drizzle-orm';
import type { Database, DbExecutor } from '../db/index.js';
import {
  memories,
  memoryRevisions,
  messages,
  requirementStages,
  requirementTemplates,
  requirements,
  sessionMembers,
  sessionMembershipIntervals,
  sessions,
  skillVersions,
  skills,
  sprints,
  teamMembers,
  teams,
} from '../db/schema.js';
import { newId, sha256, slugify } from '../lib/crypto.js';
import { tLocale, tServer } from '../lib/i18n.js';
import { runDeterministicGate } from '../governance/structure-gate.js';
import { embedMemoryDocument } from './embedding.js';
import { insertMemoryWithShortId } from './memory-governance.js';

function formatIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function buildStarterRequirementTemplates(locale: Locale): Array<{
  name: string;
  description: string;
  stages: RequirementTemplateStageDef[];
}> {
  return [
    {
      name: tLocale(locale, 'Full-Stack Feature', '全栈功能迭代'),
      description: tLocale(
        locale,
        'Design → Backend and Frontend in parallel → QA',
        '方案设计 → 前后端并行开发 → 联调测试',
      ),
      stages: [
        {
          name: tLocale(locale, 'Design', '方案设计'),
          stepIndex: 0,
          assigneeUserId: null,
          mandatorySkillIds: [],
          handoffPromptHint: tLocale(
            locale,
            'Summarize API contract, data schema changes, and edge cases.',
            '整理接口契约、数据结构变更与关键边界条件。',
          ),
        },
        {
          name: tLocale(locale, 'Backend', '后端开发'),
          stepIndex: 1,
          dependsOnPositions: [0],
          assigneeUserId: null,
          mandatorySkillIds: [],
          handoffPromptHint: tLocale(
            locale,
            'List REST/WS endpoints, error codes, migrations, and verification steps.',
            '列出 REST/WS 接口、错误码、数据迁移与验证方式。',
          ),
        },
        {
          name: tLocale(locale, 'Frontend', '前端开发'),
          stepIndex: 2,
          dependsOnPositions: [0],
          assigneeUserId: null,
          mandatorySkillIds: [],
          handoffPromptHint: tLocale(
            locale,
            'Summarize UI entry points, states handled, and verification notes.',
            '说明页面入口、交互状态覆盖与联调注意事项。',
          ),
        },
        {
          name: tLocale(locale, 'QA', '联调测试'),
          stepIndex: 3,
          dependsOnPositions: [1, 2],
          assigneeUserId: null,
          mandatorySkillIds: [],
          handoffPromptHint: tLocale(
            locale,
            'Record test matrix, regression scope, and release readiness.',
            '记录测试用例覆盖、回归范围与上线确认结论。',
          ),
        },
      ],
    },
    {
      name: tLocale(locale, 'Bugfix Flow', '缺陷排查修复'),
      description: tLocale(
        locale,
        'Fast issue resolution flow: Investigate → Fix → Verify',
        '快速缺陷闭环流程：排查定位 → 代码修复 → 回归验证',
      ),
      stages: [
        {
          name: tLocale(locale, 'Investigate', '排查定位'),
          stepIndex: 0,
          assigneeUserId: null,
          mandatorySkillIds: [],
          handoffPromptHint: tLocale(
            locale,
            'Document reproduction steps, root cause, and impacted modules.',
            '记录复现路径、根因分析与影响范围。',
          ),
        },
        {
          name: tLocale(locale, 'Fix', '代码修复'),
          stepIndex: 1,
          assigneeUserId: null,
          mandatorySkillIds: [],
          handoffPromptHint: tLocale(
            locale,
            'Summarize code diff, regression tests added, and rollout notes.',
            '说明修复改动、补充回归测试与发布注意事项。',
          ),
        },
        {
          name: tLocale(locale, 'Verify', '回归验证'),
          stepIndex: 2,
          assigneeUserId: null,
          mandatorySkillIds: [],
          handoffPromptHint: tLocale(
            locale,
            'Confirm reproduction no longer occurs and no side effects remain.',
            '确认原问题不再复现且无副作用。',
          ),
        },
      ],
    },
    {
      name: tLocale(locale, 'Solo Quick Task', '单人快速任务'),
      description: tLocale(
        locale,
        'Lightweight 3-stage flow for solo developers and quick iterations: Plan → Build → Ship',
        '适合独立开发者或小型迭代的轻量三段流程：规划拆解 → 编码实现 → 自测交付',
      ),
      stages: [
        {
          name: tLocale(locale, 'Plan', '规划拆解'),
          stepIndex: 0,
          assigneeFromOwner: true,
          assigneeUserId: null,
          mandatorySkillIds: [],
          handoffPromptHint: null,
        },
        {
          name: tLocale(locale, 'Build', '编码实现'),
          stepIndex: 1,
          assigneeFromOwner: true,
          dependsOnPositions: [0],
          assigneeUserId: null,
          mandatorySkillIds: [],
          handoffPromptHint: null,
        },
        {
          name: tLocale(locale, 'Ship', '自测交付'),
          stepIndex: 2,
          assigneeFromOwner: true,
          dependsOnPositions: [1],
          assigneeUserId: null,
          mandatorySkillIds: [],
          handoffPromptHint: null,
        },
      ],
    },
  ];
}

/**
 * Seeds the 3 built-in editable starter requirement templates ONCE per team.
 * Sets `teams.default_templates_seeded = true` so if the team later deletes all
 * templates, they stay deleted and are never re-created.
 */
export async function seedStarterRequirementTemplatesTx(
  db: DbExecutor,
  params: {
    teamId: string;
    actorUserId?: string | null;
    locale?: Locale;
  },
): Promise<{ seeded: boolean; count: number }> {
  const locale = params.locale ?? DEFAULT_LOCALE;
  const [teamRow] = await db
    .select({
      id: teams.id,
      defaultTemplatesSeeded: teams.defaultTemplatesSeeded,
    })
    .from(teams)
    .where(eq(teams.id, params.teamId))
    .limit(1)
    .for('update');

  if (!teamRow || teamRow.defaultTemplatesSeeded) {
    return { seeded: false, count: 0 };
  }

  const [countRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(requirementTemplates)
    .where(eq(requirementTemplates.teamId, params.teamId));

  const existingCount = Number(countRow?.count ?? 0);
  const now = new Date();

  await db
    .update(teams)
    .set({ defaultTemplatesSeeded: true, updatedAt: now })
    .where(eq(teams.id, params.teamId));

  if (existingCount > 0) {
    return { seeded: false, count: 0 };
  }

  const starters = buildStarterRequirementTemplates(locale);
  for (let i = 0; i < starters.length; i++) {
    const tpl = starters[i];
    // Preserve deterministic display ordering (Full-Stack -> Bugfix -> Solo)
    const ts = new Date(now.getTime() - i * 1000);
    await db.insert(requirementTemplates).values({
      id: newId(),
      teamId: params.teamId,
      name: tpl.name,
      description: tpl.description,
      stages: tpl.stages,
      createdByUserId: params.actorUserId ?? null,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  return { seeded: true, count: starters.length };
}

export async function ensureStarterRequirementTemplatesSeeded(
  db: Database,
  params: {
    teamId: string;
    actorUserId?: string | null;
    locale?: Locale;
  },
): Promise<boolean> {
  const [quick] = await db
    .select({ defaultTemplatesSeeded: teams.defaultTemplatesSeeded })
    .from(teams)
    .where(eq(teams.id, params.teamId))
    .limit(1);
  if (!quick || quick.defaultTemplatesSeeded) {
    return false;
  }
  const { seeded } = await db.transaction(async (tx) =>
    seedStarterRequirementTemplatesTx(tx, params),
  );
  return seeded;
}

export async function createDefaultSprintForTeam(
  db: DbExecutor,
  teamId: string,
  ownerUserId: string | null,
  locale: Locale = DEFAULT_LOCALE,
  options?: { name?: string; goal?: string },
) {
  const now = new Date();
  const end = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
  const sprintName =
    options?.name?.trim() || tLocale(locale, 'Current Sprint', '当前迭代');
  const sprintGoal =
    options?.goal?.trim() ||
    tLocale(
      locale,
      'Default active iteration cycle for requirement collaboration',
      '默认活跃迭代周期，用于需求排期与多阶段协同推进',
    );

  const [sprint] = await db
    .insert(sprints)
    .values({
      id: newId(),
      teamId,
      name: sprintName,
      goal: sprintGoal,
      status: 'active',
      startDate: formatIsoDate(now),
      endDate: formatIsoDate(end),
      createdByUserId: ownerUserId,
    })
    .returning();

  return sprint;
}

function deriveCompanyCode(candidate: string, fallbackSlug: string): string {
  const normalized = candidate
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (normalized.length >= 3 && isValidCompanyCode(normalized)) {
    return normalized;
  }
  const base = (normalized || fallbackSlug || 'org')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 18) || 'org';
  const suffix = newId().replace(/-/g, '').slice(0, 6).toLowerCase();
  const combined = `${base}-${suffix}`.slice(0, 32).replace(/-+$/, '');
  return isValidCompanyCode(combined) ? combined : `org-${suffix}`;
}

export async function createTeamWithDefaultSprint(
  db: DbExecutor,
  params: {
    ownerUserId: string;
    teamName?: string;
    slug?: string;
    companyCode?: string;
    seedWelcomeData?: boolean;
    locale?: Locale;
  },
) {
  const locale = params.locale ?? DEFAULT_LOCALE;
  const resolvedTeamName =
    params.teamName?.trim() || tServer(locale, 'bootstrap.default_team_name');

  let teamSlug = slugify(params.slug ?? resolvedTeamName, 'team');
  const existingSlug = await db
    .select({ id: teams.id })
    .from(teams)
    .where(eq(teams.slug, teamSlug))
    .limit(1);
  if (existingSlug.length > 0) {
    teamSlug = `${teamSlug}-${newId().slice(0, 6)}`;
  }

  let companyCode = params.companyCode
    ? params.companyCode.trim().toLowerCase()
    : deriveCompanyCode(params.slug ?? resolvedTeamName, teamSlug);
  const existingCode = await db
    .select({ id: teams.id })
    .from(teams)
    .where(eq(teams.companyCode, companyCode))
    .limit(1);
  if (existingCode.length > 0) {
    companyCode = deriveCompanyCode(`${companyCode.slice(0, 20)}-${newId().slice(0, 6)}`, teamSlug);
  }

  const teamId = newId();
  const [team] = await db
    .insert(teams)
    .values({
      id: teamId,
      name: resolvedTeamName,
      slug: teamSlug,
      companyCode,
      status: 'active',
    })
    .returning();

  await db.insert(teamMembers).values({
    id: newId(),
    teamId,
    userId: params.ownerUserId,
    role: 'owner',
    status: 'active',
  });

  const sprint = await createDefaultSprintForTeam(
    db,
    teamId,
    params.ownerUserId,
    locale,
  );

  await seedStarterRequirementTemplatesTx(db, {
    teamId,
    actorUserId: params.ownerUserId,
    locale,
  });

  if (params.seedWelcomeData) {
    // 1. Starter optional team Skill
    const starterSkillName = tServer(locale, 'bootstrap.starter_skill_name');
    const starterSkillDescription = tServer(
      locale,
      'bootstrap.starter_skill_description',
    );
    const starterContent = tServer(locale, 'bootstrap.starter_skill_content');
    const gateReport = runDeterministicGate(
      {
        slug: 'tboat-engineering-workflow',
        name: starterSkillName,
        description: starterSkillDescription,
        content: starterContent,
      },
      locale,
    );
    const contentHash = sha256(starterContent);
    const starterSkillId = newId();
    const now = new Date();

    await db.insert(skills).values({
      id: starterSkillId,
      teamId,
      ownerUserId: params.ownerUserId,
      slug: 'tboat-engineering-workflow',
      name: starterSkillName,
      description: starterSkillDescription,
      scope: 'team',
      enforcementMode: 'optional',
      targetAgents: ['codex', 'antigravity'],
      status: 'active',
      currentVersion: 1,
      publishedVersion: 1,
      contentHash,
      content: starterContent,
      useCount: 0,
    });

    await db.insert(skillVersions).values({
      id: newId(),
      teamId,
      skillId: starterSkillId,
      version: 1,
      baseVersion: 0,
      status: 'published',
      decision: 'create',
      name: starterSkillName,
      description: starterSkillDescription,
      content: starterContent,
      contentHash,
      targetAgents: ['codex', 'antigravity'],
      enforcementMode: 'optional',
      createdByUserId: params.ownerUserId,
      reviewedByUserId: params.ownerUserId,
      changeSummary: tServer(locale, 'bootstrap.starter_skill_change_summary'),
      gateReport,
      publishedAt: now,
    });

    // 2. Starter company memory (with local 384d embedding)
    const starterMemTitle = tServer(locale, 'bootstrap.starter_memory_title');
    const starterMemContent = tServer(locale, 'bootstrap.starter_memory_content');
    const starterMemTags = ['architecture', 'zero-llm', 'byos'];
    const starterEmbedding = await embedMemoryDocument({
      title: starterMemTitle,
      content: starterMemContent,
      tags: starterMemTags,
    });
    const starterMem = await insertMemoryWithShortId(db, {
      teamId,
      ownerUserId: params.ownerUserId,
      scope: 'company',
      category: 'architecture',
      status: 'active',
      title: starterMemTitle,
      content: starterMemContent,
      tags: starterMemTags,
      confidence: 0.9,
      corroborationCount: 1,
      relatedPaths: [],
      version: 1,
      autoExtracted: false,
      sourceType: 'manual',
      promotedFromIds: [],
      embeddingJson: starterEmbedding,
    });
    const starterMemId = starterMem.id;
    await db.insert(memoryRevisions).values({
      id: newId(),
      memoryId: starterMemId,
      teamId,
      version: 1,
      title: starterMemTitle,
      content: starterMemContent,
      tags: starterMemTags,
      relatedPaths: [],
      status: 'active',
      confidence: 0.9,
      corroborationCount: 1,
      changeAction: 'created',
      changeReason: 'Starter architecture convention',
      actorUserId: params.ownerUserId,
    });

    // 3. Welcome requirement + pinned requirement group chat + initial active stage + linked 1v1 session
    const requirementId = newId();
    const stageId = newId();
    const sessionId = newId();
    const groupSessionId = newId();
    const welcomeReqTitle = tLocale(
      locale,
      'Welcome to TBoat: Connect Your Local Codex / Antigravity Node',
      '欢迎使用 TBoat：接入本机 Codex / Antigravity 节点',
    );
    const welcomePrd = tLocale(
      locale,
      'Connect your local Codex / Antigravity CLI node, bind your local repository in the Desktop Workbench, and collaborate across parallel requirement stages with automated handoff documents.',
      '接入本机 Codex / Antigravity 节点，在桌面工作台绑定自己的本地仓库目录，通过自定义并行阶段与交接文档驱动团队协同研发。',
    );
    const stageName = tLocale(locale, 'Setup', '接入准备');

    await db.insert(requirements).values({
      id: requirementId,
      teamId,
      sprintId: sprint.id,
      code: 'REQ-1',
      title: welcomeReqTitle,
      prdContent: welcomePrd,
      prdLinks: [],
      boardStatus: 'in_progress',
      priority: 'medium',
      ownerUserId: params.ownerUserId,
      position: 0,
      createdByUserId: params.ownerUserId,
    });

    await db.insert(requirementStages).values({
      id: stageId,
      requirementId,
      teamId,
      name: stageName,
      position: 0,
      status: 'active',
      assigneeUserId: params.ownerUserId,
      assigneeUserIds: [params.ownerUserId],
      mandatorySkillIds: [],
    });

    await db.insert(sessions).values({
      id: groupSessionId,
      teamId,
      requirementId,
      requirementStageId: null,
      tabOrder: 0,
      title: `[REQ-1] ${welcomeReqTitle} · ${tLocale(locale, 'Group Chat', '需求沟通')}`.slice(0, 200),
      mode: 'group',
      sessionKind: 'requirement_group',
      pinned: true,
      triggerMode: 'mention_only',
      executionMode: 'distributed_local',
      status: 'active',
      createdByUserId: params.ownerUserId,
      activeNodeId: null,
      activeAgentKind: 'codex',
      privateKnowledgeAllowed: false,
      latestMessageSeq: 1,
    });
    await db
      .update(requirements)
      .set({ groupSessionId })
      .where(eq(requirements.id, requirementId));

    await db.insert(sessionMembers).values({
      id: newId(),
      teamId,
      sessionId: groupSessionId,
      userId: params.ownerUserId,
    });
    await db.insert(sessionMembershipIntervals).values({
      id: newId(),
      teamId,
      sessionId: groupSessionId,
      userId: params.ownerUserId,
    });
    await db.insert(messages).values({
      id: newId(),
      teamId,
      sessionId: groupSessionId,
      seq: 1,
      authorType: 'system',
      authorDisplayName: tServer(locale, 'system.tboat_system'),
      messageKind: 'system',
      content: tLocale(
        locale,
        `[REQ-1] Requirement group chat initialized for "${welcomeReqTitle}". Mention @bot to collaborate.`,
        `[REQ-1] 需求沟通已自动创建：「${welcomeReqTitle}」。可 @TBoat 助手 进行协作。`,
      ),
      mentions: [],
      mentionedUserIds: [],
      mentionTargets: [],
      transitionPayload: {
        transitionKind: 'requirement_created',
        requirementId,
        requirementCode: 'REQ-1',
        requirementTitle: welcomeReqTitle,
        nextBoardStatus: 'in_progress',
        actorUserId: params.ownerUserId,
      },
      metadata: { systemType: 'requirement_group_initialized', requirementId, locale },
    });

    await db.insert(sessions).values({
      id: sessionId,
      teamId,
      requirementId,
      requirementStageId: stageId,
      tabOrder: 0,
      title: welcomeReqTitle,
      mode: 'direct',
      sessionKind: 'standard',
      pinned: false,
      triggerMode: 'auto',
      executionMode: 'node_dispatch',
      status: 'active',
      createdByUserId: params.ownerUserId,
      activeAgentKind: 'codex',
      privateKnowledgeAllowed: true,
      latestMessageSeq: 1,
    });

    await db.insert(sessionMembers).values({
      id: newId(),
      teamId,
      sessionId,
      userId: params.ownerUserId,
    });
    await db.insert(sessionMembershipIntervals).values({
      id: newId(),
      teamId,
      sessionId,
      userId: params.ownerUserId,
    });

    await db.insert(messages).values({
      id: newId(),
      teamId,
      sessionId,
      seq: 1,
      authorType: 'system',
      authorDisplayName: tServer(locale, 'system.tboat_system'),
      content: tServer(locale, 'bootstrap.welcome_message_content'),
      mentions: [],
      metadata: { systemType: 'welcome', requirementId, requirementStageId: stageId },
    });
  }

  return { team, sprint };
}
