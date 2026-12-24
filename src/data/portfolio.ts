// Portfolio overview (spec F9, release R4.2): summary counters, upcoming deadlines, my work packages.
// Read-only. The SQL builders and the two WP lists were drafted by Copilot. Every query requires the
// child AND its project to be live (a trashed project hides its children even if they kept deleted_at NULL).
import type { ProjectRow, PersonRefOut, WorkpackageRow } from "../types";
import { effectiveCategories, isHuman } from "./categories";
import { computeWpProgress } from "./progress";
import { ForbiddenError, LIVE, NotFoundError } from "./util";
import { isStale, staleDaysFor } from "./activity";
import { INSTANCE } from "../generated/instance";
import { POLICY } from "../policy";
import { gateLockedSql, gatesEnforced, latestDecisionSql } from "./gates";
import { OPEN_WP_STATUSES } from "./rules";
import { riskSummaries } from "./risks";
import { personOuts, personRefOut } from "./persons";
import { healthByProject, healthReasonTexts } from "./health";

export type Counter = { count: number; project_ids: string[] };
export type PortfolioSummary = {
  by_status: Record<string, number>;
  overdue_milestones: Counter;
  gates_awaiting_decision: Counter;
  blocked: Counter;
  stale: Counter;
  missing_target_date: Counter;
  missing_owner: Counter;
  schedule_issues: Counter;
  open_high_risks: Counter;
  health: PortfolioHealth;
};
/** Open projects grouped by health state; empty states and projects without health are left out. */
export type PortfolioHealth = Partial<
  Record<"late" | "at_risk" | "stalled", Array<{ id: string; reasons?: string[] }>> & Record<"on_hold" | "on_track", string[]>
>;

const HEALTH_ORDER = ["late", "at_risk", "stalled", "on_hold", "on_track"] as const;

/** Health of the given open projects in one healthByProject call, grouped by state (ids sorted). */
async function portfolioHealth(db: D1Database, today: string, projectIds: string[]): Promise<PortfolioHealth> {
  const byId = await healthByProject(db, today, projectIds);
  const out: Record<string, unknown[]> = {};
  for (const id of [...projectIds].sort()) {
    const h = byId.get(id);
    if (!h) continue;
    let entry: unknown = id;
    if (h.state !== "on_track" && h.state !== "on_hold") {
      const reasons = healthReasonTexts(h);
      entry = reasons.length ? { id, reasons } : { id };
    }
    (out[h.state] ??= []).push(entry);
  }
  return Object.fromEntries(HEALTH_ORDER.filter((s) => out[s]).map((s) => [s, out[s]])) as PortfolioHealth;
}

const PROJECT_STATUSES = ["idea", "active", "on_hold", "done", "abandoned"];
const counter = (project_ids: string[]): Counter => ({ count: project_ids.length, project_ids });

async function ids(db: D1Database, sql: string): Promise<string[]> {
  const { results } = await db.prepare(sql).all<{ project_id: string }>();
  return [...new Set(results.map(({ project_id }) => project_id))].sort();
}

const OPEN_PROJECTS = "p.deleted_at IS NULL AND p.status NOT IN ('done','abandoned')";

const validateToday = (today: string): string => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    throw new Error("today must be YYYY-MM-DD");
  }
  return today;
};

export const QUERIES: Record<
  "overdue_milestones" | "gates_awaiting_decision" | "blocked" | "schedule_issues" | "missing_target_date" | "missing_owner",
  (today: string) => string
> = {
  overdue_milestones: (today) => {
    today = validateToday(today);
    return `SELECT DISTINCT p.id AS project_id FROM project p WHERE ${OPEN_PROJECTS} AND EXISTS (
      SELECT 1 FROM milestone m
      WHERE m.project_id = p.id
        AND m.deleted_at IS NULL
        AND m.due_date < '${today}'
        AND m.reached_at IS NULL
    )`;
  },

  gates_awaiting_decision: (_today) =>
    `SELECT DISTINCT p.id AS project_id FROM project p WHERE ${OPEN_PROJECTS} AND EXISTS (
      SELECT 1 FROM milestone m
      WHERE m.project_id = p.id
        AND m.deleted_at IS NULL
        AND m.gate = 1
        AND m.reached_at IS NOT NULL
        AND ${latestDecisionSql("m")} IS NULL
    )`,

  blocked: (_today) =>
    `SELECT DISTINCT p.id AS project_id FROM project p WHERE ${OPEN_PROJECTS} AND EXISTS (
      SELECT 1 FROM workpackage w
      WHERE w.project_id = p.id
        AND w.deleted_at IS NULL
        AND w.status = 'blocked'
    )`,

  schedule_issues: (_today) =>
    `SELECT DISTINCT p.id AS project_id FROM project p WHERE ${OPEN_PROJECTS} AND (
      EXISTS (
        SELECT 1 FROM workpackage w
        WHERE w.project_id = p.id
          AND w.deleted_at IS NULL
          AND w.schedule_issues IS NOT NULL
          AND w.schedule_issues != '[]'
      )
      OR EXISTS (
        SELECT 1 FROM milestone m
        WHERE m.project_id = p.id
          AND m.deleted_at IS NULL
          AND m.schedule_issues IS NOT NULL
          AND m.schedule_issues != '[]'
      )
    )`,

  missing_target_date: (_today) =>
    `SELECT DISTINCT p.id AS project_id FROM project p WHERE ${OPEN_PROJECTS} AND (
      p.target_date IS NULL OR trim(p.target_date) = ''
    )`,

  missing_owner: (_today) =>
    `SELECT DISTINCT p.id AS project_id FROM project p WHERE ${OPEN_PROJECTS} AND
      p.owner_person_id IS NULL
      AND (p.owner_text IS NULL OR trim(p.owner_text) = '')`,
};

/**
 * Portfolio counters as of `today` (YYYY-MM-DD). by_status counts all live projects; every other counter
 * covers open projects only (not done/abandoned). Stale reuses isStale/staleDaysFor, risks riskSummaries
 * (high = score >= 15), schedule issues are the stored ones ("[]" computed and clean, NULL not computed).
 * health groups the open projects by health state (the dashboard's rules, one healthByProject call).
 */
export async function summary(db: D1Database, today: string): Promise<PortfolioSummary> {
  const statusRows = await db
    .prepare(`SELECT status, COUNT(*) AS n FROM project WHERE ${LIVE()} GROUP BY status`)
    .all<{ status: string; n: number }>();
  const by_status: Record<string, number> = Object.fromEntries(PROJECT_STATUSES.map((s) => [s, 0]));
  for (const r of statusRows.results) by_status[r.status] = Number(r.n);

  const open = await db.prepare(`SELECT * FROM project p WHERE ${OPEN_PROJECTS}`).all<ProjectRow>();
  const now = new Date(`${today}T00:00:00Z`);
  const stale = open.results
    .filter((p) => isStale(p, staleDaysFor(p.category, INSTANCE.categories.project, POLICY.stale_days), now))
    .map((p) => p.id)
    .sort();
  const risks = await riskSummaries(
    db,
    open.results.map((p) => p.id),
  );
  const highRisk = [...risks.entries()]
    .filter(([, r]) => r.max_score !== null && r.max_score >= 15)
    .map(([id]) => id)
    .sort();

  const [overdue, gates, blocked, issues, noTarget, noOwner, health] = await Promise.all([
    ids(db, QUERIES.overdue_milestones(today)),
    ids(db, QUERIES.gates_awaiting_decision(today)),
    ids(db, QUERIES.blocked(today)),
    ids(db, QUERIES.schedule_issues(today)),
    ids(db, QUERIES.missing_target_date(today)),
    ids(db, QUERIES.missing_owner(today)),
    portfolioHealth(
      db,
      today,
      open.results.map((p) => p.id),
    ),
  ]);
  return {
    by_status,
    overdue_milestones: counter(overdue),
    gates_awaiting_decision: counter(gates),
    blocked: counter(blocked),
    stale: counter(stale),
    missing_target_date: counter(noTarget),
    missing_owner: counter(noOwner),
    schedule_issues: counter(issues),
    open_high_risks: counter(highRisk),
    health,
  };
}

export type PortfolioWp = {
  id: string;
  project_id: string;
  project_title: string;
  code: string | null;
  title: string;
  status: string;
  progress: number;
  start_date: string | null;
  end_date: string | null;
  waiting_until: string | null;
  effective_owner: PersonRefOut | null;
};

type PortfolioWpRow = {
  id: string;
  project_id: string;
  project_title: string;
  code: string | null;
  title: string;
  status: string;
  progress: number;
  start_date: string | null;
  end_date: string | null;
  waiting_until: string | null;
  owner_person_id: string | null;
  owner_text: string | null;
  project_owner_person_id: string | null;
  project_owner_text: string | null;
  human?: number | null;
  category?: string | null;
  parent_id?: string | null;
};

/** Keeps the rows whose effective `is_human` is true (own flag, else the effective category's default). */
async function onlyHuman(db: D1Database, rows: PortfolioWpRow[]): Promise<PortfolioWpRow[]> {
  const pids = [...new Set(rows.map((r) => r.project_id))];
  if (!pids.length) return rows;
  const { results } = await db
    .prepare(`SELECT id, parent_id, category, human FROM workpackage WHERE deleted_at IS NULL AND project_id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(pids))
    .all<WorkpackageRow>();
  const cats = effectiveCategories(results);
  return rows.filter((r) => isHuman({ human: r.human ?? null }, cats.get(r.id) ?? null));
}

/**
 * Effective progress of the rows' projects (as on the project page: parents = weighted mean of their
 * children, 'done' = 100) and the ids of WPs that have live children.
 */
async function progressOf(db: D1Database, rows: PortfolioWpRow[]): Promise<{ progress: Map<string, number>; parents: Set<string> }> {
  const pids = [...new Set(rows.map((r) => r.project_id))];
  if (!pids.length) return { progress: new Map(), parents: new Set() };
  const { results } = await db
    .prepare(
      `SELECT id, parent_id, status, progress, weight FROM workpackage WHERE deleted_at IS NULL AND project_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(pids))
    .all<WorkpackageRow>();
  // A parent whose children are all dropped is a leaf for progress (its own value counts), so not here.
  const parents = new Set(results.flatMap((w) => (w.parent_id && w.status !== "dropped" ? [w.parent_id] : [])));
  return { progress: computeWpProgress(results), parents };
}

/**
 * Maps rows to the API shape with effective progress. A parent whose children are all done (effective
 * progress 100) is done in substance and is dropped from these open lists.
 */
async function toPortfolioWps(db: D1Database, allRows: PortfolioWpRow[]): Promise<PortfolioWp[]> {
  const eff = await progressOf(db, allRows);
  const rows = allRows.filter((r) => !(eff.parents.has(r.id) && (eff.progress.get(r.id) ?? 0) >= 100));
  const people = await personOuts(
    db,
    rows.flatMap((row) => [row.owner_person_id, row.project_owner_person_id]),
  );

  return rows.map((row) => ({
    id: row.id,
    project_id: row.project_id,
    project_title: row.project_title,
    code: row.code ?? null,
    title: row.title,
    status: row.status,
    progress: eff.progress.get(row.id) ?? row.progress,
    start_date: row.start_date,
    end_date: row.end_date,
    waiting_until: row.waiting_until,
    effective_owner:
      personRefOut(row.owner_person_id, row.owner_text, people) ??
      personRefOut(row.project_owner_person_id, row.project_owner_text, people),
  }));
}

export async function upcomingWorkpackages(db: D1Database, opts: { project_id?: string; limit?: number }): Promise<PortfolioWp[]> {
  const requestedLimit = opts.limit ?? 50;
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(200, Math.trunc(requestedLimit))) : 50;

  const params: (string | number)[] = [];
  let projectFilter = "";

  if (opts.project_id !== undefined) {
    projectFilter = " AND w.project_id = ?";
    params.push(opts.project_id);
  }

  // No SQL LIMIT: toPortfolioWps drops finished parents, so the limit applies after it.
  const result = await db
    .prepare(
      `
      SELECT
        w.id,
        w.project_id,
        p.title AS project_title,
        w.code,
        w.title,
        w.status,
        w.progress,
        w.start_date,
        w.end_date,
        w.waiting_until,
        w.owner_person_id,
        w.owner_text,
        p.owner_person_id AS project_owner_person_id,
        p.owner_text AS project_owner_text
      FROM workpackage w
      JOIN project p ON p.id = w.project_id
      WHERE ${LIVE("w")}
        AND ${LIVE("p")}
        AND w.end_date IS NOT NULL
        AND w.status NOT IN ('done', 'dropped')
        ${projectFilter}
      ORDER BY w.end_date, p.title, w.sort, w.id
    `,
    )
    .bind(...params)
    .all<PortfolioWpRow>();

  return (await toPortfolioWps(db, result.results)).slice(0, limit);
}

/**
 * WHERE fragment for "this work package is mine" (aliases w = workpackage, p = project): assigned to the person,
 * or, unless assignedOnly, unassigned in a project the person owns. Shared by mineWorkpackages and the my-work feed.
 */
export function mineOwnership(personId: string, assignedOnly?: boolean): { sql: string; params: string[] } {
  if (assignedOnly) return { sql: "w.owner_person_id = ?", params: [personId] };
  return {
    sql: `(
        w.owner_person_id = ?
        OR (
          w.owner_person_id IS NULL
          AND (w.owner_text IS NULL OR trim(w.owner_text) = '')
          AND p.owner_person_id = ?
        )
      )`,
    params: [personId, personId],
  };
}

/**
 * SQL: WP alias `w` is unlocked by a live milestone not reached yet, as lockedWpIds (with gate decisions
 * enforced, gates lock through gateLockedSql instead).
 */
export const unreachedSql = (w: string): string =>
  `(${w}.id IN (SELECT ul.workpackage_id FROM milestone_link ul JOIN milestone um ON um.id = ul.milestone_id
     WHERE ul.role = 'unlocks' AND ${LIVE("um")} AND um.reached_at IS NULL${gatesEnforced() ? " AND um.gate = 0" : ""}))`;

/** A row of /api/workpackages/mine: what the My work page needs to act on it without a second read. */
export type MineWp = PortfolioWp & {
  waiting_reason: string | null;
  locked: boolean;
  version: number;
  /** No owner of its own: mine because I own the project. */
  via_project: boolean;
};

export async function mineWorkpackages(
  db: D1Database,
  personId: string | null,
  opts: {
    assigned_only?: boolean;
    sort?: "project" | "in_progress" | "start" | "end";
    human_only?: boolean;
    project_id?: string;
  },
): Promise<MineWp[]> {
  if (personId === null) {
    return [];
  }

  const sort = opts.sort ?? "project";

  const projectOrder = "p.title, p.id, w.sort, w.title, w.id";
  let orderBy: string;

  switch (sort) {
    case "project":
      orderBy = projectOrder;
      break;
    case "in_progress":
      orderBy = `CASE WHEN w.status = 'doing' THEN 0 ELSE 1 END, ${projectOrder}`;
      break;
    case "start":
      orderBy = `w.start_date IS NULL, w.start_date, ${projectOrder}`;
      break;
    case "end":
      orderBy = `w.end_date IS NULL, w.end_date, ${projectOrder}`;
      break;
    default: {
      const error = new Error("sort must be project|in_progress|start|end") as Error & { status: number };
      error.status = 400;
      throw error;
    }
  }

  const { sql: ownership, params: ownershipParams } = mineOwnership(personId, opts.assigned_only);

  const params: (string | number)[] = [...ownershipParams];
  let projectFilter = "";
  if (opts.project_id !== undefined) {
    projectFilter = " AND w.project_id = ?";
    params.push(opts.project_id);
  }

  const result = await db
    .prepare(
      `
      SELECT
        w.id,
        w.project_id,
        p.title AS project_title,
        w.code,
        w.title,
        w.status,
        w.progress,
        w.start_date,
        w.end_date,
        w.waiting_until,
        w.owner_person_id,
        w.owner_text,
        p.owner_person_id AS project_owner_person_id,
        p.owner_text AS project_owner_text,
        w.human,
        w.category,
        w.parent_id,
        w.waiting_reason,
        w.version,
        (${gateLockedSql("w")} OR ${unreachedSql("w")}) AS locked
      FROM workpackage w
      JOIN project p ON p.id = w.project_id
      WHERE ${LIVE("w")}
        AND ${LIVE("p")}
        AND w.status NOT IN ('done', 'dropped')
        AND ${ownership}
        ${projectFilter}
      ORDER BY ${orderBy}
    `,
    )
    .bind(...params)
    .all<PortfolioWpRow & { waiting_reason: string | null; version: number; locked: number }>();

  const extra = new Map(result.results.map((r) => [r.id, r]));
  const wps = await toPortfolioWps(db, opts.human_only ? await onlyHuman(db, result.results) : result.results);
  return wps.map((w) => {
    const r = extra.get(w.id)!;
    return {
      ...w,
      waiting_reason: r.waiting_reason,
      locked: r.locked === 1,
      version: r.version,
      via_project: !r.owner_person_id && !r.owner_text?.trim(),
    };
  });
}

export type MyWorkpackage = {
  id: string;
  project_id: string;
  project_title: string;
  code: string | null;
  title: string;
  status: string;
  end_date: string | null;
  /** Only when set (status waiting). */
  waiting_until?: string;
  human: boolean;
  verification: string;
  locked: boolean;
};

/**
 * The caller's open leaf WPs of open projects, for MCP clients (`list_my_workpackages`). Mine as in mineWorkpackages.
 * A leaf has no live sub-WP that is not dropped. Complete, never cut: a client may read "not listed" as "not open".
 */
export async function myOpenLeaves(
  db: D1Database,
  personId: string | null,
  opts: { assigned_only?: boolean; project_id?: string } = {},
): Promise<MyWorkpackage[]> {
  if (personId === null) throw new ForbiddenError("this login has no person, so it has no work packages of its own");
  if (opts.project_id !== undefined) {
    const known = await db.prepare(`SELECT 1 AS hit FROM project WHERE id = ? AND ${LIVE()}`).bind(opts.project_id).first();
    if (!known) throw new NotFoundError(`project ${opts.project_id} not found`);
  }
  const own = mineOwnership(personId, opts.assigned_only);
  const { results } = await db
    .prepare(
      `
      SELECT w.id, w.project_id, p.title AS project_title, w.code, w.title, w.status, w.end_date, w.waiting_until, w.verification,
        w.human, w.category, w.parent_id, ${gateLockedSql("w")} AS locked
      FROM workpackage w
      JOIN project p ON p.id = w.project_id
      WHERE ${LIVE("w")}
        AND ${LIVE("p")}
        AND p.status NOT IN ('done', 'abandoned')
        AND w.status NOT IN ('done', 'dropped')
        AND NOT EXISTS (SELECT 1 FROM workpackage c WHERE c.parent_id = w.id AND c.deleted_at IS NULL AND c.status != 'dropped')
        AND ${own.sql}
        ${opts.project_id !== undefined ? "AND w.project_id = ?" : ""}
      ORDER BY w.end_date IS NULL, w.end_date, p.title, w.sort, w.id
    `,
    )
    .bind(...own.params, ...(opts.project_id !== undefined ? [opts.project_id] : []))
    .all<PortfolioWpRow & { verification: string; locked: number }>();
  const human = new Set((await onlyHuman(db, results)).map((r) => r.id));
  return results.map((r) => ({
    id: r.id,
    project_id: r.project_id,
    project_title: r.project_title,
    code: r.code ?? null,
    title: r.title,
    status: r.status,
    end_date: r.end_date,
    ...(r.waiting_until ? { waiting_until: r.waiting_until } : {}),
    human: human.has(r.id),
    verification: r.verification,
    locked: r.locked === 1,
  }));
}

/** Open (OPEN_WP_STATUSES) live leaf WPs of open projects, any owner, nearest end date first. */
export async function openWorkpackages(
  db: D1Database,
  opts: { human_only?: boolean; project_id?: string; limit?: number },
): Promise<PortfolioWp[]> {
  const requested = opts.limit ?? 50;
  const limit = Number.isFinite(requested) ? Math.max(1, Math.min(200, Math.trunc(requested))) : 50;
  const params: (string | number)[] = [];
  let projectFilter = "";
  if (opts.project_id !== undefined) {
    projectFilter = " AND w.project_id = ?";
    params.push(opts.project_id);
  }
  // With human_only the filter needs the ancestors' categories, so it runs before the limit, in code.
  const sqlLimit = opts.human_only ? "" : " LIMIT ?";
  if (!opts.human_only) params.push(limit);
  const result = await db
    .prepare(
      `
      SELECT w.id, w.project_id, p.title AS project_title, w.code, w.title, w.status, w.progress, w.start_date, w.end_date,
        w.waiting_until, w.owner_person_id, w.owner_text, p.owner_person_id AS project_owner_person_id, p.owner_text AS project_owner_text,
        w.human, w.category, w.parent_id
      FROM workpackage w
      JOIN project p ON p.id = w.project_id
      WHERE ${LIVE("w")}
        AND ${LIVE("p")}
        AND p.status NOT IN ('done', 'abandoned')
        AND w.status IN (${OPEN_WP_STATUSES.map((s) => `'${s}'`).join(", ")})
        AND NOT EXISTS (SELECT 1 FROM workpackage c WHERE c.parent_id = w.id AND c.deleted_at IS NULL)
        ${projectFilter}
      ORDER BY w.end_date IS NULL, w.end_date, p.title, w.sort, w.id${sqlLimit}
    `,
    )
    .bind(...params)
    .all<PortfolioWpRow>();
  const rows = opts.human_only ? (await onlyHuman(db, result.results)).slice(0, limit) : result.results;
  return toPortfolioWps(db, rows);
}
