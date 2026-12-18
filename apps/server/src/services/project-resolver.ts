import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import { normalizeGitRemote, parseNetworkGitRemote } from '@tboat/protocol';
import { projects } from '../db/schema.js';
import { writeAuditLog } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { newId, slugify } from '../lib/crypto.js';

export interface ProjectOption {
  id: string;
  name: string;
  gitRemote: string | null;
}

export function isGitRegisteredProject(
  project: Pick<typeof projects.$inferSelect, 'gitRemote' | 'gitRemoteAliases'> | null | undefined,
): boolean {
  return Boolean(
    project && (Boolean(project.gitRemote) || (project.gitRemoteAliases?.length ?? 0) > 0),
  );
}

/**
 * Validates and normalizes a Git remote URL or canonical remote identifier (e.g. `github.com/org/repo`).
 * Delegates to the shared `@tboat/protocol` parser to support absolute-path SCP (`git@host:/org/repo.git`)
 * and self-hosted Git with ports while rejecting local filesystem paths, `file://` URLs, and malformed remotes.
 */
export function sanitizeCanonicalGitRemote(raw: string | null | undefined): string {
  return parseNetworkGitRemote(raw, { allowCanonical: true }) ?? '';
}

export function deriveProjectNameFromRemote(
  normalizedRemote: string,
  workspaceName?: string | null,
): string {
  const trimmedName = workspaceName?.trim() ?? '';
  // Guard against git worktree leaf directory names like `req-4` overriding the real repository name.
  if (trimmedName.length > 0 && !/^(?:req-\d+|tboat[-/].+)$/i.test(trimmedName)) {
    return trimmedName.slice(0, 120);
  }
  const parts = normalizedRemote.split('/').filter(Boolean);
  const last = parts[parts.length - 1];
  return (last || normalizedRemote || 'project').slice(0, 120);
}

export async function findProjectByNormalizedRemote(
  ctx: ServerContext,
  teamId: string,
  rawGitRemote: string,
): Promise<{
  project: typeof projects.$inferSelect | null;
  normalizedGitRemote: string;
}> {
  const normalizedGitRemote = normalizeGitRemote(rawGitRemote);
  if (!normalizedGitRemote) {
    return { project: null, normalizedGitRemote: '' };
  }

  const direct = await ctx.db
    .select()
    .from(projects)
    .where(and(eq(projects.teamId, teamId), eq(projects.gitRemote, normalizedGitRemote)))
    .limit(1);

  if (direct.length > 0) {
    return { project: direct[0], normalizedGitRemote };
  }

  const teamProjects = await ctx.db
    .select()
    .from(projects)
    .where(eq(projects.teamId, teamId));

  const aliasMatch = teamProjects.find((p) =>
    (p.gitRemoteAliases ?? []).includes(normalizedGitRemote),
  );
  return { project: aliasMatch ?? null, normalizedGitRemote };
}

export async function resolveOrCreateGitProject(
  ctx: ServerContext,
  input: {
    teamId: string;
    gitRemote: string;
    workspaceName?: string | null;
    autoCreate: boolean;
    actorUserId?: string | null;
    actorNodeId?: string | null;
  },
): Promise<{
  project: typeof projects.$inferSelect | null;
  normalizedGitRemote: string;
  created: boolean;
}> {
  const normalizedGitRemote = sanitizeCanonicalGitRemote(input.gitRemote);
  if (!normalizedGitRemote) {
    const fallbackNorm = normalizeGitRemote(input.gitRemote);
    if (!fallbackNorm) {
      return { project: null, normalizedGitRemote: '', created: false };
    }
    const existingOnly = await findProjectByNormalizedRemote(ctx, input.teamId, fallbackNorm);
    return {
      project: existingOnly.project,
      normalizedGitRemote: existingOnly.normalizedGitRemote,
      created: false,
    };
  }

  const { project: existing } = await findProjectByNormalizedRemote(
    ctx,
    input.teamId,
    normalizedGitRemote,
  );
  if (existing) {
    return { project: existing, normalizedGitRemote, created: false };
  }

  if (!input.autoCreate) {
    return { project: null, normalizedGitRemote, created: false };
  }

  return ctx.db.transaction(async (tx) => {
    // Serialize auto-registration per (teamId, normalizedGitRemote) to avoid unique-key races.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`project_remote:${input.teamId}:${normalizedGitRemote}`}, 0))`,
    );

    const [direct] = await tx
      .select()
      .from(projects)
      .where(and(eq(projects.teamId, input.teamId), eq(projects.gitRemote, normalizedGitRemote)))
      .limit(1);
    if (direct) {
      return { project: direct, normalizedGitRemote, created: false };
    }

    const [alias] = await tx
      .select()
      .from(projects)
      .where(
        and(
          eq(projects.teamId, input.teamId),
          sql`${projects.gitRemoteAliases} @> ${JSON.stringify([normalizedGitRemote])}::jsonb`,
        ),
      )
      .limit(1);
    if (alias) {
      return { project: alias, normalizedGitRemote, created: false };
    }

    const derivedName = deriveProjectNameFromRemote(normalizedGitRemote, input.workspaceName);
    let slug = slugify(derivedName, 'project');
    const dupSlug = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.teamId, input.teamId), eq(projects.slug, slug)))
      .limit(1);
    if (dupSlug.length > 0) {
      slug = `${slug}-${newId().slice(0, 6)}`;
    }

    const [created] = await tx
      .insert(projects)
      .values({
        id: newId(),
        teamId: input.teamId,
        name: derivedName,
        slug,
        gitRemote: normalizedGitRemote,
        gitRemoteAliases: [],
        status: 'active',
        createdByUserId: input.actorUserId ?? null,
      })
      .returning();

    await writeAuditLog(tx, {
      teamId: input.teamId,
      actorUserId: input.actorUserId ?? null,
      actorNodeId: input.actorNodeId ?? null,
      action: 'project.auto_resolved_created',
      resourceType: 'project',
      resourceId: created.id,
      metadata: {
        name: created.name,
        gitRemote: normalizedGitRemote,
      },
    });

    return { project: created, normalizedGitRemote, created: true };
  });
}

export async function listTeamGitProjects(
  ctx: ServerContext,
  teamId: string,
  limit = 50,
): Promise<ProjectOption[]> {
  const rows = await ctx.db
    .select({
      id: projects.id,
      name: projects.name,
      gitRemote: projects.gitRemote,
      gitRemoteAliases: projects.gitRemoteAliases,
    })
    .from(projects)
    .where(
      and(
        eq(projects.teamId, teamId),
        eq(projects.status, 'active'),
        or(
          sql`${projects.gitRemote} IS NOT NULL`,
          sql`jsonb_array_length(${projects.gitRemoteAliases}) > 0`,
        ),
      ),
    )
    .orderBy(asc(projects.name), asc(projects.id))
    .limit(limit);

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    gitRemote: row.gitRemote ?? row.gitRemoteAliases[0] ?? null,
  }));
}

/**
 * Resolves an active registered Git project in `teamId` by exact ID, or by unique case-insensitive
 * slug, name, or canonical gitRemote / alias. Never returns archived or non-Git projects.
 */
export async function resolveTeamGitProjectBySelector(
  ctx: ServerContext,
  teamId: string,
  rawSelector: string,
): Promise<ProjectOption | null> {
  const selector = rawSelector.trim();
  if (!selector) return null;

  // 1. Exact ID lookup
  const [byId] = await ctx.db
    .select({
      id: projects.id,
      name: projects.name,
      gitRemote: projects.gitRemote,
      gitRemoteAliases: projects.gitRemoteAliases,
      status: projects.status,
    })
    .from(projects)
    .where(and(eq(projects.teamId, teamId), eq(projects.id, selector)))
    .limit(1);
  if (byId) {
    if (byId.status !== 'active' || !isGitRegisteredProject(byId)) return null;
    return {
      id: byId.id,
      name: byId.name,
      gitRemote: byId.gitRemote ?? byId.gitRemoteAliases[0] ?? null,
    };
  }

  const activeRows = await ctx.db
    .select({
      id: projects.id,
      name: projects.name,
      slug: projects.slug,
      gitRemote: projects.gitRemote,
      gitRemoteAliases: projects.gitRemoteAliases,
    })
    .from(projects)
    .where(
      and(
        eq(projects.teamId, teamId),
        eq(projects.status, 'active'),
        or(
          sql`${projects.gitRemote} IS NOT NULL`,
          sql`jsonb_array_length(${projects.gitRemoteAliases}) > 0`,
        ),
      ),
    );

  const lower = selector.toLowerCase();
  const bySlug = activeRows.filter((r) => r.slug.toLowerCase() === lower);
  if (bySlug.length === 1) {
    const r = bySlug[0]!;
    return { id: r.id, name: r.name, gitRemote: r.gitRemote ?? r.gitRemoteAliases[0] ?? null };
  }

  const byName = activeRows.filter((r) => r.name.trim().toLowerCase() === lower);
  if (byName.length === 1) {
    const r = byName[0]!;
    return { id: r.id, name: r.name, gitRemote: r.gitRemote ?? r.gitRemoteAliases[0] ?? null };
  }

  const normalizedRemote = sanitizeCanonicalGitRemote(selector);
  if (normalizedRemote) {
    const byRemote = activeRows.filter(
      (r) =>
        r.gitRemote === normalizedRemote ||
        (r.gitRemoteAliases ?? []).includes(normalizedRemote),
    );
    if (byRemote.length === 1) {
      const r = byRemote[0]!;
      return { id: r.id, name: r.name, gitRemote: r.gitRemote ?? r.gitRemoteAliases[0] ?? null };
    }
  }

  // Also allow matching repo basename of gitRemote (e.g. "coupert.com-aws" -> "github.com/org/coupert.com-aws") if unique.
  const byRepoLeaf = activeRows.filter((r) => {
    const remote = r.gitRemote ?? r.gitRemoteAliases[0] ?? '';
    const leaf = remote.split('/').at(-1)?.toLowerCase() ?? '';
    return leaf !== '' && leaf === lower;
  });
  if (byRepoLeaf.length === 1) {
    const r = byRepoLeaf[0]!;
    return { id: r.id, name: r.name, gitRemote: r.gitRemote ?? r.gitRemoteAliases[0] ?? null };
  }

  return null;
}

export async function loadProjectNameMap(
  ctx: ServerContext,
  teamId: string,
  projectIds: Iterable<string>,
): Promise<Map<string, string>> {
  const uniqueIds = Array.from(new Set(Array.from(projectIds).filter(Boolean)));
  if (uniqueIds.length === 0) return new Map();

  const rows = await ctx.db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(and(eq(projects.teamId, teamId), inArray(projects.id, uniqueIds)));

  return new Map(rows.map((r) => [r.id, r.name]));
}
