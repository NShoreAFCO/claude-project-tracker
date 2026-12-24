import { WP_STATUSES, isStartedStatus, type Caller, type PersonOut, type PersonRefOut, type ProjectRow, type WorkpackageRow, type WpOwnerWarning } from "../types";
import { ConflictError, LIVE, NotFoundError, ValidationError, diffFields, eventStmt, eventStmtIfChanged, now, slugify, type Diff } from "./util";
import { activitySet, isSystem, projectActivityStmt, touchProject } from "./activity";
import { dependsOnInput, issuesOf, recomputeScheduleStmts, scheduleBatch, storeSchedule, snapWp, type ScheduleIssue } from "./schedule";
import { WP_CATEGORIES, checkCategory, checkHuman } from "./categories";
import { reachStmts } from "./milestones";
import { gateGuardStmt, gateGuardedBatch, gateLockedError, gatesEnforced, lockingGates, startGuard, startedReopens } from "./gates";
import { omitInternal } from "./internal";
import { isStoredText, ownerWarning, personOuts, personRefInput, personRefOut, resolvePersonRef } from "./persons";
import {
  CLOSED_PROJECT_STATUSES,
  TransitionError,
  VERIFICATIONS,
  ancestorsToReopen,
  applyReviewRules,
  applyVerificationRules,
  applyWpRules,
  changesParentProgress,
  checkBlockedRef,
  childrenDropped,
  entryReviewer,
  isClosedProjectStatus,
  isOpenWpStatus,
  isParentWp,
  lostParent,
  openDescendants,
  openSubWpsError,
  parentGateLocked,
  parentProgressError,
  parentRuleStatus,
  parentRuleStatuses,
  parentStatusWarning,
  parseBlockedBy,
  projectClosedError,
  reviewerWarnings,
  verificationNotAboveSql,
  verifierInput,
  wpLabel,
  type BlockedRef,
  type ChildrenDropped,
  type ParentGateLocked,
  type ParentReopened,
  type ParentStatus,
  type ReopenStatus,
  type StatusWarning,
} from "./rules";
import { isAgent } from "../auth/caller";

export const WP_FIELDS = [
  "parent_id",
  "code",
  "title",
  "description_md",
  "status",
  "blocked_by",
  "progress",
  "weight",
  "effort_planned_pd",
  "effort_actual_pd",
  "start_date",
  "end_date",
  "actual_start",
  "actual_end",
  "depends_on",
  "sort",
  "category",
  "human",
  "drop_reason",
  "blocked_since",
  "waiting_reason",
  "deliverable",
  "acceptance_criteria_md",
  "verification",
  "verified_at",
  "waiting_until",
  "review_check_md",
  "review_command",
] as const;
type WpField = (typeof WP_FIELDS)[number];
/** Columns written by create/update and diffed into events (WP fields plus the owner, verifier and reviewer columns). */
export const WRITE_COLS = [...WP_FIELDS, "owner_person_id", "owner_text", "verified_by", "reviewer_person_id"] as const;

/**
 * Diff of a work package's written columns, as its event stores it: `review_command` shows only that it changed
 * ("[changed]", null where empty), never the value. The keys name the changed columns; take their values from the row.
 */
export function wpDiff(before: Record<string, unknown> | null, after: Record<string, unknown>): Diff {
  const diff = diffFields(before, after, WRITE_COLS);
  if (diff.review_command) diff.review_command = diff.review_command.map((v) => (v === null ? null : "[changed]")) as [unknown, unknown];
  return diff;
}

/**
 * Client shape of a work package: owner as chip or text, effective owner (WP owner, else project owner), reviewer,
 * stakeholders, and `blocked_by` classified as a wp:/ms:/ext: reference or free text.
 */
export type WpOut = WorkpackageRow & {
  owner: PersonRefOut;
  reviewer: PersonOut | null;
  effective_owner: PersonRefOut;
  priority_stakeholders: PersonOut[];
  blocked_ref: BlockedRef | null;
};

/** Write result: the work package plus the schedule issues that concern it (spec F4). */
export type WpWriteOut = WpOut & { warnings: Array<ScheduleIssue | StatusWarning | WpOwnerWarning> };

export const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const DELIVERABLE_MAX = 500;
const REVIEW_CHECK_MAX = 4000;
const REVIEW_COMMAND_MAX = 500;
const SEND_BACK_COMMENT_MAX = 2000;
/** Between the title and the comment in the summary of a `send_back` event. */
const SENT_BACK = ": sent back: ";
/**
 * Refused in review_command, so that what is shown is what is pasted: control characters (line breaks and tabs too),
 * line and paragraph separators, invisible characters (bidirectional controls, zero-width characters, fillers, variation
 * selectors, the blank Braille pattern) and every space but the plain one, which a shell takes as part of a word.
 */
const HIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,11}$/;

/** Calendar day, validated: YYYY-MM-DD naming a real date. */
export const isDay = (s: string): boolean => {
  if (!DATE_RE.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
};

/**
 * Actual dates (spec D2). Explicit values are validated in normalise(); this fills the automatic ones
 * (mutates `fields`; run after applyWpRules, which has already turned progress > 0 on a todo WP into doing):
 * - actual_start is set once, when the WP starts (status becomes doing, review or done, or progress rises above 0)
 *   and has none yet; it is never overwritten or cleared automatically.
 * - actual_end is set when the status becomes done and cleared when a done WP is reopened.
 * Explicit values win. The final pair must not be inverted or in the future (400).
 */
export function applyActualDates(before: Pick<WorkpackageRow, "status" | "progress" | "actual_start" | "actual_end"> | null, fields: Record<string, unknown>, today = new Date().toISOString().slice(0, 10)): void {
  const prev = before?.status ?? "todo";
  const next = String(fields.status ?? prev);
  const started =
    isStartedStatus(next) && next !== prev
      ? true
      : typeof fields.progress === "number" && fields.progress > 0 && fields.progress !== (before?.progress ?? 0);
  if (!("actual_start" in fields) && started && !before?.actual_start) fields.actual_start = today;
  if (!("actual_end" in fields)) {
    if (next === "done" && prev !== "done") fields.actual_end = today;
    else if (next !== "done" && prev === "done" && before?.actual_end) fields.actual_end = null;
  }
  const start = (("actual_start" in fields ? fields.actual_start : before?.actual_start) ?? null) as string | null;
  const end = (("actual_end" in fields ? fields.actual_end : before?.actual_end) ?? null) as string | null;
  if (("actual_start" in fields || "actual_end" in fields) && start && end && end < start)
    throw new ValidationError("actual_end cannot be before actual_start");
}

/** actual_start / actual_end: YYYY-MM-DD (a real day), not in the future (UTC today + 1 day, as verified_at); "" or null clears. */
function actualDayInput(f: string, v: unknown): string | null {
  if (v === null || v === "") return null;
  const s = typeof v === "string" ? v.trim() : "";
  if (!isDay(s)) throw new ValidationError(`${f} must be YYYY-MM-DD`);
  if (s > new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)) throw new ValidationError(`${f} cannot be in the future`);
  return s;
}

/**
 * In-batch project guard (F3, Ruling 20): a WP is created, or reopened to an open status, only while its
 * project is live and not done/abandoned. The write sets `project_id` to NULL otherwise (a NOT NULL
 * violation that rolls the whole batch back), so a close or trash that commits after the pre-read wins.
 * Binds the project id once.
 */
export const PROJECT_OPEN_SQL = `EXISTS (SELECT 1 FROM project WHERE id = ? AND deleted_at IS NULL AND status NOT IN (${CLOSED_PROJECT_STATUSES.map((s) => `'${s}'`).join(", ")}))`;
const PROJECT_GUARD_FAILED = /NOT NULL constraint failed: workpackage\.project_id/i;

/** Runs a WP batch; a failed project guard becomes 409 PROJECT_CLOSED (404 when the project went to the trash). */
async function projectGuarded<T>(db: D1Database, projectId: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (!PROJECT_GUARD_FAILED.test(String((e as Error)?.message ?? e))) throw e;
    const p = await db
      .prepare("SELECT status, deleted_at FROM project WHERE id = ?")
      .bind(projectId)
      .first<{ status: string; deleted_at: string | null }>();
    if (!p || p.deleted_at) throw new NotFoundError(`project ${projectId} not found`);
    throw projectClosedError(projectId, p.status);
  }
}

/**
 * verified_at: YYYY-MM-DD or an ISO timestamp with offset (stored as UTC), not in the future; "" or null
 * clears. A date-only value may be up to UTC today + 1 day: a user east of UTC is already on the next day
 * between local midnight and UTC midnight. Timestamps get 5 minutes of clock skew.
 */
function verifiedAtInput(v: unknown): string | null {
  if (v === null || v === "") return null;
  const s = typeof v === "string" ? v.trim() : "";
  const valid = DATE_RE.test(s) ? Number.isFinite(Date.parse(`${s}T00:00:00Z`)) : TIMESTAMP_RE.test(s) && Number.isFinite(Date.parse(s));
  if (!valid) throw new ValidationError("verified_at must be YYYY-MM-DD or an ISO timestamp");
  const out = DATE_RE.test(s) ? s : new Date(Date.parse(s)).toISOString();
  const latestDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const future = DATE_RE.test(out) ? out > latestDate : Date.parse(out) > Date.now() + 5 * 60_000;
  if (future) throw new ValidationError("verified_at cannot be in the future");
  return out;
}

export async function listWorkpackages(db: D1Database, projectId: string): Promise<WorkpackageRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM workpackage WHERE project_id = ? AND ${LIVE()} ORDER BY sort, title`)
    .bind(projectId)
    .all<WorkpackageRow>();
  return results;
}

/** A live work package (null when missing or in the trash). */
async function getWp(db: D1Database, id: string): Promise<WorkpackageRow | null> {
  return db.prepare(`SELECT * FROM workpackage WHERE id = ? AND ${LIVE()}`).bind(id).first<WorkpackageRow>();
}

/** Any row with this id, trash included (ids stay taken while an item is in the trash). */
async function getWpAny(db: D1Database, id: string): Promise<WorkpackageRow | null> {
  return db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>();
}

async function stakeholderIds(db: D1Database, wpIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < wpIds.length; i += 90) {
    const chunk = wpIds.slice(i, i + 90);
    const { results } = await db
      .prepare(
        `SELECT s.workpackage_id, s.person_id FROM wp_stakeholder s JOIN person p ON p.id = s.person_id AND ${LIVE("p")} WHERE s.workpackage_id IN (${chunk.map(() => "?").join(", ")}) ORDER BY p.name COLLATE NOCASE, p.id`,
      )
      .bind(...chunk)
      .all<{ workpackage_id: string; person_id: string }>();
    for (const r of results) out.set(r.workpackage_id, [...(out.get(r.workpackage_id) ?? []), r.person_id]);
  }
  return out;
}

/**
 * Adds owner, effective_owner, reviewer and priority_stakeholders to work packages of one project (computed on read).
 * `by` = the reader: viewers get the rows without the internal fields; no caller = an internal read.
 */
export async function withPersonOuts(
  db: D1Database,
  project: Pick<ProjectRow, "owner_person_id" | "owner_text">,
  wps: WorkpackageRow[],
  by?: Caller,
): Promise<WpOut[]> {
  const stake = await stakeholderIds(
    db,
    wps.map((w) => w.id),
  );
  const people = await personOuts(db, [project.owner_person_id, ...wps.flatMap((w) => [w.owner_person_id, w.reviewer_person_id]), ...[...stake.values()].flat()]);
  const projectOwner = personRefOut(project.owner_person_id, project.owner_text, people);
  return wps.map((w) => {
    const owner = personRefOut(w.owner_person_id, w.owner_text, people);
    return {
      ...omitInternal(w, by),
      owner,
      effective_owner: owner ?? projectOwner,
      reviewer: (w.reviewer_person_id && people.get(w.reviewer_person_id)) || null,
      priority_stakeholders: (stake.get(w.id) ?? []).map((id) => people.get(id)).filter((p): p is PersonOut => !!p),
      blocked_ref: parseBlockedBy(w.blocked_by),
    };
  });
}

/** Work packages of a project in client shape; `by` = the reader (see withPersonOuts). */
export async function listWorkpackagesOut(db: D1Database, projectId: string, by?: Caller): Promise<WpOut[]> {
  const project = await db
    .prepare(`SELECT owner_person_id, owner_text FROM project WHERE id = ? AND ${LIVE()}`)
    .bind(projectId)
    .first<Pick<ProjectRow, "owner_person_id" | "owner_text">>();
  if (!project) throw new NotFoundError(`project ${projectId} not found`);
  return withPersonOuts(db, project, await listWorkpackages(db, projectId), by);
}

async function getWpOut(db: D1Database, project: Pick<ProjectRow, "owner_person_id" | "owner_text">, id: string): Promise<WpOut> {
  const w = await getWp(db, id);
  if (!w) throw new NotFoundError(`workpackage ${id} not found`);
  return (await withPersonOuts(db, project, [w]))[0];
}

/** `reviewer` input, checked: undefined keeps the stored one, null (or "") clears it, else the trimmed reference. */
export function reviewerRef(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v !== null && typeof v !== "string") throw new ValidationError("reviewer must be a person id, an email or a name");
  const s = v?.trim() || null;
  if (s && s.length > 200) throw new ValidationError("reviewer is longer than 200 characters");
  return s;
}

/** A reviewer is always a person: a reference that fits nobody, or several people, is refused. */
export const reviewerError = (ref: string): ValidationError =>
  new ValidationError(`reviewer: "${ref}" does not match exactly one person; give a person id, an email or the full name`);

/**
 * priority_stakeholders input: an array of person refs (id, email, exact name); null or [] clears.
 * Every entry must match a person, so a typo never silently becomes a stakeholder.
 */
async function stakeholderInput(db: D1Database, v: unknown): Promise<string[] | undefined> {
  if (v === undefined) return undefined;
  if (v === null) return [];
  if (!Array.isArray(v) || v.length > 50 || v.some((x) => typeof x !== "string"))
    throw new ValidationError("priority_stakeholders must be a list of up to 50 person ids, emails or names");
  const ids: string[] = [];
  for (const ref of v as string[]) {
    const r = await resolvePersonRef(db, ref);
    if (!r.person_id) throw new ValidationError(`priority_stakeholders: "${ref}" matches no person; add them with upsert_person first`);
    if (!ids.includes(r.person_id)) ids.push(r.person_id);
  }
  return ids.sort();
}

/**
 * Statements that replace a WP's stakeholders, applied only while the WP still has `version`
 * (so a lost version race in the same batch changes nothing).
 */
export function stakeholderStmts(db: D1Database, wpId: string, version: number, ids: string[]): D1PreparedStatement[] {
  const guard = "EXISTS (SELECT 1 FROM workpackage WHERE id = ? AND version = ?)";
  return [
    db.prepare(`DELETE FROM wp_stakeholder WHERE workpackage_id = ? AND ${guard}`).bind(wpId, wpId, version),
    ...ids.map((pid) =>
      db.prepare(`INSERT INTO wp_stakeholder (workpackage_id, person_id) SELECT ?, ? WHERE ${guard}`).bind(wpId, pid, wpId, version),
    ),
  ];
}

function normalise(input: Record<string, unknown>): Partial<Record<WpField, unknown>> {
  const out: Partial<Record<WpField, unknown>> = {};
  for (const f of WP_FIELDS) {
    if (!(f in input) || input[f] === undefined) continue;
    let v = input[f];
    switch (f) {
      case "title":
        if (typeof v !== "string" || !v.trim()) throw new ValidationError("title is required");
        v = v.trim();
        break;
      case "status":
        if (!(WP_STATUSES as readonly string[]).includes(String(v))) throw new ValidationError(`status must be one of ${WP_STATUSES.join("|")}`);
        break;
      case "progress":
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) throw new ValidationError("progress must be 0..100");
        break;
      case "weight":
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) throw new ValidationError("weight must be greater than 0");
        break;
      case "effort_planned_pd":
      case "effort_actual_pd":
        if (v === "") v = null;
        if (v !== null && (typeof v !== "number" || !Number.isFinite(v) || v < 0))
          throw new ValidationError(`${f} must be a number of person-days >= 0 or null`);
        break;
      case "sort":
        if (typeof v !== "number" || !Number.isFinite(v)) throw new ValidationError("sort must be a number");
        v = Math.trunc(v);
        break;
      case "depends_on":
        v = JSON.stringify(dependsOnInput(v));
        break;
      case "category":
        v = checkCategory(v, WP_CATEGORIES);
        break;
      case "human":
        v = checkHuman(v);
        break;
      case "verification":
        if (!(VERIFICATIONS as readonly string[]).includes(String(v)))
          throw new ValidationError(`verification must be one of ${VERIFICATIONS.join("|")}`);
        break;
      case "verified_at":
        v = verifiedAtInput(v);
        break;
      case "code":
        if (v === "") v = null;
        if (v !== null && (typeof v !== "string" || !CODE_RE.test(v.trim())))
          throw new ValidationError("code must be 1 to 12 characters: letters, digits, dot or hyphen, starting with a letter or digit");
        if (typeof v === "string") v = v.trim();
        break;
      case "actual_start":
      case "actual_end":
        v = actualDayInput(f, v);
        break;
      case "deliverable":
        if (v !== null && typeof v !== "string") throw new ValidationError("deliverable must be a string");
        if (typeof v === "string") v = v.trim() || null;
        if (typeof v === "string" && v.length > DELIVERABLE_MAX)
          throw new ValidationError(`deliverable must be at most ${DELIVERABLE_MAX} characters (put details in acceptance_criteria_md)`);
        break;
      case "review_check_md":
        if (v !== null && typeof v !== "string") throw new ValidationError("review_check_md must be a string");
        if (typeof v === "string" && !v.trim()) v = null;
        if (typeof v === "string" && v.length > REVIEW_CHECK_MAX)
          throw new ValidationError(`review_check_md must be at most ${REVIEW_CHECK_MAX} characters`);
        break;
      case "review_command":
        if (v !== null && typeof v !== "string") throw new ValidationError("review_command must be a string");
        if (typeof v === "string") v = v.trim() || null;
        if (typeof v === "string" && v.length > REVIEW_COMMAND_MAX)
          throw new ValidationError(`review_command must be at most ${REVIEW_COMMAND_MAX} characters`);
        if (typeof v === "string" && HIDDEN_CHARS.test(v))
          throw new ValidationError("review_command must be one line without control characters, invisible characters or spaces other than the plain space");
        break;
      case "waiting_until":
        if (v === "") v = null;
        if (v !== null && (typeof v !== "string" || !isDay(v))) throw new ValidationError("waiting_until must be YYYY-MM-DD");
        break;
      case "start_date":
      case "end_date":
      case "blocked_since":
        if (v === "") v = null;
        if (v !== null && !DATE_RE.test(String(v))) throw new ValidationError(`${f} must be YYYY-MM-DD`);
        break;
      default:
        if (v !== null && typeof v !== "string") throw new ValidationError(`${f} must be a string`);
    }
    out[f] = v;
  }
  return out;
}

/** parent must be a WP of the same project and not the node itself or one of its descendants. */
async function checkParent(db: D1Database, projectId: string, selfId: string | null, parentId: unknown): Promise<void> {
  if (parentId === null || parentId === undefined) return;
  const all = await listWorkpackages(db, projectId);
  const byId = new Map(all.map((w) => [w.id, w]));
  if (!byId.has(String(parentId))) throw new ValidationError(`parent ${String(parentId)} is not a workpackage of project ${projectId}`);
  let cur: string | null = String(parentId);
  for (let depth = 0; cur && depth < 100; depth++) {
    if (cur === selfId) throw new ValidationError("cycle: a workpackage cannot be its own ancestor");
    cur = byId.get(cur)?.parent_id ?? null;
  }
}

/** Guard statement (first in the batch): fails it when work package `id` is not at `version` any more. */
export const versionGuardStmt = (db: D1Database, id: string, version: number): D1PreparedStatement =>
  db.prepare("UPDATE workpackage SET version = NULL WHERE id = ? AND (version != ? OR deleted_at IS NOT NULL)").bind(id, version);
export const VERSION_GUARD_FAILED = /NOT NULL constraint failed: workpackage\.version/i;

/** The first of `rows` (as read) that changed or went to the trash since, as it is now; null when none did. */
export async function movedRow(db: D1Database, rows: WorkpackageRow[]): Promise<WorkpackageRow | null> {
  for (const r of rows) {
    const now = await getWpAny(db, r.id);
    if (now && (now.version !== r.version || now.deleted_at)) return now;
  }
  return null;
}

/**
 * A status change the server makes on another work package than the written one: its own versioned UPDATE and event.
 * `fields` already carry the status rules. The caller guards the row's version. `needsOpenProject`: abort the batch
 * when the project is closed by then.
 */
function planStatusWrite(
  db: D1Database,
  projectId: string,
  row: WorkpackageRow,
  fields: Record<string, unknown>,
  summary: string,
  by: Caller,
  ts: string,
  needsOpenProject: boolean,
): { stmts: D1PreparedStatement[]; after: WorkpackageRow } {
  const next = { ...row, ...fields } as unknown as Record<string, unknown>;
  const diff = wpDiff(row as unknown as Record<string, unknown>, next);
  const changed = Object.keys(diff);
  const act = activitySet(by, ts, true);
  const projectGuard = needsOpenProject ? `project_id = CASE WHEN ${PROJECT_OPEN_SQL} THEN project_id ELSE NULL END, ` : "";
  const stmts = [
    db
      .prepare(
        `UPDATE workpackage SET ${projectGuard}${changed.map((f) => `${f} = ?, `).join("")}version = version + 1, updated_at = ?${act.sql} WHERE id = ? AND version = ?`,
      )
      .bind(...(needsOpenProject ? [projectId] : []), ...changed.map((f) => next[f] ?? null), ts, ...act.params, row.id, row.version),
    eventStmt(db, { by, project_id: projectId, entity: "workpackage", entity_id: row.id, action: "update", summary, diff }),
    ...touchProject(db, by, projectId, ts, true),
  ];
  const after: WorkpackageRow = {
    ...(next as unknown as WorkpackageRow),
    version: row.version + 1,
    updated_at: ts,
    ...(isSystem(by) ? {} : { last_changed_at: ts, last_progress_at: ts }),
  };
  return { stmts, after };
}

/**
 * The write that drops an open sub-work package of the dropped `root`, with the same reason: progress, actual dates
 * and verification stay.
 */
export function planDrop(
  db: D1Database,
  projectId: string,
  wp: WorkpackageRow,
  root: Pick<WorkpackageRow, "code" | "title" | "drop_reason">,
  by: Caller,
  ts: string,
): { stmts: D1PreparedStatement[]; after: WorkpackageRow } {
  const fields: Record<string, unknown> = { status: "dropped", drop_reason: root.drop_reason };
  applyWpRules(wp, fields);
  return planStatusWrite(db, projectId, wp, fields, `${wp.title}: dropped with ${wpLabel(root)} above it`, by, ts, false);
}

/**
 * The write that sets a todo or doing parent, or one in review, to `status` by the parent rule (its sub-work packages changed): the
 * status rules and actual dates of that transition, no warning (the event records it).
 */
export function planParentSwitch(
  db: D1Database,
  projectId: string,
  parent: WorkpackageRow,
  status: ReopenStatus,
  by: Caller,
  ts: string,
): { stmts: D1PreparedStatement[]; after: WorkpackageRow } {
  const fields: Record<string, unknown> = { status };
  applyWpRules(parent, fields);
  applyActualDates(parent, fields);
  return planStatusWrite(db, projectId, parent, fields, `${parent.title}: ${status} (follows its sub-work packages)`, by, ts, false);
}

/**
 * The write that sets a done or dropped ancestor of `child` back to `status` (the parent rule's todo or doing):
 * progress and drop_reason unchanged (as when a person does it), verification cleared.
 */
export function planReopen(
  db: D1Database,
  projectId: string,
  parent: WorkpackageRow,
  child: Pick<WorkpackageRow, "id" | "code" | "title" | "status">,
  by: Caller,
  ts: string,
  status: ReopenStatus,
): { stmts: D1PreparedStatement[]; after: WorkpackageRow; warning: ParentReopened } {
  const fields: Record<string, unknown> = { status };
  applyWpRules(parent, fields);
  applyVerificationRules(parent, fields, by);
  applyActualDates(parent, fields);
  const why = `because ${wpLabel(child)} below it is ${isOpenWpStatus(child.status) ? "open" : "no longer dropped"}`;
  const summary = `${parent.title}: reopened ${why}`;
  const { stmts, after } = planStatusWrite(db, projectId, parent, fields, summary, by, ts, true);
  const warning: ParentReopened = {
    code: "PARENT_REOPENED",
    entity: "workpackage",
    entity_id: parent.id,
    related_id: child.id,
    message: `${wpLabel(parent)} was ${parent.status} and is reopened (${status}) ${why}.`,
  };
  return { stmts, after, warning };
}

/**
 * Create, or update when input.id names an existing work package. `owner` is a person ref (id, email,
 * name) or free text; `priority_stakeholders` replaces the stored list. `event`: action and summary of an update's
 * event, for a write that is more than an edit.
 */
export async function upsertWorkpackage(
  db: D1Database,
  projectId: string,
  input: Record<string, unknown> & { id?: string },
  by: Caller,
  expectedVersion?: number,
  event?: { action: string; summary: string },
): Promise<WpWriteOut> {
  const project = await db
    .prepare(`SELECT owner_person_id, owner_text, status FROM project WHERE id = ? AND ${LIVE()}`)
    .bind(projectId)
    .first<Pick<ProjectRow, "owner_person_id" | "owner_text" | "status">>();
  if (!project) throw new NotFoundError(`project ${projectId} not found`);
  const closed = isClosedProjectStatus(project.status);
  const fields: Partial<Record<(typeof WRITE_COLS)[number], unknown>> = normalise(input);
  if (fields.status === "done" && fields.progress === undefined) fields.progress = 100;
  const existing = input.id ? await getWpAny(db, String(input.id)) : null;
  const storedOwner = existing && { person_id: existing.owner_person_id, text: existing.owner_text };
  const owner = await personRefInput(db, input.owner, "owner", { initials: !isStoredText(storedOwner, input.owner) });
  if (owner) {
    fields.owner_person_id = owner.person_id;
    fields.owner_text = owner.text;
  }
  const reviewer = reviewerRef(input.reviewer);
  if (reviewer !== undefined) {
    fields.reviewer_person_id = reviewer === null ? null : (await resolvePersonRef(db, reviewer)).person_id;
    if (reviewer !== null && !fields.reviewer_person_id) throw reviewerError(reviewer);
  }
  const stakeholders = await stakeholderInput(db, input.priority_stakeholders);
  // F2: verified_by is a person (agents: only their own); the rule itself runs after applyWpRules.
  const verifier = await verifierInput(db, input.verified_by, by);
  if (verifier !== undefined) fields.verified_by = verifier;
  if (fields.blocked_by !== undefined) await checkBlockedRef(db, fields.blocked_by);

  if (existing?.deleted_at) throw new NotFoundError(`workpackage ${existing.id} is in the trash; restore it first`);
  // Owner that stayed text (a re-sent stored text has no `miss`).
  const ownerWarnings = (id: string): WpOwnerWarning[] =>
    owner?.miss
      ? [{ ...ownerWarning("owner", owner.text!, owner.miss), entity: "workpackage", entity_id: id, related_id: "" }]
      : [];
  /** Entering review names the reviewer: the one given or stored, else the owner's person. */
  const nameReviewer = async (): Promise<void> => {
    const next = { ...existing, ...fields };
    const people = await personOuts(db, [next.reviewer_person_id, next.owner_person_id, project.owner_person_id] as Array<string | null | undefined>);
    fields.reviewer_person_id = entryReviewer(next, project.owner_person_id, (id) => people.has(id));
  };
  if (existing) {
    if (existing.project_id !== projectId)
      throw new ValidationError(`workpackage ${existing.id} belongs to project ${existing.project_id}`);
    if (typeof expectedVersion === "number" && expectedVersion !== existing.version) throw new ConflictError("version conflict", existing);
    // A parent's todo or doing follows its sub-work packages: the rule's status is stored (and judged by the gate checks).
    const ownWarnings: ParentStatus[] = [];
    let derived = false;
    if (fields.status === "todo" || fields.status === "doing") {
      const rule = parentRuleStatus(await listWorkpackages(db, projectId), existing.id);
      derived = rule !== null;
      if (rule && rule !== fields.status) {
        fields.status = rule;
        ownWarnings.push(parentStatusWarning(existing, rule));
      }
    }
    applyWpRules(existing, fields);
    const entersReview = applyReviewRules(existing, fields);
    // Done or review only without open work below (the transition only: other edits of such a parent stay possible).
    if (entersReview || (fields.status === "done" && existing.status !== "done")) {
      const open = openDescendants(await listWorkpackages(db, projectId), existing.id);
      if (open.length) throw openSubWpsError(existing, open);
    }
    if (entersReview) await nameReviewer();
    applyVerificationRules(existing, fields, by);
    applyActualDates(existing, fields);
    // F5: a gate-locked WP (or sub-WP) is not started without an override (pre-check here, guard in the batch).
    const gateGuard = await startGuard(db, by, existing, fields, { derived });
    if (changesParentProgress(existing, fields) && isParentWp(await listWorkpackages(db, projectId), existing.id))
      throw parentProgressError(existing);
    // A done/abandoned project gets no open work back (edits that keep the status stay possible).
    if (closed && fields.status !== undefined && fields.status !== existing.status && isOpenWpStatus(String(fields.status)))
      throw projectClosedError(projectId, project.status);
    if ("parent_id" in fields) await checkParent(db, projectId, existing.id, fields.parent_id);
    const next = { ...existing, ...fields } as Record<string, unknown>;
    const diff = wpDiff(existing as unknown as Record<string, unknown>, next);
    const changed = Object.keys(diff);
    let stakeStmts: D1PreparedStatement[] = [];
    if (stakeholders) {
      const before = [...((await stakeholderIds(db, [existing.id])).get(existing.id) ?? [])].sort();
      if (JSON.stringify(before) !== JSON.stringify(stakeholders)) {
        diff.priority_stakeholders = [before, stakeholders];
        stakeStmts = stakeholderStmts(db, existing.id, existing.version, stakeholders);
      }
    }
    // Dropping takes the open sub-work packages along; reactivated or newly placed open work reopens closed parents.
    // The parent rule then sets the todo/doing parents above it (old and new place) by their sub-work packages.
    let cascade: Cascade = NO_CASCADE;
    let reopen: ParentRule = NO_PARENT_RULE;
    if (changed.includes("status") || changed.includes("parent_id") || changed.includes("progress")) {
      let all = await listWorkpackages(db, projectId);
      const state = next as unknown as WorkpackageRow;
      if (changed.includes("status") && state.status === "dropped") {
        cascade = planCascade(db, projectId, all, state, by);
        all = all.map((w) => cascade.after.get(w.id) ?? w);
      }
      const byId = new Map(all.map((w) => [w.id, w]));
      const targets = ancestorsToReopen(byId, existing, state, () => openDescendants(all, existing.id).length > 0);
      if (targets.length && closed) throw projectClosedError(projectId, project.status);
      const from = [state.parent_id, ...(existing.parent_id !== state.parent_id ? [existing.parent_id] : [])];
      reopen = await planParentRule(db, projectId, all.map((w) => (w.id === existing.id ? state : w)), from, by, targets, state, [
        lostParent(existing, state),
      ]);
    }
    if (!Object.keys(diff).length) {
      const { issues } = await recomputeScheduleStmts(db, projectId);
      return { ...(await withPersonOuts(db, project, [existing]))[0], warnings: [...issuesOf(issues, existing.id), ...ownWarnings, ...ownerWarnings(existing.id)] };
    }
    const schedule = await recomputeScheduleStmts(db, projectId, {
      wps: [snapWp(next as unknown as WorkpackageRow)],
      checkDependsOn: "depends_on" in diff ? existing.id : undefined,
    });
    // Spec F8: status or progress changes are progress; other edits only count as a change.
    const ts = now();
    const progressWrite = changed.includes("status") || changed.includes("progress");
    const act = activitySet(by, ts, progressWrite);
    const projectAct = projectActivityStmt(db, by, projectId, ts, progressWrite, true);
    // F2: agents never lower the verification; re-checked on the stored row when the batch runs (the
    // version condition alone already rules out a change since the read; this states the rule in SQL).
    const agentVerify = isAgent(by) && "verification" in diff ? ` AND verification IN ${verificationNotAboveSql(next.verification)}` : "";
    // Reopening (an open status that differs from the stored one) re-checks the project in the batch.
    const reopening = changed.includes("status") && isOpenWpStatus(String(next.status));
    const projectGuard = reopening ? `project_id = CASE WHEN ${PROJECT_OPEN_SQL} THEN project_id ELSE NULL END, ` : "";
    // With other rows to change, a lost version race of this row must not leave them changed on their own.
    const ownGuard = reopen.read.length || cascade.rows.length ? [versionGuardStmt(db, existing.id, existing.version)] : [];
    const cascadeGuards = cascade.rows.map((w) => versionGuardStmt(db, w.id, w.version));
    const guards = [...ownGuard, ...cascadeGuards, ...reopen.guards, ...gateGuard.stmts];
    const res = await projectGuarded(db, projectId, () =>
      gateGuardedBatch(
        db,
        [
          ...guards,
          ...stakeStmts,
          db
            .prepare(
              `UPDATE workpackage SET ${projectGuard}${changed.map((f) => `${f} = ?, `).join("")}version = version + 1, updated_at = ?${act.sql} WHERE id = ? AND version = ?${agentVerify}`,
            )
            .bind(
              ...(reopening ? [projectId] : []),
              ...changed.map((f) => next[f] ?? null),
              ts,
              ...act.params,
              existing.id,
              existing.version,
            ),
          eventStmtIfChanged(db, {
            by,
            project_id: projectId,
            entity: "workpackage",
            entity_id: existing.id,
            action: event?.action ?? "update",
            summary: event?.summary ?? `${String(next.title)}: ${Object.keys(diff).join(", ")}`,
            diff,
          }),
          ...(projectAct ? [projectAct] : []),
          ...cascade.stmts,
          ...reopen.stmts,
          ...reachStmts(db, projectId, by),
          ...schedule.stmts,
        ],
        [...gateGuard.ids, ...reopen.gateIds],
        by,
      ),
    ).catch(async (e) => {
      if (!VERSION_GUARD_FAILED.test(String((e as Error)?.message ?? e))) throw e;
      // `current` is the row that moved: this one, a sub-work package to drop or a parent the rule changes.
      const moved = await movedRow(db, [existing, ...cascade.rows, ...reopen.read]);
      throw new ConflictError("version conflict", moved ?? (await getWp(db, existing.id)));
    });
    if (!res[guards.length + stakeStmts.length].meta.changes) {
      // The batch stored issues computed for this write; put back the ones of the stored plan.
      await storeSchedule(db, projectId);
      throw new ConflictError("version conflict", await getWp(db, existing.id));
    }
    const warnings = [
      ...issuesOf(schedule.issues, existing.id),
      ...ownWarnings,
      ...reviewerWarnings(next as unknown as WorkpackageRow, entersReview || "reviewer_person_id" in diff),
      ...cascade.warnings,
      ...(await parentRuleWarnings(db, reopen)),
      ...ownerWarnings(existing.id),
    ];
    return { ...(await getWpOut(db, project, existing.id)), warnings };
  }

  if (closed) throw projectClosedError(projectId, project.status);
  const title = String(fields.title ?? "");
  if (!title) throw new ValidationError("title is required");
  if (input.id !== undefined && !ID_RE.test(String(input.id))) throw new ValidationError("id must match ^[a-z0-9][a-z0-9-]{0,62}$");
  await checkParent(db, projectId, null, fields.parent_id);
  applyWpRules(null, fields);
  if (applyReviewRules(null, fields)) await nameReviewer();
  applyVerificationRules(null, fields, by);
  applyActualDates(null, fields);
  // F5: no started WP below a gate-locked one (pre-check here, guard on the parent in the batch).
  const gateGuard = await startGuard(db, by, null, fields);

  const base = input.id ? String(input.id) : `${projectId}-${slugify(title)}`.slice(0, 63).replace(/-+$/, "");
  let id = base;
  for (let n = 2; await getWpAny(db, id); n++) id = `${base}-${n}`;

  const ts = now();
  const row: WorkpackageRow = {
    id,
    project_id: projectId,
    parent_id: null,
    title,
    description_md: null,
    status: "todo",
    blocked_by: null,
    progress: 0,
    weight: 1,
    effort_planned_pd: null,
    effort_actual_pd: null,
    start_date: null,
    end_date: null,
    actual_start: null,
    actual_end: null,
    code: null,
    depends_on: null,
    sort: 0,
    category: null,
    human: null,
    owner_person_id: null,
    owner_text: null,
    drop_reason: null,
    blocked_since: null,
    waiting_reason: null,
    deliverable: null,
    acceptance_criteria_md: null,
    verification: "none",
    verified_by: null,
    verified_at: null,
    waiting_until: null,
    reviewer_person_id: null,
    review_check_md: null,
    review_command: null,
    ...(fields as Partial<WorkpackageRow>),
    version: 1,
    created_at: ts,
    updated_at: ts,
    last_progress_at: isSystem(by) ? null : ts,
    last_changed_at: isSystem(by) ? null : ts,
  };
  const projectAct = projectActivityStmt(db, by, projectId, ts, false);
  // Open work created below a done parent reopens it; the parent rule sets the parents above it.
  const siblings = row.parent_id ? await listWorkpackages(db, projectId) : [];
  const targets = ancestorsToReopen(new Map(siblings.map((w) => [w.id, w])), null, row, () => false);
  const reopen = row.parent_id ? await planParentRule(db, projectId, [...siblings, row], [row.parent_id], by, targets, row) : NO_PARENT_RULE;
  const schedule = await recomputeScheduleStmts(db, projectId, {
    wps: [snapWp(row)],
    checkDependsOn: fields.depends_on !== undefined ? id : undefined,
  });
  const cols = ["id", "project_id", ...WRITE_COLS, "version", "created_at", "updated_at", "last_progress_at", "last_changed_at"] as const;
  // project_id carries the in-batch project guard (NULL → the batch aborts → PROJECT_CLOSED / 404).
  const values = cols.map((c) => (c === "project_id" ? `CASE WHEN ${PROJECT_OPEN_SQL} THEN ? ELSE NULL END` : "?"));
  const params = cols.flatMap((c) =>
    c === "project_id" ? [projectId, projectId] : [(row as unknown as Record<string, unknown>)[c] ?? null],
  );
  await projectGuarded(db, projectId, () =>
    gateGuardedBatch(
      db,
      [
        ...reopen.guards,
        ...gateGuard.stmts,
        db.prepare(`INSERT INTO workpackage (${cols.join(", ")}) VALUES (${values.join(", ")})`).bind(...params),
        eventStmt(db, {
          by,
          project_id: projectId,
          entity: "workpackage",
          entity_id: id,
          action: "create",
          summary: title,
          diff: {
            ...wpDiff(null, row as unknown as Record<string, unknown>),
            ...(stakeholders?.length ? { priority_stakeholders: [null, stakeholders] } : {}),
          },
        }),
        ...(stakeholders?.length ? stakeholderStmts(db, id, 1, stakeholders) : []),
        ...(projectAct ? [projectAct] : []),
        ...reopen.stmts,
        ...reachStmts(db, projectId, by),
        ...schedule.stmts,
      ],
      [...gateGuard.ids, ...reopen.gateIds],
      by,
    ),
  ).catch(async (e) => {
    if (!VERSION_GUARD_FAILED.test(String((e as Error)?.message ?? e))) throw e;
    throw new ConflictError("version conflict", await movedRow(db, reopen.read));
  });
  const warnings = [...issuesOf(schedule.issues, id), ...reviewerWarnings(row, true), ...(await parentRuleWarnings(db, reopen)), ...ownerWarnings(id)];
  return { ...(await getWpOut(db, project, id)), warnings };
}

/**
 * The reviewer's "not yet": a WP in review goes back to doing, with a comment. One event carries the comment and the
 * person; note and command stay stored until the next review replaces them. Everything else is upsertWorkpackage's.
 */
export async function sendBackWorkpackage(db: D1Database, id: string, comment: unknown, by: Caller, expectedVersion?: number): Promise<WpWriteOut> {
  const text = typeof comment === "string" ? comment.trim() : "";
  if (!text) throw new ValidationError("comment is required: say what is missing");
  if (text.length > SEND_BACK_COMMENT_MAX) throw new ValidationError(`comment must be at most ${SEND_BACK_COMMENT_MAX} characters`);
  const wp = await getWp(db, id);
  if (!wp) throw new NotFoundError(`workpackage ${id} not found`);
  if (wp.status !== "review")
    throw new TransitionError(`work package ${wpLabel(wp)} is ${wp.status}, not in review: it cannot be sent back`, { code: "NOT_IN_REVIEW" });
  // Written at the version read here, so a review that ended meanwhile is a version conflict.
  return upsertWorkpackage(db, wp.project_id, { id, status: "doing" }, by, expectedVersion ?? wp.version, {
    action: "send_back",
    summary: `${wp.title}${SENT_BACK}${text}`,
  });
}

export type SentBack = { comment: string; by: string; at: string };

/**
 * The open "sent back" comment per work package id of a project: the last `send_back` event of a live, open work package,
 * until it goes into review again or is done or dropped. Read from the event log, so nothing is stored twice.
 */
export async function sentBackByWp(db: D1Database, projectId: string): Promise<Record<string, SentBack>> {
  const { results } = await db
    .prepare(
      `SELECT e.entity_id, e.summary, e.ts, COALESCE(p.name, e.actor) AS by
       FROM event e
       JOIN workpackage w ON w.id = e.entity_id AND w.project_id = e.project_id AND ${LIVE("w")}
         AND w.status NOT IN ('review', 'done', 'dropped')
       LEFT JOIN person p ON p.id = e.person_id
       WHERE e.project_id = ? AND e.entity = 'workpackage' AND e.action = 'send_back'
         AND NOT EXISTS (
           SELECT 1 FROM event l
           WHERE l.project_id = e.project_id AND l.entity = 'workpackage' AND l.entity_id = e.entity_id AND l.id > e.id
             AND json_extract(l.diff_json, '$.status[1]') IN ('review', 'done', 'dropped'))
       ORDER BY e.id`,
    )
    .bind(projectId)
    .all<{ entity_id: string; summary: string; ts: string; by: string }>();
  return Object.fromEntries(
    results.map((r) => [r.entity_id, { comment: r.summary.slice(r.summary.indexOf(SENT_BACK) + SENT_BACK.length), by: r.by, at: r.ts }]),
  );
}

/** `rows`: the dropped sub-work packages as read (version guards); `after`: as written. */
type Cascade = { rows: WorkpackageRow[]; after: Map<string, WorkpackageRow>; stmts: D1PreparedStatement[]; warnings: ChildrenDropped[] };
const NO_CASCADE: Cascade = { rows: [], after: new Map(), stmts: [], warnings: [] };

/** Statements that drop every open sub-work package of `root` (its state after the write). `all`: the project's live rows. */
function planCascade(db: D1Database, projectId: string, all: WorkpackageRow[], root: WorkpackageRow, by: Caller): Cascade {
  const rows = openDescendants(all, root.id);
  if (!rows.length) return NO_CASCADE;
  const ts = now();
  const plans = rows.map((w) => planDrop(db, projectId, w, root, by, ts));
  return {
    rows,
    after: new Map(plans.map((p) => [p.after.id, p.after])),
    stmts: plans.flatMap((p) => p.stmts),
    warnings: [childrenDropped(root, rows)],
  };
}

/**
 * The parent rule's writes: `read` the changed parents as read (version guards and gate guards in `guards`, the ids of
 * the gate guards in `gateIds`), `reopened` how many of them were done or dropped.
 */
export type ParentRule = {
  read: WorkpackageRow[];
  guards: D1PreparedStatement[];
  gateIds: string[];
  stmts: D1PreparedStatement[];
  warnings: Array<ParentReopened | ParentStatus>;
  /** Reopened parents whose gate lock is read after the write (parentRuleWarnings). */
  lockCheck: Map<string, { parent: WorkpackageRow; status: ReopenStatus }>;
  reopened: number;
};
const NO_PARENT_RULE: ParentRule = { read: [], guards: [], gateIds: [], stmts: [], warnings: [], lockCheck: new Map(), reopened: 0 };

/**
 * Statements for the parent rule above the parent ids `from` (parentRuleStatuses): `all` is the project's live rows in
 * their state after the write, `reopen` the done or dropped ancestors the write reopens (ancestorsToReopen) because of
 * `child`, `emptied` the parents it took a sub-work package from (lostParent). Each changed parent gets a version guard,
 * a versioned UPDATE and an event. The gate lock does not depend on the status chosen here (gates.ts counts a parent as
 * started by the work below it), but a reopened ancestor that then counts as started is started by this write: refused
 * while it is gate-locked (pre-check, and a gate guard on it in `guards`), as starting it directly would be.
 */
export async function planParentRule(
  db: D1Database,
  projectId: string,
  all: WorkpackageRow[],
  from: Array<string | null>,
  by: Caller,
  reopen: WorkpackageRow[] = [],
  child?: WorkpackageRow,
  emptied: Array<string | null> = [],
): Promise<ParentRule> {
  const byId = new Map(all.map((w) => [w.id, w]));
  const lost = new Set(emptied.filter((e): e is string => !!e));
  const statuses = parentRuleStatuses(byId, from, new Set(reopen.map((r) => r.id)), lost);
  if (!statuses.size) return NO_PARENT_RULE;
  const out: ParentRule = { read: [], guards: [], gateIds: [], stmts: [], warnings: [], lockCheck: new Map(), reopened: 0 };
  const ts = now();
  const gated = by.channel !== "system" && gatesEnforced();
  if (gated && child) {
    for (const id of startedReopens(all, statuses, reopen)) {
      const gates = await lockingGates(db, id);
      if (gates.length) throw gateLockedError(id, gates, by);
      out.guards.push(gateGuardStmt(db, id));
      out.gateIds.push(id);
    }
  }
  for (const [id, status] of statuses) {
    const parent = byId.get(id)!;
    out.read.push(parent);
    out.guards.push(versionGuardStmt(db, parent.id, parent.version));
    if (child && reopen.some((r) => r.id === id)) {
      const plan = planReopen(db, projectId, parent, child, by, ts, status);
      out.stmts.push(...plan.stmts);
      out.warnings.push(plan.warning);
      if (gated) out.lockCheck.set(parent.id, { parent, status });
      out.reopened++;
    } else {
      out.stmts.push(...planParentSwitch(db, projectId, parent, status, by, ts).stmts);
      if (parent.status === "review") out.warnings.push(parentStatusWarning(parent, status));
    }
  }
  return out;
}

/**
 * The parent rule's warnings once its write is stored: PARENT_STATUS of a parent taken out of review; each PARENT_REOPENED, followed by PARENT_GATE_LOCKED when that
 * parent is gate-locked after the write (a lock the write lifted is not reported).
 */
export async function parentRuleWarnings(db: D1Database, rule: ParentRule): Promise<Array<ParentReopened | ParentStatus | ParentGateLocked>> {
  const out: Array<ParentReopened | ParentStatus | ParentGateLocked> = [];
  for (const w of rule.warnings) {
    out.push(w);
    const c = rule.lockCheck.get(w.entity_id);
    const gates = c ? await lockingGates(db, c.parent.id) : [];
    if (c && gates.length) out.push(parentGateLocked(c.parent, gates, c.status));
  }
  return out;
}
export { normalise as normaliseWp };
