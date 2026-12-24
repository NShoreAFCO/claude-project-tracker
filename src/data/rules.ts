/**
 * Status rules and closure (spec F3): which transitions need what, how blockers are referenced,
 * and moving open work packages to a follow-up project.
 */
import { isStartedStatus, type Caller, type ProjectRow, type WorkpackageRow } from "../types";
import { activitySet } from "./activity";
import { reachStmts } from "./milestones";
import { recomputeScheduleStmts, scheduleBatch, storeSchedule, storedDependsOn, type ScheduleIssue } from "./schedule";
import {
  ConflictError,
  ForbiddenError,
  LIVE,
  NotFoundError,
  ValidationError,
  diffFields,
  eventStmt,
  now,
  parseJsonArray,
  type Diff,
} from "./util";
import { gateLockedError, gateLockedSql, gatesEnforced, lockingGates, type GateRef } from "./gates";
import { resolvePersonRef } from "./persons";
import { isAgent } from "../auth/caller";
import { requireAction } from "../auth/permissions";

/** Machine-readable details of a refused transition (the 409 body's `current`). */
export type TransitionDetails = {
  code: string;
  open_workpackages?: Array<{ id: string; title: string; status: string }>;
  missing?: string[];
  /** RETENTION: when the item may be purged. */
  purgeable_at?: string;
  /** SCHEDULE_STRICT: the schedule issues the refused write would add. */
  issues?: ScheduleIssue[];
  /** GATE_LOCKED: the undecided gates that lock the work package. */
  gates?: Array<{ milestone_id: string; title: string }>;
  /** GATE_LOCKED for a dashboard caller: the override endpoint that lets the WP start. */
  override_endpoint?: string;
};

/** A status transition that the rules refuse (HTTP 409); `current` says why. */
export class TransitionError extends ConflictError {
  declare readonly current: TransitionDetails;
  constructor(message: string, current: TransitionDetails) {
    super(message, current);
  }
}

/** WP statuses that keep a project from being closed (and that may be moved to a follow-up project). */
export const OPEN_WP_STATUSES = ["todo", "doing", "review", "blocked", "waiting"] as const;
/** Closed project statuses. */
export const CLOSED_PROJECT_STATUSES = ["done", "abandoned"] as const;

export const isOpenWpStatus = (s: string): boolean => (OPEN_WP_STATUSES as readonly string[]).includes(s);
export const isClosedProjectStatus = (s: string): boolean => (CLOSED_PROJECT_STATUSES as readonly string[]).includes(s);

/** SQL condition on a workpackage row (no alias): open and not soft-deleted. */
export const OPEN_WP_SQL = `deleted_at IS NULL AND status IN (${OPEN_WP_STATUSES.map((s) => `'${s}'`).join(", ")})`;

export const todayUtc = (): string => new Date().toISOString().slice(0, 10);

const filled = (v: unknown): boolean => typeof v === "string" && v.trim() !== "";

// ---- projects

export async function openWorkpackages(db: D1Database, projectId: string): Promise<Array<{ id: string; title: string; status: string }>> {
  const { results } = await db
    .prepare(`SELECT id, title, status FROM workpackage WHERE project_id = ? AND ${OPEN_WP_SQL} ORDER BY sort, title`)
    .bind(projectId)
    .all<{ id: string; title: string; status: string }>();
  return results;
}

export function openWorkpackagesError(open: Array<{ id: string; title: string; status: string }>): TransitionError {
  return new TransitionError(
    `project has ${open.length} open work package${open.length === 1 ? "" : "s"}; finish, drop or move them before closing it as done`,
    { code: "OPEN_WORKPACKAGES", open_workpackages: open },
  );
}

/** Closure fields a project still needs for `status` (done: note and lessons learned; abandoned: note). */
export function closureMissing(status: string, row: Pick<ProjectRow, "closure_note_md" | "lessons_learned_md">): string[] {
  if (!isClosedProjectStatus(status)) return [];
  const missing: string[] = [];
  if (!filled(row.closure_note_md)) missing.push("closure_note_md");
  if (status === "done" && !filled(row.lessons_learned_md)) missing.push("lessons_learned_md");
  return missing;
}

export function closureError(status: string, missing: string[]): TransitionError {
  return new TransitionError(`status ${status} requires ${missing.join(" and ")} (lessons learned may be "none")`, {
    code: "CLOSURE_FIELDS_MISSING",
    missing,
  });
}

/** A closed project gets no new or reopened WPs; the way back is reopening the project. */
export function projectClosedError(projectId: string, status: string): TransitionError {
  return new TransitionError(
    `project ${projectId} is ${status}: work packages cannot be added or reopened; reopen the project (status active or on_hold) first`,
    { code: "PROJECT_CLOSED" },
  );
}

/** Derived project flags (computed on read). */
export function projectFlags(
  status: string,
  wps: WorkpackageRow[],
  derivedProgress: (wps: WorkpackageRow[]) => number,
): { stalled_blocked: boolean; closure_due: boolean } {
  const live = wps.filter((w) => !(w as { deleted_at?: string | null }).deleted_at);
  const ids = new Set(live.map((w) => w.id));
  const top = live.filter((w) => !w.parent_id || !ids.has(w.parent_id));
  const allClosed = live.every((w) => w.status === "done" || w.status === "dropped");
  return {
    stalled_blocked: top.some((w) => w.status === "blocked"),
    closure_due: !isClosedProjectStatus(status) && allClosed && live.some((w) => w.status === "done") && derivedProgress(live) >= 100,
  };
}

/** follows: projects this one continues; followed_by: its follow-up projects. */
export async function projectLinks(db: D1Database, projectId: string): Promise<{ follows: string[]; followed_by: string[] }> {
  const { results } = await db
    .prepare(
      `SELECT l.from_project_id, l.to_project_id FROM project_link l
       JOIN project f ON f.id = l.from_project_id AND ${LIVE("f")} JOIN project t ON t.id = l.to_project_id AND ${LIVE("t")}
       WHERE l.kind = 'follows' AND (l.from_project_id = ? OR l.to_project_id = ?) ORDER BY l.created_at, l.from_project_id, l.to_project_id`,
    )
    .bind(projectId, projectId)
    .all<{ from_project_id: string; to_project_id: string }>();
  return {
    follows: results.filter((r) => r.from_project_id === projectId).map((r) => r.to_project_id),
    followed_by: results.filter((r) => r.to_project_id === projectId).map((r) => r.from_project_id),
  };
}

// ---- work packages

export type BlockedRef = { kind: "wp" | "ms" | "ext" | "text"; ref: string };

/**
 * Classify a `blocked_by` value: `wp:<id>`, `ms:<id>`, `ext:<text>`, or free text (legacy values and
 * anything else stay valid as kind "text"). Empty → null.
 */
export function parseBlockedBy(v: string | null): BlockedRef | null {
  if (v == null) return null;
  const s = v.trim();
  if (!s) return null;
  const m = /^(wp|ms|ext):([\s\S]*)$/.exec(s);
  if (m && m[2].trim()) return { kind: m[1] as "wp" | "ms" | "ext", ref: m[2].trim() };
  return { kind: "text", ref: s };
}

/** `wp:` and `ms:` references must name an existing work package or milestone (not one in the trash). */
export async function checkBlockedRef(db: D1Database, v: unknown): Promise<void> {
  const ref = typeof v === "string" ? parseBlockedBy(v) : null;
  if (!ref || (ref.kind !== "wp" && ref.kind !== "ms")) return;
  const table = ref.kind === "wp" ? "workpackage" : "milestone";
  if (!(await db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND ${LIVE()}`).bind(ref.ref).first()))
    throw new ValidationError(`blocked_by: ${table} ${ref.ref} not found (use ext:<text> for external blockers)`);
}

type WpRuleState = Pick<WorkpackageRow, "status" | "progress" | "drop_reason" | "blocked_since" | "waiting_reason" | "waiting_until">;

/**
 * Apply the WP status rules to a write (mutates `fields`). `before` is the stored row, null on create.
 * - Auto-start: a `todo` WP whose progress rises above 0 becomes `doing`, unless the write sets a status.
 * - `blocked_since` defaults to today when the WP becomes `blocked`; cleared when it is not blocked.
 * - `waiting_reason` and `waiting_until` are cleared when the WP is not `waiting`.
 * - `waiting_until` is refused without status `waiting`; a new value is today or later, the stored one may be past.
 * - `dropped` needs a `drop_reason` (given in the write or already stored).
 */
export function applyWpRules(before: WpRuleState | null, fields: Record<string, unknown>, today = todayUtc()): void {
  const prev = before?.status ?? "todo";
  const progress = fields.progress;
  if (
    fields.status === undefined &&
    prev === "todo" &&
    typeof progress === "number" &&
    progress > 0 &&
    progress !== (before?.progress ?? 0)
  )
    fields.status = "doing";
  const next = String(fields.status ?? prev);
  if (next === "blocked") {
    if ((prev !== "blocked" || !before) && fields.blocked_since == null) fields.blocked_since = today;
  } else fields.blocked_since = null;
  const until = fields.waiting_until;
  if (next !== "waiting") {
    if (until != null) throw new ValidationError("waiting_until needs status waiting");
    fields.waiting_reason = null;
    fields.waiting_until = null;
  } else if (typeof until === "string" && until !== before?.waiting_until && until < today)
    throw new ValidationError("waiting_until must be today or later (UTC)");
  if (next === "dropped" && (prev !== "dropped" || !before || "drop_reason" in fields)) {
    const reason = "drop_reason" in fields ? fields.drop_reason : before?.drop_reason;
    if (!filled(reason))
      throw new TransitionError("status dropped requires drop_reason", { code: "DROP_REASON_MISSING", missing: ["drop_reason"] });
  }
}

// ---- status review

const reviewNoteMissing = (): ValidationError =>
  Object.assign(new ValidationError("REVIEW_NOTE_MISSING: status review needs review_check_md in the same write: what the reviewer has to check"), {
    batchCode: "REVIEW_NOTE_MISSING",
  });

/**
 * Checks a write that leaves the WP in `review` (run after applyWpRules); true when the write puts it there. Entering
 * needs an open WP (or a new one) and the note in the same write: a stored note is from an earlier review. In review
 * the note may change but not go.
 */
export function applyReviewRules(before: Pick<WorkpackageRow, "status" | "code" | "title"> | null, fields: Record<string, unknown>): boolean {
  if (String(fields.status ?? before?.status ?? "todo") !== "review") return false;
  const enters = before?.status !== "review";
  if (before && enters && !isOpenWpStatus(before.status))
    throw new TransitionError(`work package ${wpLabel(before)} is ${before.status}: reopen it before setting it to review`, { code: "REVIEW_NEEDS_OPEN" });
  if ((enters || "review_check_md" in fields) && !filled(fields.review_check_md)) throw reviewNoteMissing();
  return enters;
}

/**
 * The reviewer stored when a WP enters review (`wp`: its state after the write): the one named, else the person who owns
 * it (its own owner, else the project's; a free-text owner is no person). `live`: the person exists and is not in the trash.
 */
export function entryReviewer(
  wp: { reviewer_person_id?: unknown; owner_person_id?: unknown; owner_text?: unknown },
  projectOwnerId: string | null,
  live: (id: string) => boolean,
): string | null {
  const person = (v: unknown): string | null => (typeof v === "string" && live(v) ? v : null);
  return person(wp.reviewer_person_id) ?? person(wp.owner_person_id) ?? (wp.owner_text ? null : person(projectOwnerId));
}

/** A WP in review that nobody is named for. */
export type ReviewerMissing = { code: "REVIEWER_MISSING"; entity: "workpackage"; entity_id: string; related_id: ""; message: string };

/** REVIEWER_MISSING when a write puts `wp` (its state after it) into review, or takes its reviewer away there, without one. */
export const reviewerWarnings = (
  wp: Pick<WorkpackageRow, "id" | "code" | "title" | "status"> & { reviewer_person_id?: string | null },
  touched: boolean,
): ReviewerMissing[] =>
  touched && wp.status === "review" && !wp.reviewer_person_id
    ? [{ code: "REVIEWER_MISSING", entity: "workpackage", entity_id: wp.id, related_id: "", message: `${wpLabel(wp)} is in review without a reviewer: set reviewer.` }]
    : [];

// ---- parents: progress is calculated, never written

/** A parent has a sub-work package that is neither dropped nor in the trash (the ones computeWpProgress averages). */
export function isParentWp(wps: Iterable<Pick<WorkpackageRow, "id" | "parent_id" | "status"> & { deleted_at?: string | null }>, id: string): boolean {
  for (const w of wps) if (w.parent_id === id && w.id !== id && !w.deleted_at && w.status !== "dropped") return true;
  return false;
}

/**
 * Whether a create/update carries a progress value that a parent refuses: one that differs from the stored value.
 * 100 together with status done is what done does by itself.
 */
export const changesParentProgress = (before: Pick<WorkpackageRow, "progress">, fields: { status?: unknown; progress?: unknown }): boolean =>
  typeof fields.progress === "number" && fields.progress !== before.progress && !(fields.status === "done" && fields.progress === 100);

export const parentProgressError = (wp: Pick<WorkpackageRow, "code" | "title">): TransitionError =>
  new TransitionError(
    `work package ${wpLabel(wp)} has sub-work packages: progress of a parent is calculated from them; log on one of them, or set the status with upsert_workpackage`,
    { code: "PARENT_PROGRESS" },
  );

export const wpDroppedError = (wp: Pick<WorkpackageRow, "code" | "title">): TransitionError =>
  new TransitionError(`work package ${wpLabel(wp)} is dropped: set a status with upsert_workpackage before logging progress on it`, {
    code: "WP_DROPPED",
  });

// ---- status in the tree: a done work package has no open work below it, a dropped one takes its open work along

type TreeRow = Pick<WorkpackageRow, "id" | "parent_id" | "status" | "title" | "code" | "sort"> & { deleted_at?: string | null };

/** A done or dropped ancestor that a write reopened (todo or doing by the parent rule), reported next to the schedule issues. */
export type ParentReopened = {
  code: "PARENT_REOPENED";
  entity: "workpackage";
  entity_id: string;
  related_id: string;
  message: string;
};

/** A work package as a message names it: code and title. */
export const wpLabel = (w: Pick<WorkpackageRow, "code" | "title">): string => (w.code ? `${w.code} "${w.title}"` : `"${w.title}"`);

/** Open work packages below `id`, at any depth (trash left out), in list order. */
export function openDescendants<T extends TreeRow>(wps: Iterable<T>, id: string): T[] {
  const kids = new Map<string, T[]>();
  for (const w of wps) if (w.parent_id && !w.deleted_at) kids.set(w.parent_id, [...(kids.get(w.parent_id) ?? []), w]);
  const open: T[] = [];
  const seen = new Set<string>([id]);
  const stack = [id];
  while (stack.length) {
    for (const c of kids.get(stack.pop()!) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      stack.push(c.id);
      if (isOpenWpStatus(c.status)) open.push(c);
    }
  }
  return open.sort((a, b) => a.sort - b.sort || a.title.localeCompare(b.title));
}

/** Up to five work packages by name, the rest as a number. */
const wpNames = (wps: TreeRow[]): string => wps.slice(0, 5).map(wpLabel).join(", ") + (wps.length > 5 ? ` and ${wps.length - 5} more` : "");

/** Open sub-work packages that a write dropped together with the work package above them. */
export type ChildrenDropped = {
  code: "CHILDREN_DROPPED";
  entity: "workpackage";
  entity_id: string;
  related_id: "";
  message: string;
};

export const childrenDropped = (wp: Pick<WorkpackageRow, "id" | "code" | "title">, dropped: TreeRow[]): ChildrenDropped => ({
  code: "CHILDREN_DROPPED",
  entity: "workpackage",
  entity_id: wp.id,
  related_id: "",
  message: `${dropped.length} open sub-work package${dropped.length === 1 ? "" : "s"} below ${wpLabel(wp)} dropped with it: ${wpNames(dropped)}.`,
});

/**
 * An ancestor that was reopened although a gate locks it, and is still locked after the write: a reopen that leaves it
 * unstarted for the lock (todo without progress of its own, or doing only through overridden work) passes. One that
 * would make it count as started is a start and refused (GATE_LOCKED), usually a done ancestor: it keeps its progress.
 */
export type ParentGateLocked = {
  code: "PARENT_GATE_LOCKED";
  entity: "workpackage";
  entity_id: string;
  related_id: string;
  message: string;
};

export const parentGateLocked = (
  wp: Pick<WorkpackageRow, "id" | "code" | "title">,
  gates: GateRef[],
  status: ReopenStatus,
): ParentGateLocked => ({
  code: "PARENT_GATE_LOCKED",
  entity: "workpackage",
  entity_id: wp.id,
  related_id: gates[0].milestone_id,
  message: `${wpLabel(wp)} is locked by gate ${gates.map((g) => `"${g.title}" (${g.milestone_id})`).join(", ")}; it was reopened (${status}): tell the user.`,
});

// ---- parent status follows the sub-work packages

/** The two statuses the parent rule chooses between. */
export type ReopenStatus = "doing" | "todo";

/** Started for the parent rule: doing, in review or done, or any progress. */
export const isStartedWp = (w: Pick<WorkpackageRow, "status" | "progress">): boolean =>
  isStartedStatus(w.status) || w.progress > 0;

type RuleRow = TreeRow & Pick<WorkpackageRow, "progress">;

/** Live children per parent id (dropped ones included: a reopen on the way changes that). */
function liveChildren<T extends RuleRow>(rows: Iterable<T>): Map<string, string[]> {
  const kids = new Map<string, string[]>();
  for (const w of rows) if (w.parent_id && w.parent_id !== w.id && !w.deleted_at) kids.set(w.parent_id, [...(kids.get(w.parent_id) ?? []), w.id]);
  return kids;
}

/** The status the parent rule gives `id`: doing with a started live, not dropped child, todo without; null when it is no parent. */
export function parentRuleStatus<T extends RuleRow>(rows: Iterable<T>, id: string): ReopenStatus | null {
  let parent = false;
  for (const w of rows) {
    if (w.parent_id !== id || w.id === id || w.deleted_at || w.status === "dropped") continue;
    if (isStartedWp(w)) return "doing";
    parent = true;
  }
  return parent ? "todo" : null;
}

/**
 * The parent rule up the chains that start at the parent ids `from` (the state after a write in `byId`): a todo or doing
 * parent becomes doing when one of its live, not dropped sub-work packages is started, else todo; a parent that turns
 * doing counts as started for its own parent. `reopen`: done or dropped ancestors the write reopens (they take the rule's
 * status too). A parent in review that has an open sub-work package becomes doing, whether or not that one is started.
 * blocked, waiting, done and dropped parents stay. `emptied`: work packages the write took a live, not
 * dropped sub-work package from (lostParent); one left without any has no started sub-WP: a doing one with progress 0
 * becomes todo. Returns the new statuses, nearest first.
 */
export function parentRuleStatuses<T extends RuleRow>(
  byId: Map<string, T>,
  from: Iterable<string | null>,
  reopen: ReadonlySet<string> = new Set(),
  emptied: ReadonlySet<string> = new Set(),
): Map<string, ReopenStatus> {
  const kids = liveChildren(byId.values());
  const state = new Map<string, Pick<WorkpackageRow, "status" | "progress">>();
  const cur = (id: string) => state.get(id) ?? byId.get(id)!;
  const order: string[] = [];
  for (const start of from) {
    for (const a of ancestors(byId, start)) {
      const s = cur(a.id).status;
      if (s === "review") {
        if (!(kids.get(a.id) ?? []).some((id) => isOpenWpStatus(cur(id).status))) continue;
        state.set(a.id, { status: "doing", progress: a.progress });
        if (!order.includes(a.id)) order.push(a.id);
        continue;
      }
      if (s !== "todo" && s !== "doing" && !reopen.has(a.id)) continue;
      const list = (kids.get(a.id) ?? []).map(cur).filter((c) => c.status !== "dropped");
      if (!list.length && !(emptied.has(a.id) && s === "doing" && cur(a.id).progress <= 0)) continue;
      const next: ReopenStatus = list.some(isStartedWp) ? "doing" : "todo";
      if (next === s) continue;
      state.set(a.id, { status: next, progress: a.progress });
      if (!order.includes(a.id)) order.push(a.id);
    }
  }
  const out = new Map<string, ReopenStatus>();
  for (const id of order) if (state.get(id)!.status !== byId.get(id)!.status) out.set(id, state.get(id)!.status as ReopenStatus);
  return out;
}

/**
 * The parent a write takes a live, not dropped sub-work package from (`before` → `after`: dropped, trashed or moved
 * away), else null.
 */
export function lostParent(
  before: Pick<WorkpackageRow, "status" | "parent_id"> & { deleted_at?: string | null },
  after: Pick<WorkpackageRow, "status" | "parent_id"> & { deleted_at?: string | null },
): string | null {
  if (!before.parent_id || before.status === "dropped" || before.deleted_at) return null;
  return after.status === "dropped" || after.deleted_at || after.parent_id !== before.parent_id ? before.parent_id : null;
}

/**
 * A write on a parent that set todo or doing against its sub-work packages: the rule's status was stored instead. Also a
 * parent in review that went back to doing because it got an open sub-work package.
 */
export type ParentStatus = {
  code: "PARENT_STATUS";
  entity: "workpackage";
  entity_id: string;
  related_id: "";
  message: string;
};

export const parentStatusWarning = (wp: Pick<WorkpackageRow, "id">, status: ReopenStatus): ParentStatus => ({
  code: "PARENT_STATUS",
  entity: "workpackage",
  entity_id: wp.id,
  related_id: "",
  message: `status of a parent follows its sub-WPs: ${status}`,
});

/** What a write reports about the status changes the server made on other work packages. */
export type StatusWarning = ParentReopened | ChildrenDropped | ParentGateLocked | ParentStatus | ReviewerMissing;

/** 409 for marking `wp` done or in review while work below it is open. */
export function openSubWpsError(wp: Pick<WorkpackageRow, "code" | "title">, open: TreeRow[]): TransitionError {
  return new TransitionError(
    `work package ${wpLabel(wp)} has ${open.length} open sub-work package${open.length === 1 ? "" : "s"}: ${wpNames(open)}; mark them done or dropped first`,
    { code: "OPEN_SUBWPS", open_workpackages: open.map(({ id, title, status }) => ({ id, title, status })) },
  );
}

/** The live ancestors from `parentId` upwards, nearest first. */
function* ancestors<T extends TreeRow>(byId: Map<string, T>, parentId: string | null): Generator<T> {
  let cur = parentId;
  for (let depth = 0; cur && depth < 100; depth++) {
    const a = byId.get(cur);
    if (!a || a.deleted_at) return;
    yield a;
    cur = a.parent_id;
  }
}

/**
 * The ancestors, nearest first, that a write reopens (to the parent rule's status). `before` is null on create.
 *
 * Open work created or moved below a closed chain (a move counts when the work package is open or has open work
 * below it) reopens its done work packages, up to the first open one; a dropped one on the way refuses it
 * (409 PARENT_DROPPED).
 *
 * A work package reactivated in place (dropped to anything else, done to open) reopens every dropped ancestor, and
 * every done one that then has open work below it.
 */
export function ancestorsToReopen<T extends TreeRow>(
  byId: Map<string, T>,
  before: Pick<WorkpackageRow, "status" | "parent_id"> | null,
  next: { status: string; parent_id: string | null },
  openBelow: () => boolean,
): T[] {
  const open = isOpenWpStatus(next.status);
  const out: T[] = [];
  if (before && before.parent_id === next.parent_id) {
    const reactivated = before.status === "dropped" ? next.status !== "dropped" : before.status === "done" && open;
    if (!reactivated) return out;
    let openUnder = open;
    for (const a of ancestors(byId, next.parent_id)) {
      if (a.status === "dropped" || (a.status === "done" && openUnder)) {
        out.push(a);
        openUnder = true;
      }
    }
    return out;
  }
  if (!(open || (before && openBelow()))) return out;
  for (const a of ancestors(byId, next.parent_id)) {
    if (isOpenWpStatus(a.status)) break;
    if (a.status === "dropped")
      throw new TransitionError(
        `work package ${wpLabel(a)} is dropped: no open work can be put below it; reopen it first or choose another parent`,
        { code: "PARENT_DROPPED" },
      );
    out.push(a);
  }
  return out;
}

// ---- verification (spec F2)

/** How a WP's completion is verified; `none` = no verification needed. */
export const VERIFICATIONS = ["review", "test", "demo", "sign_off", "none"] as const;
export type Verification = (typeof VERIFICATIONS)[number];

/** Strength of a verification method; agents may raise it but never lower it (test and demo are equal). */
const VERIFICATION_RANK: Record<string, number> = { none: 0, review: 1, test: 2, demo: 2, sign_off: 3 };
export const verificationRank = (v: unknown): number => VERIFICATION_RANK[String(v ?? "none")] ?? 0;

/**
 * SQL list of the stored verification values an agent may change from when writing `to` (rank not above
 * `to`'s): the in-batch re-check of the no-lowering rule. Values come from VERIFICATIONS, never from input.
 */
export const verificationNotAboveSql = (to: unknown): string =>
  `(${VERIFICATIONS.filter((v) => verificationRank(v) <= verificationRank(to))
    .map((v) => `'${v}'`)
    .join(", ")})`;

export const verificationLoweredError = (from: string, to: string): ForbiddenError =>
  new ForbiddenError(
    `agents may raise a work package's verification but not lower it (${from} -> ${to}); a person lowers it in the dashboard`,
  );

export const verificationRequiredError = (verification: string): TransitionError =>
  new TransitionError(
    `status done with verification ${verification} requires verified_by: a person (the logged-in user by default; a service token needs on_behalf_of)`,
    { code: "VERIFICATION_REQUIRED", missing: ["verified_by"] },
  );

/**
 * The `verified_by` input: undefined keeps the stored value, null or "" clears it, anything else must
 * resolve to a live person (id, email or exact name; free text and agent names are refused). Agents
 * (MCP, service tokens) may only name their own person: the OAuth login, or the service's on_behalf_of.
 */
export async function verifierInput(db: D1Database, v: unknown, by: Caller): Promise<string | null | undefined> {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (typeof v !== "string" || v.trim().length > 200) throw new ValidationError("verified_by must be a person id or email");
  const { person_id } = await resolvePersonRef(db, v);
  if (!person_id)
    throw new ValidationError(
      `verified_by: "${v.trim()}" matches no person; verified_by must reference a person, not free text or an agent`,
    );
  if (isAgent(by) && person_id !== by.personId)
    throw new ForbiddenError(
      "agents may only record their own login's person as verified_by; the person who verified records it in the dashboard",
    );
  return person_id;
}

type VerifyState = Pick<WorkpackageRow, "status" | "verification" | "verified_by" | "verified_at">;

/**
 * Apply the verification rule to a write (mutates `fields`; run after applyWpRules). `before` is the
 * stored row, null on create.
 * - A WP that is not done carries no verification: verified_by/verified_at are cleared.
 * - The rule bites only on a transition: the WP becomes done, or a done WP's verification, verified_by
 *   or verified_at change. Other edits of a done WP (also a legacy unverified one) stay possible.
 * - done with verification != none needs verified_by; it defaults to the caller's person (dashboard
 *   login, MCP OAuth login, service on_behalf_of). No person (a service token without on_behalf_of)
 *   → 409 VERIFICATION_REQUIRED, as is an explicit null.
 * - verified_at defaults to now whenever verified_by gets a new value.
 */
export function applyVerificationRules(before: VerifyState | null, fields: Record<string, unknown>, by: Caller, ts = now()): void {
  // Agents (mcp, service) never lower the verification a person set, in any status (the UPDATE re-checks).
  if (
    isAgent(by) &&
    before &&
    fields.verification !== undefined &&
    verificationRank(fields.verification) < verificationRank(before.verification)
  )
    throw verificationLoweredError(String(before.verification ?? "none"), String(fields.verification));
  // F11: waiving a sign_off (lowering it to a weaker method) is a sign-off decision: decider or above.
  if (before?.verification === "sign_off" && fields.verification !== undefined && fields.verification !== "sign_off")
    requireAction(by, "verify_sign_off");
  const next = String(fields.status ?? before?.status ?? "todo");
  if (next !== "done") {
    fields.verified_by = null;
    fields.verified_at = null;
    return;
  }
  const verification = String(fields.verification ?? before?.verification ?? "none");
  const keep = !!before && before.status === "done" && (before.verification ?? "none") === verification;
  const storedBy = keep ? (before.verified_by ?? null) : null;
  const storedAt = keep ? (before.verified_at ?? null) : null;
  const byGiven = "verified_by" in fields && fields.verified_by !== undefined;
  const atGiven = "verified_at" in fields && fields.verified_at !== undefined;
  const touched = !keep || (byGiven && fields.verified_by !== storedBy) || (atGiven && fields.verified_at !== storedAt);
  if (!touched) return;
  let verifiedBy = byGiven ? ((fields.verified_by as string | null) ?? null) : storedBy;
  if (verification !== "none" && verifiedBy === null && !byGiven) verifiedBy = by.personId ?? null;
  let verifiedAt = atGiven ? ((fields.verified_at as string | null) ?? null) : verifiedBy === storedBy ? storedAt : null;
  if (verifiedBy !== null && verifiedAt === null) verifiedAt = ts;
  if (verifiedBy === null) verifiedAt = null;
  // Agents never rewrite a verification another person recorded (they may reopen the WP, which clears it
  // and stays in the history).
  const prevBy = before?.status === "done" ? (before.verified_by ?? null) : null;
  if (isAgent(by) && prevBy !== null && prevBy !== by.personId && (verifiedBy !== prevBy || verifiedAt !== (before?.verified_at ?? null)))
    throw new ForbiddenError(
      "agents cannot change a verification recorded by another person; that person changes it in the dashboard, or reopen the work package",
    );
  if (verification !== "none" && verifiedBy === null) throw verificationRequiredError(verification);
  // F11: recording or changing a sign_off verification needs a decider (never a service token, Ruling 42
  // covers review/test/demo only). Reopening, which clears it, stays an ordinary write.
  if (verification === "sign_off") requireAction(by, "verify_sign_off");
  fields.verified_by = verifiedBy;
  fields.verified_at = verifiedAt;
}

const VERIFY_GUARD_FAILED = /NOT NULL constraint failed: workpackage\.title/i;

/**
 * Guard statement (put it first in the batch) for a write that may complete WP `wpId` without a
 * verifier: a no-op unless the WP needs verification and has no verifier, else it fails a NOT NULL
 * constraint and D1 rolls the whole batch back. Catches a verification set between read and write.
 */
export const verificationGuardStmt = (db: D1Database, wpId: string): D1PreparedStatement =>
  db
    .prepare("UPDATE workpackage SET title = NULL WHERE id = ? AND status != 'done' AND verification != 'none' AND verified_by IS NULL")
    .bind(wpId);

/**
 * Guard statement (put it first in the batch) for a write by a caller without "verify_sign_off" that may
 * complete WP `wpId` with the caller as verifier: fails the batch (NOT NULL, as above) if the WP is not
 * done and needs a sign_off when the batch runs. Catches a sign_off set (or a reopen) between read and write.
 */
export const signOffGuardStmt = (db: D1Database, wpId: string): D1PreparedStatement =>
  db.prepare("UPDATE workpackage SET title = NULL WHERE id = ? AND status != 'done' AND verification = 'sign_off'").bind(wpId);

/**
 * Runs `write`; a failed verificationGuardStmt becomes 409 VERIFICATION_REQUIRED. Pass `signOffBy` (the
 * caller) when the batch carries a signOffGuardStmt: its failure becomes 403 (a sign_off `signOffBy` may not record).
 */
export async function verificationGuarded<T>(db: D1Database, wpId: string, write: () => Promise<T>, signOffBy?: Caller): Promise<T> {
  try {
    return await write();
  } catch (e) {
    if (!VERIFY_GUARD_FAILED.test(String((e as Error)?.message ?? e))) throw e;
    const row = await db.prepare("SELECT verification FROM workpackage WHERE id = ?").bind(wpId).first<{ verification: string }>();
    if (signOffBy && row?.verification === "sign_off") requireAction(signOffBy, "verify_sign_off");
    throw verificationRequiredError(row?.verification ?? "set");
  }
}

// ---- follow-up projects

/** Test seam: runs between the reads and the guarded batch of moveWorkpackages. */
let beforeMoveWrite: (() => Promise<void>) | null = null;
export function setBeforeMoveWriteForTesting(f: (() => Promise<void>) | null): void {
  beforeMoveWrite = f;
}

/** The guard statement of moveWorkpackages aborted the batch. */
const MOVE_GUARD_FAILED = /NOT NULL constraint failed: project_link\.kind/i;

/**
 * Move open work packages (with all their sub-WPs) from one project to a follow-up project, and link the
 * projects (`follows`). WP ids stay the same; context docs of moved WPs and branches linked to them (with
 * their docs) follow. Milestone links of the old project to moved WPs and dependencies that would cross
 * the two projects are removed. All writes happen in one batch, applied in full or not at all: its first
 * statement aborts it after a concurrent change to any affected WP (409).
 */
export async function moveWorkpackages(
  db: D1Database,
  fromProjectId: string,
  toProjectId: string,
  ids: string[],
  by: Caller,
): Promise<{ moved: string[] }> {
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some((x) => typeof x !== "string" || !x))
    throw new ValidationError("ids must list 1..200 workpackage ids");
  if (typeof toProjectId !== "string" || !toProjectId) throw new ValidationError("to_project_id is required");
  if (fromProjectId === toProjectId) throw new ValidationError("source and target project are the same");
  const [fromRes, toRes, wpRes] = await db.batch([
    db.prepare(`SELECT id, status FROM project WHERE id = ? AND ${LIVE()}`).bind(fromProjectId),
    db.prepare(`SELECT id, status FROM project WHERE id = ? AND ${LIVE()}`).bind(toProjectId),
    db.prepare("SELECT * FROM workpackage WHERE project_id = ? ORDER BY sort, title").bind(fromProjectId),
  ]);
  const from = fromRes.results[0] as { id: string; status: string } | undefined;
  const to = toRes.results[0] as { id: string; status: string } | undefined;
  if (!from) throw new NotFoundError(`project ${fromProjectId} not found`);
  if (!to) throw new NotFoundError(`project ${toProjectId} not found`);
  if (isClosedProjectStatus(to.status))
    throw new TransitionError(`target project ${to.id} is ${to.status}; choose an open project`, { code: "TARGET_CLOSED" });

  // All rows, trash included: sub-WPs in the trash move with their parent, so a later restore finds it.
  const all = wpRes.results as WorkpackageRow[];
  const byId = new Map(all.map((w) => [w.id, w]));
  const unknown = ids.filter((id) => !byId.has(id) || byId.get(id)!.deleted_at);
  if (unknown.length) throw new ValidationError(`not workpackages of project ${from.id}: ${unknown.join(", ")}`);
  const notOpen = ids.filter((id) => !isOpenWpStatus(byId.get(id)!.status));
  if (notOpen.length)
    throw new ValidationError(
      `only open work packages (${OPEN_WP_STATUSES.join("|")}) can be moved: ${notOpen.map((id) => `${id} (${byId.get(id)!.status})`).join(", ")}`,
    );

  // the given WPs and all their descendants
  const kids = new Map<string, string[]>();
  for (const w of all) if (w.parent_id) kids.set(w.parent_id, [...(kids.get(w.parent_id) ?? []), w.id]);
  const moved = new Set<string>();
  const stack = [...ids];
  while (stack.length) {
    const id = stack.pop()!;
    if (moved.has(id)) continue;
    moved.add(id);
    stack.push(...(kids.get(id) ?? []));
  }
  const movedList = all.filter((w) => moved.has(w.id)).map((w) => w.id);

  // dependencies that would cross the two projects after the move, in both directions
  const removedDeps: string[] = [];
  const newDeps = new Map<string, string>();
  for (const w of all) {
    const deps = parseJsonArray(w.depends_on);
    const keep = deps.filter((d) => !byId.has(d) || moved.has(d) === moved.has(w.id));
    if (keep.length === deps.length) continue;
    for (const d of deps) if (!keep.includes(d)) removedDeps.push(`${w.id}->${d}`);
    newDeps.set(w.id, JSON.stringify(keep));
  }
  const movedJson = JSON.stringify(movedList);
  const { results: links } = await db
    .prepare(
      "SELECT l.milestone_id, l.workpackage_id, l.role FROM milestone_link l JOIN milestone m ON m.id = l.milestone_id WHERE m.project_id = ? AND l.workpackage_id IN (SELECT value FROM json_each(?)) ORDER BY l.milestone_id, l.role, l.workpackage_id",
    )
    .bind(from.id, movedJson)
    .all<{ milestone_id: string; workpackage_id: string; role: string }>();
  const removedLinks = links.map((l) => `${l.milestone_id}:${l.role}:${l.workpackage_id}`);

  // Parent rule: a parent that stays behind follows the sub-work packages it keeps.
  // The moved WPs are open (not dropped), so each parent left behind lost a sub-work package.
  const behind = new Map(all.filter((w) => !moved.has(w.id)).map((w) => [w.id, w]));
  const leftParents = ids.map((id) => byId.get(id)!.parent_id).filter((p): p is string => !!p && !moved.has(p));
  const parentStatuses = parentRuleStatuses(behind, leftParents, new Set(), new Set(leftParents));

  // Moving drops the old project's milestone links, so an agent moving a gate-locked WP away would lift
  // the lock (spec F5: agents never override). Refused here and re-checked in the batch guard below.
  const agentLock = isAgent(by) && gatesEnforced();
  if (agentLock) {
    const { results: locked } = await db
      .prepare(`SELECT w.id FROM workpackage w JOIN json_each(?) j ON w.id = j.value WHERE ${gateLockedSql("w")} ORDER BY w.id`)
      .bind(movedJson)
      .all<{ id: string }>();
    if (locked.length) throw gateLockedError(locked[0].id, await lockingGates(db, locked[0].id));
  }

  // Guard, first in the batch: every affected WP still has the version read above, the target is still open, and
  // (agents) no moved WP is gate-locked; else it aborts the batch. It judges the state before the move and only that:
  // the parent rule below may lock a parent that stays, and with it a WP that has not left yet.
  if (beforeMoveWrite) await beforeMoveWrite();
  const ts = now();
  const versions = JSON.stringify(
    Object.fromEntries(all.filter((w) => moved.has(w.id) || newDeps.has(w.id) || parentStatuses.has(w.id)).map((w) => [w.id, w.version])),
  );
  const changedMeanwhile = `EXISTS (SELECT 1 FROM json_each(?) gj WHERE NOT EXISTS (
      SELECT 1 FROM workpackage gw WHERE gw.id = gj.key AND gw.version = gj.value AND gw.project_id = ?))
    OR NOT EXISTS (SELECT 1 FROM project gp WHERE gp.id = ? AND gp.deleted_at IS NULL AND gp.status NOT IN ('done', 'abandoned'))${
      agentLock ? ` OR EXISTS (SELECT 1 FROM workpackage lw JOIN json_each(?) lj ON lw.id = lj.value WHERE ${gateLockedSql("lw")})` : ""
    }`;

  const act = activitySet(by, ts, false);
  // An INSERT, so that the guard also fails when the rows themselves are gone.
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(`INSERT INTO project_link (from_project_id, to_project_id, kind, created_at) SELECT ?, ?, NULL, ? WHERE ${changedMeanwhile}`)
      .bind(to.id, from.id, ts, versions, from.id, to.id, ...(agentLock ? [movedJson] : [])),
  ];
  for (const [id, deps] of newDeps)
    if (!moved.has(id))
      stmts.push(
        db
          .prepare(`UPDATE workpackage SET depends_on = ?, version = version + 1, updated_at = ?${act.sql} WHERE id = ?`)
          .bind(deps, ts, ...act.params, id),
      );
  for (const [id, status] of parentStatuses) {
    const w = byId.get(id)!;
    const fields: Record<string, unknown> = { status };
    applyWpRules(w, fields);
    if (status === "doing" && !w.actual_start) fields.actual_start = ts.slice(0, 10);
    const diff = diffFields(w as unknown as Record<string, unknown>, { ...w, ...fields }, Object.keys(fields));
    const cols = Object.keys(diff);
    const pAct = activitySet(by, ts, true);
    stmts.push(
      db
        .prepare(`UPDATE workpackage SET ${cols.map((f) => `${f} = ?, `).join("")}version = version + 1, updated_at = ?${pAct.sql} WHERE id = ?`)
        .bind(...cols.map((f) => (fields[f] ?? null) as string | null), ts, ...pAct.params, id),
      eventStmt(db, {
        by,
        project_id: from.id,
        entity: "workpackage",
        entity_id: id,
        action: "update",
        summary: `${w.title}: ${status} (follows its sub-work packages)`,
        diff,
      }),
    );
  }
  for (const id of movedList) {
    const w = byId.get(id)!;
    stmts.push(
      db
        .prepare(
          `UPDATE workpackage SET project_id = ?, parent_id = ?, depends_on = ?, version = version + 1, updated_at = ?${act.sql} WHERE id = ?`,
        )
        .bind(to.id, w.parent_id && moved.has(w.parent_id) ? w.parent_id : null, newDeps.get(id) ?? w.depends_on, ts, ...act.params, id),
    );
  }
  const inMoved = "(SELECT value FROM json_each(?))";
  stmts.push(
    db
      .prepare(
        `DELETE FROM milestone_link WHERE workpackage_id IN ${inMoved} AND milestone_id IN (SELECT id FROM milestone WHERE project_id = ?)`,
      )
      .bind(movedJson, from.id),
    db
      .prepare(
        `UPDATE milestone SET workpackage_id = NULL, version = version + 1, updated_at = ? WHERE project_id = ? AND workpackage_id IN ${inMoved}`,
      )
      .bind(ts, from.id, movedJson),
    db
      .prepare(
        `UPDATE context_doc SET project_id = ? WHERE (owner_kind = 'workpackage' AND owner_id IN ${inMoved})
          OR (owner_kind = 'branch' AND owner_id IN (SELECT id FROM branch WHERE workpackage_id IN ${inMoved}))`,
      )
      .bind(to.id, movedJson, movedJson),
    db.prepare(`UPDATE branch SET project_id = ? WHERE workpackage_id IN ${inMoved}`).bind(to.id, movedJson),
    db
      .prepare("INSERT OR IGNORE INTO project_link (from_project_id, to_project_id, kind, created_at) VALUES (?, ?, 'follows', ?)")
      .bind(to.id, from.id, ts),
    db.prepare(`UPDATE project SET updated_at = ?${act.sql} WHERE id IN (?, ?)`).bind(ts, ...act.params, from.id, to.id),
  );
  const removed: Diff = {};
  if (removedLinks.length) removed.removed_milestone_links = [removedLinks, null];
  if (removedDeps.length) removed.removed_dependencies = [removedDeps, null];
  const n = movedList.length;
  const label = `${n} work package${n === 1 ? "" : "s"}`;
  stmts.push(
    eventStmt(db, {
      by,
      project_id: from.id,
      entity: "project",
      entity_id: from.id,
      action: "move_workpackages",
      summary: `moved ${label} to follow-up project ${to.id}`,
      diff: { moved_workpackages: [null, movedList], to_project: [null, to.id], ...removed },
    }),
    eventStmt(db, {
      by,
      project_id: to.id,
      entity: "project",
      entity_id: to.id,
      action: "move_workpackages",
      summary: `received ${label} from ${from.id}`,
      diff: { moved_workpackages: [null, movedList], from_project: [null, from.id], ...removed },
    }),
    ...reachStmts(db, from.id, by),
    ...reachStmts(db, to.id, by),
  );
  // Removed dependencies and milestone links change the schedule of both projects (spec F4): stored in
  // the same batch, never refused by strict mode.
  const live = (id: string) => !byId.get(id)!.deleted_at;
  const snap = (id: string, parent: string | null) => {
    const w = byId.get(id)!;
    return {
      id,
      parent_id: parent,
      start_date: w.start_date,
      end_date: w.end_date,
      depends_on: storedDependsOn(newDeps.get(id) ?? w.depends_on),
    };
  };
  const fromSchedule = await recomputeScheduleStmts(db, from.id, {
    removeWps: movedList,
    wps: [...newDeps.keys()].filter((id) => !moved.has(id) && live(id)).map((id) => snap(id, byId.get(id)!.parent_id)),
    strict: false,
  });
  const toSchedule = await recomputeScheduleStmts(db, to.id, {
    wps: movedList.filter(live).map((id) => {
      const p = byId.get(id)!.parent_id;
      return snap(id, p && moved.has(p) ? p : null);
    }),
    strict: false,
  });
  stmts.push(...fromSchedule.stmts, ...toSchedule.stmts);
  try {
    await scheduleBatch(db, stmts);
  } catch (e) {
    if (!MOVE_GUARD_FAILED.test(String((e as Error)?.message ?? e))) throw e;
    // Nothing was written; bring the stored issues of both plans up to date.
    await storeSchedule(db, from.id);
    await storeSchedule(db, to.id);
    throw new ConflictError("work packages or the target project changed meanwhile; nothing was moved", null);
  }
  return { moved: movedList };
}
