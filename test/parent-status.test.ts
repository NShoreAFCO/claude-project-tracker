// A todo or doing parent follows its sub-work packages: doing while one of them is started, else todo.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { installTestKeys, testCaller } from "./helpers";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { upsertMilestone } from "../src/data/milestones";
import { applyChanges } from "../src/data/apply-changes";
import { logProgress } from "../src/data/logs";
import { deleteEntity, restoreEntity } from "../src/data/entities";
import { moveWorkpackages } from "../src/data/rules";
import { gateLockedWpIds, overrideGateLock } from "../src/data/gates";
import { setAfterScheduleReadForTesting } from "../src/data/schedule";
import { mcpCaller, userCaller } from "../src/auth/caller";
import { ensureUserPerson } from "../src/data/persons";
import type { Caller, WorkpackageRow } from "../src/types";

const db = env.DB;
const A = testCaller({ actor: "test" }); // system channel
let n = 0;
let EDITOR: Caller;

const project = async () => (await createProject(db, { title: `Parent status ${++n}`, owner: "Owner" }, A)).id;
const add = async (pid: string, input: Record<string, unknown> = {}, by: Caller = A) =>
  upsertWorkpackage(db, pid, { title: `Item ${++n}`, ...input }, by);
const set = (pid: string, id: string, input: Record<string, unknown>, by: Caller = A) => upsertWorkpackage(db, pid, { id, ...input }, by);
const row = async (id: string) => (await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>())!;
const statuses = async (...ids: string[]) => Promise.all(ids.map(async (id) => (await row(id)).status));
const agent = () => mcpCaller(db, { email: "user@example.com", clientName: "Claude" });
const gateLocked = { current: { code: "GATE_LOCKED" } };

/** top > sub > a, b (all todo). */
async function tree() {
  const pid = await project();
  const top = (await add(pid)).id;
  const sub = (await add(pid, { parent_id: top })).id;
  const a = (await add(pid, { parent_id: sub })).id;
  const b = (await add(pid, { parent_id: sub })).id;
  return { pid, top, sub, a, b };
}

beforeAll(async () => {
  await installTestKeys();
  const p = await ensureUserPerson(db, "parent-status-editor@example.com");
  await db.prepare("UPDATE person SET access_role = 'editor' WHERE id = ?").bind(p.id).run();
  EDITOR = await userCaller(db, "parent-status-editor@example.com");
});

describe("parent status over REST and MCP tools", () => {
  it("follows a sub-work package up the chain: doing, back to todo, progress", async () => {
    const t = await tree();
    await set(t.pid, t.a, { status: "doing" });
    expect(await statuses(t.top, t.sub)).toEqual(["doing", "doing"]);
    expect((await row(t.sub)).actual_start).not.toBeNull();
    await set(t.pid, t.a, { status: "todo" });
    expect(await statuses(t.top, t.sub)).toEqual(["todo", "todo"]);
    // a stored actual start stays (as a person setting todo by hand)
    expect((await row(t.sub)).actual_start).not.toBeNull();
    await logProgress(db, { project_id: t.pid, workpackage_id: t.b, summary: "work", progress: 20 }, A);
    expect(await statuses(t.top, t.sub, t.b)).toEqual(["doing", "doing", "doing"]);
    const events = await db
      .prepare("SELECT action, summary FROM event WHERE entity_id = ? ORDER BY id DESC LIMIT 1")
      .bind(t.sub)
      .first<{ action: string; summary: string }>();
    expect(events).toMatchObject({ action: "update", summary: expect.stringMatching(/doing \(follows its sub-work packages\)/) });
  });

  it("follows progress above 0 on a blocked sub-work package", async () => {
    const t = await tree();
    await set(t.pid, t.a, { status: "blocked" });
    expect(await statuses(t.sub)).toEqual(["todo"]);
    await set(t.pid, t.a, { progress: 10 });
    expect(await statuses(t.top, t.sub, t.a)).toEqual(["doing", "doing", "blocked"]);
  });

  it("follows delete and restore of the only started sub-work package", async () => {
    const t = await tree();
    await set(t.pid, t.a, { status: "doing" });
    await deleteEntity(db, "workpackage", t.a, A);
    expect(await statuses(t.top, t.sub)).toEqual(["todo", "todo"]);
    await restoreEntity(db, "workpackage", t.a, A);
    expect(await statuses(t.top, t.sub)).toEqual(["doing", "doing"]);
  });

  it("follows a move: the old parent goes todo, the new one doing", async () => {
    const t = await tree();
    const other = (await add(t.pid)).id;
    await add(t.pid, { parent_id: other });
    await set(t.pid, t.a, { status: "doing" });
    const out = await set(t.pid, t.a, { parent_id: other });
    expect(out.warnings.filter((w) => w.code.startsWith("PARENT_"))).toEqual([]);
    expect(await statuses(t.top, t.sub, other)).toEqual(["todo", "todo", "doing"]);
  });

  it("a parent changed meanwhile aborts the write with that parent as current, over REST and in apply_changes", async () => {
    const t = await tree();
    const bump = () =>
      setAfterScheduleReadForTesting(async () => {
        setAfterScheduleReadForTesting(null);
        await db.prepare("UPDATE workpackage SET version = version + 1 WHERE id = ?").bind(t.sub).run();
      });
    bump();
    await expect(set(t.pid, t.a, { status: "doing" })).rejects.toMatchObject({ status: 409, current: { id: t.sub } });
    bump();
    await expect(applyChanges(db, t.pid, [{ op: "wp", id: t.b, status: "doing" }], A)).rejects.toMatchObject({
      failed: { index: 0 },
      current: { id: t.sub },
    });
    expect(await statuses(t.top, t.sub, t.a, t.b)).toEqual(["todo", "todo", "todo", "todo"]);
  });

  it("follows a started sub-work package created below it", async () => {
    const t = await tree();
    await add(t.pid, { parent_id: t.sub, status: "doing" });
    expect(await statuses(t.top, t.sub)).toEqual(["doing", "doing"]);
  });

  it("follows a move to a follow-up project", async () => {
    const t = await tree();
    await set(t.pid, t.a, { status: "doing" });
    const next = await project();
    await moveWorkpackages(db, t.pid, next, [t.a], A);
    expect(await statuses(t.top, t.sub)).toEqual(["todo", "todo"]);
  });

  it("leaves blocked, waiting, done and dropped parents as they are", async () => {
    const t = await tree();
    await set(t.pid, t.sub, { status: "blocked" });
    await set(t.pid, t.a, { status: "doing" });
    expect(await statuses(t.sub, t.top)).toEqual(["blocked", "todo"]);
    await set(t.pid, t.sub, { status: "waiting" });
    await set(t.pid, t.a, { status: "todo" });
    expect(await statuses(t.sub)).toEqual(["waiting"]);
    const pid = await project();
    const done = (await add(pid)).id;
    const d1 = (await add(pid, { parent_id: done, status: "done" })).id;
    const d2 = (await add(pid, { parent_id: done, status: "done" })).id;
    await set(pid, done, { status: "done" });
    await deleteEntity(db, "workpackage", d1, A);
    const dropped = (await add(pid)).id;
    const x = (await add(pid, { parent_id: dropped })).id;
    await set(pid, dropped, { status: "dropped", drop_reason: "no" });
    await deleteEntity(db, "workpackage", x, A);
    expect(await statuses(done, d2, dropped)).toEqual(["done", "done", "dropped"]);
  });

  it("reopens a done or dropped parent to the status the rule gives it", async () => {
    const pid = await project();
    const p = (await add(pid)).id;
    await add(pid, { parent_id: p, status: "done" });
    await set(pid, p, { status: "done" });
    const out = await add(pid, { parent_id: p });
    expect(out.warnings.map((w) => w.code)).toEqual(["PARENT_REOPENED"]);
    expect(await statuses(p)).toEqual(["doing"]);
    const q = (await add(pid)).id;
    const c = (await add(pid, { parent_id: q })).id;
    await set(pid, q, { status: "dropped", drop_reason: "no" });
    await set(pid, c, { status: "todo" });
    expect(await statuses(q)).toEqual(["todo"]);
  });

  it("stores the rule's status when a parent is set to doing or todo, with a warning", async () => {
    const t = await tree();
    const out = await set(t.pid, t.sub, { status: "doing" }, await agent());
    expect(out.status).toBe("todo");
    expect(out.warnings).toEqual([
      expect.objectContaining({ code: "PARENT_STATUS", entity_id: t.sub, message: "status of a parent follows its sub-WPs: todo" }),
    ]);
    await set(t.pid, t.a, { status: "doing" });
    const back = await set(t.pid, t.sub, { status: "todo" });
    expect([back.status, back.warnings.map((w) => w.code)]).toEqual(["doing", ["PARENT_STATUS"]]);
    // blocked on a parent stays possible, and its own parent follows
    await set(t.pid, t.sub, { status: "blocked" });
    expect(await statuses(t.top, t.sub)).toEqual(["todo", "blocked"]);
  });
});

describe("parent status in apply_changes", () => {
  it("follows the ops in order on the batch's state", async () => {
    const pid = await project();
    const out = await applyChanges(
      db,
      pid,
      [
        { op: "wp", ref: "p", title: "Parent", description_md: "d" },
        { op: "wp", ref: "c", title: "Child", parent_id: "@p", description_md: "d" },
        { op: "wp", ref: "d", title: "Started", parent_id: "@p", status: "doing", description_md: "d" },
      ],
      A,
    );
    expect(out.ops[0]).toMatchObject({ status: "doing" });
    const [p, c, d] = out.ops.map((o) => String(o.id));
    expect(await statuses(p)).toEqual(["doing"]);
    const back = await applyChanges(db, pid, [{ op: "wp", id: d, status: "todo" }], A);
    expect(back.warnings ?? []).toEqual([]);
    expect(await statuses(p)).toEqual(["todo"]);
    await applyChanges(db, pid, [{ op: "wp", id: c, progress: 5 }], A);
    expect(await statuses(p, c)).toEqual(["doing", "doing"]);
  });

  it("follows a move, and stores the rule's status for a parent with a warning", async () => {
    const t = await tree();
    const other = (await add(t.pid)).id;
    await add(t.pid, { parent_id: other });
    await applyChanges(db, t.pid, [{ op: "wp", id: t.a, status: "doing" }], A);
    expect(await statuses(t.top, t.sub)).toEqual(["doing", "doing"]);
    const moved = await applyChanges(db, t.pid, [{ op: "wp", id: t.a, parent_id: other }, { op: "wp", id: t.sub, status: "doing" }], A);
    expect(await statuses(t.top, t.sub, other)).toEqual(["todo", "todo", "doing"]);
    expect(moved.warnings).toEqual([expect.objectContaining({ code: "PARENT_STATUS", entity_id: t.sub, op: 1 })]);
  });

  it("deletes nothing and reopens a dropped chain to todo in one call", async () => {
    const t = await tree();
    await applyChanges(db, t.pid, [{ op: "wp", id: t.top, status: "dropped", drop_reason: "no" }, { op: "wp", id: t.b, status: "todo" }], A);
    expect(await statuses(t.top, t.sub, t.a, t.b)).toEqual(["todo", "todo", "dropped", "todo"]);
  });
});

/** An undecided gate locks the unstarted top work package with two todo sub-work packages. */
async function lockedRoot() {
  const pid = await project();
  const required = (await add(pid)).id;
  const top = (await add(pid)).id;
  const a = (await add(pid, { parent_id: top })).id;
  const b = (await add(pid, { parent_id: top })).id;
  const gate = (await upsertMilestone(db, pid, { title: "Gate", gate: true, requires: [required], unlocks: [top] }, A)).id;
  return { pid, top, a, b, gate };
}

describe("the gate lock does not depend on the parent's status", () => {
  it("an override below a lock root turns it doing, and the root stays locked", async () => {
    const g = await lockedRoot();
    await overrideGateLock(db, g.a, "customer demo", EDITOR);
    await set(g.pid, g.a, { status: "doing" }, EDITOR);
    expect(await statuses(g.top)).toEqual(["doing"]);
    const locks = await gateLockedWpIds(db, g.pid);
    expect([locks.has(g.top), locks.has(g.a), locks.has(g.b)]).toEqual([true, false, true]);
    const bot = await agent();
    await expect(set(g.pid, g.b, { status: "doing" }, bot)).rejects.toMatchObject(gateLocked);
    await expect(logProgress(db, { project_id: g.pid, workpackage_id: g.b, summary: "w", progress: 10 }, bot)).rejects.toMatchObject(gateLocked);
    await expect(add(g.pid, { parent_id: g.top, status: "doing" }, bot)).rejects.toMatchObject(gateLocked);
    await expect(set(g.pid, g.b, { parent_id: null }, bot)).rejects.toMatchObject(gateLocked);
    await expect(applyChanges(db, g.pid, [{ op: "wp", id: g.b, status: "doing" }], bot)).rejects.toMatchObject({ failed: { code: "GATE_LOCKED" } });
    // writing the root's own todo stores doing (no start: it was doing) and keeps the lock
    const own = await set(g.pid, g.top, { status: "todo" }, bot);
    expect([own.status, own.warnings.map((w) => w.code)]).toEqual(["doing", ["PARENT_STATUS"]]);
    expect((await gateLockedWpIds(db, g.pid)).has(g.b)).toBe(true);
  });

  it("does the same for a progress log on the overridden sub-work package and in apply_changes", async () => {
    const g = await lockedRoot();
    await overrideGateLock(db, g.a, "customer demo", EDITOR);
    const bot = await agent();
    await logProgress(db, { project_id: g.pid, workpackage_id: g.a, summary: "w", progress: 30 }, bot);
    expect(await statuses(g.top, g.a)).toEqual(["doing", "doing"]);
    expect((await gateLockedWpIds(db, g.pid)).has(g.b)).toBe(true);
    const h = await lockedRoot();
    await overrideGateLock(db, h.a, "customer demo", EDITOR);
    await expect(
      applyChanges(db, h.pid, [{ op: "wp", id: h.a, status: "doing" }, { op: "wp", id: h.b, status: "doing" }], bot),
    ).rejects.toMatchObject({ failed: { index: 1, code: "GATE_LOCKED" } });
    await applyChanges(db, h.pid, [{ op: "wp", id: h.a, status: "doing" }], bot);
    expect(await statuses(h.top)).toEqual(["doing"]);
    expect((await gateLockedWpIds(db, h.pid)).has(h.b)).toBe(true);
  });

  it("a parent doing because a sub-work package really started is started, as before", async () => {
    const pid = await project();
    const required = (await add(pid)).id;
    const top = (await add(pid)).id;
    const a = (await add(pid, { parent_id: top })).id;
    const b = (await add(pid, { parent_id: top })).id;
    await set(pid, a, { status: "doing" });
    await upsertMilestone(db, pid, { title: "Late gate", gate: true, requires: [required], unlocks: [top] }, A);
    expect(await statuses(top)).toEqual(["doing"]);
    expect((await gateLockedWpIds(db, pid)).size).toBe(0);
    await set(pid, b, { status: "doing" }, await agent());
    expect(await statuses(b)).toEqual(["doing"]);
  });

  it("a legacy todo root with a started sub-work package stays locked until a write below it", async () => {
    const g = await lockedRoot();
    await db.prepare("UPDATE workpackage SET status = 'doing' WHERE id = ?").bind(g.a).run();
    expect((await gateLockedWpIds(db, g.pid)).has(g.b)).toBe(true);
    await set(g.pid, g.b, { title: "Renamed" });
    expect((await gateLockedWpIds(db, g.pid)).has(g.b)).toBe(true);
    await set(g.pid, g.b, { status: "waiting" });
    expect(await statuses(g.top)).toEqual(["doing"]);
    expect((await gateLockedWpIds(db, g.pid)).size).toBe(0);
  });
});
