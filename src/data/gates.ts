/**
 * Gate decisions (spec F5): who may decide a gate milestone, what a decision does, the gate lock that
 * keeps agents from starting work behind an undecided gate, and the human override of that lock.
 *
 * Every rule that depends on rows other writers can change (latest decision, WP status, project
 * decision maker) is evaluated inside the write's own batch, not only read before it: a failing guard
 * aborts the whole batch (a NOT NULL violation, as with schedule_rev), so nothing is half-written.
 */
import { SET_STARTED_WP_STATUSES, STARTED_WP_STATUSES, isSetStartedStatus, isStartedStatus, type Caller, type ProjectRow, type WorkpackageRow } from "../types";
import { hasRole, requireAction } from "../auth/permissions";
import { POLICY } from "../policy";
import { activitySet, isSystem, touchProject } from "./activity";
import { createBaselineStmts } from "./baselines";
import { isClosedProjectStatus, projectClosedError, TransitionError } from "./rules";
import { recomputeScheduleStmts, scheduleBatch, snapMs, snapWp } from "./schedule";
import {
  ConflictError,
  ForbiddenError,
  LIVE,
  NotFoundError,
  ValidationError,
  eventStmt,
  eventStmtIfChanged,
  newId,
  now,
  slugify,
  type Diff,
} from "./util";

export type Decision = "go" | "go_with_conditions" | "hold" | "stop";
export const DECISIONS: readonly Decision[] = ["go", "go_with_conditions", "hold", "stop"];
/** Decisions that open a gate (unlock its WPs and take a baseline). */
export const OPENING_DECISIONS: readonly Decision[] = ["go", "go_with_conditions"];
export type GateRef = { milestone_id: string; title: string };
export type DecisionInput = {
  decision: Decision;
  note_md?: string;
  evidence?: string[];
  conditions?: string[];
  on_behalf_of_decision_maker?: boolean;
};

const NOTE_MAX = 20000;
const REASON_MAX = 2000;
const EVIDENCE_MAX = 50;
const CONDITIONS_MAX = 20;
const CONDITION_TITLE_MAX = 200;

/** policy.gates.require_decision (default true); false = gates unlock when reached, like other milestones. */
export const gatesEnforced = (): boolean => POLICY.gates?.require_decision !== false;

const OPENING_SQL = `(${OPENING_DECISIONS.map((d) => `'${d}'`).join(", ")})`;
const STARTED_SQL = `(${STARTED_WP_STATUSES.map((s) => `'${s}'`).join(", ")})`;
const SET_STARTED_SQL = `(${SET_STARTED_WP_STATUSES.map((s) => `'${s}'`).join(", ")})`;
/** SQL: the latest decision of milestone alias `m` (NULL without one). */
export const latestDecisionSql = (m: string): string =>
  `(SELECT d.decision FROM decision d WHERE d.milestone_id = ${m}.id ORDER BY d.decided_at DESC, d.rowid DESC LIMIT 1)`;
/**
 * SQL: milestone alias `m` is a closed gate: a live gate that is not reached yet or whose latest decision
 * is not go / go_with_conditions. A go recorded before the gate is reached does not open it early.
 */
export const gateClosedSql = (m: string): string =>
  `(${m}.gate = 1 AND ${m}.deleted_at IS NULL AND (${m}.reached_at IS NULL OR COALESCE(${latestDecisionSql(m)}, '') NOT IN ${OPENING_SQL}))`;
/** SQL: WP alias `w` has no live, not dropped sub-WP (it is no parent). */
const noLiveChildSql = (w: string): string =>
  `NOT EXISTS (SELECT 1 FROM workpackage gsc WHERE gsc.parent_id = ${w}.id AND gsc.id != ${w}.id AND gsc.deleted_at IS NULL AND gsc.status != 'dropped')`;

/**
 * SQL: the CTE `gst(id)` (not correlated): live WPs with started work at or below them. Anchor: live, not dropped WPs
 * that are done or in review, have progress, or are doing without sub-WPs. Step: the live parent of a member that is
 * itself not dropped, not overridden and started (doing, review, done or progress). An overridden sub-WP's work does not count for the
 * WPs above it, so the parent rule (a parent is doing while a sub-WP is) never lifts a lock that an override let through.
 * `scope`: the SQL condition on the anchor's project. In the lock (`startedCte`) only the projects that hold a WP in the
 * unlocks of a closed gate are scanned: a lock never reaches another project. That scope can only add locks, so it is
 * used where a lock is read, never to decide whether a write needs a guard (`hasStartedBelow` scans the WP's project).
 */
const startedCteIn = (scope: string): string => `gst(id) AS (
    SELECT s.id FROM workpackage s WHERE s.deleted_at IS NULL AND s.status != 'dropped'
      AND (s.status IN ${SET_STARTED_SQL} OR s.progress > 0 OR (s.status = 'doing' AND ${noLiveChildSql("s")}))
      AND ${scope}
    UNION
    SELECT sp.id FROM gst JOIN workpackage sm ON sm.id = gst.id JOIN workpackage sp ON sp.id = sm.parent_id
      WHERE sm.gate_override_at IS NULL AND sm.status != 'dropped' AND (sm.status IN ${STARTED_SQL} OR sm.progress > 0)
        AND sp.deleted_at IS NULL)`;
const startedCte = startedCteIn(`s.project_id IN (SELECT gpw.project_id FROM milestone_link gpl JOIN milestone gpm ON gpm.id = gpl.milestone_id
        JOIN workpackage gpw ON gpw.id = gpl.workpackage_id WHERE gpl.role = 'unlocks' AND ${gateClosedSql("gpm")})`);

/**
 * SQL: WP alias `w` has not been started. Started = done, review, any progress, or doing when it has no sub-WPs or has started,
 * not overridden work below it (`gst`). A WP that went todo → blocked/waiting/dropped without progress is still
 * unstarted, so such a detour does not unlock it; nor does a parent that is doing only for an overridden sub-WP.
 * `gst`: the SQL that lists the gst ids (inside lockedCte the CTE itself, elsewhere a subquery with its own WITH).
 */
const gstSql = `WITH RECURSIVE ${startedCte} SELECT id FROM gst`;
const unstartedSql = (w: string, gst = gstSql): string =>
  `(NOT (${w}.status IN ${SET_STARTED_SQL} OR ${w}.progress > 0 OR (${w}.status = 'doing' AND (${noLiveChildSql(w)} OR ${w}.id IN (${gst})))))`;

type LockRow = Pick<WorkpackageRow, "id" | "parent_id" | "status" | "progress" | "gate_override_at"> & { deleted_at?: string | null };

/** Started for the gate lock (the rule of unstartedSql), on in-memory rows of one project: the ids of the started WPs. */
export function lockStartedIds(rows: Iterable<LockRow>): Set<string> {
  const live = [...rows].filter((w) => !w.deleted_at);
  const byId = new Map(live.map((w) => [w.id, w]));
  const parents = new Set(live.filter((w) => w.status !== "dropped" && w.parent_id && w.parent_id !== w.id).map((w) => w.parent_id!));
  const ran = (w: { status: string; progress: number }) => isStartedStatus(w.status) || w.progress > 0;
  const gst = new Set<string>();
  const stack = live
    .filter((w) => w.status !== "dropped" && (isSetStartedStatus(w.status) || w.progress > 0 || (w.status === "doing" && !parents.has(w.id))))
    .map((w) => w.id);
  while (stack.length) {
    const id = stack.pop()!;
    if (gst.has(id)) continue;
    gst.add(id);
    const m = byId.get(id)!;
    if (m.gate_override_at || m.status === "dropped" || !ran(m) || !m.parent_id || !byId.has(m.parent_id)) continue;
    stack.push(m.parent_id);
  }
  return new Set(
    live
      .filter((w) => isSetStartedStatus(w.status) || w.progress > 0 || (w.status === "doing" && (!parents.has(w.id) || gst.has(w.id))))
      .map((w) => w.id),
  );
}

/**
 * The reopened ancestors (`reopen`: done or dropped work packages a write sets back to todo or doing) that count as
 * started for the lock once the parent rule's `statuses` are stored (`rows`: the project's rows after the write, before
 * those statuses). Such a reopen starts that ancestor: below a gate lock it is refused like any other start, and the
 * write carries a gate guard on it. Decided on the rows alone, whether or not a gate is closed when they were read.
 */
export function startedReopens(
  rows: Iterable<LockRow>,
  statuses: ReadonlyMap<string, WorkpackageRow["status"]>,
  reopen: Iterable<{ id: string }>,
): string[] {
  const ids = [...reopen].map((r) => r.id).filter((id) => statuses.has(id));
  if (!ids.length) return [];
  const started = lockStartedIds([...rows].map((w) => (statuses.has(w.id) ? { ...w, status: statuses.get(w.id)! } : w)));
  return ids.filter((id) => started.has(id));
}

/**
 * SQL: the CTE `glk(id, milestone_id, title, due_date, sort)` of all gate-locked WPs with the gate that
 * locks them. Roots: live, unstarted, not overridden WPs in the `unlocks` of a closed gate. The lock covers
 * every live descendant of a root (sub-WPs would otherwise raise the derived progress behind the gate),
 * except a descendant overridden on its own (and its subtree). Not correlated, so it can sit in any statement.
 */
const lockedCte = (): string => `WITH RECURSIVE ${startedCte}, glk(id, milestone_id, title, due_date, sort) AS (
    SELECT gw.id, gm.id, gm.title, gm.due_date, gm.sort FROM milestone_link gl
      JOIN milestone gm ON gm.id = gl.milestone_id JOIN workpackage gw ON gw.id = gl.workpackage_id
      WHERE gl.role = 'unlocks' AND ${gateClosedSql("gm")} AND gw.deleted_at IS NULL AND gw.gate_override_at IS NULL AND ${unstartedSql("gw", "SELECT id FROM gst")}
    UNION
    SELECT gc.id, glk.milestone_id, glk.title, glk.due_date, glk.sort FROM workpackage gc JOIN glk ON gc.parent_id = glk.id
      WHERE gc.deleted_at IS NULL AND gc.gate_override_at IS NULL)`;
/** SQL: WP alias `w` is gate-locked (always false when the policy turns gate decisions off). */
export const gateLockedSql = (w: string): string =>
  gatesEnforced() ? `(${w}.deleted_at IS NULL AND ${w}.id IN (${lockedCte()} SELECT id FROM glk))` : "0";

const GATE_ORDER = "ORDER BY glk.due_date IS NULL, glk.due_date, glk.sort, glk.title, glk.milestone_id";

/** Gate-locked WPs of a project (sub-WPs of locked WPs included), each with the (first) gate that locks it. */
export async function gateLockedWpIds(db: D1Database, projectId: string): Promise<Map<string, GateRef>> {
  const out = new Map<string, GateRef>();
  if (!gatesEnforced()) return out;
  const { results } = await db
    .prepare(
      `${lockedCte()} SELECT glk.id AS wp_id, glk.milestone_id, glk.title FROM glk JOIN workpackage w ON w.id = glk.id
       WHERE w.project_id = ? ${GATE_ORDER}`,
    )
    .bind(projectId)
    .all<{ wp_id: string } & GateRef>();
  for (const r of results) if (!out.has(r.wp_id)) out.set(r.wp_id, { milestone_id: r.milestone_id, title: r.title });
  return out;
}

/**
 * "Gates" section of the context bundle (spec §4.4), after the open risks: the project's closed gates
 * (live gates not reached yet or whose latest decision is not go / go_with_conditions) and its gate-locked
 * WPs. "" when there are none. Trashed gates and WPs are left out.
 */
export async function gateStatusMarkdown(db: D1Database, projectId: string): Promise<string> {
  const { results: gates } = await db
    .prepare(
      `SELECT m.id, m.title, m.due_date, m.reached_at, ${latestDecisionSql("m")} AS latest FROM milestone m
       WHERE m.project_id = ? AND ${gateClosedSql("m")} ORDER BY m.due_date IS NULL, m.due_date, m.sort, m.title, m.id`,
    )
    .bind(projectId)
    .all<{ id: string; title: string; due_date: string | null; reached_at: string | null; latest: string | null }>();
  const locked = await gateLockedWpIds(db, projectId);
  if (!gates.length && !locked.size) return "";
  const { results: wps } = locked.size
    ? await db
        .prepare(`SELECT id, title FROM workpackage WHERE id IN (SELECT value FROM json_each(?)) AND ${LIVE()} ORDER BY sort, title, id`)
        .bind(JSON.stringify([...locked.keys()]))
        .all<{ id: string; title: string }>()
    : { results: [] as Array<{ id: string; title: string }> };
  const parts = ["## Gates\n"];
  if (gates.length)
    parts.push(
      `\nUndecided gates (closed until reached with a go decision):\n\n${gates
        .map((g) => `- ${g.title} (${g.id}; due ${g.due_date ?? "none"}; reached: ${g.reached_at ? "yes" : "no"}; latest decision: ${g.latest ?? "none"})`)
        .join("\n")}\n`,
    );
  if (wps.length)
    parts.push(
      `\nGate-locked work packages (not started until the gate is reached with a go decision, or a person's override):\n\n${wps
        .map((w) => `- ${w.title} (${w.id}; locked by gate ${locked.get(w.id)!.title})`)
        .join("\n")}\n`,
    );
  return parts.join("");
}

/** The gates that lock one WP right now, directly or through a locked ancestor ([] = not locked). */
export async function lockingGates(db: D1Database, wpId: string): Promise<GateRef[]> {
  if (!gatesEnforced()) return [];
  const { results } = await db
    .prepare(`${lockedCte()} SELECT DISTINCT glk.milestone_id, glk.title, glk.due_date, glk.sort FROM glk WHERE glk.id = ? ${GATE_ORDER}`)
    .bind(wpId)
    .all<GateRef>();
  return results.map((r) => ({ milestone_id: r.milestone_id, title: r.title }));
}

/**
 * 409 GATE_LOCKED for `wpId`. For a dashboard caller `current.override_endpoint` names the way through
 * (`overrideId`: the WP to override, default `wpId`); agents cannot override.
 */
export function gateLockedError(wpId: string, gates: GateRef[], by?: Caller, overrideId?: string): TransitionError {
  const names = gates.map((g) => `"${g.title}" (${g.milestone_id})`).join(", ") || "a gate";
  const person = by?.channel === "dashboard";
  const endpoint = `POST /api/workpackages/${overrideId ?? wpId}/gate-override`;
  return new TransitionError(
    `work package ${wpId} is locked by gate ${names}: it opens when the gate's required work packages are done or dropped and a person has recorded a go decision. ` +
      (person
        ? `To start it before the decision, record an override with a reason (${endpoint})`
        : `Do not decide it yourself: tell the user, and call record_gate_decision only when the user states the decision. ` +
          `Meanwhile log_progress with note: true is allowed on it; a person can override the lock in the dashboard`),
    { code: "GATE_LOCKED", gates, ...(person ? { override_endpoint: endpoint } : {}) },
  );
}

const GATE_GUARD_FAILED = /NOT NULL constraint failed: workpackage\.status/i;

/** SQL: WP alias `w` is a lock root itself (in the unlocks of a closed gate), not only below one. */
const directLockedSql = (w: string): string =>
  `(${w}.deleted_at IS NULL AND ${w}.gate_override_at IS NULL AND ${unstartedSql(w)} AND EXISTS (SELECT 1 FROM milestone_link dl
    JOIN milestone dm ON dm.id = dl.milestone_id WHERE dl.workpackage_id = ${w}.id AND dl.role = 'unlocks' AND ${gateClosedSql("dm")}))`;

/**
 * Guard statement for a batch: a no-op while WP `wpId` is not gate-locked (with `onlyViaAncestor`: not
 * locked through an ancestor alone; with `startedBelow`: or has no started, not overridden work below it),
 * else it fails a NOT NULL constraint and D1 rolls the whole batch back. Put it first.
 */
export const gateGuardStmt = (db: D1Database, wpId: string, onlyViaAncestor = false, startedBelow = false): D1PreparedStatement =>
  db
    .prepare(
      `UPDATE workpackage AS w SET status = NULL WHERE w.id = ? AND ${gateLockedSql("w")}${onlyViaAncestor ? ` AND NOT ${directLockedSql("w")}` : ""}${
        startedBelow ? ` AND w.id IN (${gstSql})` : ""
      }`,
    )
    .bind(wpId);

/**
 * WP `wpId` has started, not overridden work at or below it (`gst`): a doing parent status would count as started.
 * Scans the WP's own project whether or not it has a closed gate now: a lock recorded before the write still needs the
 * guard that this answer decides on.
 */
const hasStartedBelow = async (db: D1Database, wpId: string): Promise<boolean> =>
  !!(await db
    .prepare(`WITH RECURSIVE ${startedCteIn("s.project_id = (SELECT pw.project_id FROM workpackage pw WHERE pw.id = ?1)")} SELECT 1 AS hit WHERE ?1 IN (SELECT id FROM gst)`)
    .bind(wpId)
    .first());

/**
 * Writes that would start a gate-locked WP are refused for every caller but the system: agents always,
 * dashboard persons until the WP has an override (spec F5, §3: humans override with a reason). Refused:
 * - setting a locked WP to doing/review/done or changing its progress (`always`: any progress write);
 * - moving a WP that is locked only through its ancestors to another parent (that would lift the lock);
 * - creating a started WP under a locked WP, moving a started WP under one, or un-dropping a started WP below
 *   one (not when the WP has an override of its own: its work does not count for the WPs above it).
 * Each refusal is a pre-check (clear 409) plus a guard statement for the write's batch, so a lock that
 * appears between the read and the write (a `hold` recorded meanwhile) still refuses it.
 * `wp` is the stored row (null on create); `next` the write's fields. `derived`: `next.status` is the parent
 * rule's status of a parent; its doing is a start only when started, not overridden work is below it (`gst`).
 */
export async function startGuard(
  db: D1Database,
  by: Caller,
  wp: (Pick<WorkpackageRow, "id" | "status" | "progress" | "parent_id"> & { gate_override_at?: string | null }) | null,
  next: { status?: unknown; progress?: unknown; parent_id?: unknown },
  opts: { always?: boolean; derived?: boolean } = {},
): Promise<{ stmts: D1PreparedStatement[]; ids: string[] }> {
  const out: { stmts: D1PreparedStatement[]; ids: string[] } = { stmts: [], ids: [] };
  if (by.channel === "system" || !gatesEnforced()) return out;
  const status = next.status !== undefined ? next.status : (wp?.status ?? "todo");
  const progress = typeof next.progress === "number" ? next.progress : (wp?.progress ?? 0);
  const ruleDoing = !!wp && !!opts.derived && status === "doing";
  const below = wp && ruleDoing && progress <= 0 && status !== wp.status ? await hasStartedBelow(db, wp.id) : false;
  const startedAfter = progress > 0 || isSetStartedStatus(status) || (status === "doing" && (!ruleDoing || below || status === wp?.status));
  const oldParent = wp?.parent_id ?? null;
  const parent = next.parent_id !== undefined ? ((next.parent_id as string | null) ?? null) : oldParent;
  const parentChanged = !!wp && next.parent_id !== undefined && parent !== oldParent;
  const undropped = !!wp && wp.status === "dropped" && status !== "dropped" && !wp.gate_override_at;
  if (wp) {
    const toStarted = isStartedStatus(next.status) && next.status !== wp.status;
    const progressChange = typeof next.progress === "number" && next.progress !== wp.progress;
    if (opts.always || (toStarted && !ruleDoing) || progressChange) {
      const gates = await lockingGates(db, wp.id);
      if (gates.length) throw gateLockedError(wp.id, gates, by);
      out.stmts.push(gateGuardStmt(db, wp.id));
      out.ids.push(wp.id);
    } else if (toStarted) {
      // A parent's doing from the rule: refused only when it would count as started (progress of its own, or work below
      // it that counts).
      const gates = below || progress > 0 ? await lockingGates(db, wp.id) : [];
      if (gates.length) throw gateLockedError(wp.id, gates, by);
      out.stmts.push(gateGuardStmt(db, wp.id, false, true));
      out.ids.push(wp.id);
    }
    if (parentChanged) {
      const viaAncestor = await db
        .prepare(`SELECT 1 FROM workpackage w WHERE w.id = ? AND ${gateLockedSql("w")} AND NOT ${directLockedSql("w")}`)
        .bind(wp.id)
        .first();
      if (viaAncestor) throw gateLockedError(wp.id, await lockingGates(db, wp.id), by);
      out.stmts.push(gateGuardStmt(db, wp.id, true));
      out.ids.push(wp.id);
    }
  }
  if (parent && startedAfter && (parentChanged || !wp || undropped)) {
    const gates = await lockingGates(db, parent);
    if (gates.length) throw gateLockedError(parent, gates, by);
    out.stmts.push(gateGuardStmt(db, parent));
    out.ids.push(parent);
  }
  return out;
}

/** scheduleBatch for a batch that carries startGuard statements: a failed guard becomes 409 GATE_LOCKED. */
export async function gateGuardedBatch(db: D1Database, stmts: D1PreparedStatement[], ids: string[], by: Caller): Promise<D1Result[]> {
  try {
    return await scheduleBatch(db, stmts);
  } catch (e) {
    if (!GATE_GUARD_FAILED.test(String((e as Error)?.message ?? e))) throw e;
    for (const id of ids) {
      const gates = await lockingGates(db, id);
      if (gates.length) throw gateLockedError(id, gates, by);
    }
    throw gateLockedError(ids[0] ?? "?", [], by);
  }
}

/** Agents never take a gate away while it holds work back (that would be an override). */
export const agentGateRemovalError = (title: string): ForbiddenError =>
  new ForbiddenError(
    `milestone "${title}" is an undecided gate: agents cannot remove the gate flag, its unlocked work packages or the milestone; a person can do this in the dashboard`,
  );

// ---- override

/**
 * A person in the dashboard (editor or above) lets a gate-locked WP start before the decision. Stores
 * who, when and why; agents may then work on the WP normally.
 */
export async function overrideGateLock(db: D1Database, wpId: string, reason: string, by: Caller): Promise<WorkpackageRow> {
  if (by.channel !== "dashboard" || !by.personId)
    throw new ForbiddenError("a gate lock can only be overridden by a person in the dashboard, not by an agent");
  // The route maps to "write" (editor or above); checked here too for direct callers.
  requireAction(by, "write");
  const text = typeof reason === "string" ? reason.trim() : "";
  if (!text) throw new ValidationError("reason is required");
  if (text.length > REASON_MAX) throw new ValidationError(`reason must be at most ${REASON_MAX} characters`);
  const wp = await db.prepare(`SELECT * FROM workpackage WHERE id = ? AND ${LIVE()}`).bind(wpId).first<WorkpackageRow>();
  if (!wp) throw new NotFoundError(`workpackage ${wpId} not found`);
  const gates = await lockingGates(db, wp.id);
  const notLocked = () => new TransitionError(`workpackage ${wp.id} is not gate-locked`, { code: "GATE_NOT_LOCKED" });
  if (!gates.length) throw notLocked();
  const ts = now();
  const act = activitySet(by, ts, false);
  const res = await db.batch([
    db
      .prepare(
        `UPDATE workpackage AS w SET gate_override_by = ?, gate_override_at = ?, gate_override_reason = ?, version = version + 1, updated_at = ?${act.sql}
         WHERE w.id = ? AND w.version = ? AND ${gateLockedSql("w")}`,
      )
      .bind(by.personId, ts, text, ts, ...act.params, wp.id, wp.version),
    eventStmtIfChanged(db, {
      by,
      project_id: wp.project_id,
      entity: "workpackage",
      entity_id: wp.id,
      action: "gate_override",
      summary: `${wp.title}: started before gate decision (${gates.map((g) => g.title).join(", ")})`,
      diff: {
        gate_override_by: [null, by.personId],
        gate_override_at: [null, ts],
        gate_override_reason: [null, text],
        locked_by_gates: [gates.map((g) => g.milestone_id), null],
      },
    }),
    ...touchProject(db, by, wp.project_id, ts, false, true),
  ]);
  const fresh = await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(wp.id).first<WorkpackageRow>();
  if (!res[0].meta.changes) {
    if (fresh && fresh.version === wp.version) throw notLocked();
    throw new ConflictError("version conflict", fresh);
  }
  return fresh!;
}

// ---- decisions

/** Test seam: runs between the reads of recordGateDecision and its batch. */
let beforeDecisionWrite: (() => Promise<void>) | null = null;
export function setBeforeDecisionWriteForTesting(f: (() => Promise<void>) | null): void {
  beforeDecisionWrite = f;
}

const DECISION_GUARD_FAILED = /NOT NULL constraint failed: decision\.decided_by/i;
const decisionConflict = () =>
  new TransitionError("the gate, the project's status or its decision maker changed meanwhile; reload and try again", {
    code: "DECISION_CONFLICT",
  });

function optNote(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new ValidationError("note_md must be a string");
  const s = v.trim();
  if (s.length > NOTE_MAX) throw new ValidationError(`note_md must be at most ${NOTE_MAX} characters`);
  return s || null;
}

function stringList(v: unknown, name: string, max: number, itemMax: number): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== "string"))
    throw new ValidationError(`${name} must be a list of up to ${max} strings`);
  const out = (v as string[]).map((x) => x.trim());
  if (out.some((x) => !x || x.length > itemMax)) throw new ValidationError(`${name} entries must be 1..${itemMax} characters`);
  return out;
}

const URL_RE = /^https?:\/\/[^\s]+$/i;

/** Evidence entries: http(s) links, or ids of live context documents of the project (no other schemes). */
async function checkEvidence(db: D1Database, projectId: string, evidence: string[]): Promise<void> {
  const docs = evidence.filter((e) => !URL_RE.test(e));
  if (!docs.length) return;
  const { results } = await db
    .prepare(`SELECT id FROM context_doc WHERE project_id = ? AND ${LIVE()} AND id IN (SELECT value FROM json_each(?))`)
    .bind(projectId, JSON.stringify(docs))
    .all<{ id: string }>();
  const known = new Set(results.map((r) => r.id));
  const bad = docs.filter((d) => !known.has(d));
  if (bad.length) throw new ValidationError(`evidence must be http(s) links or context document ids of this project: ${bad.join(", ")}`);
}

/** Unique ids for new WPs, like upsertWorkpackage's (`<project>-<slug>`, `-2`… on collision, trash included). */
async function newWpIds(db: D1Database, projectId: string, titles: string[]): Promise<string[]> {
  const taken = new Set<string>();
  const out: string[] = [];
  for (const t of titles) {
    const base = `${projectId}-${slugify(t)}`.slice(0, 63).replace(/-+$/, "");
    let id = base;
    for (let n = 2; taken.has(id) || (await db.prepare("SELECT 1 FROM workpackage WHERE id = ?").bind(id).first()); n++)
      id = `${base}-${n}`;
    taken.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Record a decision on a gate milestone (spec F5).
 * - Only a person records: `decided_by` is always `by.personId` (for MCP the OAuth login's person);
 *   service tokens and callers without a person are refused, and the caller needs the decider role.
 * - The project needs a decision maker. A person: only they decide, or an admin on their behalf
 *   (`on_behalf_of_decision_maker` with a note). Free text (a body): any decider, the note naming the body.
 * - go / go_with_conditions take a baseline in the same batch; conditions become `todo` WPs linked to the
 *   gate as `requires` (spec F5; never `unlocks`, so a later hold does not lock them; the decision row
 *   keeps their ids too); stop puts the project on hold with `closure_decision_pending`.
 * - The decision event carries the decision, note, evidence, conditions and on_behalf (audit trail).
 * The batch re-checks the gate, the project status and the decision maker; a change meanwhile → 409.
 * A decision may be recorded before the gate is reached (`reached: false` in the result): it is stored and
 * baselined as usual, but the gate only opens once it is reached (spec §19).
 */
export async function recordGateDecision(
  db: D1Database,
  milestoneId: string,
  input: DecisionInput,
  by: Caller,
): Promise<{ decision_id: string; reached: boolean; baseline_id?: string; created_wps?: string[] }> {
  // F11: decider or above; service tokens never decide (also with on_behalf_of). A person records it:
  // decided_by is the caller's person (the OAuth login for MCP), never an agent or the system.
  requireAction(by, "decide");
  if (!by.personId) throw new ForbiddenError("gate decisions are recorded by a person (the logged-in user)");

  const raw = (input ?? {}) as Record<string, unknown>;
  const decision = raw.decision as Decision;
  if (!DECISIONS.includes(decision)) throw new ValidationError(`decision must be one of ${DECISIONS.join("|")}`);
  const note = optNote(raw.note_md);
  const evidence = stringList(raw.evidence, "evidence", EVIDENCE_MAX, 2000);
  const conditions = stringList(raw.conditions, "conditions", CONDITIONS_MAX, CONDITION_TITLE_MAX);
  if (conditions.length && decision !== "go_with_conditions")
    throw new ValidationError("conditions are only given with go_with_conditions");
  const onBehalfFlag = raw.on_behalf_of_decision_maker;
  if (onBehalfFlag !== undefined && onBehalfFlag !== null && typeof onBehalfFlag !== "boolean")
    throw new ValidationError("on_behalf_of_decision_maker must be true or false");

  const m = await db
    .prepare(`SELECT id, project_id, title, gate, due_date, reached_at FROM milestone WHERE id = ? AND ${LIVE()}`)
    .bind(milestoneId)
    .first<{ id: string; project_id: string; title: string; gate: number; due_date: string | null; reached_at: string | null }>();
  if (!m) throw new NotFoundError(`milestone ${milestoneId} not found`);
  if (m.gate !== 1) throw new ValidationError(`milestone ${m.id} is not a gate; set gate=true first`);
  const project = await db.prepare(`SELECT * FROM project WHERE id = ? AND ${LIVE()}`).bind(m.project_id).first<ProjectRow>();
  if (!project) throw new NotFoundError(`project ${m.project_id} not found`);
  if (isClosedProjectStatus(project.status)) throw projectClosedError(project.id, project.status);

  const dmPerson = project.decision_maker_person_id;
  const dmText = project.decision_maker_text;
  if (!dmPerson && !dmText)
    throw new TransitionError(
      "the project has no decision maker; set decision_maker (a person, or a body such as a steering board) before deciding a gate",
      { code: "DECISION_MAKER_MISSING", missing: ["decision_maker"] },
    );
  if (onBehalfFlag === true && !hasRole(by, "admin") && by.personId !== dmPerson)
    throw new ForbiddenError("only admins may record a decision on behalf of the decision maker");
  let onBehalf = false;
  if (dmPerson) {
    if (by.personId !== dmPerson) {
      if (onBehalfFlag !== true)
        throw new ForbiddenError(
          "only the project's decision maker may record decisions on its gates; an admin may record one on their behalf (on_behalf_of_decision_maker with a note)",
        );
      if (!note) throw new ValidationError("a decision recorded on behalf of the decision maker needs note_md");
      onBehalf = true;
    }
  } else if (!note) throw new ValidationError(`the decision maker is "${dmText}": note_md must name the body that decided`);
  await checkEvidence(db, project.id, evidence);

  const prev = await db
    .prepare("SELECT decision FROM decision WHERE milestone_id = ? ORDER BY decided_at DESC, rowid DESC LIMIT 1")
    .bind(m.id)
    .first<{ decision: string }>();
  const decisionId = newId();
  const ts = now();
  const opening = OPENING_DECISIONS.includes(decision);
  const wpIds = conditions.length ? await newWpIds(db, project.id, conditions) : [];
  const conditionRows = conditions.map((title, i) => ({ title, workpackage_id: wpIds[i] }));
  const baseline = opening
    ? createBaselineStmts(db, project.id, `Gate decision: ${m.title.slice(0, 150)} (${decision})`, by, { decision_id: decisionId })
    : null;
  // M4: the condition WPs are linked to the gate as requires (the gate's follow-up work).
  const links = wpIds.length
    ? (
        await db
          .prepare("SELECT workpackage_id, role FROM milestone_link WHERE milestone_id = ? ORDER BY workpackage_id")
          .bind(m.id)
          .all<{ workpackage_id: string; role: string }>()
      ).results
    : [];
  const requiresBefore = links.filter((l) => l.role === "requires").map((l) => l.workpackage_id);
  const requiresAfter = [...requiresBefore, ...wpIds];
  const schedule = wpIds.length
    ? await recomputeScheduleStmts(db, project.id, {
        wps: wpIds.map((id) => snapWp({ id, parent_id: null, start_date: null, end_date: null, depends_on: null })),
        milestones: [
          snapMs({
            id: m.id,
            due_date: m.due_date,
            requires: requiresAfter,
            unlocks: links.filter((l) => l.role === "unlocks").map((l) => l.workpackage_id),
          }),
        ],
        strict: false,
      })
    : null;

  // decided_by becomes NULL (a NOT NULL violation that aborts the batch) unless the gate is still a live
  // gate of this project, the project is still open and its decision maker is still the one checked above.
  const guard = `EXISTS (SELECT 1 FROM project p WHERE p.id = ? AND p.deleted_at IS NULL AND p.status NOT IN ('done', 'abandoned')
      AND p.decision_maker_person_id IS ? AND p.decision_maker_text IS ?)
    AND EXISTS (SELECT 1 FROM milestone gm WHERE gm.id = ? AND gm.project_id = ? AND gm.deleted_at IS NULL AND gm.gate = 1)`;
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO decision (id, project_id, milestone_id, decision, decided_by, decided_at, decision_note_md, evidence, conditions, on_behalf, actor, baseline_id, created_at)
         SELECT ?, ?, ?, ?, CASE WHEN ${guard} THEN ? ELSE NULL END, ?, ?, ?, ?, ?, ?, ?, ?`,
      )
      .bind(
        decisionId,
        project.id,
        m.id,
        decision,
        project.id,
        dmPerson,
        dmText,
        m.id,
        project.id,
        by.personId,
        ts,
        note,
        evidence.length ? JSON.stringify(evidence) : null,
        conditionRows.length ? JSON.stringify(conditionRows) : null,
        onBehalf ? 1 : 0,
        by.actor,
        baseline?.id ?? null,
        ts,
      ),
  ];
  // The decision record in the audit trail: what was decided, why, on what evidence, under which conditions.
  const diff: Diff = {
    decision: [prev?.decision ?? null, decision],
    note_md: [null, note],
    evidence: [null, evidence],
    conditions: [null, conditionRows],
    on_behalf: [null, onBehalf],
  };
  if (baseline) diff.baseline_id = [null, baseline.id];
  if (wpIds.length) {
    diff.created_workpackages = [null, wpIds];
    diff.requires = [requiresBefore, requiresAfter];
  }
  stmts.push(
    eventStmt(db, {
      by,
      project_id: project.id,
      entity: "milestone",
      entity_id: m.id,
      action: "decision",
      summary: `${m.title}: ${decision}`,
      diff,
    }),
  );
  for (const [i, id] of wpIds.entries()) {
    stmts.push(
      db
        .prepare(
          "INSERT INTO workpackage (id, project_id, title, status, progress, weight, sort, version, created_at, updated_at, last_progress_at, last_changed_at) VALUES (?, ?, ?, 'todo', 0, 1, 0, 1, ?, ?, ?, ?)",
        )
        .bind(id, project.id, conditions[i], ts, ts, isSystem(by) ? null : ts, isSystem(by) ? null : ts),
      eventStmt(db, {
        by,
        project_id: project.id,
        entity: "workpackage",
        entity_id: id,
        action: "create",
        summary: conditions[i],
        diff: { title: [null, conditions[i]], status: [null, "todo"], decision_id: [null, decisionId], required_by: [null, [m.id]] },
      }),
      db.prepare("INSERT INTO milestone_link (milestone_id, workpackage_id, role) VALUES (?, ?, 'requires')").bind(m.id, id),
    );
  }
  if (baseline) stmts.push(...baseline.stmts);
  if (decision === "stop") {
    const stopAct = activitySet(by, ts, true);
    stmts.push(
      db
        .prepare(
          `UPDATE project SET status = 'on_hold', closure_decision_pending = 1, version = version + 1, updated_at = ?${stopAct.sql} WHERE id = ?`,
        )
        .bind(ts, ...stopAct.params, project.id),
      eventStmt(db, {
        by,
        project_id: project.id,
        entity: "project",
        entity_id: project.id,
        action: "update",
        summary: `stop decision on ${m.title}: status, closure_decision_pending`,
        diff: {
          ...(project.status !== "on_hold" ? { status: [project.status, "on_hold"] } : {}),
          closure_decision_pending: [project.closure_decision_pending ?? 0, 1],
        },
      }),
    );
  }
  // A decision is progress on the project (spec F8); the stop branch above already wrote the columns.
  if (decision !== "stop") stmts.push(...touchProject(db, by, project.id, ts, true));
  if (schedule) stmts.push(...schedule.stmts);

  if (beforeDecisionWrite) await beforeDecisionWrite();
  try {
    await scheduleBatch(db, stmts);
  } catch (e) {
    if (DECISION_GUARD_FAILED.test(String((e as Error)?.message ?? e))) throw decisionConflict();
    throw e;
  }
  // reached=false: the decision is stored, but the gate stays closed until its requires are done or dropped.
  return {
    decision_id: decisionId,
    reached: m.reached_at !== null,
    ...(baseline ? { baseline_id: baseline.id } : {}),
    ...(wpIds.length ? { created_wps: wpIds } : {}),
  };
}
