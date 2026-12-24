// When each project was last worked on by a person or an agent (the dashboard's order).
import { ACTOR as HOOK_ACTOR } from "../api/hooks";
import { SYSTEM_CALLER } from "../auth/caller";

export const RECENT_WORK_DAYS = 7;

export type RecentWorkRow = { project_id: string; last_work: string };

/**
 * One query for all projects: the newest event per project inside the window. Left out: the session-end hook, which
 * logs without anyone working, and the tracker's own system writes. GitHub webhook events (a push) count.
 * INDEXED BY: the ts index reads only the window (as in the "recent changes" feed).
 */
export function recentWorkStmt(db: D1Database, now = new Date()): D1PreparedStatement {
  const since = new Date(now.getTime() - RECENT_WORK_DAYS * 86400000).toISOString();
  return db
    .prepare(
      `SELECT project_id, MAX(ts) AS last_work FROM event INDEXED BY event_ts
       WHERE ts >= ? AND project_id IS NOT NULL AND actor NOT IN (?, ?)
       GROUP BY project_id`,
    )
    .bind(since, HOOK_ACTOR, SYSTEM_CALLER.actor);
}
