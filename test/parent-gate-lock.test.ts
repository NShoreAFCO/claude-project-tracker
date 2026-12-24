// A gate lock stops starting work, also through a reopened parent; a reopen that leaves the parent unstarted passes.
import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { installTestKeys, testCaller } from "./helpers";
import { STARTS } from "./fixtures/starts";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { upsertMilestone } from "../src/data/milestones";
import { applyChanges } from "../src/data/apply-changes";
import { gateLockedWpIds, overrideGateLock } from "../src/data/gates";
import { ensureUserPerson } from "../src/data/persons";
import { setAfterScheduleReadForTesting } from "../src/data/schedule";
import { mcpCaller, userCaller } from "../src/auth/caller";
import type { Caller, WorkpackageRow } from "../src/types";

const db = env.DB;
const A = testCaller({ actor: "test" }); // system channel
let n = 0;
let EDITOR: Caller;

const add = async (pid: string, input: Record<string, unknown> = {}) => upsertWorkpackage(db, pid, { title: `Item ${++n}`, ...input }, A);
const agent = () => mcpCaller(db, { email: "user@example.com", clientName: "Claude" });
const row = async (id: string) => (await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>())!;

/** An undecided gate locks an unstarted top work package; below it a done sub-work package. */
async function locked() {
  const pid = (await createProject(db, { title: `Locked parent ${++n}`, owner: "Owner" }, A)).id;
  const required = (await add(pid)).id;
  const top = (await add(pid, { code: "WP3" })).id;
  const sub = (await add(pid, { code: "WP3.1", parent_id: top })).id;
  await db.prepare("UPDATE workpackage SET status = 'done', progress = 100 WHERE id = ?").bind(sub).run();
  const gate = (await upsertMilestone(db, pid, { title: "Design gate", gate: true, requires: [required], unlocks: [top] }, A)).id;
  expect((await gateLockedWpIds(db, pid)).has(sub)).toBe(true);
  return { pid, top, sub, gate };
}

beforeAll(async () => {
  await installTestKeys();
  const p = await ensureUserPerson(db, "gate-lock-editor@example.com");
  await db.prepare("UPDATE person SET access_role = 'editor' WHERE id = ?").bind(p.id).run();
  EDITOR = await userCaller(db, "gate-lock-editor@example.com");
});

describe.each(STARTS)("reopening a gate-locked parent (start: %s)", (_name, start) => {
  // Legacy data: a done sub-work package (progress 100) below an unstarted lock root. The reopened sub would keep its
  // progress and count as started below the lock: the reopen is a start of it, refused, and the lock stays.
  it("refuses a new sub-work package that would reopen it as started; the system may", async () => {
    const g = await locked();
    await expect(upsertWorkpackage(db, g.pid, { title: "New", parent_id: g.sub }, await agent())).rejects.toMatchObject({
      current: { code: "GATE_LOCKED", gates: [expect.objectContaining({ milestone_id: g.gate })] },
    });
    expect([(await row(g.sub)).status, (await row(g.top)).status]).toEqual(["done", "todo"]);
    expect((await gateLockedWpIds(db, g.pid)).has(g.sub)).toBe(true);
    const out = await upsertWorkpackage(db, g.pid, { title: "New", parent_id: g.sub }, A);
    expect(out.warnings.map((w) => [w.code, w.entity_id])).toEqual([["PARENT_REOPENED", g.sub]]);
    expect((await row(g.top)).status).toBe("doing");
  });

  it("does the same in apply_changes", async () => {
    const g = await locked();
    await expect(
      applyChanges(db, g.pid, [{ op: "wp", title: "New", parent_id: g.sub, description_md: "d" }], await agent()),
    ).rejects.toMatchObject({ failed: { index: 0, code: "GATE_LOCKED" } });
    expect((await row(g.sub)).status).toBe("done");
    expect((await gateLockedWpIds(db, g.pid)).has(g.sub)).toBe(true);
  });

  it("does the same on a move below the parent, over REST and in apply_changes", async () => {
    const g = await locked();
    const loose = (await add(g.pid)).id;
    await expect(upsertWorkpackage(db, g.pid, { id: loose, parent_id: g.sub }, await agent())).rejects.toMatchObject({
      current: { code: "GATE_LOCKED" },
    });
    expect([(await row(g.sub)).status, (await row(loose)).parent_id]).toEqual(["done", null]);
    const h = await locked();
    const other = (await add(h.pid)).id;
    await expect(applyChanges(db, h.pid, [{ op: "wp", id: other, parent_id: h.sub }], await agent())).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect((await row(h.sub)).status).toBe("done");
    expect((await gateLockedWpIds(db, h.pid)).has(h.sub)).toBe(true);
  });

  it("warns when the reopened parent is still locked after the write", async () => {
    const g = await locked();
    // A reopened sub without progress of its own (not started) leaves the lock in place.
    await db.prepare("UPDATE workpackage SET progress = 0 WHERE id = ?").bind(g.sub).run();
    const out = await upsertWorkpackage(db, g.pid, { title: "New", parent_id: g.sub }, await agent());
    expect(out.warnings).toEqual([
      expect.objectContaining({ code: "PARENT_REOPENED", entity_id: g.sub }),
      expect.objectContaining({ code: "PARENT_GATE_LOCKED", entity_id: g.sub, related_id: g.gate, message: expect.stringMatching(/WP3\.1 .*"Design gate"/) }),
    ]);
    expect([(await row(g.top)).status, (await gateLockedWpIds(db, g.pid)).has(g.sub)]).toEqual(["todo", true]);
  });

  it("keeps the lock on the written work package itself", async () => {
    const g = await locked();
    const gateLocked = { current: { code: "GATE_LOCKED" } };
    const bot = await agent();
    await expect(upsertWorkpackage(db, g.pid, { title: "New", parent_id: g.sub, ...start }, bot)).rejects.toMatchObject(gateLocked);
    await expect(applyChanges(db, g.pid, [{ op: "wp", title: "New", parent_id: g.sub, ...start }], bot)).rejects.toMatchObject({
      failed: { code: "GATE_LOCKED" },
    });
    await expect(upsertWorkpackage(db, g.pid, { id: g.sub, status: "doing" }, bot)).rejects.toMatchObject(gateLocked);
    expect((await row(g.sub)).status).toBe("done");
  });
});

/** An undecided gate locks an unstarted top work package with two todo sub-work packages. */
async function lockedRoot() {
  const pid = (await createProject(db, { title: `Lock root ${++n}`, owner: "Owner" }, A)).id;
  const required = (await add(pid)).id;
  const top = (await add(pid, { code: "WP4" })).id;
  const a = (await add(pid, { code: "WP4.1", parent_id: top })).id;
  const b = (await add(pid, { code: "WP4.2", parent_id: top })).id;
  const gate = (await upsertMilestone(db, pid, { title: "Build gate", gate: true, requires: [required], unlocks: [top] }, A)).id;
  return { pid, required, top, a, b, gate };
}
const drop = { status: "dropped", drop_reason: "not now" };
const gateLocked = { current: { code: "GATE_LOCKED" } };

describe.each(STARTS)("an unstarted lock root comes back as todo (start: %s)", (_name, start) => {
  it("dropping a locked work package with open sub-work packages passes and drops them", async () => {
    const g = await lockedRoot();
    const out = await upsertWorkpackage(db, g.pid, { id: g.top, ...drop }, await agent());
    expect(out.warnings.map((w) => w.code)).toEqual(["CHILDREN_DROPPED"]);
    expect([(await row(g.a)).status, (await row(g.b)).status]).toEqual(["dropped", "dropped"]);
  });

  it("un-dropping a sub-work package keeps the lock, so starting it is still refused", async () => {
    const g = await lockedRoot();
    const bot = await agent();
    await upsertWorkpackage(db, g.pid, { id: g.top, ...drop }, bot);
    const out = await upsertWorkpackage(db, g.pid, { id: g.a, status: "todo" }, bot);
    expect(out.warnings).toEqual([
      expect.objectContaining({ code: "PARENT_REOPENED", entity_id: g.top, message: expect.stringMatching(/reopened \(todo\)/) }),
      expect.objectContaining({ code: "PARENT_GATE_LOCKED", entity_id: g.top, related_id: g.gate, message: expect.stringMatching(/tell the user/) }),
    ]);
    const top = await row(g.top);
    expect([top.status, top.actual_start]).toEqual(["todo", null]);
    const locks = await gateLockedWpIds(db, g.pid);
    expect([locks.has(g.top), locks.has(g.a), locks.has(g.b)]).toEqual([true, true, true]);
    await expect(upsertWorkpackage(db, g.pid, { id: g.a, ...start }, bot)).rejects.toMatchObject(gateLocked);
    await expect(upsertWorkpackage(db, g.pid, { id: g.b, status: "doing" }, bot)).rejects.toMatchObject(gateLocked);
    expect([(await row(g.a)).status, (await row(g.b)).status, (await row(g.top)).status]).toEqual(["todo", "dropped", "todo"]);
  });

  it("does the same for a dropped sub-work package created below the dropped root", async () => {
    const g = await lockedRoot();
    const bot = await agent();
    await upsertWorkpackage(db, g.pid, { id: g.top, ...drop }, bot);
    const s = (await upsertWorkpackage(db, g.pid, { title: "Sneaky", parent_id: g.top, ...drop }, bot)).id;
    await upsertWorkpackage(db, g.pid, { id: s, status: "todo" }, bot);
    expect((await row(g.top)).status).toBe("todo");
    await expect(upsertWorkpackage(db, g.pid, { id: s, ...start }, bot)).rejects.toMatchObject(gateLocked);
    expect((await row(s)).status).toBe("todo");
  });

  it("refuses the start in the same apply_changes call and writes nothing", async () => {
    const g = await lockedRoot();
    const bot = await agent();
    const before = await Promise.all([g.top, g.a, g.b].map(async (id) => (await row(id)).version));
    await expect(
      applyChanges(
        db,
        g.pid,
        [
          { op: "wp", id: g.top, ...drop },
          { op: "wp", title: "Sneaky", parent_id: g.top, ...drop },
          { op: "wp", id: g.a, status: "todo" },
          { op: "wp", id: g.b, status: "doing" },
        ],
        bot,
      ),
    ).rejects.toMatchObject({ failed: { index: 3, code: "GATE_LOCKED" } });
    await expect(
      applyChanges(db, g.pid, [{ op: "wp", id: g.top, ...drop }, { op: "wp", id: g.a, status: "todo" }, { op: "wp", title: "Started", parent_id: g.top, ...start }], bot),
    ).rejects.toMatchObject({ failed: { index: 2, code: "GATE_LOCKED" } });
    expect(await Promise.all([g.top, g.a, g.b].map(async (id) => (await row(id)).version))).toEqual(before);
    expect((await row(g.top)).status).toBe("todo");
  });

  it("reopens the root as todo in apply_changes and acknowledges it so", async () => {
    const g = await lockedRoot();
    const out = await applyChanges(db, g.pid, [{ op: "wp", id: g.top, ...drop }, { op: "wp", id: g.a, status: "todo" }], await agent());
    expect(out.ops[0]).toMatchObject({ status: "todo" });
    expect(out.warnings!.filter((w) => w.code !== "CHILDREN_DROPPED").map((w) => [w.code, w.entity_id, (w as { op: number }).op])).toEqual([
      ["PARENT_REOPENED", g.top, 1],
      ["PARENT_GATE_LOCKED", g.top, 1],
    ]);
    expect([(await row(g.top)).status, (await gateLockedWpIds(db, g.pid)).has(g.a)]).toEqual(["todo", true]);
  });

  it("reopens a started root by the rule too (todo below it), without a lock warning", async () => {
    const g = await lockedRoot();
    await upsertWorkpackage(db, g.pid, { id: g.top, ...drop }, A);
    await db.prepare("UPDATE workpackage SET progress = 10 WHERE id = ?").bind(g.top).run();
    const out = await upsertWorkpackage(db, g.pid, { id: g.a, status: "todo" }, await agent());
    expect(out.warnings.map((w) => w.code)).toEqual(["PARENT_REOPENED"]);
    expect((await row(g.top)).status).toBe("todo");
  });

  it("the system channel follows the same rule", async () => {
    const g = await lockedRoot();
    await upsertWorkpackage(db, g.pid, { id: g.top, ...drop }, A);
    const out = await upsertWorkpackage(db, g.pid, { id: g.a, status: "todo" }, A);
    expect(out.warnings.map((w) => w.code)).toEqual(["PARENT_REOPENED"]);
    expect((await row(g.top)).status).toBe("todo");
  });
});

describe.each(STARTS)("a lock recorded between read and write (start: %s)", (_name, start) => {
  afterEach(() => setAfterScheduleReadForTesting(null));

  /** A dropped, unstarted top work package with a dropped sub-work package; no gate yet. */
  async function unlocked() {
    const pid = (await createProject(db, { title: `Late lock ${++n}`, owner: "Owner" }, A)).id;
    const required = (await add(pid)).id;
    const top = (await add(pid)).id;
    const a = (await add(pid, { parent_id: top })).id;
    await upsertWorkpackage(db, pid, { id: top, ...drop }, A);
    setAfterScheduleReadForTesting(async () => {
      setAfterScheduleReadForTesting(null);
      await upsertMilestone(db, pid, { title: "Late gate", gate: true, requires: [required], unlocks: [top] }, A);
    });
    return { pid, top, a };
  }

  it("passes over REST and the lock holds: the reopened parent is not started", async () => {
    const g = await unlocked();
    const bot = await agent();
    await upsertWorkpackage(db, g.pid, { id: g.a, status: "todo" }, bot);
    expect([(await row(g.top)).status, (await row(g.a)).status]).toEqual(["todo", "todo"]);
    const locks = await gateLockedWpIds(db, g.pid);
    expect([locks.has(g.top), locks.has(g.a)]).toEqual([true, true]);
    await expect(upsertWorkpackage(db, g.pid, { id: g.a, ...start }, bot)).rejects.toMatchObject(gateLocked);
  });

  it("passes in apply_changes and the lock holds", async () => {
    const g = await unlocked();
    await applyChanges(db, g.pid, [{ op: "wp", id: g.a, status: "todo" }], await agent());
    expect([(await row(g.top)).status, (await row(g.a)).status]).toEqual(["todo", "todo"]);
    expect((await gateLockedWpIds(db, g.pid)).has(g.a)).toBe(true);
  });

  it("refuses a start when the lock is recorded between read and write", async () => {
    const g = await unlocked();
    setAfterScheduleReadForTesting(null);
    await upsertWorkpackage(db, g.pid, { id: g.a, status: "todo" }, A);
    const pid = g.pid;
    const required = (await add(pid)).id;
    setAfterScheduleReadForTesting(async () => {
      setAfterScheduleReadForTesting(null);
      await upsertMilestone(db, pid, { title: "Later gate", gate: true, requires: [required], unlocks: [g.top] }, A);
    });
    await expect(upsertWorkpackage(db, pid, { id: g.a, ...start }, await agent())).rejects.toMatchObject(gateLocked);
    expect([(await row(g.top)).status, (await row(g.a)).status]).toEqual(["todo", "todo"]);
  });
});

// A done sub-work package with progress below a dropped, unstarted lock root: setting it open again would reopen the
// root, which then counts as started. review cannot be entered from done, so it has no case here.
describe.each(["todo", "blocked", "waiting"])("reactivating a done sub-work package below a dropped lock root (to %s)", (status) => {
  async function dropped() {
    const g = await locked();
    await upsertWorkpackage(db, g.pid, { id: g.top, ...drop }, A);
    const state = async () => [(await row(g.top)).status, (await row(g.sub)).status];
    expect(await state()).toEqual(["dropped", "done"]);
    expect((await gateLockedWpIds(db, g.pid)).has(g.top)).toBe(true);
    return { ...g, state };
  }

  it("is refused over REST", async () => {
    const g = await dropped();
    await expect(upsertWorkpackage(db, g.pid, { id: g.sub, status }, await agent())).rejects.toMatchObject({
      current: { code: "GATE_LOCKED", gates: [expect.objectContaining({ milestone_id: g.gate })] },
    });
    expect(await g.state()).toEqual(["dropped", "done"]);
  });

  it("is refused in apply_changes", async () => {
    const g = await dropped();
    await expect(applyChanges(db, g.pid, [{ op: "wp", id: g.sub, status }], await agent())).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect(await g.state()).toEqual(["dropped", "done"]);
  });
});

// A dropped middle work package with stored progress below a todo lock root: un-dropping its sub-work package reopens
// it with that progress, so it counts as started.
describe.each(STARTS)("un-dropping below a dropped middle work package with progress (start: %s)", (_name, start) => {
  async function middle() {
    const pid = (await createProject(db, { title: `Middle ${++n}`, owner: "Owner" }, A)).id;
    const required = (await add(pid)).id;
    const top = (await add(pid)).id;
    const mid = (await add(pid, { parent_id: top })).id;
    const leaf = (await add(pid, { parent_id: mid })).id;
    const gate = (await upsertMilestone(db, pid, { title: "Middle gate", gate: true, requires: [required], unlocks: [top] }, A)).id;
    await upsertWorkpackage(db, pid, { id: mid, ...drop }, A);
    await db.prepare("UPDATE workpackage SET progress = 40 WHERE id = ?").bind(mid).run();
    const state = async () => [(await row(top)).status, (await row(mid)).status, (await row(leaf)).status];
    expect(await state()).toEqual(["todo", "dropped", "dropped"]);
    return { pid, top, mid, leaf, gate, state };
  }

  it("is refused over REST, on the middle work package", async () => {
    const g = await middle();
    await expect(upsertWorkpackage(db, g.pid, { id: g.leaf, status: "todo" }, await agent())).rejects.toMatchObject({
      current: {
        code: "GATE_LOCKED",
        gates: [expect.objectContaining({ milestone_id: g.gate })],
      },
    });
    expect(await g.state()).toEqual(["todo", "dropped", "dropped"]);
  });

  it("is refused in apply_changes", async () => {
    const g = await middle();
    await expect(applyChanges(db, g.pid, [{ op: "wp", id: g.leaf, status: "todo" }], await agent())).rejects.toMatchObject({
      failed: { index: 0, code: "GATE_LOCKED" },
    });
    expect(await g.state()).toEqual(["todo", "dropped", "dropped"]);
  });

  it("passes for a person with an override on the middle work package; the root stays locked", async () => {
    const g = await middle();
    await expect(upsertWorkpackage(db, g.pid, { id: g.leaf, status: "todo" }, EDITOR)).rejects.toMatchObject({
      current: { code: "GATE_LOCKED", override_endpoint: "POST /api/workpackages/" + g.mid + "/gate-override" },
    });
    await overrideGateLock(db, g.mid, "customer demo", EDITOR);
    await upsertWorkpackage(db, g.pid, { id: g.leaf, status: "todo" }, EDITOR);
    expect(await g.state()).toEqual(["doing", "todo", "todo"]);
    await upsertWorkpackage(db, g.pid, { id: g.leaf, ...start }, EDITOR);
    expect((await row(g.leaf)).status).toBe(start.status);
    const locks = await gateLockedWpIds(db, g.pid);
    expect([locks.has(g.top), locks.has(g.mid), locks.has(g.leaf)]).toEqual([true, false, false]);
  });
});
