// A todo or doing parent follows its sub-work packages: doing while one of them is started, else todo.
import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { installTestKeys, testCaller } from "./helpers";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { upsertMilestone } from "../src/data/milestones";
import { applyChanges, setAfterPlanForTesting } from "../src/data/apply-changes";
import { logProgress, setBeforeProgressWriteForTesting } from "../src/data/logs";
import { deleteEntity, restoreEntity } from "../src/data/entities";
import { moveWorkpackages } from "../src/data/rules";
import { gateLockedWpIds, overrideGateLock, type GateRef } from "../src/data/gates";
import { setAfterScheduleReadForTesting } from "../src/data/schedule";
import { mcpCaller, userCaller } from "../src/auth/caller";
import { ensureUserPerson } from "../src/data/persons";
import type { Caller, WorkpackageRow } from "../src/types";

const db = env.DB;
const A = testCaller({ actor: "test" }); // system channel
let n = 0;
let EDITOR: Caller;
let ADMIN: Caller;
const ADMIN_EMAIL = "parent-status-admin@example.com";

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
  const admin = await ensureUserPerson(db, ADMIN_EMAIL);
  await db.prepare("UPDATE person SET access_role = 'admin' WHERE id = ?").bind(admin.id).run();
  ADMIN = await userCaller(db, ADMIN_EMAIL);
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

/** top > x (progress 30), y (todo); x then dropped or trashed (`how`), and a gate locks top unless `gate` is false. */
async function startedAway(how: "drop" | "trash", gate = true) {
  const pid = await project();
  const required = (await add(pid)).id;
  const top = (await add(pid)).id;
  const x = (await add(pid, { parent_id: top })).id;
  const y = (await add(pid, { parent_id: top })).id;
  await logProgress(db, { project_id: pid, workpackage_id: x, summary: "w", progress: 30 }, A);
  if (how === "drop") await set(pid, x, { status: "dropped", drop_reason: "later" });
  else await deleteEntity(db, "workpackage", x, A);
  const addGate = () => upsertMilestone(db, pid, { title: "Gate", gate: true, requires: [required], unlocks: [top] }, A);
  if (gate) await addGate();
  return { pid, top, x, y, addGate };
}

describe("started work coming back below a gate lock", () => {
  afterEach(() => setAfterScheduleReadForTesting(null));

  it("un-dropping a started sub-work package is refused over REST, MCP and apply_changes; an unstarted one passes", async () => {
    const g = await startedAway("drop");
    expect(await statuses(g.top)).toEqual(["todo"]);
    expect((await gateLockedWpIds(db, g.pid)).has(g.y)).toBe(true);
    const bot = await agent();
    await expect(set(g.pid, g.x, { status: "todo" }, bot)).rejects.toMatchObject(gateLocked);
    await expect(set(g.pid, g.x, { status: "waiting", waiting_reason: "later" }, EDITOR)).rejects.toMatchObject(gateLocked);
    await expect(applyChanges(db, g.pid, [{ op: "wp", id: g.x, status: "todo" }], bot)).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect(await statuses(g.top, g.x)).toEqual(["todo", "dropped"]);
    await set(g.pid, g.y, { status: "dropped", drop_reason: "later" });
    await set(g.pid, g.y, { status: "todo" }, bot);
    expect(await statuses(g.top, g.y)).toEqual(["todo", "todo"]);
    const locks = await gateLockedWpIds(db, g.pid);
    expect([locks.has(g.top), locks.has(g.y)]).toEqual([true, true]);
  });

  it("lets a sub-work package with its own override come back, and the lock above it stays", async () => {
    const g = await startedAway("drop");
    await overrideGateLock(db, g.x, "customer demo", EDITOR);
    await applyChanges(db, g.pid, [{ op: "wp", id: g.x, status: "todo" }], await agent());
    expect(await statuses(g.top, g.x)).toEqual(["doing", "todo"]);
    const locks = await gateLockedWpIds(db, g.pid);
    expect([locks.has(g.top), locks.has(g.x), locks.has(g.y)]).toEqual([true, false, true]);
  });

  it("refuses an un-drop when the lock is recorded between read and write, over REST and in apply_changes", async () => {
    const bot = await agent();
    const g = await startedAway("drop", false);
    setAfterScheduleReadForTesting(async () => {
      setAfterScheduleReadForTesting(null);
      await g.addGate();
    });
    await expect(set(g.pid, g.x, { status: "todo" }, bot)).rejects.toMatchObject(gateLocked);
    expect(await statuses(g.top, g.x)).toEqual(["todo", "dropped"]);
    const h = await startedAway("drop", false);
    setAfterScheduleReadForTesting(async () => {
      setAfterScheduleReadForTesting(null);
      await h.addGate();
    });
    await expect(applyChanges(db, h.pid, [{ op: "wp", id: h.x, status: "todo" }], bot)).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect(await statuses(h.top, h.x)).toEqual(["todo", "dropped"]);
  });

  it("refuses restoring a started sub-work package for a person, also with the lock recorded between read and write", async () => {
    const g = await startedAway("trash");
    expect(await statuses(g.top)).toEqual(["todo"]);
    await expect(restoreEntity(db, "workpackage", g.x, ADMIN)).rejects.toMatchObject(gateLocked);
    expect((await row(g.x)).deleted_at).not.toBeNull();
    const h = await startedAway("trash", false);
    setAfterScheduleReadForTesting(async () => {
      setAfterScheduleReadForTesting(null);
      await h.addGate();
    });
    await expect(restoreEntity(db, "workpackage", h.x, ADMIN)).rejects.toMatchObject(gateLocked);
    expect([(await row(h.x)).deleted_at !== null, ...(await statuses(h.top))]).toEqual([true, "todo"]);
    // without a lock (and for the system channel) the restore passes and the parent follows
    const k = await startedAway("trash", false);
    await restoreEntity(db, "workpackage", k.x, ADMIN);
    expect(await statuses(k.top)).toEqual(["doing"]);
    await restoreEntity(db, "workpackage", g.x, A);
    expect(await statuses(g.top)).toEqual(["doing"]);
  });
});

describe("a parent that loses its last live sub-work package", () => {
  /** lockedRoot with a overridden and started (top doing through it) and b dropped. */
  async function overriddenOnly() {
    const g = await lockedRoot();
    await overrideGateLock(db, g.a, "customer demo", EDITOR);
    await set(g.pid, g.a, { status: "doing" }, EDITOR);
    await set(g.pid, g.b, { status: "dropped", drop_reason: "no" }, await agent());
    expect(await statuses(g.top)).toEqual(["doing"]);
    return g;
  }
  const stillLocked = async (g: { pid: string; top: string }) => {
    expect(await statuses(g.top)).toEqual(["todo"]);
    expect((await gateLockedWpIds(db, g.pid)).has(g.top)).toBe(true);
    const bot = await agent();
    await expect(set(g.pid, g.top, { status: "done" }, bot)).rejects.toMatchObject(gateLocked);
    await expect(add(g.pid, { parent_id: g.top, status: "doing" }, bot)).rejects.toMatchObject(gateLocked);
  };

  it("goes todo and stays locked when the overridden one is moved out, dropped, deleted or moved away", async () => {
    const bot = await agent();
    const moved = await overriddenOnly();
    await set(moved.pid, moved.a, { parent_id: null }, bot);
    await stillLocked(moved);
    const dropped = await overriddenOnly();
    await set(dropped.pid, dropped.a, { status: "dropped", drop_reason: "no" }, bot);
    await stillLocked(dropped);
    const deleted = await overriddenOnly();
    await deleteEntity(db, "workpackage", deleted.a, bot);
    await stillLocked(deleted);
    const away = await overriddenOnly();
    await moveWorkpackages(db, away.pid, await project(), [away.a], bot);
    await stillLocked(away);
  });

  it("does the same in one apply_changes call: the start after it is refused", async () => {
    const g = await lockedRoot();
    await overrideGateLock(db, g.a, "customer demo", EDITOR);
    await set(g.pid, g.a, { status: "doing" }, EDITOR);
    const bot = await agent();
    await expect(
      applyChanges(
        db,
        g.pid,
        [
          { op: "wp", id: g.b, status: "dropped", drop_reason: "no" },
          { op: "wp", id: g.a, parent_id: null },
          { op: "wp", id: g.top, status: "done" },
        ],
        bot,
      ),
    ).rejects.toMatchObject({ failed: { index: 2, code: "GATE_LOCKED" } });
    await applyChanges(db, g.pid, [{ op: "wp", id: g.b, status: "dropped", drop_reason: "no" }, { op: "wp", id: g.a, parent_id: null }], bot);
    await stillLocked(g);
  });

  it("keeps doing when it has progress of its own, and a todo one stays todo", async () => {
    const pid = await project();
    const p = (await add(pid)).id;
    const c = (await add(pid, { parent_id: p, status: "doing" })).id;
    await db.prepare("UPDATE workpackage SET progress = 10 WHERE id = ?").bind(p).run();
    await set(pid, c, { status: "dropped", drop_reason: "no" });
    expect(await statuses(p)).toEqual(["doing"]);
    const q = (await add(pid)).id;
    const d = (await add(pid, { parent_id: q })).id;
    await deleteEntity(db, "workpackage", d, A);
    expect(await statuses(q)).toEqual(["todo"]);
  });
});

describe("log_progress on a parent", () => {
  afterEach(() => setBeforeProgressWriteForTesting(null));

  it("a log without progress starts nothing on a parent; on a leaf it still does", async () => {
    const t = await tree();
    await logProgress(db, { project_id: t.pid, workpackage_id: t.sub, summary: "planning notes" }, A);
    expect(await statuses(t.top, t.sub, t.a, t.b)).toEqual(["todo", "todo", "todo", "todo"]);
    expect((await row(t.sub)).actual_start).toBeNull();
    await logProgress(db, { project_id: t.pid, workpackage_id: t.a, summary: "work" }, A);
    expect(await statuses(t.top, t.sub, t.a)).toEqual(["doing", "doing", "doing"]);
  });

  it("is version-guarded on the logged work package even when no parent changes", async () => {
    const t = await tree();
    await set(t.pid, t.a, { status: "doing" });
    setBeforeProgressWriteForTesting(async () => {
      setBeforeProgressWriteForTesting(null);
      await db.prepare("UPDATE workpackage SET version = version + 1 WHERE id = ?").bind(t.a).run();
    });
    await expect(logProgress(db, { project_id: t.pid, workpackage_id: t.a, summary: "w", progress: 40 }, A)).rejects.toMatchObject({
      status: 409,
      current: { id: t.a },
    });
    expect((await row(t.a)).progress).toBe(0);
  });
});

describe("unblocking a gate-locked parent", () => {
  it("passes when its doing comes only from overridden work, and the lock stays (REST and apply_changes)", async () => {
    const g = await lockedRoot();
    await overrideGateLock(db, g.a, "customer demo", EDITOR);
    await set(g.pid, g.a, { status: "doing" }, EDITOR);
    const bot = await agent();
    await set(g.pid, g.top, { status: "blocked", blocked_by: "ext:supplier" }, bot);
    const out = await set(g.pid, g.top, { status: "todo" }, bot);
    expect([out.status, out.warnings.map((w) => w.code)]).toEqual(["doing", ["PARENT_STATUS"]]);
    expect((await gateLockedWpIds(db, g.pid)).has(g.b)).toBe(true);
    await set(g.pid, g.top, { status: "waiting", waiting_reason: "later" }, bot);
    await applyChanges(db, g.pid, [{ op: "wp", id: g.top, status: "doing" }], bot);
    expect(await statuses(g.top)).toEqual(["doing"]);
    const locks = await gateLockedWpIds(db, g.pid);
    expect([locks.has(g.top), locks.has(g.b)]).toEqual([true, true]);
  });

  it("is refused when started work below it counts, as that would lift the lock", async () => {
    const pid = await project();
    const required = (await add(pid)).id;
    const top = (await add(pid)).id;
    const a = (await add(pid, { parent_id: top })).id;
    await add(pid, { parent_id: top });
    await set(pid, a, { status: "doing" });
    await set(pid, top, { status: "blocked", blocked_by: "ext:supplier" });
    await upsertMilestone(db, pid, { title: "Gate", gate: true, requires: [required], unlocks: [top] }, A);
    expect((await gateLockedWpIds(db, pid)).has(top)).toBe(true);
    const bot = await agent();
    await expect(set(pid, top, { status: "todo" }, bot)).rejects.toMatchObject(gateLocked);
    await expect(applyChanges(db, pid, [{ op: "wp", id: top, status: "doing" }], bot)).rejects.toMatchObject({
      failed: { code: "GATE_LOCKED" },
    });
    expect(await statuses(top)).toEqual(["blocked"]);
  });
});

describe("lock shapes: the SQL lock and the apply_changes overlay agree", () => {
  /** The overlay's locks of a harmless apply_changes call, compared with gateLockedWpIds. */
  async function parity(pid: string, touch: string): Promise<Map<string, GateRef>> {
    let overlay = new Map<string, GateRef[]>();
    setAfterPlanForTesting((l) => (overlay = l));
    try {
      await applyChanges(db, pid, [{ op: "wp", id: touch, description_md: `parity ${++n}` }], A);
    } finally {
      setAfterPlanForTesting(null);
    }
    const sql = await gateLockedWpIds(db, pid);
    expect([...overlay.keys()].sort()).toEqual([...sql.keys()].sort());
    return sql;
  }

  it("an override deeper down keeps the root and the middle work package locked", async () => {
    const pid = await project();
    const required = (await add(pid)).id;
    const r = (await add(pid)).id;
    const m = (await add(pid, { parent_id: r })).id;
    const c = (await add(pid, { parent_id: m })).id;
    const d = (await add(pid, { parent_id: m })).id;
    const b = (await add(pid, { parent_id: r })).id;
    await upsertMilestone(db, pid, { title: "Gate", gate: true, requires: [required], unlocks: [r] }, A);
    await overrideGateLock(db, c, "customer demo", EDITOR);
    await set(pid, c, { status: "doing" }, EDITOR);
    expect(await statuses(r, m)).toEqual(["doing", "doing"]);
    const locks = await parity(pid, required);
    expect([r, m, c, d, b].map((id) => locks.has(id))).toEqual([true, true, false, true, true]);
    const bot = await agent();
    await expect(set(pid, d, { status: "doing" }, bot)).rejects.toMatchObject(gateLocked);
    await expect(applyChanges(db, pid, [{ op: "wp", id: b, status: "doing" }], bot)).rejects.toMatchObject({ failed: { code: "GATE_LOCKED" } });
  });

  it("an overridden middle work package with a started sub-work package keeps the root locked", async () => {
    const pid = await project();
    const required = (await add(pid)).id;
    const r = (await add(pid)).id;
    const m = (await add(pid, { parent_id: r })).id;
    const gc = (await add(pid, { parent_id: m })).id;
    const b = (await add(pid, { parent_id: r })).id;
    await upsertMilestone(db, pid, { title: "Gate", gate: true, requires: [required], unlocks: [r] }, A);
    await overrideGateLock(db, m, "customer demo", EDITOR);
    const bot = await agent();
    await set(pid, gc, { status: "doing" }, bot);
    expect(await statuses(r, m, gc)).toEqual(["doing", "doing", "doing"]);
    const locks = await parity(pid, required);
    expect([r, m, gc, b].map((id) => locks.has(id))).toEqual([true, false, false, true]);
    await expect(applyChanges(db, pid, [{ op: "wp", id: b, status: "doing" }], bot)).rejects.toMatchObject({ failed: { code: "GATE_LOCKED" } });
    await expect(set(pid, b, { status: "doing" }, bot)).rejects.toMatchObject(gateLocked);
  });

  it("agree on a dropped lock root with a done sub-work package and on a dropped middle one", async () => {
    const r = await droppedRoot();
    expect([...(await parity(r.pid, r.d)).keys()].sort()).toEqual([r.top, r.d, r.x].sort());
    const m = await droppedMiddle();
    expect([...(await parity(m.pid, m.b)).keys()].sort()).toEqual([m.top, m.mid, m.d, m.x, m.b].sort());
  });

  it("agree on dropped, trashed and moved-out started work", async () => {
    const dropped = await startedAway("drop");
    expect((await parity(dropped.pid, dropped.y)).has(dropped.top)).toBe(true);
    const trashed = await startedAway("trash");
    expect((await parity(trashed.pid, trashed.y)).has(trashed.top)).toBe(true);
    const g = await lockedRoot();
    await overrideGateLock(db, g.a, "customer demo", EDITOR);
    await set(g.pid, g.a, { status: "doing" }, EDITOR);
    await set(g.pid, g.b, { status: "dropped", drop_reason: "no" });
    await set(g.pid, g.a, { parent_id: null });
    expect((await parity(g.pid, g.a)).has(g.top)).toBe(true);
  });
});

/** A gate on `top`, recorded by the system (`addGate`). */
const gateOn = (pid: string, required: string, top: string) => () =>
  upsertMilestone(db, pid, { title: "Gate", gate: true, requires: [required], unlocks: [top] }, A);

/**
 * top > d (done), x. Dropping top takes x along, d stays done. Then a gate locks top (dropped, no progress: an
 * unstarted lock root), unless `gate` is false.
 */
async function droppedRoot(gate = true) {
  const pid = await project();
  const required = (await add(pid)).id;
  const top = (await add(pid)).id;
  const d = (await add(pid, { parent_id: top })).id;
  const x = (await add(pid, { parent_id: top })).id;
  await set(pid, d, { status: "done" });
  await set(pid, top, { status: "dropped", drop_reason: "later" });
  expect(await statuses(top, d, x)).toEqual(["dropped", "done", "dropped"]);
  const addGate = gateOn(pid, required, top);
  if (gate) {
    await addGate();
    expect((await gateLockedWpIds(db, pid)).has(x)).toBe(true);
  }
  return { pid, top, d, x, addGate };
}

/** top > mid > d (done), x; top > b. Dropping mid takes x along (top: todo). Then a gate locks top, unless `gate` is false. */
async function droppedMiddle(gate = true) {
  const pid = await project();
  const required = (await add(pid)).id;
  const top = (await add(pid)).id;
  const mid = (await add(pid, { parent_id: top })).id;
  const d = (await add(pid, { parent_id: mid })).id;
  const x = (await add(pid, { parent_id: mid })).id;
  const b = (await add(pid, { parent_id: top })).id;
  await set(pid, d, { status: "done" });
  await set(pid, mid, { status: "dropped", drop_reason: "later" });
  expect(await statuses(top, mid, d, x, b)).toEqual(["todo", "dropped", "done", "dropped", "todo"]);
  const addGate = gateOn(pid, required, top);
  if (gate) {
    await addGate();
    expect((await gateLockedWpIds(db, pid)).has(mid)).toBe(true);
  }
  return { pid, top, mid, d, x, b, addGate };
}

/** The lock holds: top and the given work packages are locked, and starting `start` is refused for an agent. */
async function stillLockedAt(pid: string, ids: string[], start: string) {
  const locks = await gateLockedWpIds(db, pid);
  expect(ids.map((id) => locks.has(id))).toEqual(ids.map(() => true));
  await expect(set(pid, start, { status: "doing" }, await agent())).rejects.toMatchObject(gateLocked);
}

describe("a reopened ancestor that would count as started below a gate lock", () => {
  afterEach(() => setAfterScheduleReadForTesting(null));

  it("un-dropping an unstarted sub-work package below a dropped lock root with done work is refused (REST, MCP, a person)", async () => {
    const g = await droppedRoot();
    await expect(set(g.pid, g.x, { status: "todo" }, await agent())).rejects.toMatchObject({
      current: { code: "GATE_LOCKED", gates: [expect.objectContaining({ title: "Gate" })] },
    });
    await expect(set(g.pid, g.x, { status: "todo" }, EDITOR)).rejects.toMatchObject({
      current: { code: "GATE_LOCKED", override_endpoint: `POST /api/workpackages/${g.top}/gate-override` },
    });
    expect(await statuses(g.top, g.x)).toEqual(["dropped", "dropped"]);
    await stillLockedAt(g.pid, [g.top, g.d, g.x], g.x);
  });

  it("is refused in apply_changes and writes nothing", async () => {
    const g = await droppedRoot();
    const before = await Promise.all([g.top, g.x].map(async (id) => (await row(id)).version));
    await expect(applyChanges(db, g.pid, [{ op: "wp", id: g.x, status: "todo" }], await agent())).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect(await Promise.all([g.top, g.x].map(async (id) => (await row(id)).version))).toEqual(before);
    await stillLockedAt(g.pid, [g.top, g.x], g.x);
  });

  it("is refused through a dropped middle work package below a todo lock root (REST and apply_changes)", async () => {
    const g = await droppedMiddle();
    const bot = await agent();
    await expect(set(g.pid, g.x, { status: "todo" }, bot)).rejects.toMatchObject({
      current: { code: "GATE_LOCKED", gates: [expect.objectContaining({ title: "Gate" })] },
    });
    await expect(applyChanges(db, g.pid, [{ op: "wp", id: g.x, status: "todo" }], bot)).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect(await statuses(g.top, g.mid, g.x)).toEqual(["todo", "dropped", "dropped"]);
    await stillLockedAt(g.pid, [g.top, g.mid, g.b], g.b);
  });

  it("refuses it when the lock is recorded between read and write: root and middle, REST and apply_changes", async () => {
    const bot = await agent();
    const late = (addGate: () => Promise<unknown>) =>
      setAfterScheduleReadForTesting(async () => {
        setAfterScheduleReadForTesting(null);
        await addGate();
      });
    const r = await droppedRoot(false);
    late(r.addGate);
    await expect(set(r.pid, r.x, { status: "todo" }, bot)).rejects.toMatchObject(gateLocked);
    expect(await statuses(r.top, r.x)).toEqual(["dropped", "dropped"]);
    await stillLockedAt(r.pid, [r.top, r.x], r.x);
    const ra = await droppedRoot(false);
    late(ra.addGate);
    await expect(applyChanges(db, ra.pid, [{ op: "wp", id: ra.x, status: "todo" }], bot)).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect(await statuses(ra.top, ra.x)).toEqual(["dropped", "dropped"]);
    const m = await droppedMiddle(false);
    late(m.addGate);
    await expect(set(m.pid, m.x, { status: "todo" }, bot)).rejects.toMatchObject(gateLocked);
    expect(await statuses(m.top, m.mid, m.x)).toEqual(["todo", "dropped", "dropped"]);
    await stillLockedAt(m.pid, [m.top, m.mid, m.b], m.b);
    const ma = await droppedMiddle(false);
    late(ma.addGate);
    await expect(applyChanges(db, ma.pid, [{ op: "wp", id: ma.x, status: "todo" }], bot)).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect(await statuses(ma.top, ma.mid, ma.x)).toEqual(["todo", "dropped", "dropped"]);
  });

  it("passes without a lock, for the system, and with an override on the reopened ancestor", async () => {
    const free = await droppedRoot(false);
    await set(free.pid, free.x, { status: "todo" }, await agent());
    expect(await statuses(free.top, free.x)).toEqual(["doing", "todo"]);
    const sys = await droppedMiddle();
    await set(sys.pid, sys.x, { status: "todo" }, A);
    expect(await statuses(sys.top, sys.mid)).toEqual(["doing", "doing"]);
    const g = await droppedRoot();
    await overrideGateLock(db, g.top, "customer demo", EDITOR);
    await applyChanges(db, g.pid, [{ op: "wp", id: g.x, status: "todo" }], await agent());
    expect(await statuses(g.top, g.x)).toEqual(["doing", "todo"]);
  });

  it("passes when the reopened ancestor is doing only through overridden work, and the lock stays", async () => {
    const pid = await project();
    const required = (await add(pid)).id;
    const top = (await add(pid)).id;
    const d = (await add(pid, { parent_id: top })).id;
    const x = (await add(pid, { parent_id: top })).id;
    await gateOn(pid, required, top)();
    await overrideGateLock(db, d, "customer demo", EDITOR);
    await set(pid, d, { status: "done" }, EDITOR);
    await set(pid, top, { status: "dropped", drop_reason: "later" }, EDITOR);
    expect(await statuses(top, d, x)).toEqual(["dropped", "done", "dropped"]);
    const out = await set(pid, x, { status: "todo" }, await agent());
    expect(out.warnings.map((w) => [w.code, w.entity_id])).toEqual([
      ["PARENT_REOPENED", top],
      ["PARENT_GATE_LOCKED", top],
    ]);
    expect(await statuses(top, x)).toEqual(["doing", "todo"]);
    await stillLockedAt(pid, [top, x], x);
  });
});

describe("guards decided without the closed-gate scope of the started set", () => {
  afterEach(() => setAfterScheduleReadForTesting(null));
  const late = (pid: string, required: string, unlocks: string) =>
    setAfterScheduleReadForTesting(async () => {
      setAfterScheduleReadForTesting(null);
      await gateOn(pid, required, unlocks)();
    });

  it("moving a blocked parent with started work below it, as doing by the rule, is guarded on the new parent", async () => {
    const bot = await agent();
    const setup = async () => {
      const pid = await project();
      const required = (await add(pid)).id;
      const p = (await add(pid)).id;
      const c = (await add(pid, { parent_id: p })).id;
      const q = (await add(pid)).id;
      await set(pid, c, { status: "doing" });
      await set(pid, p, { status: "blocked", blocked_by: "ext:supplier" });
      late(pid, required, q);
      return { pid, p, q };
    };
    const g = await setup();
    await expect(set(g.pid, g.p, { status: "todo", parent_id: g.q }, bot)).rejects.toMatchObject(gateLocked);
    const p = await row(g.p);
    expect([p.status, p.parent_id]).toEqual(["blocked", null]);
    expect((await gateLockedWpIds(db, g.pid)).has(g.q)).toBe(true);
    const h = await setup();
    await expect(applyChanges(db, h.pid, [{ op: "wp", id: h.p, status: "todo", parent_id: h.q }], bot)).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect((await row(h.p)).parent_id).toBeNull();
  });

  it("unblocking a parent with started work below it is refused when the lock is recorded between read and write", async () => {
    const bot = await agent();
    const setup = async () => {
      const pid = await project();
      const required = (await add(pid)).id;
      const top = (await add(pid)).id;
      const a = (await add(pid, { parent_id: top })).id;
      await add(pid, { parent_id: top });
      await set(pid, a, { status: "doing" });
      await set(pid, top, { status: "blocked", blocked_by: "ext:supplier" });
      late(pid, required, top);
      return { pid, top };
    };
    const g = await setup();
    await expect(set(g.pid, g.top, { status: "todo" }, bot)).rejects.toMatchObject(gateLocked);
    expect(await statuses(g.top)).toEqual(["blocked"]);
    const h = await setup();
    await expect(applyChanges(db, h.pid, [{ op: "wp", id: h.top, status: "doing" }], bot)).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect(await statuses(h.top)).toEqual(["blocked"]);
  });

  it("a parent with progress of its own is refused before the write (pre-check), over REST and in apply_changes", async () => {
    const pid = await project();
    const required = (await add(pid)).id;
    const r = (await add(pid)).id;
    const p = (await add(pid, { parent_id: r })).id;
    const c = (await add(pid, { parent_id: p })).id;
    await set(pid, c, { status: "doing" });
    await set(pid, r, { status: "blocked", blocked_by: "ext:supplier" });
    await set(pid, p, { status: "blocked", blocked_by: "ext:supplier" });
    await db.prepare("UPDATE workpackage SET progress = 10 WHERE id = ?").bind(p).run();
    await gateOn(pid, required, r)();
    expect((await gateLockedWpIds(db, pid)).has(p)).toBe(true);
    let reached = 0;
    setAfterScheduleReadForTesting(async () => {
      reached++;
    });
    const bot = await agent();
    await expect(set(pid, p, { status: "todo" }, bot)).rejects.toMatchObject(gateLocked);
    await expect(applyChanges(db, pid, [{ op: "wp", id: p, status: "doing" }], bot)).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect([reached, ...(await statuses(p))]).toEqual([0, "blocked"]);
  });

  it("restoring a started sub-work package is refused for an agent too (restore_entity)", async () => {
    const g = await startedAway("trash");
    const bot = await mcpCaller(db, { email: ADMIN_EMAIL, clientName: "Claude" });
    await expect(restoreEntity(db, "workpackage", g.x, bot)).rejects.toMatchObject(gateLocked);
    expect((await row(g.x)).deleted_at).not.toBeNull();
    // an unstarted one comes back, and the lock stays
    const y2 = (await add(g.pid, { parent_id: g.top })).id;
    await deleteEntity(db, "workpackage", y2, A);
    await restoreEntity(db, "workpackage", y2, bot);
    expect([(await row(y2)).deleted_at, ...(await statuses(g.top))]).toEqual([null, "todo"]);
    expect((await gateLockedWpIds(db, g.pid)).has(g.top)).toBe(true);
  });
});
