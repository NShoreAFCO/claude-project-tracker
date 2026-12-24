// "My work" feeds: recent changes on what is mine, finished work I may close, and reviews waiting for me (read only).
import type { Caller, EventOut, WorkpackageRow } from "../types";
import { ACTOR as HOOK_ACTOR } from "../api/hooks";
import { canDo } from "../auth/permissions";
// @ts-expect-error plain browser module without types: the dashboard's natural code order
import { compareCode } from "../../public/js/order.js";
import { gateLockedSql, gatesEnforced } from "./gates";
import { mineOwnership } from "./portfolio";
import { computeWpProgress } from "./progress";
import { ForbiddenError, LIVE } from "./util";

export type RecentChange = EventOut & { project_title: string; wp_code: string | null };

/**
 * Events of the last `days` days on my work: work packages `mineWorkpackages` would return (done and dropped ones
 * included), milestones of projects where I am the decision maker, and projects I own. Live projects only, and
 * never my own actions and never the rows the Claude Code session hook logs. Newest first. One query.
 * INDEXED BY: without table statistics SQLite prefers walking the whole event table in id order for
 * `ORDER BY e.id DESC LIMIT`; the ts index reads only the window and sorts it.
 */
export async function recentForMe(
  db: D1Database,
  by: Caller,
  opts: { days?: number; limit?: number; assigned_only?: boolean; project_id?: string } = {},
): Promise<RecentChange[]> {
  if (!by.personId) throw new ForbiddenError("this is for people with a dashboard login; this caller has no person");
  const me = by.personId;
  const days = Math.min(Math.max(Math.trunc(opts.days ?? 7), 1), 30);
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 20), 1), 100);
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const own = mineOwnership(me, opts.assigned_only);

  const params: (string | number)[] = [since, me, by.actor, HOOK_ACTOR, ...own.params, me, me];
  let projectFilter = "";
  if (opts.project_id !== undefined) {
    projectFilter = " AND e.project_id = ?";
    params.push(opts.project_id);
  }
  params.push(limit);

  const { results } = await db
    .prepare(
      `SELECT e.*, pe.name AS person_name, p.title AS project_title, w.code AS wp_code
       FROM event e INDEXED BY event_ts
       JOIN project p ON p.id = e.project_id AND ${LIVE("p")}
       LEFT JOIN workpackage w ON e.entity = 'workpackage' AND w.id = e.entity_id AND w.project_id = p.id AND ${LIVE("w")}
       LEFT JOIN milestone m ON e.entity = 'milestone' AND m.id = e.entity_id AND m.project_id = p.id AND ${LIVE("m")}
       LEFT JOIN person pe ON pe.id = e.person_id
       WHERE e.ts >= ?
         AND (e.person_id IS NULL OR e.person_id <> ?)
         AND e.actor <> ?
         AND e.actor <> ?
         AND (
           (w.id IS NOT NULL AND ${own.sql})
           OR (m.id IS NOT NULL AND p.decision_maker_person_id = ?)
           OR (e.entity = 'project' AND e.entity_id = p.id AND p.owner_person_id = ?)
         )${projectFilter}
       ORDER BY e.id DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<RecentChange>();
  return results;
}

// ---- ready to close

export type ReadyWp = {
  id: string;
  project_id: string;
  project_title: string;
  code: string | null;
  title: string;
  status: string;
  progress: number;
  effective_progress: number;
  verification: string;
  end_date: string | null;
  waiting_until: string | null;
  version: number;
};

type ReadyRow = WorkpackageRow & { project_title: string; mine: number; gate_locked: number; unreached: number };

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Work packages that are finished but not closed and that the caller may close now: live, not done, dropped or in
 * review (those are listed by reviewsForMe), in a live project that is not closed, effective progress 100 (as the project tree shows it), not locked (closed gate, or
 * a milestone not reached yet that unlocks it). Mine as in mineWorkpackages, plus sign_off ones of projects where I
 * am the decision maker. sign_off needs "verify_sign_off", the rest "write". At most 100. One query: it reads all
 * live work packages of the projects concerned, because a parent counts by its children.
 */
export async function readyToClose(
  db: D1Database,
  by: Caller,
  opts: { assigned_only?: boolean; project_id?: string } = {},
): Promise<ReadyWp[]> {
  if (!by.personId || !canDo(by, "write")) return [];
  const own = mineOwnership(by.personId, opts.assigned_only);
  const params: string[] = [...own.params, by.personId];
  let projectFilter = "";
  if (opts.project_id !== undefined) {
    projectFilter = " AND w.project_id = ?";
    params.push(opts.project_id);
  }
  // as lockedWpIds: with gate decisions enforced, gates lock through gateLockedSql instead
  const notAGate = gatesEnforced() ? " AND um.gate = 0" : "";

  const { results } = await db
    .prepare(
      `WITH mine(id, project_id) AS (
         SELECT w.id, w.project_id FROM workpackage w JOIN project p ON p.id = w.project_id
         WHERE ${LIVE("w")} AND ${LIVE("p")} AND p.status NOT IN ('done', 'abandoned')
           AND w.status NOT IN ('done', 'dropped', 'review')
           AND (${own.sql} OR (w.verification = 'sign_off' AND p.decision_maker_person_id = ?))${projectFilter}
       )
       SELECT w.*, p.title AS project_title,
         (w.id IN (SELECT id FROM mine)) AS mine,
         (${gateLockedSql("w")}) AS gate_locked,
         (w.id IN (SELECT ul.workpackage_id FROM milestone_link ul JOIN milestone um ON um.id = ul.milestone_id
            WHERE ul.role = 'unlocks' AND ${LIVE("um")} AND um.reached_at IS NULL${notAGate})) AS unreached
       FROM workpackage w JOIN project p ON p.id = w.project_id
       WHERE ${LIVE("w")} AND ${LIVE("p")} AND w.project_id IN (SELECT project_id FROM mine)`,
    )
    .bind(...params)
    .all<ReadyRow>();

  const effective = computeWpProgress(results);
  const signOff = canDo(by, "verify_sign_off");
  return results
    .filter((w) => w.mine && !w.gate_locked && !w.unreached && (w.verification !== "sign_off" || signOff))
    .filter((w) => (effective.get(w.id) ?? 0) >= 100)
    .sort((a, b) => compareText(a.project_title, b.project_title) || compareText(a.project_id, b.project_id) || compareCode(a.code, b.code))
    .slice(0, 100)
    .map((w) => ({
      id: w.id,
      project_id: w.project_id,
      project_title: w.project_title,
      code: w.code ?? null,
      title: w.title,
      status: w.status,
      progress: w.progress,
      effective_progress: effective.get(w.id)!,
      verification: w.verification ?? "none",
      end_date: w.end_date,
      waiting_until: w.waiting_until ?? null,
      version: w.version,
    }));
}

// ---- waiting for my check

export type ReviewWp = {
  id: string;
  project_id: string;
  project_title: string;
  code: string | null;
  title: string;
  status: string;
  end_date: string | null;
  verification: string;
  version: number;
  review_check_md: string | null;
  review_command: string | null;
  can_complete: boolean;
  /** Time of the last change of the status to review, when the event log has it. */
  in_review_since?: string;
};

type ReviewRow = Omit<ReviewWp, "can_complete" | "in_review_since"> & { in_review_since: string | null };

/**
 * Work packages in review that the caller has to check: live, in a live project that is not closed, and the caller is
 * the reviewer. Without a reviewer who can act (none stored, in the trash, or without write access: a viewer, no
 * access role or no login email) the project's owner and decision maker get it; the stored reviewer stays. A person
 * without a role gets one on signing in, before this query runs. Only for callers with a person who may write, so
 * `review_command` never reaches a viewer.
 * Longest in review first (by the last change where the event log has no entry), at most 100. One query.
 */
export async function reviewsForMe(db: D1Database, by: Caller, opts: { project_id?: string } = {}): Promise<ReviewWp[]> {
  if (!by.personId || !canDo(by, "write")) return [];
  const params: string[] = [by.personId, by.personId, by.personId];
  let projectFilter = "";
  if (opts.project_id !== undefined) {
    projectFilter = " AND w.project_id = ?";
    params.push(opts.project_id);
  }

  const { results } = await db
    .prepare(
      `SELECT * FROM (
         SELECT w.id, w.project_id, p.title AS project_title, w.code, w.title, w.status, w.end_date, w.verification,
           w.version, w.review_check_md, w.review_command, w.updated_at,
           (SELECT e.ts FROM event e
              WHERE e.project_id = w.project_id AND e.entity = 'workpackage' AND e.entity_id = w.id
                AND json_extract(e.diff_json, '$.status[1]') = 'review'
              ORDER BY e.id DESC LIMIT 1) AS in_review_since
         FROM workpackage w JOIN project p ON p.id = w.project_id
         LEFT JOIN person r ON r.id = w.reviewer_person_id AND ${LIVE("r")}
           AND r.email IS NOT NULL AND r.access_role IN ('editor', 'decider', 'admin') -- the roles that may "write"
         WHERE ${LIVE("w")} AND ${LIVE("p")} AND p.status NOT IN ('done', 'abandoned') AND w.status = 'review'
           AND (r.id = ? OR (r.id IS NULL AND (p.owner_person_id = ? OR p.decision_maker_person_id = ?)))${projectFilter}
       )
       ORDER BY COALESCE(in_review_since, updated_at), id
       LIMIT 100`,
    )
    .bind(...params)
    .all<ReviewRow>();

  const signOff = canDo(by, "verify_sign_off");
  return results.map((w) => ({
    id: w.id,
    project_id: w.project_id,
    project_title: w.project_title,
    code: w.code ?? null,
    title: w.title,
    status: w.status,
    end_date: w.end_date,
    verification: w.verification ?? "none",
    version: w.version,
    review_check_md: w.review_check_md,
    review_command: w.review_command,
    can_complete: w.verification !== "sign_off" || signOff,
    ...(w.in_review_since ? { in_review_since: w.in_review_since } : {}),
  }));
}
