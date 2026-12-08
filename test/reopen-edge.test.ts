// Edges of the server's own status changes: batches, the warning cap, version races and closed projects.
import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { installTestKeys, testCaller } from "./helpers";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { MAX_WARNINGS, applyChanges } from "../src/data/apply-changes";
import { setAfterScheduleReadForTesting } from "../src/data/schedule";
import type { WorkpackageRow } from "../src/types";

const db = env.DB;
const A = testCaller({ actor: "test" });
let n = 0;

const project = async () => (await createProject(db, { title: `Reopen edge ${++n}`, owner: "Owner" }, A)).id;
const add = async (pid: string, input: Record<string, unknown> = {}) => upsertWorkpackage(db, pid, { title: `Item ${++n}`, ...input }, A);
const set = (pid: string, id: string, input: Record<string, unknown>) => upsertWorkpackage(db, pid, { id, ...input }, A);
const row = async (id: string) => (await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>())!;
const count = async (pid: string) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM workpackage WHERE project_id = ?").bind(pid).first<{ n: number }>())!.n;

/** Another writer changes `id` between the reads and the batch of the next write. */
const race = (id: string) =>
  setAfterScheduleReadForTesting(async () => {
    setAfterScheduleReadForTesting(null);
    await db.prepare("UPDATE workpackage SET version = version + 1 WHERE id = ?").bind(id).run();
  });

beforeAll(async () => {
  await installTestKeys();
});
afterEach(() => setAfterScheduleReadForTesting(null));

describe("reopening inside a batch", () => {
  it("reopens a stored parent that an earlier op edited, and acknowledges its final row", async () => {
    const pid = await project();
    const parent = (await add(pid, { status: "done" })).id;
    const before = (await row(parent)).version;
    const out = await applyChanges(
      db,
      pid,
      [
        { op: "wp", id: parent, title: "Renamed", expected_version: before },
        { op: "wp", title: "Child", parent_id: parent },
      ],
      A,
    );
    const after = await row(parent);
    expect([after.title, after.status, after.version]).toEqual(["Renamed", "doing", before + 2]);
    expect(out.ops[0]).toMatchObject({ status: "doing", version: before + 2 });
  });

  it("reopens once for two children", async () => {
    const pid = await project();
    const parent = (await add(pid, { status: "done" })).id;
    const before = (await row(parent)).version;
    const out = await applyChanges(db, pid, [{ op: "wp", title: "One", parent_id: parent }, { op: "wp", title: "Two", parent_id: parent }], A);
    expect(out.warnings!.filter((w) => w.code === "PARENT_REOPENED")).toHaveLength(1);
    expect((await row(parent)).version).toBe(before + 1);
  });

  it("reopens on a reopened child and on a moved work package", async () => {
    const pid = await project();
    const first = (await add(pid, { status: "done" })).id;
    const child = (await add(pid, { parent_id: first, status: "done" })).id;
    const second = (await add(pid, { status: "done" })).id;
    const loose = (await add(pid)).id;
    const out = await applyChanges(db, pid, [{ op: "wp", id: child, status: "todo" }, { op: "wp", id: loose, parent_id: second }], A);
    expect(out.warnings!.filter((w) => w.code === "PARENT_REOPENED").map((w) => [(w as { op: number }).op, w.entity_id])).toEqual([
      [0, first],
      [1, second],
    ]);
    expect([(await row(first)).status, (await row(second)).status]).toEqual(["doing", "doing"]);
  });

  it("keeps the status warnings when schedule warnings are cut", async () => {
    const pid = await project();
    const done = (await add(pid, { status: "done" })).id;
    const gone = (await add(pid)).id;
    await add(pid, { parent_id: gone });
    const late = Array.from({ length: MAX_WARNINGS + 5 }, (_, i) => ({
      op: "wp",
      title: `Late ${i}`,
      parent_id: done,
      depends_on: ["@A"],
      start_date: "2026-05-01",
      end_date: "2026-05-20",
    }));
    const out = await applyChanges(
      db,
      pid,
      [
        { op: "wp", code: "A", title: "A", start_date: "2026-05-01", end_date: "2026-05-10" },
        ...late,
        { op: "wp", id: gone, status: "dropped", drop_reason: "cancelled" },
      ],
      A,
    );
    expect(out.warnings).toHaveLength(MAX_WARNINGS);
    expect(out.warnings!.map((w) => w.code).slice(-3)).toEqual(["PARENT_REOPENED", "CHILDREN_DROPPED", "NO_DESCRIPTION"]);
    expect(out.warnings_more).toBe(late.length - (MAX_WARNINGS - 3));
  });
});

describe("all or nothing when another row moved", () => {
  const conflictOn = (id: string) => ({ status: 409, current: expect.objectContaining({ id }) });

  it("REST create names the parent and writes nothing", async () => {
    const pid = await project();
    const parent = (await add(pid, { status: "done" })).id;
    const rows = await count(pid);
    race(parent);
    await expect(add(pid, { parent_id: parent })).rejects.toMatchObject(conflictOn(parent));
    expect([await count(pid), (await row(parent)).status]).toEqual([rows, "done"]);
  });

  it("REST update names the parent and leaves both as they were", async () => {
    const pid = await project();
    const parent = (await add(pid, { status: "done" })).id;
    const child = (await add(pid, { parent_id: parent, status: "done" })).id;
    race(parent);
    await expect(set(pid, child, { status: "todo" })).rejects.toMatchObject(conflictOn(parent));
    expect([(await row(parent)).status, (await row(child)).status]).toEqual(["done", "done"]);
  });

  it("REST drop names the sub-work package and drops nothing", async () => {
    const pid = await project();
    const parent = (await add(pid)).id;
    const child = (await add(pid, { parent_id: parent })).id;
    race(child);
    await expect(set(pid, parent, { status: "dropped", drop_reason: "no" })).rejects.toMatchObject(conflictOn(child));
    expect([(await row(parent)).status, (await row(child)).status]).toEqual(["todo", "todo"]);
  });

  it("apply_changes names the op and the row", async () => {
    const pid = await project();
    const parent = (await add(pid, { status: "done" })).id;
    const rows = await count(pid);
    race(parent);
    await expect(
      applyChanges(db, pid, [{ op: "wp", title: "Other" }, { op: "wp", title: "Child", parent_id: parent }], A),
    ).rejects.toMatchObject({ ...conflictOn(parent), failed: { index: 1 } });
    expect([await count(pid), (await row(parent)).status]).toEqual([rows, "done"]);
  });
});

describe("closed projects", () => {
  it("refuses a move of open work below a done work package, writing nothing", async () => {
    const pid = await project();
    const parent = (await add(pid, { status: "done" })).id;
    const loose = (await add(pid)).id;
    await db.prepare("UPDATE project SET status = 'abandoned' WHERE id = ?").bind(pid).run();
    await expect(set(pid, loose, { parent_id: parent })).rejects.toMatchObject({ current: { code: "PROJECT_CLOSED" } });
    await expect(applyChanges(db, pid, [{ op: "wp", id: loose, parent_id: parent }], A)).rejects.toMatchObject({
      failed: { code: "PROJECT_CLOSED" },
    });
    expect([(await row(loose)).parent_id, (await row(parent)).status]).toEqual([null, "done"]);
  });
});
