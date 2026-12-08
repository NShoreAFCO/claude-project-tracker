// The progress of a parent is calculated from its sub-work packages and takes no value of its own.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { logProgress, setBeforeProgressWriteForTesting } from "../src/data/logs";
import { applyChanges } from "../src/data/apply-changes";
import type { WorkpackageRow } from "../src/types";

const db = env.DB;
const A = testCaller({ actor: "test" });
let n = 0;

const project = async () => (await createProject(db, { title: `Parent progress ${++n}`, owner: "Owner" }, A)).id;
const add = async (pid: string, input: Record<string, unknown> = {}) => upsertWorkpackage(db, pid, { title: `Item ${++n}`, ...input }, A);
const set = (pid: string, id: string, input: Record<string, unknown>) => upsertWorkpackage(db, pid, { id, ...input }, A);
const row = (id: string) => db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>();
const log = (pid: string, id: string, input: Record<string, unknown>) =>
  logProgress(db, { project_id: pid, workpackage_id: id, summary: "work", ...input }, A);
const drop = { status: "dropped", drop_reason: "not needed" };

async function family() {
  const pid = await project();
  const parent = (await add(pid, { code: "WP1" })).id;
  const child = (await add(pid, { code: "WP1.1", parent_id: parent })).id;
  return { pid, parent, child };
}

beforeAll(async () => {
  await installTestKeys();
});

describe("a parent takes no progress value", () => {
  it("refuses a progress log with a value, and allows a log, a note and effort without one", async () => {
    const { pid, parent } = await family();
    await expect(log(pid, parent, { progress: 40 })).rejects.toMatchObject({ status: 409, current: { code: "PARENT_PROGRESS" } });
    await expect(log(pid, parent, { progress: 100 })).rejects.toMatchObject({ current: { code: "PARENT_PROGRESS" } });
    expect((await row(parent))!.progress).toBe(0);
    await log(pid, parent, { note: true });
    await log(pid, parent, { effort_pd: 1 });
    const w = (await row(parent))!;
    // A log without progress starts no parent: its status follows its sub-work packages (none started: todo).
    expect([w.status, w.progress, w.effort_actual_pd]).toEqual(["todo", 0, 1]);
  });

  it("refuses an update that changes the value, over REST too; the stored value and done pass", async () => {
    const { pid, parent, child } = await family();
    await expect(set(pid, parent, { progress: 30 })).rejects.toMatchObject({ status: 409, current: { code: "PARENT_PROGRESS" } });
    const res = await call(`/api/workpackages/${parent}`, {
      method: "PATCH",
      body: JSON.stringify({ project_id: pid, progress: 30 }),
      jwt: await userJwt(),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).current.code).toBe("PARENT_PROGRESS");
    expect((await set(pid, parent, { progress: 0, title: "Renamed" })).title).toBe("Renamed");
    await set(pid, child, { status: "done" });
    // what the dashboard sends for "mark complete"
    expect((await set(pid, parent, { status: "done", progress: 100 })).status).toBe("done");
  });

  it("judges apply_changes on the state each op finds", async () => {
    const { pid, parent } = await family();
    await expect(applyChanges(db, pid, [{ op: "wp", id: parent, progress: 20 }], A)).rejects.toMatchObject({
      failed: { index: 0, code: "PARENT_PROGRESS" },
    });
    const leaf = (await add(pid)).id;
    await expect(
      applyChanges(db, pid, [{ op: "wp", title: "New sub", parent_id: leaf }, { op: "wp", id: leaf, progress: 20 }], A),
    ).rejects.toMatchObject({ failed: { index: 1, code: "PARENT_PROGRESS" } });
    await applyChanges(db, pid, [{ op: "wp", id: leaf, progress: 20 }, { op: "wp", title: "Later sub", parent_id: leaf }], A);
    expect((await row(leaf))!.progress).toBe(20);
  });

  it("is no parent once all sub-work packages are dropped", async () => {
    const { pid, parent, child } = await family();
    await set(pid, child, drop);
    await log(pid, parent, { progress: 40 });
    expect((await row(parent))!.progress).toBe(40);
    expect((await set(pid, parent, { progress: 50 })).progress).toBe(50);
  });

  it("catches a sub-work package added between read and write", async () => {
    const pid = await project();
    const wp = (await add(pid)).id;
    setBeforeProgressWriteForTesting(async () => void (await add(pid, { parent_id: wp })));
    try {
      await expect(log(pid, wp, { progress: 40 })).rejects.toMatchObject({ current: { code: "PARENT_PROGRESS" } });
    } finally {
      setBeforeProgressWriteForTesting(null);
    }
    expect((await row(wp))!.progress).toBe(0);
  });
});

describe("a dropped work package takes no progress value", () => {
  it("is refused and stays dropped; a note is allowed", async () => {
    const pid = await project();
    const wp = (await add(pid, drop)).id;
    await expect(log(pid, wp, { progress: 100 })).rejects.toMatchObject({ status: 409, current: { code: "WP_DROPPED" } });
    await log(pid, wp, { note: true });
    const w = (await row(wp))!;
    expect([w.status, w.progress]).toEqual(["dropped", 0]);
  });
});
