import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, gt, inArray, isNull, or } from 'drizzle-orm';
import {
  DEFAULT_LOCALE,
  TeamSettingsSchema,
  hasMinimumRole,
  type Locale,
  type TeamRole,
  type TeamSettings,
  type TeamWithRole,
  type User,
} from '@tboat/protocol';
import type { Database, DbExecutor } from '../db/index.js';
import {
  auditLogs,
  authSessions,
  departmentMembers,
  nodeRegistrationCodes,
  nodes,
  sessionMembers,
  sessionMembershipIntervals,
  sessions,
  teamMembers,
  teams,
  users,
} from '../db/schema.js';
import { generateToken, newId, sha256 } from './crypto.js';
import { getRequestLocale, tLocale, tServer } from './i18n.js';
import type { ServerConfig } from '../config.js';
import type { ResolvedCookieOptions, ResolvedTenant } from './extensions.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Resolved tenant context attached by TenantResolver in app.ts onRequest */
    tenant?: ResolvedTenant | null;
    /** Pinned single-company default team ID (kept in sync with tenant?.teamId) */
    defaultTeamId?: string | null;
    /** Per-request cookie name override resolved via CookieScopeResolver */
    cookieNameOverride?: string;
  }
}

export function getPinnedTeamId(req?: FastifyRequest | null): string | null {
  if (!req) return null;
  return req.tenant?.teamId ?? req.defaultTeamId ?? null;
}

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export interface AuthUserContext {
  user: User;
  authSessionId: string;
  activeTeamId: string | null;
  teams: TeamWithRole[];
}

export interface NodeAuthContext {
  node: typeof nodes.$inferSelect;
}

/** Server-validated bindings for a desktop thread that is not a sessions row. */
export interface LocalMcpBinding {
  localSessionId: string;
  /** Server-signed read permission for the employee's own local group bot. */
  groupBotEmployeeRead?: boolean;
  projectId: string | null;
  /** Additional active Git project IDs attached to this local workspace (multi-repo / parent dir). */
  workspaceProjectIds?: string[];
  departmentId: string | null;
  knowledgeDomain?: string | null;
  automaticDomain?: boolean;
  requirementId: string | null;
}

export interface McpAuthContext {
  kind: 'node' | 'user' | 'scoped_mcp';
  teamId: string;
  userId: string;
  nodeId: string | null;
  nodeKind: 'personal' | 'team_headless' | null;
  sessionId?: string | null;
  localBinding?: LocalMcpBinding;
  privateKnowledgeAllowed?: boolean;
}

interface ScopedMcpTokenPayload {
  teamId: string;
  userId: string;
  nodeId: string | null;
  nodeKind: 'personal' | 'team_headless' | null;
  sessionId: string | null;
  localBinding?: LocalMcpBinding;
  privateKnowledgeAllowed: boolean;
  exp: number;
}

export function createScopedMcpToken(
  secret: string,
  payload: Omit<ScopedMcpTokenPayload, 'exp'>,
  ttlSeconds = 7200,
): string {
  const body: ScopedMcpTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');
  return `tbm_${encoded}.${sig}`;
}

export function verifyScopedMcpToken(
  secret: string,
  token: string,
): ScopedMcpTokenPayload | null {
  if (!token.startsWith('tbm_')) return null;
  const raw = token.slice(4);
  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0) return null;
  const encoded = raw.slice(0, dotIdx);
  const sig = raw.slice(dotIdx + 1);
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as ScopedMcpTokenPayload;
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function serializeUser(row: typeof users.$inferSelect): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    status: row.status,
    emailVerifiedAt: row.emailVerifiedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function extractBearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export function extractUserToken(
  req: FastifyRequest,
  cookieName: string,
): string | null {
  // Never fall back from a tenant-scoped/Host-Only cookie (e.g. __Host-tboat_session)
  // to the generic cookieName — doing so would re-enable cross-subdomain cookie tossing.
  const effectiveCookieName = req.cookieNameOverride ?? cookieName;
  const cookieToken = req.cookies?.[effectiveCookieName];
  if (cookieToken && cookieToken.length > 0) {
    return cookieToken;
  }
  const bearer = extractBearerToken(req);
  if (bearer && bearer.startsWith('tbs_')) {
    return bearer;
  }
  return bearer;
}

export async function createUserAuthSession(
  db: Database,
  config: ServerConfig,
  reply: FastifyReply,
  userId: string,
  activeTeamId: string | null,
  options?: {
    tenantTeamId?: string | null;
    cookieOptions?: ResolvedCookieOptions;
  },
): Promise<{ token: string; authSessionId: string }> {
  const token = generateToken('tbs', 32);
  const authSessionId = newId();
  const expiresAt = new Date(
    Date.now() + config.sessionTtlDays * 24 * 60 * 60 * 1000,
  );
  const tenantTeamId =
    options?.tenantTeamId !== undefined ? options.tenantTeamId : activeTeamId;

  await db.insert(authSessions).values({
    id: authSessionId,
    userId,
    tenantTeamId,
    tokenHash: sha256(token),
    activeTeamId,
    expiresAt,
  });

  const cookieOpts = options?.cookieOptions;
  reply.setCookie(cookieOpts?.name ?? config.cookieName, token, {
    httpOnly: true,
    sameSite: cookieOpts?.sameSite ?? 'lax',
    secure: cookieOpts?.secure ?? config.cookieSecure,
    path: cookieOpts?.path ?? '/',
    expires: expiresAt,
  });

  return { token, authSessionId };
}

export function resolveTeamSettings(
  row: Pick<typeof teams.$inferSelect, 'settings'> & {
    strictStageOwnership?: boolean;
  },
): TeamSettings {
  const raw = (row.settings ?? {}) as Partial<TeamSettings>;
  const strictStageOwnership =
    typeof row.strictStageOwnership === 'boolean'
      ? row.strictStageOwnership
      : Boolean(raw.strictStageOwnership);
  return TeamSettingsSchema.parse({
    ...raw,
    strictStageOwnership,
  });
}

export async function getTeamSettings(
  db: DbExecutor,
  teamId: string,
): Promise<TeamSettings> {
  const [row] = await db
    .select({
      settings: teams.settings,
      strictStageOwnership: teams.strictStageOwnership,
    })
    .from(teams)
    .where(eq(teams.id, teamId))
    .limit(1);

  if (!row) {
    return TeamSettingsSchema.parse({});
  }
  return resolveTeamSettings(row);
}

export async function getUserTeams(
  db: Database,
  userId: string,
  options?: { pinnedTeamId?: string | null },
): Promise<TeamWithRole[]> {
  const conditions = [
    eq(teamMembers.userId, userId),
    eq(teamMembers.status, 'active'),
    eq(teams.status, 'active'),
  ];
  if (options?.pinnedTeamId) {
    conditions.push(eq(teamMembers.teamId, options.pinnedTeamId));
  }

  const rows = await db
    .select({
      team: teams,
      role: teamMembers.role,
    })
    .from(teamMembers)
    .innerJoin(teams, eq(teamMembers.teamId, teams.id))
    .where(and(...conditions));

  return rows.map((r) => {
    const settings = resolveTeamSettings(r.team);
    return {
      id: r.team.id,
      name: r.team.name,
      slug: r.team.slug,
      companyCode: r.team.companyCode ?? r.team.slug,
      status: r.team.status,
      settings,
      strictStageOwnership: settings.strictStageOwnership,
      role: r.role,
      createdAt: r.team.createdAt.toISOString(),
      updatedAt: r.team.updatedAt.toISOString(),
    };
  });
}

export async function authenticateUserToken(
  token: string,
  db: Database,
  locale: Locale = DEFAULT_LOCALE,
  options?: { pinnedTeamId?: string | null },
): Promise<AuthUserContext> {
  const now = new Date();
  const rows = await db
    .select({
      session: authSessions,
      user: users,
    })
    .from(authSessions)
    .innerJoin(users, eq(authSessions.userId, users.id))
    .where(
      and(
        eq(authSessions.tokenHash, sha256(token)),
        gt(authSessions.expiresAt, now),
      ),
    )
    .limit(1);

  if (rows.length === 0) {
    throw new AppError(
      401,
      'unauthorized',
      tServer(locale, 'auth.session_expired'),
    );
  }

  const { session, user } = rows[0];
  if (user.status !== 'active') {
    throw new AppError(
      403,
      'account_disabled',
      tLocale(
        locale,
        'Your account has been disabled by an administrator',
        '您的账号已被管理员停用',
      ),
    );
  }

  const pinnedTeamId = options?.pinnedTeamId ?? null;
  if (pinnedTeamId) {
    if (session.tenantTeamId && session.tenantTeamId !== pinnedTeamId) {
      throw new AppError(
        401,
        'unauthorized',
        tServer(locale, 'auth.session_expired'),
      );
    }
    if (user.tenantTeamId && user.tenantTeamId !== pinnedTeamId) {
      throw new AppError(
        401,
        'unauthorized',
        tServer(locale, 'auth.session_expired'),
      );
    }
  }
  const userTeams = await getUserTeams(db, user.id, { pinnedTeamId });

  if (pinnedTeamId && userTeams.length === 0) {
    const [teamRow] = await db
      .select({ id: teams.id, status: teams.status })
      .from(teams)
      .where(eq(teams.id, pinnedTeamId))
      .limit(1);
    if (teamRow && teamRow.status !== 'active') {
      throw new AppError(
        403,
        'tenant_suspended',
        tLocale(
          locale,
          'This company workspace is currently suspended',
          '当前企业工作空间已暂停服务',
        ),
      );
    }
    const [membership] = await db
      .select({ status: teamMembers.status })
      .from(teamMembers)
      .where(
        and(
          eq(teamMembers.teamId, pinnedTeamId),
          eq(teamMembers.userId, user.id),
        ),
      )
      .limit(1);
    if (membership?.status === 'pending') {
      throw new AppError(
        403,
        'membership_pending',
        tLocale(
          locale,
          'Your membership request is pending administrator approval',
          '您的加入申请正在等待管理员审核',
        ),
      );
    }
    if (membership?.status === 'rejected') {
      throw new AppError(
        403,
        'membership_rejected',
        tLocale(
          locale,
          'Your membership request was rejected by an administrator',
          '您的加入申请已被管理员拒绝',
        ),
      );
    }
    if (membership?.status === 'disabled') {
      throw new AppError(
        403,
        'account_disabled',
        tLocale(
          locale,
          'Your company membership has been disabled by an administrator',
          '您在该企业的成员权限已被管理员停用',
        ),
      );
    }
    throw new AppError(
      401,
      'unauthorized',
      tServer(locale, 'auth.session_expired'),
    );
  }

  let activeTeamId = pinnedTeamId ?? session.activeTeamId;
  if (!activeTeamId || !userTeams.some((t) => t.id === activeTeamId)) {
    activeTeamId = userTeams[0]?.id ?? null;
    if (activeTeamId !== session.activeTeamId) {
      await db
        .update(authSessions)
        .set({ activeTeamId })
        .where(eq(authSessions.id, session.id));
    }
  }

  return {
    user: serializeUser(user),
    authSessionId: session.id,
    activeTeamId,
    teams: userTeams,
  };
}

export async function requireUserAuth(
  req: FastifyRequest,
  db: Database,
  config: ServerConfig,
): Promise<AuthUserContext> {
  const locale = getRequestLocale(req);
  const token = extractUserToken(req, config.cookieName);
  if (!token) {
    throw new AppError(
      401,
      'unauthorized',
      tServer(locale, 'auth.login_required'),
    );
  }

  return authenticateUserToken(token, db, locale, {
    pinnedTeamId: getPinnedTeamId(req),
  });
}

export function resolveTeamContext(
  auth: AuthUserContext,
  requestedTeamId?: string | null,
  req?: FastifyRequest,
  locale?: Locale,
): TeamWithRole {
  const resolvedLocale = locale ?? getRequestLocale(req);
  const headerTeamId =
    req && typeof req.headers['x-team-id'] === 'string'
      ? req.headers['x-team-id'].trim() || undefined
      : undefined;
  const pinnedTeamId = getPinnedTeamId(req);

  if (pinnedTeamId) {
    if (requestedTeamId && requestedTeamId !== pinnedTeamId) {
      throw new AppError(
        403,
        'tenant_mismatch',
        tLocale(
          resolvedLocale,
          'Requested team does not match this server company context',
          '请求的团队与当前企业服务实例不匹配',
        ),
      );
    }
    if (headerTeamId && headerTeamId !== pinnedTeamId) {
      throw new AppError(
        403,
        'tenant_mismatch',
        tLocale(
          resolvedLocale,
          'Header x-team-id does not match this server company context',
          '请求头中的团队标识与当前企业服务实例不匹配',
        ),
      );
    }
  }

  const targetId = pinnedTeamId || requestedTeamId || headerTeamId || auth.activeTeamId;
  if (!targetId) {
    throw new AppError(400, 'no_team', tServer(resolvedLocale, 'auth.no_team'));
  }
  const membership = auth.teams.find((t) => t.id === targetId);
  if (!membership) {
    throw new AppError(
      403,
      'forbidden',
      tServer(resolvedLocale, 'auth.team_forbidden'),
    );
  }
  return membership;
}

export function assertTeamRole(
  membership: TeamWithRole,
  minimumRole: TeamRole,
  message?: string,
  locale: Locale = DEFAULT_LOCALE,
): void {
  if (!hasMinimumRole(membership.role, minimumRole)) {
    throw new AppError(
      403,
      'forbidden',
      message ?? tServer(locale, 'auth.insufficient_role'),
    );
  }
}

async function assertActiveNodeAndOwner(
  node: typeof nodes.$inferSelect,
  req: FastifyRequest,
  db: Database,
  locale: Locale,
): Promise<void> {
  if (node.revokedAt) {
    throw new AppError(
      401,
      'node_unauthorized',
      tServer(locale, 'auth.node_token_invalid'),
    );
  }

  const pinnedTeamId = getPinnedTeamId(req);
  if (pinnedTeamId && node.teamId !== pinnedTeamId) {
    throw new AppError(
      403,
      'tenant_mismatch',
      tLocale(
        locale,
        'Node does not belong to this server company context',
        '节点不属于当前企业服务实例',
      ),
    );
  }

  const [check] = await db
    .select({
      teamStatus: teams.status,
      userStatus: users.status,
      memberStatus: teamMembers.status,
    })
    .from(teams)
    .innerJoin(users, eq(users.id, node.ownerUserId))
    .leftJoin(
      teamMembers,
      and(
        eq(teamMembers.teamId, node.teamId),
        eq(teamMembers.userId, node.ownerUserId),
      ),
    )
    .where(eq(teams.id, node.teamId))
    .limit(1);

  if (!check) {
    throw new AppError(
      401,
      'node_unauthorized',
      tServer(locale, 'auth.node_token_invalid'),
    );
  }

  if (check.teamStatus !== 'active') {
    throw new AppError(
      403,
      'tenant_suspended',
      tLocale(
        locale,
        'This company workspace is currently suspended',
        '当前企业工作空间已暂停服务',
      ),
    );
  }

  if (check.userStatus !== 'active' || check.memberStatus !== 'active') {
    throw new AppError(
      401,
      'node_unauthorized',
      tServer(locale, 'auth.node_token_invalid'),
    );
  }
}

export async function requireNodeAuth(
  req: FastifyRequest,
  db: Database,
): Promise<NodeAuthContext> {
  const locale = getRequestLocale(req);
  const token = extractBearerToken(req);
  if (!token) {
    throw new AppError(
      401,
      'node_unauthorized',
      tServer(locale, 'auth.node_token_missing'),
    );
  }
  const rows = await db
    .select()
    .from(nodes)
    .where(eq(nodes.tokenHash, sha256(token)))
    .limit(1);

  if (rows.length === 0) {
    throw new AppError(
      401,
      'node_unauthorized',
      tServer(locale, 'auth.node_token_invalid'),
    );
  }

  const node = rows[0];
  await assertActiveNodeAndOwner(node, req, db, locale);
  return { node };
}

export async function resolveMcpAuth(
  req: FastifyRequest,
  db: Database,
  config: ServerConfig,
): Promise<McpAuthContext> {
  const locale = getRequestLocale(req);
  const bearer = extractBearerToken(req);
  if (bearer) {
    // 0. Try short-lived scoped MCP token (injected in agent_turn jobs)
    const scoped = verifyScopedMcpToken(config.cookieSecret, bearer);
    if (scoped) {
      const pinnedTeamId = getPinnedTeamId(req);
      if (pinnedTeamId && scoped.teamId !== pinnedTeamId) {
        throw new AppError(
          403,
          'tenant_mismatch',
          tLocale(
            locale,
            'Scoped MCP token does not match this server company context',
            'MCP 凭证与当前企业服务实例不匹配',
          ),
        );
      }

      const [check] = await db
        .select({
          teamStatus: teams.status,
          userStatus: users.status,
          memberStatus: teamMembers.status,
        })
        .from(teams)
        .innerJoin(users, eq(users.id, scoped.userId))
        .leftJoin(
          teamMembers,
          and(
            eq(teamMembers.teamId, scoped.teamId),
            eq(teamMembers.userId, scoped.userId),
          ),
        )
        .where(eq(teams.id, scoped.teamId))
        .limit(1);

      if (!check || check.userStatus !== 'active' || check.memberStatus !== 'active') {
        throw new AppError(
          403,
          'account_disabled',
          tLocale(
            locale,
            'User membership is no longer active',
            '用户成员权限已失效或被停用',
          ),
        );
      }
      if (check.teamStatus !== 'active') {
        throw new AppError(
          403,
          'tenant_suspended',
          tLocale(
            locale,
            'This company workspace is currently suspended',
            '当前企业工作空间已暂停服务',
          ),
        );
      }
      if (scoped.nodeId) {
        const [nodeRow] = await db
          .select({ id: nodes.id, revokedAt: nodes.revokedAt })
          .from(nodes)
          .where(and(eq(nodes.id, scoped.nodeId), eq(nodes.teamId, scoped.teamId)))
          .limit(1);
        if (!nodeRow || nodeRow.revokedAt) {
          throw new AppError(
            401,
            'node_unauthorized',
            tServer(locale, 'auth.node_token_invalid'),
          );
        }
      }

      return {
        kind: 'scoped_mcp',
        teamId: scoped.teamId,
        userId: scoped.userId,
        nodeId: scoped.nodeId,
        nodeKind: scoped.nodeKind,
        sessionId: scoped.sessionId,
        localBinding: scoped.localBinding,
        privateKnowledgeAllowed: scoped.privateKnowledgeAllowed,
      };
    }

    // 1. Try node token
    const nodeRows = await db
      .select()
      .from(nodes)
      .where(eq(nodes.tokenHash, sha256(bearer)))
      .limit(1);
    if (nodeRows.length > 0) {
      const node = nodeRows[0];
      await assertActiveNodeAndOwner(node, req, db, locale);
      return {
        kind: 'node',
        teamId: node.teamId,
        userId: node.ownerUserId,
        nodeId: node.id,
        nodeKind: node.kind,
        privateKnowledgeAllowed: node.kind === 'personal',
      };
    }
  }

  // 2. Fallback to user session token / cookie
  const userAuth = await requireUserAuth(req, db, config);
  const team = resolveTeamContext(userAuth, null, req);
  return {
    kind: 'user',
    teamId: team.id,
    userId: userAuth.user.id,
    nodeId: null,
    nodeKind: null,
    privateKnowledgeAllowed: true,
  };
}

export interface UserOrNodeTeamAuth {
  kind: 'user' | 'node';
  teamId: string;
  userId: string;
  nodeId: string | null;
  nodeKind: 'personal' | 'team_headless' | null;
  role: TeamRole;
  isAdmin: boolean;
  privateAllowed: boolean;
}

export async function resolveUserOrNodeTeamAuth(
  req: FastifyRequest,
  db: Database,
  config: ServerConfig,
  options?: {
    requestedTeamId?: string | null;
    minimumRole?: TeamRole;
    roleDeniedMessage?: string;
  },
): Promise<UserOrNodeTeamAuth> {
  const locale = getRequestLocale(req);
  const bearer = extractBearerToken(req);

  if (bearer && bearer.startsWith('tbn_')) {
    const { node } = await requireNodeAuth(req, db);
    if (options?.requestedTeamId && node.teamId !== options.requestedTeamId) {
      throw new AppError(
        403,
        'forbidden',
        tServer(locale, 'auth.team_forbidden'),
      );
    }
    const [tm] = await db
      .select({ role: teamMembers.role })
      .from(teamMembers)
      .where(
        and(
          eq(teamMembers.teamId, node.teamId),
          eq(teamMembers.userId, node.ownerUserId),
          eq(teamMembers.status, 'active'),
        ),
      )
      .limit(1);
    if (!tm || (options?.minimumRole && !hasMinimumRole(tm.role, options.minimumRole))) {
      throw new AppError(403, 'forbidden', options?.roleDeniedMessage ?? tServer(locale, 'auth.team_forbidden'));
    }
    const effectiveRole = tm.role;
    return {
      kind: 'node',
      teamId: node.teamId,
      userId: node.ownerUserId,
      nodeId: node.id,
      nodeKind: node.kind,
      role: effectiveRole,
      isAdmin: hasMinimumRole(effectiveRole, 'admin'),
      privateAllowed: node.kind === 'personal',
    };
  }

  const auth = await requireUserAuth(req, db, config);
  const team = resolveTeamContext(auth, options?.requestedTeamId ?? null, req, locale);
  if (options?.minimumRole) {
    assertTeamRole(team, options.minimumRole, options.roleDeniedMessage, locale);
  }
  return {
    kind: 'user',
    teamId: team.id,
    userId: auth.user.id,
    nodeId: null,
    nodeKind: null,
    role: team.role,
    isAdmin: hasMinimumRole(team.role, 'admin'),
    privateAllowed: true,
  };
}

/**
 * Atomically revokes team-scoped sessions, personal nodes, department memberships,
 * and active group session memberships when a member is disabled or removed.
 */
export async function revokeTeamMemberAccessTx(
  tx: DbExecutor,
  params: {
    teamId: string;
    userId: string;
    revokeAllUserSessions: boolean;
    now?: Date;
  },
): Promise<void> {
  const now = params.now ?? new Date();
  const teamSessionRows = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.teamId, params.teamId));
  const teamSessionIds = teamSessionRows.map((s) => s.id);
  if (teamSessionIds.length > 0) {
    await tx
      .update(sessionMembers)
      .set({ leftAt: now })
      .where(
        and(
          inArray(sessionMembers.sessionId, teamSessionIds),
          eq(sessionMembers.userId, params.userId),
          isNull(sessionMembers.leftAt),
        ),
      );
    await tx
      .update(sessionMembershipIntervals)
      .set({ leftAt: now })
      .where(
        and(
          inArray(sessionMembershipIntervals.sessionId, teamSessionIds),
          eq(sessionMembershipIntervals.userId, params.userId),
          isNull(sessionMembershipIntervals.leftAt),
        ),
      );
  }

  await tx.delete(departmentMembers).where(
    and(
      eq(departmentMembers.teamId, params.teamId),
      eq(departmentMembers.userId, params.userId),
    ),
  );

  // Revoke personal nodes owned by this user in this team
  await tx
    .update(nodes)
    .set({
      revokedAt: now,
      status: 'offline',
      updatedAt: now,
    })
    .where(
      and(
        eq(nodes.teamId, params.teamId),
        eq(nodes.ownerUserId, params.userId),
        eq(nodes.kind, 'personal'),
        isNull(nodes.revokedAt),
      ),
    );

  // Immediately expire any unused node registration codes minted by this user
  await tx
    .update(nodeRegistrationCodes)
    .set({ expiresAt: now })
    .where(
      and(
        eq(nodeRegistrationCodes.teamId, params.teamId),
        eq(nodeRegistrationCodes.createdByUserId, params.userId),
        isNull(nodeRegistrationCodes.usedAt),
        gt(nodeRegistrationCodes.expiresAt, now),
      ),
    );

  // Delete auth sessions bound to this team (or all user sessions in single-company mode)
  if (params.revokeAllUserSessions) {
    await tx.delete(authSessions).where(eq(authSessions.userId, params.userId));
  } else {
    await tx
      .delete(authSessions)
      .where(
        and(
          eq(authSessions.userId, params.userId),
          or(
            eq(authSessions.tenantTeamId, params.teamId),
            eq(authSessions.activeTeamId, params.teamId),
            isNull(authSessions.activeTeamId),
          ),
        ),
      );
  }
}

export async function writeAuditLog(
  db: DbExecutor,
  input: {
    teamId: string;
    actorUserId?: string | null;
    actorNodeId?: string | null;
    action: string;
    resourceType: string;
    resourceId?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await db.insert(auditLogs).values({
    id: newId(),
    teamId: input.teamId,
    actorUserId: input.actorUserId ?? null,
    actorNodeId: input.actorNodeId ?? null,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId ?? null,
    metadata: input.metadata ?? {},
  });
}
