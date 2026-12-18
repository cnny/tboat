import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, assertTeamRole, requireUserAuth, resolveTeamContext } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';

const reportQuery = z.object({
  start: z.string().date(),
  end: z.string().date(),
  details: z.enum(['1']).optional(),
  offset: z.coerce.number().int().nonnegative().default(0),
  user: z.string().optional(),
  repo: z.string().optional(),
  department: z.string().optional(),
  agent: z.string().optional(),
  model: z.string().optional(),
  source: z.enum(['manual', 'auto']).optional(),
});

export async function registerReportRoutes(app: FastifyInstance, ctx: ServerContext) {
  const { sql } = ctx;
  app.get<{ Params: { teamId: string } }>('/api/v1/teams/:teamId/usage/me', async (req) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, req.params.teamId, req);
    const [row] = await sql`
      SELECT sum(total_tokens)::float8 AS total, count(*)::int AS executions,
             count(*) FILTER (WHERE total_tokens IS NULL)::int AS missing
      FROM token_usage_events
      WHERE team_id = ${team.id} AND user_id = ${auth.user.id}
        AND occurred_at >= date_trunc('month', now(), 'Asia/Shanghai')
        AND occurred_at <= now()`;
    return row;
  });

  app.get<{ Params: { teamId: string } }>('/api/v1/teams/:teamId/usage/me/daily', async (req) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, req.params.teamId, req);
    const days = await sql`
      WITH period AS (SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS today),
      daily AS (
        SELECT (occurred_at AT TIME ZONE 'Asia/Shanghai')::date AS day,
               sum(total_tokens)::float8 AS total, count(*)::int AS executions,
               count(*) FILTER (WHERE total_tokens IS NULL)::int AS missing
        FROM token_usage_events, period
        WHERE team_id = ${team.id} AND user_id = ${auth.user.id}
          AND occurred_at >= ((today - 364)::timestamp AT TIME ZONE 'Asia/Shanghai')
          AND occurred_at <= now()
        GROUP BY 1
      )
      SELECT to_char(today - n, 'YYYY-MM-DD') AS day,
             CASE WHEN daily.day IS NULL THEN 0 ELSE daily.total END AS total,
             coalesce(executions, 0) AS executions, coalesce(missing, 0) AS missing
      FROM period CROSS JOIN generate_series(364, 0, -1) AS n
      LEFT JOIN daily ON daily.day = today - n
      ORDER BY n DESC`;
    return { days };
  });

  app.get<{ Params: { teamId: string } }>('/api/v1/teams/:teamId/usage/me/requirements', async (req) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, req.params.teamId, req);
    // One submission may have one handoff row per recipient. Count its shared origin once.
    const weeks = await sql`
      WITH period AS (SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS today),
      deliveries AS (
        SELECT requirement_id, (today - (created_at AT TIME ZONE 'Asia/Shanghai')::date) / 7 AS bucket,
               count(DISTINCT coalesce(memory_origin_id, id))::int AS submissions
        FROM stage_handoffs, period
        WHERE team_id = ${team.id} AND confirmed_by_user_id = ${auth.user.id}
          AND handoff_kind = 'stage_complete'
          AND created_at >= ((today - 55)::timestamp AT TIME ZONE 'Asia/Shanghai') AND created_at <= now()
        GROUP BY 1, 2
      ), usage AS (
        SELECT requirement_id, (today - (occurred_at AT TIME ZONE 'Asia/Shanghai')::date) / 7 AS bucket,
               sum(total_tokens)::float8 AS tokens, count(*) FILTER (WHERE total_tokens IS NULL)::int AS missing
        FROM token_usage_events, period
        WHERE team_id = ${team.id} AND user_id = ${auth.user.id} AND requirement_id IS NOT NULL
          AND occurred_at >= ((today - 55)::timestamp AT TIME ZONE 'Asia/Shanghai') AND occurred_at <= now()
        GROUP BY 1, 2
      ), activity AS (
        SELECT bucket, requirement_id AS "requirementId", coalesce(submissions, 0) AS submissions,
               tokens, coalesce(missing, 0) AS missing
        FROM deliveries FULL JOIN usage USING (requirement_id, bucket)
      )
      SELECT to_char(today - n * 7 - 6, 'YYYY-MM-DD') AS start,
             to_char(today - n * 7, 'YYYY-MM-DD') AS "end",
             coalesce(json_agg(activity) FILTER (WHERE activity.bucket IS NOT NULL), '[]') AS items
      FROM period CROSS JOIN generate_series(7, 0, -1) AS n
      LEFT JOIN activity ON activity.bucket = n
      GROUP BY today, n ORDER BY n DESC`;
    return { weeks };
  });

  app.get<{ Params: { teamId: string } }>('/api/v1/teams/:teamId/usage', async (req) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, req.params.teamId, req);
    assertTeamRole(team, 'owner');
    const q = reportQuery.parse(req.query);
    const start = new Date(q.start + 'T00:00:00+08:00');
    const until = new Date(Date.parse(q.end + 'T00:00:00+08:00') + 86400000);
    const duration = until.getTime() - start.getTime();
    if (duration <= 0 || duration > 366 * 86400000) {
      throw new AppError(400, 'invalid_period', '请选择 1 至 366 天的日期范围');
    }
    const since = q.details ? start : new Date(start.getTime() - duration);
    // Resolve one canonical repository per event. A registered alias cannot multiply a row.
    const from = sql`
      FROM token_usage_events e
      LEFT JOIN users u ON u.id = e.user_id
      LEFT JOIN requirements r ON r.id = e.requirement_id AND r.team_id = e.team_id
      LEFT JOIN LATERAL (
        SELECT name, git_remote FROM projects
        WHERE team_id = e.team_id AND (git_remote = e.git_remote OR git_remote_aliases ? e.git_remote)
        ORDER BY (git_remote = e.git_remote) DESC NULLS LAST, id LIMIT 1
      ) p ON true
      WHERE e.team_id = ${team.id} AND e.occurred_at >= ${since.toISOString()}::timestamptz
        AND e.occurred_at < ${until.toISOString()}::timestamptz
      ${
        q.department
          ? sql`AND EXISTS (SELECT 1 FROM department_members d WHERE d.team_id = e.team_id
        AND d.department_id = ${q.department} AND d.user_id = e.user_id)`
          : sql``
      }
      ${q.user !== undefined ? sql`AND coalesce(e.user_id, '') = ${q.user}` : sql``}
      ${q.repo !== undefined ? sql`AND coalesce(p.git_remote, e.git_remote, '') = ${q.repo}` : sql``}
      ${q.agent ? sql`AND e.agent_kind = ${q.agent}` : sql``}
      ${q.model !== undefined ? sql`AND coalesce(e.model_id, '') = ${q.model}` : sql``}
      ${q.source ? sql`AND e.is_background = ${q.source === 'auto'}` : sql``}`;
    const dimensions = sql`
      e.user_id AS "userId", u.display_name AS employee,
      coalesce(p.git_remote, e.git_remote) AS repo, p.name AS project,
      e.agent_kind AS agent, e.model_id AS model, e.is_background AS background,
      r.id AS "requirementId", r.title AS requirement, r.board_status AS status`;
    if (q.details) {
      const rows = await sql`
        SELECT ${dimensions}, e.id, e.occurred_at AS "occurredAt", e.source,
          e.git_remote AS "gitRemote", e.total_tokens::float8 AS total, e.input_tokens::float8 AS input,
          e.output_tokens::float8 AS output, e.cached_tokens::float8 AS cached, e.reasoning_tokens::float8 AS reasoning
        ${from} ORDER BY e.occurred_at DESC, e.id DESC LIMIT 51 OFFSET ${q.offset}`;
      return { rows: rows.slice(0, 50), more: rows.length > 50 };
    }
    const [rows, members, delivery] = await Promise.all([
      sql`SELECT ${dimensions}, to_char(e.occurred_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS day,
          count(*)::int AS executions, count(*) FILTER (WHERE e.total_tokens IS NULL)::int AS missing,
          sum(e.total_tokens)::float8 AS total, sum(e.input_tokens)::float8 AS input,
          sum(e.output_tokens)::float8 AS output
        ${from} GROUP BY 1,2,3,4,5,6,7,8,9,10,11 ORDER BY day`,
      sql`SELECT m.user_id AS "userId", u.display_name AS employee, u.email,
          coalesce(json_agg(d.department_id) FILTER (WHERE d.department_id IS NOT NULL),'[]') AS departments
        FROM team_members m JOIN users u ON u.id = m.user_id
        LEFT JOIN department_members d ON d.team_id = m.team_id AND d.user_id = m.user_id
        WHERE m.team_id = ${team.id} AND m.status = 'active' GROUP BY m.user_id, u.display_name, u.email ORDER BY u.display_name`,
      sql`SELECT board_status AS status, count(*)::int AS count FROM requirements
          WHERE team_id = ${team.id} AND archived_at IS NULL GROUP BY board_status`,
    ]);
    return { rows, members, delivery };
  });
}
