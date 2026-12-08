// A reactivated work package takes its closed parents with it, never its siblings or children.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { installTestKeys, testCaller } from "./helpers";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { applyChanges } from "../src/data/apply-changes";
import type { WorkpackageRow } from "../src/types";

const db = env.DB;
const A = testCaller({ actor: "test" });
let n = 0;

const project = async () => (await createProject(db, { title: `Reactivate ${++n}`, owner: "Owner" }, A)).id;
const add = async (pid: string, input: Record<string, unknown> = {}) => upsertWorkpackage(db, pid, { title: `Item ${++n}`, ...input }, A);
const set = (pid: string, id: string, input: Record<string, unknown>) => upsertWorkpackage(db, pid, { id, ...input }, A);
const row = async (id: string) => (await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>())!;
const statuses = async (...ids: string[]) => Promise.all(ids.map(async (id) => (await row(id)).status));
const force = (id: string, status: string) => db.prepare("UPDATE workpackage SET status = ? WHERE id = ?").bind(status, id).run();
const drop = { status: "dropped", drop_reason: "cancelled" };

/** top > sub > two tasks, with the given stored statuses. */
async function chain(top: string, sub: string, task: string) {
  const pid = await project();
  const t = (await add(pid, { code: "WP1" })).id;
  const s = (await add(pid, { code: "WP1.1", parent_id: t })).id;
  const a = (await add(pid, { code: "T01", parent_id: s })).id;
  const b = (await add(pid, { code: "T02", parent_id: s })).id;
  for (const [id, status] of [[t, top], [s, sub], [a, task], [b, task]]) await force(id, status);
  return { pid, top: t, sub: s, a, b };
}

beforeAll(async () => {
  await installTestKeys();
});

describe("reactivating goes up, never down", () => {
  it("un-dropping one child reopens the dropped ancestors and leaves its siblings", async () => {
    const pid = await project();
    const top = (await add(pid)).id;
    const sub = (await add(pid, { parent_id: top })).id;
    const a = (await add(pid, { parent_id: sub })).id;
    const b = (await add(pid, { parent_id: sub })).id;
    await set(pid, top, drop);
    const out = await set(pid, a, { status: "todo" });
    expect(out.warnings.filter((w) => w.code === "PARENT_REOPENED").map((w) => w.entity_id)).toEqual([sub, top]);
    // Reopened by the parent rule: nothing below them is started, so todo.
    expect(out.warnings[0].message).toMatch(/was dropped and is reopened \(todo\)/);
    expect(await statuses(top, sub, a, b)).toEqual(["todo", "todo", "todo", "dropped"]);
    // kept, as when a person un-drops by hand
    expect((await row(top)).drop_reason).toBe("cancelled");
  });

  it("reopening a done child under a dropped parent sets the parent to doing", async () => {
    const f = await chain("dropped", "dropped", "done");
    await set(f.pid, f.a, { status: "doing" });
    expect(await statuses(f.top, f.sub, f.a, f.b)).toEqual(["doing", "doing", "doing", "done"]);
  });

  it("reopens done and dropped ancestors above an open one", async () => {
    const f = await chain("dropped", "doing", "done");
    await set(f.pid, f.a, { status: "todo" });
    expect(await statuses(f.top, f.sub)).toEqual(["doing", "doing"]);
    const g = await chain("done", "doing", "done");
    const out = await set(g.pid, g.a, { status: "todo" });
    expect(out.warnings.map((w) => [w.code, w.entity_id])).toEqual([["PARENT_REOPENED", g.top]]);
    expect(await statuses(g.top, g.sub, g.a, g.b)).toEqual(["doing", "doing", "todo", "done"]);
  });

  it("dropped to done reopens dropped ancestors, and done ones above those", async () => {
    const f = await chain("done", "dropped", "dropped");
    await set(f.pid, f.a, { status: "done" });
    expect(await statuses(f.top, f.sub, f.a, f.b)).toEqual(["doing", "doing", "done", "dropped"]);
    const g = await chain("done", "done", "dropped");
    expect((await set(g.pid, g.a, { status: "done" })).warnings).toEqual([]);
    expect(await statuses(g.top, g.sub)).toEqual(["done", "done"]);
  });

  it("reopening a parent touches no child", async () => {
    const f = await chain("dropped", "dropped", "dropped");
    await set(f.pid, f.top, { status: "doing" });
    expect(await statuses(f.top, f.sub, f.a)).toEqual(["doing", "dropped", "dropped"]);
  });

  it("works the same in apply_changes", async () => {
    const f = await chain("dropped", "dropped", "dropped");
    const out = await applyChanges(db, f.pid, [{ op: "wp", id: f.a, status: "todo" }], A);
    expect(out.warnings!.filter((w) => w.code === "PARENT_REOPENED")).toHaveLength(2);
    expect(await statuses(f.top, f.sub, f.a, f.b)).toEqual(["todo", "todo", "todo", "dropped"]);
  });

  it("is refused in a closed project when a parent would reopen", async () => {
    const f = await chain("dropped", "dropped", "dropped");
    await db.prepare("UPDATE project SET status = 'abandoned' WHERE id = ?").bind(f.pid).run();
    await expect(set(f.pid, f.a, { status: "done" })).rejects.toMatchObject({ current: { code: "PROJECT_CLOSED" } });
    expect(await statuses(f.top, f.sub, f.a)).toEqual(["dropped", "dropped", "dropped"]);
  });
});

describe("new open work looks no higher than the first open ancestor", () => {
  it.each(["dropped", "done"])("create and move pass below an open parent under a %s one", async (above) => {
    const f = await chain(above, "doing", "done");
    const created = await add(f.pid, { parent_id: f.sub });
    expect(created.warnings).toEqual([]);
    const loose = (await add(f.pid)).id;
    expect((await set(f.pid, loose, { parent_id: f.sub })).warnings).toEqual([]);
    const batch = await applyChanges(db, f.pid, [{ op: "wp", title: "Batched", parent_id: f.sub, description_md: "d" }], A);
    expect(batch.warnings).toBeUndefined();
    expect(await statuses(f.top, f.sub)).toEqual([above, "doing"]);
  });

  it("still refuses a dropped work package above a done one", async () => {
    const f = await chain("dropped", "done", "done");
    await expect(add(f.pid, { parent_id: f.sub })).rejects.toMatchObject({ current: { code: "PARENT_DROPPED" } });
    expect(await statuses(f.top, f.sub)).toEqual(["dropped", "done"]);
  });
});
