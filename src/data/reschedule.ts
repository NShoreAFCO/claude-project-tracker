/**
 * A new end date for one work package and what moves with it (dashboard only). `planReschedule` is pure: a dependent
 * (through depends_on, transitively) whose start is before the new end of a moved predecessor starts on the latest
 * predecessor end and keeps its length in calendar days; nothing is pulled earlier. `rescheduleWorkpackage` previews the
 * plan or writes it in one batch over the versions the preview named.
 */
import type { Caller, WorkpackageRow } from "../types";
import { activitySet, projectActivityStmt } from "./activity";
import { gateLockedWpIds } from "./gates";
import { TransitionError, isClosedProjectStatus, projectClosedError } from "./rules";
import { recomputeScheduleStmts, scheduleBatch, snapWp, storedDependsOn } from "./schedule";
import { ConflictError, LIVE, NotFoundError, ValidationError, eventStmt, now } from "./util";
import { PROJECT_OPEN_SQL, VERSION_GUARD_FAILED, isDay, listWorkpackages, versionGuardStmt, wpDiff } from "./workpackages";

export interface PlanWp {
  id: string;
  code: string | null;
  title: string;
  status: string;
  parent_id: string | null;
  start_date: string | null;
  end_date: string | null;
  depends_on: string | null;
  version: number;
}
export interface PlanMilestone {
  id: string;
  title: string;
  due_date: string | null;
  reached_at: string | null;
  gate: number | null;
  version: number;
  requires: string[];
}
type Span = { start: string | null; end: string | null };
export type NotMovedReason = "done" | "dropped" | "locked" | "undated" | "cycle";
type Ref = { id: string; code: string | null; title: string };
export type Move = Ref & { from: Span; to: Span };
export type NotMoved = Ref & { reason: NotMovedReason; from: Span };
/** `date`: the parent's end or the milestone's due date; `item`: the work package that ends later than that. */
export type Note = Ref & { kind: "parent" | "milestone" | "gate"; date: string; item: Ref & { end: string } };
export interface Versions {
  /** id → version of every row the preview read its answer from. */
  rows: Record<string, number>;
  /** Ids of the preview's moves. */
  moves: string[];
}
export interface Plan {
  moves: Move[];
  not_moved: NotMoved[];
  notes: Note[];
  versions: Versions;
}

const DAY = 86_400_000;
const ms = (d: string): number => Date.parse(`${d}T00:00:00Z`);
const addDays = (d: string, n: number): string => new Date(ms(d) + n * DAY).toISOString().slice(0, 10);
const ref = (w: { id: string; code?: string | null; title: string }): Ref => ({ id: w.id, code: w.code ?? null, title: w.title });

export function planReschedule(wps: PlanWp[], milestones: PlanMilestone[], locked: ReadonlySet<string>, id: string, end: string): Plan {
  const byId = new Map(wps.map((w) => [w.id, w]));
  const item = byId.get(id)!;
  const preds = new Map(wps.map((w) => [w.id, storedDependsOn(w.depends_on).filter((d) => d !== w.id && byId.has(d))]));
  const succ = new Map<string, string[]>();
  for (const w of wps) for (const p of preds.get(w.id)!) succ.set(p, [...(succ.get(p) ?? []), w.id]);

  // All dependents of the item, then topological order; edges back into the item are not followed.
  const reach = new Set<string>();
  const queue = [id];
  for (let i = 0; i < queue.length; i++)
    for (const s of succ.get(queue[i]) ?? [])
      if (s !== id && !reach.has(s)) {
        reach.add(s);
        queue.push(s);
      }
  const waiting = new Map([...reach].map((r) => [r, preds.get(r)!.filter((p) => p === id || reach.has(p)).length]));

  const from = (w: PlanWp): Span => ({ start: w.start_date, end: w.end_date });
  const own: Move = { ...ref(item), from: from(item), to: { start: item.start_date && item.start_date > end ? end : item.start_date, end } };
  const moves: Move[] = [own];
  const moved = new Map<string, Span>([[id, own.to]]);
  const notMoved: NotMoved[] = [];
  const used = new Set<string>([id]);
  const order = [id];
  for (let i = 0; i < order.length; i++) {
    const at = order[i];
    if (at !== id) {
      const w = byId.get(at)!;
      const pushers = preds.get(at)!.filter((p) => moved.has(p));
      const dated = !!w.start_date && !!w.end_date;
      if (pushers.length && (!dated || pushers.some((p) => moved.get(p)!.end! > w.start_date!))) {
        used.add(at);
        const reason: NotMovedReason | null =
          w.status === "done" || w.status === "dropped" ? w.status : locked.has(at) ? "locked" : dated ? null : "undated";
        if (reason) notMoved.push({ ...ref(w), reason, from: from(w) });
        else {
          let start = w.start_date!;
          for (const p of preds.get(at)!) {
            used.add(p);
            const e = moved.get(p)?.end ?? byId.get(p)!.end_date;
            if (e && e > start) start = e;
          }
          const to = { start, end: addDays(start, Math.round((ms(w.end_date!) - ms(w.start_date!)) / DAY)) };
          moved.set(at, to);
          moves.push({ ...ref(w), from: from(w), to });
        }
      }
    }
    for (const s of succ.get(at) ?? []) {
      const left = waiting.get(s);
      if (left === undefined) continue;
      waiting.set(s, left - 1);
      if (left === 1) order.push(s);
    }
  }
  // Never ready: on a dependency cycle or behind one, so no date can be worked out.
  for (const [r, left] of waiting)
    if (left > 0) {
      const w = byId.get(r)!;
      used.add(r);
      notMoved.push({ ...ref(w), reason: "cycle", from: from(w) });
    }

  const notes: Note[] = [];
  const endOf = (w: PlanWp): string | null => moved.get(w.id)?.end ?? w.end_date;
  for (const child of wps) {
    const parent = child.parent_id ? byId.get(child.parent_id) : undefined;
    if (!parent || (!moved.has(child.id) && !moved.has(parent.id))) continue;
    if (child.status === "dropped" || parent.status === "dropped") continue;
    const childEnd = endOf(child);
    const parentEnd = endOf(parent);
    if (childEnd && parentEnd && parentEnd < childEnd) {
      used.add(parent.id).add(child.id);
      notes.push({ kind: "parent", ...ref(parent), date: parentEnd, item: { ...ref(child), end: childEnd } });
    }
  }
  const usedMs: PlanMilestone[] = [];
  for (const m of milestones) {
    if (!m.due_date || m.reached_at) continue;
    for (const r of m.requires) {
      const e = moved.get(r)?.end;
      if (!e || e <= m.due_date) continue;
      usedMs.push(m);
      notes.push({ kind: m.gate ? "gate" : "milestone", ...ref(m), date: m.due_date, item: { ...ref(byId.get(r)!), end: e } });
    }
  }

  const rows: Record<string, number> = {};
  for (const u of used) rows[u] = byId.get(u)!.version;
  for (const m of usedMs) rows[m.id] = m.version;
  return { moves, not_moved: notMoved, notes, versions: { rows, moves: moves.map((m) => m.id) } };
}

/** The preview's versions as sent back with the write; 400 for anything else. */
function versionsInput(v: unknown): Versions {
  const x = v as Partial<Versions> | null;
  if (!x || typeof x !== "object" || !x.rows || typeof x.rows !== "object" || !Array.isArray(x.moves))
    throw new ValidationError("versions is required: send back the versions of the preview");
  return x as Versions;
}

/** Same rows at the same versions, and the same set of moves. */
function samePreview(seen: Versions, fresh: Versions, versionOf: ReadonlyMap<string, number>): boolean {
  if (Object.entries(seen.rows).some(([id, v]) => versionOf.get(id) !== v)) return false;
  if (Object.keys(fresh.rows).some((id) => !(id in seen.rows))) return false;
  return JSON.stringify([...seen.moves].sort()) === JSON.stringify([...fresh.moves].sort());
}

export interface RescheduleInput {
  end_date?: unknown;
  cascade?: unknown;
  /** Anything but `false` previews only. */
  dry_run?: unknown;
  versions?: unknown;
}

export async function rescheduleWorkpackage(
  db: D1Database,
  wpId: string,
  input: RescheduleInput,
  by: Caller,
): Promise<Plan & { written: string[] }> {
  const end = typeof input.end_date === "string" ? input.end_date.trim() : "";
  if (!isDay(end)) throw new ValidationError("end_date must be YYYY-MM-DD");
  const dryRun = input.dry_run !== false;
  const seen = dryRun ? null : versionsInput(input.versions);

  const found = await db
    .prepare(`SELECT project_id FROM workpackage WHERE id = ? AND ${LIVE()}`)
    .bind(wpId)
    .first<{ project_id: string }>();
  if (!found) throw new NotFoundError(`workpackage ${wpId} not found`);
  const projectId = found.project_id;
  // The schedule revision is read before the rows: a schedule write from here on aborts the batch.
  const project = await db
    .prepare(`SELECT status, schedule_rev FROM project WHERE id = ? AND ${LIVE()}`)
    .bind(projectId)
    .first<{ status: string; schedule_rev: number }>();
  if (!project) throw new NotFoundError(`project ${projectId} not found`);
  if (isClosedProjectStatus(project.status)) throw projectClosedError(projectId, project.status);

  const wps: WorkpackageRow[] = await listWorkpackages(db, projectId);
  const item = wps.find((w) => w.id === wpId);
  if (!item) throw new NotFoundError(`workpackage ${wpId} not found`);
  if (item.status === "done" || item.status === "dropped")
    throw new TransitionError(`workpackage ${wpId} is ${item.status}: it gets no new date`, { code: "WP_NOT_OPEN" });

  const [msRes, linkRes] = await db.batch([
    db.prepare(`SELECT id, title, due_date, reached_at, gate, version FROM milestone WHERE project_id = ? AND ${LIVE()}`).bind(projectId),
    db
      .prepare(
        "SELECT l.milestone_id, l.workpackage_id FROM milestone_link l JOIN milestone m ON m.id = l.milestone_id WHERE m.project_id = ? AND l.role = 'requires'",
      )
      .bind(projectId),
  ]);
  const links = linkRes.results as Array<{ milestone_id: string; workpackage_id: string }>;
  const milestones = (msRes.results as Array<Omit<PlanMilestone, "requires">>).map((m) => ({
    ...m,
    requires: links.filter((l) => l.milestone_id === m.id).map((l) => l.workpackage_id),
  }));
  const locked = new Set((await gateLockedWpIds(db, projectId)).keys());
  const plan = planReschedule(wps as PlanWp[], milestones, locked, wpId, end);
  if (!seen) return { ...plan, written: [] };

  const versionOf = new Map<string, number>([...wps, ...milestones].map((r) => [r.id, r.version]));
  if (!samePreview(seen, plan.versions, versionOf)) throw new ConflictError("version conflict", item);

  const byId = new Map(wps.map((w) => [w.id, w]));
  const writes = (input.cascade === true ? plan.moves : plan.moves.slice(0, 1)).flatMap((m) => {
    const row = byId.get(m.id)!;
    const next = { ...row, start_date: m.to.start, end_date: m.to.end };
    const diff = wpDiff(row as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>);
    return Object.keys(diff).length ? [{ row, next, diff }] : [];
  });
  if (!writes.length) return { ...plan, written: [] };

  const ts = now();
  const act = activitySet(by, ts, false);
  const projectAct = projectActivityStmt(db, by, projectId, ts, false, true);
  const schedule = await recomputeScheduleStmts(db, projectId, { wps: writes.map((w) => snapWp(w.next)) });
  const stmts = [
    db
      .prepare("UPDATE project SET schedule_rev = CASE WHEN schedule_rev = ? THEN schedule_rev ELSE NULL END WHERE id = ?")
      .bind(project.schedule_rev, projectId),
    ...Object.keys(plan.versions.rows)
      .filter((id) => byId.has(id))
      .map((id) => versionGuardStmt(db, id, plan.versions.rows[id])),
    ...writes.flatMap(({ row, next, diff }) => [
      db
        .prepare(
          `UPDATE workpackage SET project_id = CASE WHEN ${PROJECT_OPEN_SQL} THEN project_id ELSE NULL END, start_date = ?, end_date = ?, version = version + 1, updated_at = ?${act.sql} WHERE id = ?`,
        )
        .bind(projectId, next.start_date, next.end_date, ts, ...act.params, row.id),
      eventStmt(db, {
        by,
        project_id: projectId,
        entity: "workpackage",
        entity_id: row.id,
        action: "update",
        summary: `${row.title}: ${Object.keys(diff).join(", ")}`,
        diff,
      }),
    ]),
    ...(projectAct ? [projectAct] : []),
    ...schedule.stmts,
  ];
  try {
    await scheduleBatch(db, stmts);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (VERSION_GUARD_FAILED.test(msg)) throw new ConflictError("version conflict", item);
    if (/NOT NULL constraint failed: workpackage\.project_id/i.test(msg)) {
      const p = await db.prepare("SELECT status FROM project WHERE id = ?").bind(projectId).first<{ status: string }>();
      throw projectClosedError(projectId, p?.status ?? "done");
    }
    throw e;
  }
  return { ...plan, written: writes.map((w) => w.row.id) };
}
