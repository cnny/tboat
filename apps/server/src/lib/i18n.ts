import type { FastifyRequest } from 'fastify';
import {
  DEFAULT_LOCALE,
  formatTemplate,
  normalizeLocale,
  type Locale,
  type TemplateParams,
} from '@tboat/protocol';
import { ar } from './i18n-locales/ar.js';
import { de } from './i18n-locales/de.js';
import { es } from './i18n-locales/es.js';
import { fr } from './i18n-locales/fr.js';
import { it } from './i18n-locales/it.js';
import { ja } from './i18n-locales/ja.js';
import { ko } from './i18n-locales/ko.js';
import { ptBR } from './i18n-locales/pt-BR.js';
import { ru } from './i18n-locales/ru.js';
import { zhTW } from './i18n-locales/zh-TW.js';

export const EN_MESSAGES = {
  // General / HTTP errors
  'error.internal': 'Internal server error',
  'error.route_not_found': 'Route {{method}} {{url}} not found',

  // System author names
  'system.tboat_system': 'TBoat System',

  // Auth & RBAC
  'auth.login_required': 'Please sign in to your TBoat account',
  'auth.session_expired': 'Your session has expired. Please sign in again',
  'auth.no_team': 'This account has not joined any team yet',
  'auth.team_forbidden': 'You do not have access to this team resource',
  'auth.insufficient_role': 'Insufficient role permissions',
  'auth.node_token_missing': 'Missing node Bearer token',
  'auth.node_token_invalid': 'Node credentials are invalid or have been revoked',
  'auth.email_exists': 'This email is already registered. Please sign in instead',
  'auth.invalid_credentials': 'Invalid email or password',
  'auth.not_team_member': 'You are not a member of this team',

  // Bootstrap defaults
  'bootstrap.default_team_name': 'Default Team',
  'bootstrap.starter_skill_name': 'TBoat Team Engineering Workflow',
  'bootstrap.starter_skill_description':
    'Default TBoat team engineering collaboration and change verification guidelines',
  'bootstrap.starter_skill_change_summary':
    'Initialized default team collaboration workflow Skill',
  'bootstrap.starter_skill_content': `---
name: tboat-engineering-workflow
description: Default TBoat team engineering collaboration and change verification guidelines
---

# TBoat Team Engineering Workflow

## When to Use
Follow these guidelines whenever team members run code edits, design reviews, or troubleshooting through a local Codex or Antigravity node.

## Steps
1. Read the target module and related tests before editing code to confirm the blast radius.
2. Run the minimum necessary tests and typechecks after all edits and ensure zero errors.
3. Never write real API keys, tokens, or passwords into source code, logs, or Skill drafts.
4. Record key changed files and verification results in the handoff summary when finishing a task.
`,
  'bootstrap.starter_memory_title':
    'TBoat Zero-LLM-Server Architecture Convention',
  'bootstrap.starter_memory_content':
    "The TBoat server does not hold any LLM API keys. All agent runs, code analysis, and automatic Skill extraction execute through local Connectors using each team member's own Codex or Antigravity subscription.",
  'bootstrap.welcome_message_content':
    'Welcome to TBoat Enterprise AI Collaboration & Knowledge Platform (Zero-LLM-Server architecture). Bind a local node to start chatting right away, and invite teammates anytime to upgrade into group collaboration.',

  // Deterministic Structure Gate
  'gate.valid_slug_passed': 'Slug "{{slug}}" is valid',
  'gate.valid_slug_failed':
    'Slug "{{slug}}" may only contain lowercase letters, numbers, hyphens, and underscores (2-100 characters)',
  'gate.title_and_description_passed': 'Name and description are complete',
  'gate.title_and_description_failed':
    'Skill name (>= 2 characters) and description (>= 5 characters) are required',
  'gate.min_length_passed':
    'Content length meets requirement ({{length}} characters)',
  'gate.min_length_failed':
    'Skill content is too short ({{length}} characters; at least {{min}} characters required)',
  'gate.markdown_heading_passed':
    'Includes a Markdown heading or YAML frontmatter',
  'gate.markdown_heading_failed':
    'Missing top-level Markdown heading (# Title) or YAML frontmatter',
  'gate.actionable_sections_passed':
    'Includes actionable sections, step lists, or code examples',
  'gate.actionable_sections_failed':
    'Missing actionable structure (requires at least an H2/H3 heading, step list, or code block)',

  // MCP Gateway
  'mcp.tool.list_skills_desc':
    'List published TBoat Skills for the current team (and personal private Skills when private knowledge is allowed).',
  'mcp.note.private_skills_isolated':
    'Personal private Skills are automatically isolated in this shared session',
  'mcp.tool.read_skill_desc':
    'Read a published Skill and resolve current memory references. Record a read only. Use report_skill_outcome after actual application.',
  'mcp.error.missing_skill_identifier': 'Please provide either skillId or slug',
  'mcp.error.published_skill_not_found': 'Published Skill not found',
  'mcp.error.private_skill_forbidden':
    'Access to this private Skill is not allowed in the current context',
  'mcp.tool.search_memories_desc':
    'Search team memories (and personal memories when private knowledge is allowed) using lexical search.',
  'mcp.tool.read_memory_desc':
    'Read the full content of a team or personal memory entry by memoryId.',
  'mcp.error.memory_not_found': 'Memory entry not found',
  'mcp.error.private_memory_forbidden':
    'Access to this private memory is not allowed in the current context',
  'mcp.tool.get_requirement_context_desc':
    'Read requirement PRD, custom parallel stages, stage mandatory Skills, upstream handoff documents, and recent session messages. Supports single lookup (requirementId/requirementCode/sessionId) or batch lookup of up to 20 requirements in one call via requirementIds or requirementCodes.',
  'mcp.tool.post_requirement_note_desc':
    'Append a progress note or verification comment to the collaborative session of a requirement stage.',
  'mcp.error.note_secret_detected':
    'Suspected secret or sensitive credential detected in note content; blocked',
  'mcp.error.auth_failed': 'MCP Gateway authentication failed',

  // Skill Extraction & Gardener

  // Teams
  'teams.admin_only_invite': 'Only team admins or owners can invite members',
  'teams.owner_only_grant_owner': 'Only a team owner can grant the owner role',
  'teams.default_member_name': 'Member',
  'teams.member_exists': 'This user is already a member of the team',
  'teams.admin_only_update_role':
    'Only team admins or owners can update member roles',
  'teams.member_not_found': 'Team member not found',
  'teams.cannot_demote_owner': 'Cannot demote a team owner',
  'teams.last_owner': 'A team must keep at least one owner',
  'teams.admin_only_remove': 'Only team admins or owners can remove members',
  'teams.cannot_remove_owner': 'Cannot remove a team owner',

  // Memories
  'memories.viewer_cannot_create':
    'Viewers do not have permission to create memories',
  'memories.secret_detected_create':
    'Suspected secret or sensitive credential detected in memory content; save blocked',
  'memories.secret_detected_update':
    'Suspected secret or sensitive credential detected in memory content; update blocked',
  'memories.not_found': 'Memory not found',
  'memories.private_view_forbidden':
    "You do not have permission to access another user's private memory",
  'memories.private_edit_forbidden':
    "You do not have permission to modify another user's private memory",
  'memories.team_edit_forbidden':
    'Only the creator or an admin can modify team memories',
  'memories.private_delete_forbidden':
    "You do not have permission to delete another user's private memory",
  'memories.team_delete_forbidden':
    'Only the creator or an admin can delete team memories',

  // Nodes, Jobs, Runs, Approvals
  'nodes.viewer_cannot_register':
    'Viewers do not have permission to register execution nodes',
  'nodes.admin_only_headless':
    'Only team admins can register team headless nodes',
  'nodes.not_found': 'Node not found',
  'nodes.execution_node_not_found': 'Execution node not found',
  'nodes.delete_forbidden':
    'Only the node owner or a team admin can delete this node',
  'nodes.viewer_cannot_auto_connect':
    'Viewers do not have permission to auto-connect local execution nodes',
  'nodes.invalid_registration_code': 'Invalid node registration code',
  'nodes.registration_code_used':
    'This node registration code has already been used',
  'nodes.registration_code_expired': 'This node registration code has expired',
  'jobs.lease_expired_retries_exhausted':
    'Job lease timed out and retries are exhausted',
  'jobs.not_found': 'Job not found',
  'jobs.invalid_lease': 'Job lease is invalid or expired',
  'runs.not_found': 'Run record not found',
  'approvals.record_not_found': 'Approval record not found',
  'approvals.request_not_found': 'Approval request not found',
  'approvals.host_owner_required':
    'High-risk action approvals on a personal node can only be decided by the host node owner',
  'approvals.headless_admin_required':
    'Approvals on a team headless node can only be decided by a team admin or node maintainer',
  'approvals.already_decided': 'This approval request has already been processed',

  // Sessions
  'sessions.not_found': 'Session not found',
  'sessions.access_forbidden': 'You do not have access to this session',
  'sessions.direct_creator_only':
    'This 1v1 chat is only visible to its creator',
  'sessions.viewer_cannot_create':
    'Viewers do not have permission to create sessions',
  'sessions.selected_node_not_found':
    'Selected node does not exist or does not belong to the current team',
  'sessions.default_title': 'New Chat ({{agent}})',
  'sessions.viewer_cannot_update':
    'Viewers do not have permission to update session settings',
  'sessions.viewer_cannot_send_message':
    'Viewers do not have permission to send messages',
  'sessions.no_node_bound_warning':
    'This session has no bound execution node; message saved. Please connect or switch to an online node.',
  'sessions.bound_node_missing_warning':
    'The bound node no longer exists. Please switch to another online node.',
  'sessions.viewer_cannot_invite':
    'Viewers do not have permission to invite members to a session',
  'sessions.invalid_members':
    'Some invited users do not belong to the current team',
  'sessions.teammates_fallback': 'teammates',
  'sessions.members_joined_notice':
    '{{inviter}} invited {{invitees}} to join the group chat.',

  // Skills
  'skills.viewer_cannot_create':
    'Viewers do not have permission to create Skills',
  'skills.secret_detected_submit':
    'Suspected secret or sensitive credential detected; submission blocked',
  'skills.structure_gate_failed':
    'Skill Markdown structure did not pass the governance gate',
  'skills.team_direct_publish_admin_only':
    'Only admins or owners can directly publish team Skills; members should submit a draft for review',
  'skills.change_summary_manual_update': 'Manually created new version',
  'skills.change_summary_initial_create': 'Initial Skill creation',
  'skills.not_found': 'Skill not found',
  'skills.private_view_forbidden':
    "You do not have permission to view another user's private Skill",
  'skills.admin_only_update_settings':
    'Only admins or owners can update team Skill settings',
  'skills.private_edit_forbidden':
    "You do not have permission to modify another user's private Skill",
  'skills.invalid_version': 'Invalid version number format',
  'skills.admin_only_publish':
    'Only admins or owners can review and publish team Skills',
  'skills.private_publish_forbidden':
    "You do not have permission to publish another user's private Skill",
  'skills.version_not_found': 'Specified Skill version not found',
  'skills.gate_failed_publish':
    'This version did not pass deterministic security and structure checks and cannot be published',
  'skills.admin_only_reject':
    'Only admins or owners can reject team Skill drafts',
  'skills.admin_only_rollback':
    'Only admins or owners can roll back team Skills',
  'skills.target_version_not_found': 'Target historical version not found',
  'skills.change_summary_rollback': 'Rolled back to version v{{version}}',
  'skills.admin_only_deprecate':
    'Only admins or owners can deprecate team Skills',
  'skills.admin_only_restore':
    'Only admins or owners can restore team Skills',
  'skills.node_private_forbidden':
    'This node does not have permission to access this private Skill',
  'skills.no_available_version': 'Skill has no available versions yet',
  'skills.secret_detected_draft':
    'Deterministic secret scan detected suspected sensitive credentials; draft rejected',
  'skills.structure_gate_failed_draft':
    'Skill Markdown structure gate failed; draft rejected',
  'skills.target_not_found': 'Target Skill not found',
  'skills.version_conflict':
    'Skill "{{slug}}" is currently at v{{currentVersion}}, which conflicts with submitted baseVersion (v{{baseVersion}}). Please pull the latest version, merge, and retry',
  'skills.node_not_in_team': 'Node does not belong to this team',
  'skills.viewer_cannot_submit_draft':
    'Viewers do not have permission to submit Skill drafts',
} as const;

export type ServerMessageKey = keyof typeof EN_MESSAGES;

const ZH_CN_MESSAGES: Record<ServerMessageKey, string> = {
  // General / HTTP errors
  'error.internal': '服务器内部错误',
  'error.route_not_found': '未找到路由 {{method}} {{url}}',

  // System author names
  'system.tboat_system': 'TBoat 系统',

  // Auth & RBAC
  'auth.login_required': '请先登录 TBoat 账号',
  'auth.session_expired': '登录状态已过期，请重新登录',
  'auth.no_team': '当前账号尚未加入任何团队',
  'auth.team_forbidden': '无权访问该团队资源',
  'auth.insufficient_role': '当前角色权限不足',
  'auth.node_token_missing': '缺少节点 Bearer Token',
  'auth.node_token_invalid': '节点凭证无效或已被吊销',
  'auth.email_exists': '该邮箱已注册，请直接登录',
  'auth.invalid_credentials': '邮箱或密码错误',
  'auth.not_team_member': '您不是该团队成员',

  // Bootstrap defaults
  'bootstrap.default_team_name': '默认团队',
  'bootstrap.starter_skill_name': 'TBoat 团队研发协作规范',
  'bootstrap.starter_skill_description':
    'TBoat 团队默认研发协作与变更校验规范',
  'bootstrap.starter_skill_change_summary': '初始化默认团队协作规范 Skill',
  'bootstrap.starter_skill_content': `---
name: tboat-engineering-workflow
description: TBoat 团队默认研发协作与变更校验规范
---

# TBoat 团队研发协作规范

## 适用场景
当成员通过本机 Codex 或 Antigravity 执行代码修改、方案评审或问题排查时遵循本规范。

## 执行步骤
1. 修改代码前先阅读目标模块及相关测试，确认影响范围。
2. 所有改动完成后执行最小必要测试与类型检查，确保 0 报错。
3. 禁止在代码、日志或 Skill 草稿中写入任何真实 API Key、Token 或密码。
4. 任务完成后在交接摘要中记录关键变更文件与验证结果。
`,
  'bootstrap.starter_memory_title':
    'TBoat 服务端零模型（Zero-LLM-Server）架构约定',
  'bootstrap.starter_memory_content':
    'TBoat 服务端不持有任何 LLM API Key。所有 Agent 执行、代码分析与 Skill 自动提炼均通过本机 Connector 复用团队成员自己的 Codex 或 Antigravity 订阅完成。',
  'bootstrap.welcome_message_content':
    '欢迎使用 TBoat 企业级 AI 协同与知识平台（服务端零模型架构）。绑定本机节点后即可直接对话，也可随时邀请同事升级为群聊协同。',

  // Deterministic Structure Gate
  'gate.valid_slug_passed': 'Slug "{{slug}}" 符合规范',
  'gate.valid_slug_failed':
    'Slug "{{slug}}" 仅允许小写字母、数字、连字符和下划线（2-100字符）',
  'gate.title_and_description_passed': '名称与描述完整',
  'gate.title_and_description_failed':
    'Skill 名称（>=2字）与描述（>=5字）不能为空',
  'gate.min_length_passed': '正文长度满足要求（{{length}} 字符）',
  'gate.min_length_failed':
    'Skill 正文过短（当前 {{length}} 字符，至少需要 {{min}} 字符）',
  'gate.markdown_heading_passed': '包含 Markdown 标题或 Frontmatter',
  'gate.markdown_heading_failed':
    '缺少 Markdown 一级标题（# 标题）或 YAML Frontmatter',
  'gate.actionable_sections_passed': '包含可执行章节、步骤清单或代码示例',
  'gate.actionable_sections_failed':
    '缺少可执行结构（至少包含二级标题、步骤列表或代码块）',

  // MCP Gateway
  'mcp.tool.list_skills_desc':
    '列出当前团队（以及私密允许时的个人）已发布的 TBoat Skills。',
  'mcp.note.private_skills_isolated': '当前共享会话已自动隔离个人私有 Skill',
  'mcp.tool.read_skill_desc':
    '读取已发布的 Skill 和当前适用的记忆，仅计阅读。实际采用后用 report_skill_outcome 报告结果。',
  'mcp.error.missing_skill_identifier': '请提供 skillId 或 slug',
  'mcp.error.published_skill_not_found': '未找到对应的已发布 Skill',
  'mcp.error.private_skill_forbidden': '当前上下文不允许访问该私有 Skill',
  'mcp.tool.search_memories_desc':
    '使用词法检索搜索团队及（私密允许时的）个人记忆条目。',
  'mcp.tool.read_memory_desc':
    '按 memoryId 读取单条团队或个人记忆的完整内容。',
  'mcp.error.memory_not_found': '记忆条目不存在',
  'mcp.error.private_memory_forbidden': '当前上下文无权访问该私有记忆',
  'mcp.tool.get_requirement_context_desc':
    '读取需求 PRD、自定义并行阶段、阶段强制 Skill、上游交接文档及近期会话消息。支持单条查询（requirementId/requirementCode/sessionId），也支持通过 requirementIds 或 requirementCodes 单次批量读取最多 20 条需求。',
  'mcp.tool.post_requirement_note_desc':
    '向指定需求阶段的协同会话追加一条进展记录或验收备注。',
  'mcp.error.note_secret_detected': '备注内容包含疑似密钥或敏感凭证，已拦截',
  'mcp.error.auth_failed': 'MCP Gateway 认证失败',

  // Skill Extraction & Gardener

  // Teams
  'teams.admin_only_invite': '仅团队管理员或所有者可以邀请成员',
  'teams.owner_only_grant_owner': '仅团队所有者可以授予 owner 角色',
  'teams.default_member_name': '成员',
  'teams.member_exists': '该用户已在当前团队中',
  'teams.admin_only_update_role': '仅团队管理员或所有者可以修改成员角色',
  'teams.member_not_found': '团队成员不存在',
  'teams.cannot_demote_owner': '无法降级团队所有者',
  'teams.last_owner': '团队必须至少保留一名所有者',
  'teams.admin_only_remove': '仅团队管理员或所有者可以移除成员',
  'teams.cannot_remove_owner': '无法移除团队所有者',

  // Memories
  'memories.viewer_cannot_create': '查看者无权创建记忆',
  'memories.secret_detected_create':
    '记忆内容中检测到疑似密钥或敏感凭证，已拦截保存',
  'memories.secret_detected_update':
    '记忆内容中检测到疑似密钥或敏感凭证，已拦截修改',
  'memories.not_found': '记忆不存在',
  'memories.private_view_forbidden': '无权访问他人私有记忆',
  'memories.private_edit_forbidden': '无权修改他人私有记忆',
  'memories.team_edit_forbidden': '仅创建者或管理员可修改团队记忆',
  'memories.private_delete_forbidden': '无权删除他人私有记忆',
  'memories.team_delete_forbidden': '仅创建者或管理员可删除团队记忆',

  // Nodes, Jobs, Runs, Approvals
  'nodes.viewer_cannot_register': '查看者无权注册执行节点',
  'nodes.admin_only_headless': '仅团队管理员可注册团队常驻节点',
  'nodes.not_found': '节点不存在',
  'nodes.execution_node_not_found': '执行节点不存在',
  'nodes.delete_forbidden': '仅节点所有者或团队管理员可删除节点',
  'nodes.viewer_cannot_auto_connect': '查看者无权自动接入本机执行节点',
  'nodes.invalid_registration_code': '节点注册码无效',
  'nodes.registration_code_used': '该节点注册码已被使用',
  'nodes.registration_code_expired': '该节点注册码已过期',
  'jobs.lease_expired_retries_exhausted': '租约超时且重试次数已耗尽',
  'jobs.not_found': '任务不存在',
  'jobs.invalid_lease': '任务租约已失效',
  'runs.not_found': '执行记录不存在',
  'approvals.record_not_found': '审批记录不存在',
  'approvals.request_not_found': '审批请求不存在',
  'approvals.host_owner_required':
    '个人节点的高危操作审批仅允许节点宿主机所有者决策',
  'approvals.headless_admin_required':
    '团队常驻节点审批仅允许管理员或节点维护者决策',
  'approvals.already_decided': '该审批请求已被处理',

  // Sessions
  'sessions.not_found': '会话不存在',
  'sessions.access_forbidden': '无权访问该会话',
  'sessions.direct_creator_only': '该 1v1 对话仅创建者可见',
  'sessions.viewer_cannot_create': '查看者无权新建对话',
  'sessions.selected_node_not_found': '所选节点不存在或不属于当前团队',
  'sessions.default_title': '新对话 ({{agent}})',
  'sessions.viewer_cannot_update': '查看者无权修改会话配置',
  'sessions.viewer_cannot_send_message': '查看者无权发送消息',
  'sessions.no_node_bound_warning':
    '该会话尚未绑定执行节点，消息已保存。请先接入或切换在线节点。',
  'sessions.bound_node_missing_warning':
    '绑定的节点已不存在，请切换到其他在线节点。',
  'sessions.viewer_cannot_invite': '查看者无权邀请成员加入会话',
  'sessions.invalid_members': '部分受邀用户不属于当前团队',
  'sessions.teammates_fallback': '同事',
  'sessions.members_joined_notice':
    '{{inviter}} 邀请 {{invitees}} 加入了群聊。',

  // Skills
  'skills.viewer_cannot_create': '查看者无权创建 Skill',
  'skills.secret_detected_submit': '检测到疑似密钥或敏感凭证，已拦截提交',
  'skills.structure_gate_failed': 'Skill Markdown 结构未通过校验门禁',
  'skills.team_direct_publish_admin_only':
    '团队 Skill 仅管理员或所有者可直接发布，普通成员请提交草稿待审',
  'skills.change_summary_manual_update': '手动创建新版本',
  'skills.change_summary_initial_create': '首次创建 Skill',
  'skills.not_found': 'Skill 不存在',
  'skills.private_view_forbidden': '无权查看他人私有 Skill',
  'skills.admin_only_update_settings': '仅管理员或所有者可修改团队 Skill 配置',
  'skills.private_edit_forbidden': '无权修改他人私有 Skill',
  'skills.invalid_version': '版本号格式无效',
  'skills.admin_only_publish': '仅管理员或所有者可审核发布团队 Skill',
  'skills.private_publish_forbidden': '无权发布他人私有 Skill',
  'skills.version_not_found': '指定版本不存在',
  'skills.gate_failed_publish': '该版本未通过确定性安全与结构校验，无法发布',
  'skills.admin_only_reject': '仅管理员或所有者可驳回团队 Skill 草稿',
  'skills.admin_only_rollback': '仅管理员或所有者可回滚团队 Skill',
  'skills.target_version_not_found': '目标历史版本不存在',
  'skills.change_summary_rollback': '回滚至历史版本 v{{version}}',
  'skills.admin_only_deprecate': '仅管理员或所有者可下线团队 Skill',
  'skills.admin_only_restore': '仅管理员或所有者可恢复团队 Skill',
  'skills.node_private_forbidden': '该节点无权访问此私有 Skill',
  'skills.no_available_version': 'Skill 尚无可用版本',
  'skills.secret_detected_draft':
    '确定性密钥扫描检测到疑似敏感凭证，已拒绝草稿入库',
  'skills.structure_gate_failed_draft':
    'Skill Markdown 结构门禁未通过，已拒绝草稿入库',
  'skills.target_not_found': '目标 Skill 不存在',
  'skills.version_conflict':
    'Skill "{{slug}}" 当前版本为 v{{currentVersion}}，与提交的 baseVersion (v{{baseVersion}}) 冲突，请拉取最新版本合并后重试',
  'skills.node_not_in_team': '节点不属于该团队',
  'skills.viewer_cannot_submit_draft': '查看者无权提交 Skill 草稿',
};

export const SERVER_MESSAGES: Record<Locale, Record<ServerMessageKey, string>> = {
  en: EN_MESSAGES,
  'zh-CN': ZH_CN_MESSAGES,
  'zh-TW': zhTW,
  ja,
  ko,
  es,
  fr,
  de,
  'pt-BR': ptBR,
  ru,
  it,
  ar,
};

export function getRequestLocale(
  req?: Pick<FastifyRequest, 'headers'> | null,
): Locale {
  const raw = req?.headers?.['accept-language'];
  if (Array.isArray(raw)) {
    return normalizeLocale(raw.join(','));
  }
  return normalizeLocale(raw);
}

export function tServer(
  locale: Locale = DEFAULT_LOCALE,
  key: ServerMessageKey,
  params?: TemplateParams,
): string {
  const dict = SERVER_MESSAGES[locale] ?? EN_MESSAGES;
  const template = dict[key] ?? EN_MESSAGES[key];
  return formatTemplate(template, params);
}

export function tLocale(
  locale: Locale = DEFAULT_LOCALE,
  en: string,
  zh: string,
): string {
  return locale === 'zh-CN' || locale === 'zh-TW' ? zh : en;
}
