// Status "review": how a work package gets into it, what it counts as, and how the reviewer ends it.
import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { STARTS } from "./fixtures/starts";
import { mcpCaller, userCaller } from "../src/auth/caller";
import { applyChanges, setAfterPlanForTesting } from "../src/data/apply-changes";
import { getBriefing } from "../src/data/briefing";
import { deleteEntity, restoreEntity } from "../src/data/entities";
import { gateLockedWpIds, overrideGateLock, type GateRef } from "../src/data/gates";
import { logProgress, setBeforeProgressWriteForTesting } from "../src/data/logs";
import { listMilestones, upsertMilestone } from "../src/data/milestones";
import { ensureUserPerson, upsertPerson } from "../src/data/persons";
import { myOpenLeaves, openWorkpackages } from "../src/data/portfolio";
import { shapeProjectDetail } from "../src/data/project-views";
import { createProject, getProjectDetail, updateProject } from "../src/data/projects";
import { moveWorkpackages } from "../src/data/rules";
import { setAfterScheduleReadForTesting } from "../src/data/schedule";
import { upsertWorkpackage } from "../src/data/workpackages";
import type { Caller, WorkpackageRow } from "../src/types";

const db = env.DB;
const SYS = testCaller({ actor: "test" }); // system channel
const EDITOR_EMAIL = "review-editor@example.com";
const VIEWER_EMAIL = "review-viewer@example.com";
const envOverride = { ALLOWED_EMAILS: ["user@example.com", EDITOR_EMAIL, VIEWER_EMAIL].join(",") };
const NOTE = "Open the page and compare it with the plan.";
const review = { status: "review", review_check_md: NOTE };
const drop = { status: "dropped", drop_reason: "later" };
const conflict = (code: string) => ({ status: 409, current: expect.objectContaining({ code }) });
let n = 0;
let EDITOR: Caller;
let ADMIN: Caller;
let rita = "";
let otto = "";

const project = async (input: Record<string, unknown> = {}) => (await createProject(db, { title: `Review status ${++n}`, owner: "Owner", ...input }, SYS)).id;
const add = (pid: string, input: Record<string, unknown> = {}, by: Caller = SYS) => upsertWorkpackage(db, pid, { title: `Item ${++n}`, ...input }, by);
const set = (pid: string, id: string, input: Record<string, unknown>, by: Caller = SYS) => upsertWorkpackage(db, pid, { id, ...input }, by);
const row = async (id: string) => (await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>())!;
const statuses = (...ids: string[]) => Promise.all(ids.map(async (id) => (await row(id)).status));
const agent = () => mcpCaller(db, { email: "user@example.com", clientName: "Claude" });
const today = () => new Date().toISOString().slice(0, 10);

/** Both write paths; returns the stored row, the codes of the status warnings and the work package each names. */
type Out = { row: WorkpackageRow; warnings: string[]; about: string[] };
type Write = (pid: string, fields: Record<string, unknown>, by?: Caller) => Promise<Out>;
const slim = async (id: string, warnings: Array<{ code: string; entity_id: string }> = []): Promise<Out> => {
  const own = warnings.filter((w) => w.code !== "NO_DESCRIPTION" && !w.code.startsWith("OWNER_"));
  return { row: await row(id), warnings: own.map((w) => w.code), about: own.map((w) => w.entity_id) };
};
const PATHS: Array<[string, Write]> = [
  ["upsert_workpackage", async (pid, fields, by = SYS) => {
    const out = await upsertWorkpackage(db, pid, { title: `Item ${++n}`, ...(fields.id ? { title: undefined } : {}), ...fields }, by);
    return slim(out.id, out.warnings);
  }],
  ["apply_changes", async (pid, fields, by = SYS) => {
    const out = await applyChanges(db, pid, [{ op: "wp", ...(fields.id ? {} : { title: `Item ${++n}` }), ...fields }], by);
    return slim(String(out.ops[0].id), out.warnings);
  }],
];

beforeAll(async () => {
  await installTestKeys();
  for (const [email, role] of [[EDITOR_EMAIL, "editor"], [VIEWER_EMAIL, "viewer"], ["review-admin@example.com", "admin"]]) {
    const p = await ensureUserPerson(db, email);
    await db.prepare("UPDATE person SET access_role = ? WHERE id = ?").bind(role, p.id).run();
  }
  EDITOR = await userCaller(db, EDITOR_EMAIL);
  ADMIN = await userCaller(db, "review-admin@example.com");
  rita = (await upsertPerson(db, { name: "Rita Reviewer", email: "review-rita@example.com" }, SYS)).id;
  otto = (await upsertPerson(db, { name: "Otto Owner", email: "review-otto@example.com" }, SYS)).id;
});
afterEach(() => {
  setAfterScheduleReadForTesting(null);
  setBeforeProgressWriteForTesting(null);
  setAfterPlanForTesting(null);
});

describe.each(PATHS)("entering review: %s", (_name, write) => {
  it("from todo, doing, blocked and waiting; it is a start and leaves the progress alone", async () => {
    const pid = await project({ owner: rita });
    for (const from of [{ status: "todo" }, { status: "doing" }, { status: "blocked", blocked_by: "ext:x" }, { status: "waiting", waiting_reason: "parts" }]) {
      const w = (await add(pid, from)).id;
      const out = await write(pid, { id: w, ...review }, EDITOR);
      expect(out.row, from.status).toMatchObject({ status: "review", progress: 0, actual_start: today(), actual_end: null, review_check_md: NOTE, blocked_since: null, waiting_reason: null });
      expect(out.warnings).toEqual([]);
    }
  });

  it("not from done or dropped: reopen first", async () => {
    const pid = await project();
    for (const from of [{ status: "done" }, drop]) {
      const w = (await add(pid, from)).id;
      await expect(write(pid, { id: w, ...review }, EDITOR), from.status).rejects.toMatchObject(conflict("REVIEW_NEEDS_OPEN"));
      expect((await row(w)).status).toBe(from.status);
    }
  });

  it("needs the note in the same write, also on create; a stored one is from an earlier review", async () => {
    const pid = await project();
    const w = (await add(pid, { review_check_md: "old note" })).id;
    for (const fields of [{ status: "review" }, { status: "review", review_check_md: null }, { status: "review", review_check_md: " \n" }]) {
      await expect(write(pid, { id: w, ...fields }, EDITOR)).rejects.toMatchObject({ status: 400, message: expect.stringContaining("REVIEW_NOTE_MISSING") });
      await expect(write(pid, fields, EDITOR)).rejects.toMatchObject({ status: 400, message: expect.stringContaining("REVIEW_NOTE_MISSING") });
    }
    expect(await row(w)).toMatchObject({ status: "todo", version: 1 });
    expect((await write(pid, review, EDITOR)).row).toMatchObject({ status: "review", actual_start: today() });
  });

  it("edits in review need no new note, but may not empty it", async () => {
    const pid = await project({ owner: rita });
    const w = (await add(pid, review)).id;
    expect((await write(pid, { id: w, title: "Renamed" }, EDITOR)).row).toMatchObject({ title: "Renamed", status: "review" });
    expect((await write(pid, { id: w, status: "review", sort: 3 }, EDITOR)).row).toMatchObject({ sort: 3, review_check_md: NOTE });
    expect((await write(pid, { id: w, review_check_md: "Better note" }, EDITOR)).row.review_check_md).toBe("Better note");
    await expect(write(pid, { id: w, review_check_md: null }, EDITOR)).rejects.toMatchObject({ status: 400 });
    // Out of review the note may go.
    await write(pid, { id: w, status: "doing" }, EDITOR);
    expect((await write(pid, { id: w, review_check_md: null }, EDITOR)).row.review_check_md).toBeNull();
  });

  it("the reviewer: given, else stored, else the owner's person, else the project owner's", async () => {
    const pid = await project({ owner: otto });
    const other = (await upsertPerson(db, { name: `Gone ${++n}` }, SYS)).id;
    const reviewer = async (fields: Record<string, unknown>, stored: Record<string, unknown> = {}) => {
      const out = await write(pid, { id: (await add(pid, stored)).id, ...review, ...fields }, EDITOR);
      expect(out.warnings).toEqual([]);
      return out.row.reviewer_person_id;
    };
    expect(await reviewer({ reviewer: "Rita Reviewer" })).toBe(rita);
    expect(await reviewer({}, { reviewer: rita })).toBe(rita);
    expect(await reviewer({}, { owner: rita })).toBe(rita);
    expect(await reviewer({ owner: rita })).toBe(rita);
    expect(await reviewer({})).toBe(otto);
    expect(await reviewer({ reviewer: null }, { reviewer: rita })).toBe(otto);
    expect((await write(pid, { ...review, owner: rita }, EDITOR)).row.reviewer_person_id).toBe(rita);
    // A stored reviewer or owner in the trash is nobody.
    const w = (await add(pid, { reviewer: other, owner: other })).id;
    await db.prepare("UPDATE person SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?").bind(other).run();
    expect((await write(pid, { id: w, ...review }, EDITOR)).row.reviewer_person_id).toBe(otto);
  });

  it("without a person the reviewer stays empty, with a warning", async () => {
    const pid = await project({ owner: "Steering board" });
    const created = await write(pid, review, EDITOR);
    expect([created.row.reviewer_person_id, created.warnings, created.about]).toEqual([null, ["REVIEWER_MISSING"], [created.row.id]]);
    const w = (await add(await project({ owner: otto }), { owner: "Supplier" })).project_id;
    const text = (await add(w, { owner: "Supplier" })).id;
    const out = await write(w, { id: text, ...review }, EDITOR);
    expect([out.row.reviewer_person_id, out.warnings]).toEqual([null, ["REVIEWER_MISSING"]]);
    // Not repeated on other edits; again when the reviewer is taken away.
    expect((await write(w, { id: text, title: "x" }, EDITOR)).warnings).toEqual([]);
    expect((await write(w, { id: text, reviewer: rita }, EDITOR)).warnings).toEqual([]);
    expect((await write(w, { id: text, reviewer: null }, EDITOR)).warnings).toEqual(["REVIEWER_MISSING"]);
  });

  it("is refused in a closed project", async () => {
    const pid = await project();
    const w = (await add(pid)).id;
    await db.prepare("UPDATE project SET status = 'abandoned' WHERE id = ?").bind(pid).run();
    await expect(write(pid, { id: w, ...review }, EDITOR)).rejects.toMatchObject(conflict("PROJECT_CLOSED"));
  });
});

describe.each(PATHS)("parents and review: %s", (_name, write) => {
  /** top > sub (in review) > a (done). */
  async function inReview() {
    const pid = await project({ owner: rita });
    const top = (await add(pid)).id;
    const sub = (await add(pid, { parent_id: top })).id;
    const a = (await add(pid, { parent_id: sub, status: "done" })).id;
    await set(pid, sub, review);
    expect(await statuses(top, sub)).toEqual(["doing", "review"]);
    return { pid, top, sub, a };
  }
  const back = { warnings: ["PARENT_STATUS"] };

  it("is refused while a sub-work package is open, also one in review", async () => {
    const pid = await project();
    const top = (await add(pid)).id;
    const mid = (await add(pid, { parent_id: top })).id;
    const leaf = (await add(pid, { parent_id: mid })).id;
    await expect(write(pid, { id: top, ...review }, EDITOR)).rejects.toMatchObject(conflict("OPEN_SUBWPS"));
    await set(pid, leaf, review);
    await expect(write(pid, { id: mid, ...review }, EDITOR)).rejects.toMatchObject({
      current: { code: "OPEN_SUBWPS", open_workpackages: [expect.objectContaining({ id: leaf, status: "review" })] },
    });
    await expect(write(pid, { id: mid, status: "done" }, EDITOR)).rejects.toMatchObject(conflict("OPEN_SUBWPS"));
    await set(pid, leaf, { status: "done" });
    expect((await write(pid, { id: mid, ...review }, EDITOR)).row.status).toBe("review");
  });

  it("goes back to doing for an open sub-work package that is created, moved in or reactivated, started or not", async () => {
    const c = await inReview();
    expect(await write(c.pid, { parent_id: c.sub }, EDITOR)).toMatchObject({ ...back, about: [c.sub] });
    expect(await statuses(c.top, c.sub)).toEqual(["doing", "doing"]);
    const m = await inReview();
    const loose = (await add(m.pid)).id;
    expect(await write(m.pid, { id: loose, parent_id: m.sub }, EDITOR)).toMatchObject({ ...back, about: [m.sub] });
    expect(await statuses(m.top, m.sub)).toEqual(["doing", "doing"]);
    const r = await inReview();
    expect(await write(r.pid, { id: r.a, status: "todo" }, EDITOR)).toMatchObject({ ...back, about: [r.sub] });
    expect(await statuses(r.sub)).toEqual(["doing"]);
    const d = await inReview();
    await set(d.pid, d.a, drop);
    expect(await statuses(d.sub)).toEqual(["review"]);
    expect(await write(d.pid, { id: d.a, status: "todo" }, EDITOR)).toMatchObject({ ...back, about: [d.sub] });
    expect(await statuses(d.sub)).toEqual(["doing"]);
  });

  it("goes back through a done one between them; closed work below leaves it in review", async () => {
    const g = await inReview();
    await write(g.pid, { parent_id: g.sub, status: "done" }, EDITOR);
    await write(g.pid, { parent_id: g.a, status: "done" }, EDITOR);
    expect(await statuses(g.sub, g.a)).toEqual(["review", "done"]);
    const out = await write(g.pid, { parent_id: g.a }, EDITOR);
    expect([...out.warnings].sort()).toEqual(["PARENT_REOPENED", "PARENT_STATUS"]);
    expect(await statuses(g.top, g.sub)).toEqual(["doing", "doing"]);
  });

  it("the event of the parent names the change, and a parent changed meanwhile aborts the write", async () => {
    const g = await inReview();
    setAfterScheduleReadForTesting(async () => {
      setAfterScheduleReadForTesting(null);
      await db.prepare("UPDATE workpackage SET version = version + 1 WHERE id = ?").bind(g.sub).run();
    });
    await expect(write(g.pid, { parent_id: g.sub }, EDITOR)).rejects.toMatchObject({ status: 409, current: { id: g.sub } });
    expect(await statuses(g.sub)).toEqual(["review"]);
    await write(g.pid, { parent_id: g.sub }, EDITOR);
    const ev = await db.prepare("SELECT diff_json FROM event WHERE entity_id = ? ORDER BY id DESC LIMIT 1").bind(g.sub).first<{ diff_json: string }>();
    expect(JSON.parse(ev!.diff_json).status).toEqual(["review", "doing"]);
  });
});

describe("parents and review: restore, and several ops in one call", () => {
  it("restoring an open sub-work package takes the parent out of review and says so; a closed one does not", async () => {
    const pid = await project({ owner: rita });
    const top = (await add(pid)).id;
    const open = (await add(pid, { parent_id: top })).id;
    const done = (await add(pid, { parent_id: top, status: "done" })).id;
    await deleteEntity(db, "workpackage", open, SYS);
    await deleteEntity(db, "workpackage", done, SYS);
    await set(pid, top, review);
    expect(await restoreEntity(db, "workpackage", done, ADMIN)).toEqual({ restored: done, children: 0 });
    expect(await statuses(top)).toEqual(["review"]);
    expect(await restoreEntity(db, "workpackage", open, ADMIN)).toMatchObject({ warnings: [{ code: "PARENT_STATUS", entity_id: top }] });
    expect(await statuses(top)).toEqual(["doing"]);
  });

  it("apply_changes judges review on the batch's state", async () => {
    const pid = await project({ owner: rita });
    const top = (await add(pid)).id;
    const sub = (await add(pid, { parent_id: top })).id;
    await expect(applyChanges(db, pid, [{ op: "wp", id: top, ...review }, { op: "wp", id: sub, status: "done" }], EDITOR)).rejects.toMatchObject({
      failed: { index: 0, code: "OPEN_SUBWPS" },
    });
    await applyChanges(db, pid, [{ op: "wp", id: sub, status: "done" }, { op: "wp", id: top, ...review }], EDITOR);
    expect(await statuses(top)).toEqual(["review"]);
    await set(pid, top, { status: "doing" });
    const out = await applyChanges(db, pid, [{ op: "wp", id: top, ...review }, { op: "wp", title: "More", description_md: "d", parent_id: top }], EDITOR);
    expect(out.warnings).toEqual([expect.objectContaining({ op: 1, code: "PARENT_STATUS", entity_id: top })]);
    expect(out.ops[0]).toMatchObject({ status: "doing", version: (await row(top)).version });
    await expect(applyChanges(db, pid, [{ op: "wp", title: "No note", status: "review" }], EDITOR)).rejects.toMatchObject({
      status: 400,
      failed: { index: 0, code: "REVIEW_NOTE_MISSING" },
    });
  });
});

describe("gate locks: cases beside the parameterised lock tests", () => {
  /** top > a, b; `lock` puts top behind an undecided gate. */
  async function tree() {
    const pid = await project({ owner: rita });
    const required = (await add(pid)).id;
    const top = (await add(pid)).id;
    const a = (await add(pid, { parent_id: top })).id;
    const b = (await add(pid, { parent_id: top })).id;
    const lock = () => upsertMilestone(db, pid, { title: "Gate", gate: true, requires: [required], unlocks: [top] }, SYS);
    return { pid, required, top, a, b, lock };
  }
  const late = (lock: () => Promise<unknown>) =>
    setAfterScheduleReadForTesting(async () => {
      setAfterScheduleReadForTesting(null);
      await lock();
    });

  it.each(STARTS)("restoring a started sub-work package below a lock is refused, also with a late lock (%s)", async (_s, start) => {
    const g = await tree();
    await set(g.pid, g.a, start);
    await deleteEntity(db, "workpackage", g.a, SYS);
    expect(await statuses(g.top)).toEqual(["todo"]);
    late(g.lock);
    await expect(restoreEntity(db, "workpackage", g.a, ADMIN)).rejects.toMatchObject(conflict("GATE_LOCKED"));
    await expect(restoreEntity(db, "workpackage", g.a, ADMIN)).rejects.toMatchObject(conflict("GATE_LOCKED"));
    expect((await row(g.a)).deleted_at).not.toBeNull();
  });

  it.each(STARTS)("moving a started one below a lock is refused, also with a late lock (%s)", async (_s, start) => {
    const g = await tree();
    const loose = (await add(g.pid, start)).id;
    const bot = await agent();
    late(g.lock);
    await expect(set(g.pid, loose, { parent_id: g.top }, bot)).rejects.toMatchObject(conflict("GATE_LOCKED"));
    await expect(set(g.pid, loose, { parent_id: g.top }, EDITOR)).rejects.toMatchObject(conflict("GATE_LOCKED"));
    await expect(applyChanges(db, g.pid, [{ op: "wp", id: loose, parent_id: g.top }], bot)).rejects.toMatchObject({ failed: { code: "GATE_LOCKED" } });
    expect((await row(loose)).parent_id).toBeNull();
  });

  it("a dropped or done one below a lock cannot come back as review at all", async () => {
    const g = await tree();
    await set(g.pid, g.a, drop);
    await g.lock();
    const bot = await agent();
    await expect(set(g.pid, g.a, review, bot)).rejects.toMatchObject(conflict("REVIEW_NEEDS_OPEN"));
    await expect(applyChanges(db, g.pid, [{ op: "wp", id: g.a, status: "todo" }, { op: "wp", title: "n", parent_id: g.top, ...review }], bot)).rejects.toMatchObject({
      failed: { index: 1, code: "GATE_LOCKED" },
    });
  });

  it("doing to review is a start for the guard as well: refused below a lock that still holds", async () => {
    const g = await tree();
    await g.lock();
    // Data from before the parent rule: a started sub-work package below a todo lock root.
    await db.prepare("UPDATE workpackage SET status = 'doing' WHERE id = ?").bind(g.a).run();
    await expect(set(g.pid, g.a, review, await agent())).rejects.toMatchObject(conflict("GATE_LOCKED"));
    await expect(applyChanges(db, g.pid, [{ op: "wp", id: g.a, ...review }], EDITOR)).rejects.toMatchObject({ failed: { code: "GATE_LOCKED" } });
  });

  it("a parent in review at 0 % counts as started, in SQL and on the apply_changes overlay", async () => {
    const g = await tree();
    await set(g.pid, g.a, drop);
    await set(g.pid, g.b, { status: "done" });
    // Only the parent's own status can count: the work below it has an override of its own.
    await db.prepare("UPDATE workpackage SET gate_override_at = '2026-01-01T00:00:00Z' WHERE id = ?").bind(g.b).run();
    await set(g.pid, g.top, review);
    expect((await row(g.top)).progress).toBe(0);
    await g.lock();
    let overlay = new Map<string, GateRef[]>();
    setAfterPlanForTesting((l) => (overlay = l));
    await applyChanges(db, g.pid, [{ op: "wp", id: g.required, description_md: "x" }], SYS);
    expect([(await gateLockedWpIds(db, g.pid)).size, overlay.size]).toEqual([0, 0]);
    // As doing it is started only through overridden work: locked again, on both.
    await set(g.pid, g.top, { status: "doing" });
    await applyChanges(db, g.pid, [{ op: "wp", id: g.required, description_md: "y" }], SYS);
    expect([[...(await gateLockedWpIds(db, g.pid)).keys()].includes(g.top), overlay.has(g.top)]).toEqual([true, true]);
  });

  it("an overridden one in review keeps the lock on its siblings", async () => {
    const g = await tree();
    await g.lock();
    await overrideGateLock(db, g.a, "customer demo", EDITOR);
    await set(g.pid, g.a, review, await agent());
    expect(await statuses(g.top, g.a)).toEqual(["doing", "review"]);
    await expect(set(g.pid, g.b, review, await agent())).rejects.toMatchObject(conflict("GATE_LOCKED"));
  });

  it("a required work package in review does not reach the gate", async () => {
    const g = await tree();
    await g.lock();
    await set(g.pid, g.required, review);
    expect((await listMilestones(db, g.pid))[0].reached_at).toBeNull();
    await set(g.pid, g.required, { status: "done" });
    expect((await listMilestones(db, g.pid))[0].reached_at).not.toBeNull();
  });
});

describe("send back", () => {
  const send = async (id: string, body: unknown, email = EDITOR_EMAIL) => {
    const res = await call(`/api/workpackages/${id}/send-back`, {
      method: "POST",
      jwt: await userJwt(email),
      envOverride,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };

  it("sets doing with one event that holds the comment and the person; note and command stay", async () => {
    const pid = await project({ owner: rita });
    const w = await add(pid, { ...review, review_command: "npm test", progress: 100 });
    const r = await send(w.id, { comment: "  The total is wrong.  ", expected_version: w.version });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: "doing", version: w.version + 1, progress: 100, review_check_md: NOTE, review_command: "npm test", reviewer: { person_id: rita } });
    const { results } = await db.prepare("SELECT action, summary, person_id, diff_json FROM event WHERE entity_id = ? ORDER BY id").bind(w.id).all<any>();
    expect(results.map((e) => e.action)).toEqual(["create", "send_back"]);
    expect(results[1]).toMatchObject({ summary: `${w.title}: sent back: The total is wrong.`, person_id: EDITOR.personId });
    expect(JSON.parse(results[1].diff_json)).toEqual({ status: ["review", "doing"] });
    // The next review needs a new note.
    await expect(set(pid, w.id, { status: "review" })).rejects.toMatchObject({ status: 400 });
  });

  it("the project detail carries the open comment until the next review or the end; MCP's detail does not", async () => {
    const pid = await project();
    const w = await add(pid, review);
    const quiet = await add(pid, review);
    const sentBack = async (email = EDITOR_EMAIL) => {
      const res = await call(`/api/projects/${pid}`, { jwt: await userJwt(email), envOverride });
      return ((await res.json()) as any).sent_back;
    };
    expect(await sentBack()).toEqual({});
    await send(w.id, { comment: "First line: no total.\nSecond line." });
    const by = (await db.prepare("SELECT name FROM person WHERE id = ?").bind(EDITOR.personId).first<{ name: string }>())!.name;
    const open = { [w.id]: { comment: "First line: no total.\nSecond line.", by, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) } };
    expect(await sentBack()).toEqual(open);
    expect(await sentBack(VIEWER_EMAIL)).toEqual(open);
    expect(await getProjectDetail(db, pid, EDITOR)).not.toHaveProperty("sent_back");
    // other changes keep it, also a new title and another open status
    await set(pid, w.id, { title: "Renamed", status: "blocked", blocked_by: "supplier" });
    expect(await sentBack()).toEqual(open);
    await set(pid, w.id, review);
    expect(await sentBack()).toEqual({});
    // a second round shows the new comment only
    await send(w.id, { comment: "Still open." });
    expect((await sentBack())[w.id].comment).toBe("Still open.");
    // done and reopened: the old comment does not come back
    await set(pid, w.id, { status: "done" });
    expect(await sentBack()).toEqual({});
    await set(pid, w.id, { status: "doing" });
    expect(await sentBack()).toEqual({});
    expect((await row(quiet.id)).status).toBe("review");
  });

  it("refuses a missing comment, another status, a stale version and a viewer", async () => {
    const pid = await project();
    const w = (await add(pid, review)).id;
    for (const comment of [undefined, "", "  ", 5, "x".repeat(2001)]) expect((await send(w, { comment })).status).toBe(400);
    expect((await send(w, { comment: "no", expected_version: 7 })).status).toBe(409);
    expect((await send(w, { comment: "no" }, VIEWER_EMAIL)).status).toBe(403);
    expect((await send("no-such-item", { comment: "no" })).status).toBe(404);
    expect(await row(w)).toMatchObject({ status: "review", version: 1 });
    for (const status of ["todo", "doing", "done"]) {
      const other = (await add(pid, { status })).id;
      expect(await send(other, { comment: "no" })).toMatchObject({ status: 409, json: { current: { code: "NOT_IN_REVIEW" } } });
      expect((await row(other)).status).toBe(status);
    }
  });

  it("a parent goes back too, and a review ended meanwhile is a version conflict", async () => {
    const pid = await project();
    const top = (await add(pid)).id;
    await add(pid, { parent_id: top, status: "done" });
    await set(pid, top, review);
    setAfterScheduleReadForTesting(async () => {
      setAfterScheduleReadForTesting(null);
      await db.prepare("UPDATE workpackage SET status = 'done', version = version + 1 WHERE id = ?").bind(top).run();
    });
    expect((await send(top, { comment: "no" })).status).toBe(409);
    expect(await statuses(top)).toEqual(["done"]);
    await db.prepare("UPDATE workpackage SET status = 'review' WHERE id = ?").bind(top).run();
    expect((await send(top, { comment: "no" })).json).toMatchObject({ status: "doing", warnings: [] });
  });
});

describe("log_progress on an item in review", () => {
  const log = (pid: string, id: string, input: Record<string, unknown>, by: Caller) => logProgress(db, { project_id: pid, workpackage_id: id, summary: "worked", ...input }, by);

  it("stores the value and keeps review, also at 100: no done, verifier or actual end", async () => {
    const pid = await project();
    const top = (await add(pid)).id;
    // sign_off: an editor could not complete it, so nothing may try to.
    const w = (await add(pid, { parent_id: top, verification: "sign_off", ...review })).id;
    for (const progress of [40, 100]) {
      const out = await log(pid, w, { progress }, EDITOR);
      expect(out.workpackage).toMatchObject({ status: "review", progress, verified_by: null, verified_at: null, actual_start: today(), actual_end: null });
      const ev = await db.prepare("SELECT diff_json FROM event WHERE id = ?").bind(out.event_id).first<{ diff_json: string }>();
      expect(Object.keys(JSON.parse(ev!.diff_json))).toEqual(["progress"]);
    }
    await log(pid, w, { effort_pd: 1 }, EDITOR);
    expect(await statuses(w, top)).toEqual(["review", "doing"]);
  });

  it("an actual start that is missing is set by the log; a status changed meanwhile is a conflict", async () => {
    const pid = await project();
    const w = (await add(pid, review)).id;
    await db.prepare("UPDATE workpackage SET actual_start = NULL WHERE id = ?").bind(w).run();
    await log(pid, w, {}, EDITOR);
    expect(await row(w)).toMatchObject({ status: "review", actual_start: today() });
    setBeforeProgressWriteForTesting(async () => {
      setBeforeProgressWriteForTesting(null);
      await set(pid, w, { status: "doing" });
    });
    await expect(log(pid, w, { progress: 100 }, EDITOR)).rejects.toMatchObject({ status: 409 });
    expect(await row(w)).toMatchObject({ status: "doing", progress: 0 });
  });

  it("status done ends the review by the usual rules, at any progress", async () => {
    const pid = await project();
    const w = (await add(pid, { verification: "review", ...review })).id;
    expect(await set(pid, w, { status: "done" }, EDITOR)).toMatchObject({ status: "done", progress: 100, verified_by: EDITOR.personId, actual_end: today() });
    const s = (await add(pid, { verification: "sign_off", ...review })).id;
    await expect(set(pid, s, { status: "done" }, EDITOR)).rejects.toMatchObject({ status: 403 });
  });
});

describe("review is open work", () => {
  it("keeps the project from closing, moves to a follow-up project and is counted", async () => {
    const pid = await project({ owner: rita });
    const w = (await add(pid, { title: "In review", ...review })).id;
    await expect(updateProject(db, pid, { status: "done", closure_note_md: "n", lessons_learned_md: "none" }, SYS)).rejects.toMatchObject(conflict("OPEN_WORKPACKAGES"));
    const detail = await getProjectDetail(db, pid);
    expect((shapeProjectDetail(detail, { view: "summary" }) as any).counts).toMatchObject({ review: 1, doing: 0 });
    expect(await getBriefing(db, pid, undefined, SYS)).toContain("WPs: 0 todo, 0 doing, 1 review, 0 blocked, 0 waiting, 0 done, 0 dropped");
    expect((await openWorkpackages(db, { project_id: pid })).map((x) => x.id)).toEqual([w]);
    const next = await project();
    await moveWorkpackages(db, pid, next, [w], EDITOR);
    expect(await row(w)).toMatchObject({ project_id: next, status: "review", review_check_md: NOTE, reviewer_person_id: rita });
  });

  it("stays in list_my_workpackages of its owner", async () => {
    const pid = await project({ owner: rita });
    const w = (await add(pid, review)).id;
    expect((await myOpenLeaves(db, rita, { project_id: pid })).map((x) => [x.id, x.status])).toEqual([[w, "review"]]);
  });
});
