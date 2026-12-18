import { DesktopUsageReportSchema, usageGitRemote, type Project, type ProjectDirectoryEntry } from '@tboat/protocol';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { memories, nodes, projects, sessions, users } from '../db/schema.js';
import type { ServerContext } from '../lib/context.js';
import { serializeProject } from '../lib/serializers.js';
import { memoryEffectiveAt, sharedActiveMemory } from './knowledge.js';

function repository(raw?: string | null) {
  if (!raw) return null;
  const canonical = DesktopUsageReportSchema.shape.gitRemote.safeParse(raw);
  return canonical.success ? canonical.data : usageGitRemote(raw);
}

// Keep discovery read-only. Registering a repository exposes a team knowledge identity;
// an arbitrary workspace or usage report must not be able to do that.
export async function projectDirectory(ctx: ServerContext, teamId: string, owner: boolean) {
  const { db } = ctx;
  const [configured, activity, devices, handoffs, linked, counts] = await Promise.all([
    db.select().from(projects).where(eq(projects.teamId, teamId)).orderBy(asc(projects.id)),
    ctx.sql<{
      remote: string; last: string; tokens: number | null; members: string[] | null;
      requirements: string[] | null; devices: string[] | null;
    }[]>`
      SELECT e.git_remote AS remote, max(e.occurred_at) AS last,
        sum(e.total_tokens) FILTER (WHERE e.occurred_at >= date_trunc('month', now(), 'Asia/Shanghai'))::float8 AS tokens,
        array_agg(DISTINCT e.user_id) FILTER (WHERE e.user_id IS NOT NULL
          AND e.occurred_at >= date_trunc('month', now(), 'Asia/Shanghai')) AS members,
        array_agg(DISTINCT e.requirement_id) FILTER (WHERE e.requirement_id IS NOT NULL) AS requirements,
        array_agg(DISTINCT coalesce(e.node_id, r.node_id)) FILTER (WHERE coalesce(e.node_id, r.node_id) IS NOT NULL) AS devices
      FROM token_usage_events e
      LEFT JOIN runs r ON r.team_id = e.team_id AND r.id = e.run_id
      WHERE e.team_id = ${teamId} AND e.git_remote IS NOT NULL
      GROUP BY e.git_remote`,
    db.select({
      id: nodes.id, name: nodes.name, owner: users.displayName, workspaces: nodes.workspaces,
      lastHeartbeatAt: nodes.lastHeartbeatAt,
    }).from(nodes).innerJoin(users, eq(users.id, nodes.ownerUserId))
      .where(and(eq(nodes.teamId, teamId), isNull(nodes.revokedAt))),
    ctx.sql<{ remote: string; requirement: string }[]>`
      SELECT DISTINCT ref->>'gitRemote' AS remote, requirement_id AS requirement
      FROM stage_handoffs, jsonb_array_elements(git_refs) AS ref
      WHERE team_id = ${teamId} AND ref->>'gitRemote' IS NOT NULL`,
    db.selectDistinct({ project: sessions.projectId, requirement: sessions.requirementId })
      .from(sessions).where(and(eq(sessions.teamId, teamId),
        sql`${sessions.projectId} is not null and ${sessions.requirementId} is not null`)),
    db.select({ project: memories.projectId, count: sql<number>`count(*)::int` })
      .from(memories).where(and(eq(memories.teamId, teamId), eq(memories.scope, 'project'),
        sharedActiveMemory, memoryEffectiveAt(new Date()))).groupBy(memories.projectId),
  ]);

  function entry(project: Project | null, remote: string | null) {
    return {
      project, remote, last: null as Date | null, tokens: null as number | null,
      members: new Set<string>(), devices: new Set<string>(), requirements: new Set<string>(),
    };
  }
  const entries = configured.map(p => entry(serializeProject(p), p.gitRemote));
  const byId = new Map(entries.map(e => [e.project!.id, e]));
  const byRemote = new Map<string, ReturnType<typeof entry>>();
  // Same precedence as the usage report: exact remote first, then one alias in project ID order.
  for (const e of entries) if (e.remote) byRemote.set(e.remote, e);
  for (const e of entries) {
    for (const alias of e.project!.gitRemoteAliases) if (!byRemote.has(alias)) byRemote.set(alias, e);
  }
  function discover(raw?: string | null) {
    const remote = repository(raw);
    if (!remote) return;
    let row = byRemote.get(remote);
    if (!row) {
      row = entry(null, remote);
      byRemote.set(remote, row);
      entries.push(row);
    }
    return row;
  }

  for (const activityRow of activity) {
    const row = discover(activityRow.remote);
    if (!row) continue;
    const last = new Date(activityRow.last);
    if (!row.last || row.last < last) row.last = last;
    if (activityRow.tokens !== null) row.tokens = (row.tokens ?? 0) + activityRow.tokens;
    for (const user of activityRow.members ?? []) row.members.add(user);
    for (const node of activityRow.devices ?? []) row.devices.add(node);
    for (const id of activityRow.requirements ?? []) row.requirements.add(id);
  }
  for (const device of devices) {
    for (const ws of device.workspaces) discover(ws.gitRemote)?.devices.add(device.id);
  }
  for (const h of handoffs) discover(h.remote)?.requirements.add(h.requirement);
  for (const s of linked) {
    if (s.project && s.requirement) byId.get(s.project)?.requirements.add(s.requirement);
  }
  const related = [...new Set(entries.flatMap(e => [...e.requirements]))];
  const states = related.length ? await ctx.sql<{ id: string; active: boolean }[]>`
    SELECT id, (board_status = 'in_progress' AND archived_at IS NULL) AS active
    FROM requirements WHERE team_id = ${teamId} AND id IN ${ctx.sql(related)}` : [];
  const progress = new Map(states.map(r => [r.id, r.active]));
  const knowledge = new Map(counts.map(c => [c.project, c.count]));
  const nodeInfo = new Map(devices.map(n => [n.id, {
    id: n.id, name: n.name, owner: n.owner, lastHeartbeatAt: n.lastHeartbeatAt?.toISOString() ?? null,
  }]));
  return entries.map(({ project, remote, last, tokens, members, devices, requirements }): ProjectDirectoryEntry => {
    const requirementIds = [...requirements].filter(id => progress.has(id));
    return {
      project, gitRemote: remote, name: project?.name ?? remote!.split('/').at(-1)!,
      lastActiveAt: last?.toISOString() ?? null, activeMemberIds: [...members],
      ...(owner ? { monthlyTokens: tokens } : {}),
      nodes: [...devices].flatMap(id => nodeInfo.get(id) ?? []),
      requirementIds, inProgress: requirementIds.filter(id => progress.get(id)).length,
      memoryCount: project ? knowledge.get(project.id) ?? 0 : 0,
    };
  }).sort((a, b) => (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? '') || a.name.localeCompare(b.name));
}
