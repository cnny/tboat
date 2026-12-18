import {
  SKILL_BUNDLE_ENTRY_PATH,
  createLegacySingleFileBundle,
  getStageAssigneeIds,
  normalizeMemoryScope,
  normalizeMemorySummary,
  type ApprovalRecord,
  type Department,
  type Memory,
  type MemoryIndexEntry,
  type MemoryRevision,
  type Message,
  type Node,
  type NodeRegistrationCode,
  type NodeStatus,
  type Project,
  type Requirement,
  type RequirementNotification,
  type RequirementStage,
  type RequirementStageAssignee,
  type RequirementTemplate,
  type Run,
  type Session,
  type SessionMember,
  type Skill,
  type SkillVersion,
  type Sprint,
  type StageDispatchStatus,
  type StageHandoff,
  type TeamRole,
} from '@tboat/protocol';
import type {
  departments,
  memories,
  memoryRevisions,
  messages,
  nodeRegistrationCodes,
  nodes,
  projects,
  requirementNotifications,
  requirementStages,
  requirementTemplates,
  requirements,
  runApprovals,
  runs,
  sessions,
  skillVersions,
  skills,
  sprints,
  stageHandoffs,
} from '../db/schema.js';

export function computeEffectiveNodeStatus(
  node: typeof nodes.$inferSelect,
  offlineThresholdMs: number,
): NodeStatus {
  if (node.status === 'offline') {
    return 'offline';
  }
  if (!node.lastHeartbeatAt) {
    return 'offline';
  }
  const ageMs = Date.now() - node.lastHeartbeatAt.getTime();
  if (ageMs > offlineThresholdMs) {
    return 'offline';
  }
  return node.status;
}

export function serializeNode(
  row: typeof nodes.$inferSelect,
  offlineThresholdMs: number,
  ownerDisplayName?: string | null,
): Node {
  return {
    id: row.id,
    teamId: row.teamId,
    ownerUserId: row.ownerUserId,
    ownerDisplayName: ownerDisplayName ?? null,
    name: row.name,
    kind: row.kind,
    status: computeEffectiveNodeStatus(row, offlineThresholdMs),
    hostname: row.hostname,
    platform: row.platform,
    connectorVersion: row.connectorVersion,
    installedAgents: row.installedAgents ?? [],
    workspaces: row.workspaces ?? [],
    syncedSkillCount: row.syncedSkillCount,
    skillSyncMode: row.skillSyncMode ?? 'inherit',
    expectedSkillManifestHash: row.expectedSkillManifestHash,
    appliedSkillManifestHash: row.appliedSkillManifestHash,
    appliedSkillManifestAt: row.appliedSkillManifestAt?.toISOString() ?? null,
    expectedMemoryIndexHash: row.expectedMemoryIndexHash,
    appliedMemoryIndexHash: row.appliedMemoryIndexHash,
    appliedMemoryIndexAt: row.appliedMemoryIndexAt?.toISOString() ?? null,
    lastHeartbeatAt: row.lastHeartbeatAt
      ? row.lastHeartbeatAt.toISOString()
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeRegistrationCode(
  row: typeof nodeRegistrationCodes.$inferSelect,
): NodeRegistrationCode {
  return {
    id: row.id,
    teamId: row.teamId,
    createdByUserId: row.createdByUserId,
    code: row.code,
    kind: row.kind,
    label: row.label,
    expiresAt: row.expiresAt.toISOString(),
    usedAt: row.usedAt ? row.usedAt.toISOString() : null,
    usedByNodeId: row.usedByNodeId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function serializeSession(
  row: typeof sessions.$inferSelect,
  extras?: {
    activeNodeName?: string | null;
    memberCount?: number;
    members?: SessionMember[];
  },
): Session {
  return {
    id: row.id,
    teamId: row.teamId,
    taskId: row.taskId ?? null,
    requirementId: row.requirementId ?? null,
    requirementStageId: row.requirementStageId ?? null,
    tabOrder: row.tabOrder ?? 0,
    projectId: row.projectId ?? null,
    departmentId: row.departmentId ?? null,
    title: row.title,
    mode: row.mode,
    sessionKind: row.sessionKind ?? 'standard',
    pinned: Boolean(row.pinned),
    triggerMode: row.triggerMode,
    executionMode: row.executionMode,
    status: row.status,
    createdByUserId: row.createdByUserId,
    activeNodeId: row.activeNodeId,
    activeNodeName: extras?.activeNodeName ?? null,
    activeAgentKind: row.activeAgentKind,
    modelId: row.modelId ?? null,
    reasoningEffort: row.reasoningEffort ?? null,
    workspacePath: row.workspacePath,
    externalSessionRef: row.externalSessionRef,
    privateKnowledgeAllowed: row.privateKnowledgeAllowed,
    latestMessageSeq: row.latestMessageSeq,
    memberCount: extras?.memberCount,
    members: extras?.members,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeMessage(row: typeof messages.$inferSelect): Message {
  return {
    id: row.id,
    sessionId: row.sessionId,
    seq: row.seq,
    runId: row.runId,
    authorType: row.authorType,
    authorUserId: row.authorUserId,
    authorDisplayName: row.authorDisplayName,
    authorRole: row.authorRole as TeamRole | null,
    agentKind: row.agentKind,
    invokedByUserId: row.invokedByUserId ?? null,
    invokedByDisplayName: row.invokedByDisplayName ?? null,
    sourceNodeId: row.sourceNodeId ?? null,
    compactSummary: row.compactSummary ?? null,
    content: row.content,
    mentions: row.mentions ?? [],
    messageKind: row.messageKind ?? 'chat',
    mentionedUserIds: row.mentionedUserIds ?? [],
    mentionTargets: row.mentionTargets ?? [],
    transitionPayload: row.transitionPayload ?? null,
    cardPayload: row.cardPayload ?? null,
    botAction: row.botAction ?? null,
    metadata: row.metadata ?? {},
    createdAt: row.createdAt.toISOString(),
    updatedAt: (row.updatedAt ?? row.createdAt).toISOString(),
  };
}

export function serializeRun(row: typeof runs.$inferSelect): Run {
  return {
    id: row.id,
    sessionId: row.sessionId,
    teamId: row.teamId,
    nodeId: row.nodeId,
    agentKind: row.agentKind,
    triggeredByUserId: row.triggeredByUserId,
    status: row.status,
    externalSessionRef: row.externalSessionRef,
    finalText: row.finalText,
    errorMessage: row.errorMessage,
    toolCallCount: row.toolCallCount,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function serializeApproval(
  row: typeof runApprovals.$inferSelect,
): ApprovalRecord {
  return {
    approvalId: row.approvalId,
    runId: row.runId,
    sessionId: row.sessionId,
    jobId: row.jobId,
    nodeId: row.nodeId,
    hostOwnerUserId: row.hostOwnerUserId,
    actionType: row.actionType,
    summary: row.summary,
    command: row.command,
    filePath: row.filePath,
    riskLevel: row.riskLevel,
    status: row.status,
    decidedByUserId: row.decidedByUserId,
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
  };
}

export function serializeSprint(row: typeof sprints.$inferSelect): Sprint {
  return {
    id: row.id,
    teamId: row.teamId,
    departmentId: row.departmentId ?? null,
    name: row.name,
    goal: row.goal ?? null,
    status: row.status,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    startDate: row.startDate ?? null,
    endDate: row.endDate ?? null,
    createdByUserId: row.createdByUserId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeRequirementStage(
  row: typeof requirementStages.$inferSelect,
  assigneeInfo?:
    | string
    | null
    | {
        assigneeDisplayName?: string | null;
        assignees?: RequirementStageAssignee[];
      },
): RequirementStage {
  const assigneeUserIds = getStageAssigneeIds(row);
  const legacyDisplayName =
    typeof assigneeInfo === 'string'
      ? assigneeInfo
      : (assigneeInfo?.assigneeDisplayName ?? null);
  const assignees: RequirementStageAssignee[] =
    typeof assigneeInfo === 'object' && assigneeInfo !== null && assigneeInfo.assignees
      ? assigneeInfo.assignees
      : assigneeUserIds.map((uid, idx) => ({
          userId: uid,
          displayName: idx === 0 && legacyDisplayName ? legacyDisplayName : uid,
        }));
  const primaryUserId = assigneeUserIds[0] ?? null;
  const primaryDisplayName =
    assignees[0]?.displayName ?? legacyDisplayName ?? null;

  return {
    id: row.id,
    requirementId: row.requirementId,
    teamId: row.teamId,
    name: row.name,
    position: row.position,
    stepIndex: row.stepIndex ?? 0,
    status: row.status,
    blockedReason: row.blockedReason ?? null,
    dependsOnStageIds: row.dependsOnStageIds,
    assigneeUserId: primaryUserId,
    assigneeDisplayName: primaryDisplayName,
    assigneeUserIds,
    assignees,
    mandatorySkillIds: row.mandatorySkillIds ?? [],
    handoffPromptHint: row.handoffPromptHint ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeRequirementTemplate(
  row: typeof requirementTemplates.$inferSelect,
): RequirementTemplate {
  return {
    id: row.id,
    teamId: row.teamId,
    name: row.name,
    description: row.description ?? null,
    stages: (row.stages ?? []).map((stage) => {
      const assigneeUserIds = getStageAssigneeIds(stage);
      return {
        name: stage.name,
        stepIndex: stage.stepIndex ?? 0,
        dependsOnPositions: stage.dependsOnPositions,
        assigneeFromOwner: stage.assigneeFromOwner,
        assigneeUserId: assigneeUserIds[0] ?? null,
        ...(assigneeUserIds.length > 0 ? { assigneeUserIds } : {}),
        mandatorySkillIds: stage.mandatorySkillIds ?? [],
        handoffPromptHint: stage.handoffPromptHint ?? null,
      };
    }),
    createdByUserId: row.createdByUserId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeStageHandoff(
  row: typeof stageHandoffs.$inferSelect,
  extras?: {
    fromStageName?: string | null;
    toStageName?: string | null;
    confirmedByDisplayName?: string | null;
    dispatchStatus?: StageDispatchStatus | null;
    openStageIds?: string[];
    reviewHandoffId?: string | null;
  },
): StageHandoff {
  return {
    id: row.id,
    requirementId: row.requirementId,
    teamId: row.teamId,
    fromStageId: row.fromStageId,
    fromStageName: extras?.fromStageName ?? null,
    toStageId: row.toStageId ?? null,
    toStageName: extras?.toStageName ?? null,
    version: row.version,
    handoffKind:
      row.handoffKind ?? (row.syncOnly ? 'contract_change' : 'stage_complete'),
    dispatchStatus: extras?.dispatchStatus ?? null,
    toStageIds: row.toStageIds ?? undefined,
    replyToHandoffIds: row.replyToHandoffIds ?? undefined,
    reviewDecision: row.reviewDecision,
    openStageIds: extras?.openStageIds,
    reviewHandoffId: extras?.reviewHandoffId,
    syncOnly: Boolean(row.syncOnly),
    markdownContent: row.markdownContent,
    gitRefs: row.gitRefs ?? [],
    generatedByAgentKind: row.generatedByAgentKind ?? null,
    confirmedByUserId: row.confirmedByUserId,
    confirmedByDisplayName: extras?.confirmedByDisplayName ?? null,
    syncMemoryId: row.syncMemoryId ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function serializeRequirement(
  row: typeof requirements.$inferSelect,
  extras?: {
    ownerDisplayName?: string | null;
    stages?: RequirementStage[];
    latestHandoffs?: StageHandoff[];
    groupLatestMessageSeq?: number;
    groupLatestMessageAt?: Date | null;
    isGroupMember?: boolean;
  },
): Requirement {
  return {
    id: row.id,
    teamId: row.teamId,
    sprintId: row.sprintId ?? null,
    dueDate: row.dueDate ?? null,
    code: row.code,
    title: row.title,
    prdContent: row.prdContent ?? '',
    prdLinks: row.prdLinks ?? [],
    boardStatus: row.boardStatus,
    priority: row.priority,
    ownerUserId: row.ownerUserId ?? null,
    ownerDisplayName: extras?.ownerDisplayName ?? null,
    departmentId: row.departmentId ?? null,
    groupSessionId: row.groupSessionId ?? null,
    groupLatestMessageSeq: extras?.groupLatestMessageSeq ?? 0,
    groupLatestMessageAt: extras?.groupLatestMessageAt?.toISOString() ?? null,
    ...(extras?.isGroupMember !== undefined
      ? { isGroupMember: extras.isGroupMember }
      : {}),
    canceledAt: row.canceledAt ? row.canceledAt.toISOString() : null,
    canceledReason: row.canceledReason ?? null,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    position: row.position ?? 0,
    stages: extras?.stages ?? [],
    latestHandoffs: extras?.latestHandoffs ?? [],
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeRequirementNotification(
  row: typeof requirementNotifications.$inferSelect,
  extras?: {
    actorDisplayName?: string | null;
    requirementCode?: string | null;
    requirementTitle?: string | null;
    stageName?: string | null;
  },
): RequirementNotification {
  return {
    id: row.id,
    teamId: row.teamId,
    recipientUserId: row.recipientUserId,
    actorUserId: row.actorUserId ?? null,
    actorDisplayName: extras?.actorDisplayName ?? null,
    requirementId: row.requirementId ?? null,
    requirementCode: extras?.requirementCode ?? null,
    requirementTitle: extras?.requirementTitle ?? null,
    stageId: row.stageId ?? null,
    stageName: extras?.stageName ?? null,
    handoffId: row.handoffId ?? null,
    kind: row.kind,
    title: row.title,
    body: row.body ?? '',
    payload: row.payload ?? {},
    actionStatus: row.actionStatus ?? 'none',
    actedAt: row.actedAt ? row.actedAt.toISOString() : null,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function serializeSkill(
  row: typeof skills.$inferSelect,
  latestVersionStatus?: Skill['latestVersionStatus'],
): Skill {
  const legacy =
    !row.bundleHash && row.content !== null && row.content !== undefined
      ? createLegacySingleFileBundle(row.content, row.contentHash ?? undefined)
      : null;

  return {
    id: row.id,
    teamId: row.teamId,
    departmentId: row.departmentId,
    ownerUserId: row.ownerUserId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    scope: row.scope,
    enforcementMode: row.enforcementMode,
    targetAgents: row.targetAgents ?? ['codex', 'antigravity'],
    status: row.status,
    currentVersion: row.currentVersion,
    publishedVersion: row.publishedVersion,
    latestVersionStatus: latestVersionStatus ?? null,
    contentHash: row.contentHash,
    content: row.content,
    bundleHash: row.bundleHash ?? legacy?.bundleHash ?? null,
    fileCount: row.fileCount || (legacy ? 1 : 1),
    totalSize: row.bundleHash ? (row.totalSizeBytes ?? 0) : (legacy?.totalSize ?? row.totalSizeBytes ?? 0),
    containsScripts: Boolean(row.containsScripts),
    scriptCount: row.scriptCount ?? 0,
    subSkills: row.subSkills ?? [],
    requires: row.requires ?? [],
    useCount: row.useCount,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeSkillVersion(
  row: typeof skillVersions.$inferSelect,
): SkillVersion {
  const legacy =
    row.bundleFiles === null || row.bundleFiles === undefined
      ? createLegacySingleFileBundle(row.content, row.contentHash)
      : null;
  const bundleFiles = row.bundleFiles ?? legacy!.files;
  const bundleHash = row.bundleHash ?? legacy!.bundleHash;
  const fileCount = row.bundleFiles ? Math.max(1, row.fileCount ?? bundleFiles.length) : 1;
  const totalSize = row.bundleFiles ? (row.totalSizeBytes ?? 0) : legacy!.totalSize;

  return {
    learning: row.learning,
    id: row.id,
    skillId: row.skillId,
    version: row.version,
    baseVersion: row.baseVersion,
    status: row.status,
    decision: row.decision,
    name: row.name,
    description: row.description,
    content: row.content,
    contentHash: row.contentHash,
    entry: SKILL_BUNDLE_ENTRY_PATH,
    bundleHash,
    bundleFiles,
    fileCount,
    totalSize,
    containsScripts: Boolean(row.containsScripts),
    scriptCount: row.scriptCount ?? 0,
    subSkills: row.subSkills ?? [],
    requires: row.requires ?? [],
    targetAgents: row.targetAgents ?? ['codex', 'antigravity'],
    enforcementMode: row.enforcementMode,
    sourceSessionId: row.sourceSessionId,
    sourceTaskId: row.sourceTaskId,
    sourceNodeId: row.sourceNodeId,
    mergedSkillIds: row.mergedSkillIds ?? [],
    createdByUserId: row.createdByUserId,
    reviewedByUserId: row.reviewedByUserId,
    rejectionReason: row.rejectionReason,
    changeSummary: row.changeSummary,
    gateReport: row.gateReport,
    createdAt: row.createdAt.toISOString(),
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
  };
}

export function serializeDepartment(
  row: typeof departments.$inferSelect,
  memberCount?: number,
): Department {
  return {
    id: row.id,
    teamId: row.teamId,
    name: row.name,
    slug: row.slug,
    description: row.description ?? null,
    skillSyncMode: row.skillSyncMode ?? 'inherit',
    ...(memberCount !== undefined ? { memberCount } : {}),
    createdByUserId: row.createdByUserId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeProject(row: typeof projects.$inferSelect): Project {
  return {
    id: row.id,
    teamId: row.teamId,
    name: row.name,
    slug: row.slug,
    description: row.description ?? null,
    gitRemote: row.gitRemote ?? null,
    gitRemoteAliases: row.gitRemoteAliases ?? [],
    defaultBranch: row.defaultBranch ?? null,
    primaryDepartmentId: row.primaryDepartmentId ?? null,
    status: row.status,
    createdByUserId: row.createdByUserId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeKnowledge(row: typeof memories.$inferSelect | typeof memoryRevisions.$inferSelect) {
  return {
    domains: row.domains, aliases: row.aliases, conceptIds: row.conceptIds,
    conditions: row.conditions, factKind: row.factKind,
    validFrom: row.validFrom?.toISOString() ?? null, validUntil: row.validUntil?.toISOString() ?? null,
    parentMemoryId: row.parentMemoryId, audienceSessionId: row.audienceSessionId,
  };
}

export function serializeMemory(row: typeof memories.$inferSelect): Memory {
  return {
    ...serializeKnowledge(row),
    id: row.id,
    teamId: row.teamId,
    ownerUserId: row.ownerUserId,
    scope: normalizeMemoryScope(row.scope, 'company'),
    projectId: row.projectId ?? null,
    departmentId: row.departmentId ?? null,
    category: row.category ?? 'general',
    status: row.status ?? 'active',
    title: row.title,
    summary: normalizeMemorySummary(row.summary, row.title),
    content: row.content,
    tags: row.tags ?? [],
    confidence: Number(row.confidence ?? 0.5),
    corroborationCount: Number(row.corroborationCount ?? 1),
    relatedPaths: row.relatedPaths ?? [],
    supersededById: row.supersededById ?? null,
    version: Number(row.version ?? 1),
    autoExtracted: Boolean(row.autoExtracted),
    sourceType: row.sourceType ?? 'manual',
    nativeSource: row.nativeSource ?? null,
    promotedFromIds: row.sourceType === 'auto_promoted' ? [] : row.promotedFromIds ?? [],
    sourceSessionId: row.sourceSessionId,
    sourceTaskId: row.sourceTaskId ?? null,
    sourceRequirementId: row.sourceRequirementId ?? null,
    sourceNodeId: row.sourceNodeId ?? null,
    lastVerifiedAt: row.lastVerifiedAt ? row.lastVerifiedAt.toISOString() : null,
    locked: Boolean(row.locked),
    conflictNote: row.conflictNote ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeMemoryIndexEntry(
  row: typeof memories.$inferSelect,
): MemoryIndexEntry {
  const compactContent = row.content.replace(/\s+/g, ' ').trim();
  const limit = 380;
  const summary =
    compactContent.length > limit
      ? `${compactContent.slice(0, limit - 3)}...`
      : compactContent;
  return {
    ...serializeKnowledge(row),
    id: row.id,
    scope: normalizeMemoryScope(row.scope, 'company'),
    projectId: row.projectId ?? null,
    departmentId: row.departmentId ?? null,
    category: row.category ?? 'general',
    status: row.status ?? 'active',
    sourceType: row.sourceType ?? 'manual',
    title: row.title,
    summary,
    shortSummary: normalizeMemorySummary(row.summary, row.title),
    tags: row.tags ?? [],
    relatedPaths: row.relatedPaths ?? [],
    confidence: Number(row.confidence ?? 0.5),
    corroborationCount: Number(row.corroborationCount ?? 1),
    version: Number(row.version ?? 1),
    locked: Boolean(row.locked),
    conflictNote: row.conflictNote ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeMemoryRevision(
  row: typeof memoryRevisions.$inferSelect,
  actorDisplayName?: string | null,
): MemoryRevision {
  return {
    ...serializeKnowledge(row),
    id: row.id,
    memoryId: row.memoryId,
    teamId: row.teamId,
    version: row.version,
    title: row.title,
    summary: normalizeMemorySummary(row.summary, row.title),
    content: row.content,
    tags: row.tags ?? [],
    relatedPaths: row.relatedPaths ?? [],
    status: row.status,
    confidence: Number(row.confidence),
    corroborationCount: row.corroborationCount,
    changeAction: row.changeAction,
    changeReason: row.changeReason ?? null,
    actorUserId: row.actorUserId ?? null,
    actorDisplayName: actorDisplayName ?? null,
    sourceSessionId: row.sourceSessionId ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
