// Dropping a work package drops the open work below it, in the same write.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { applyChanges } from "../src/data/apply-changes";
import { listEvents } from "../src/data/logs";
import type { WorkpackageRow } from "../src/types";

const db = env.DB;
const A = testCaller({ actor: "test" });
let n = 0;

const project = async () => (await createProject(db, { title: `Drop cascade ${++n}`, owner: "Owner" }, A)).id;
const add = async (pid: string, input: Record<string, unknown> = {}) => upsertWorkpackage(db, pid, { title: `Item ${++n}`, ...input }, A);
const set = (pid: string, id: string, input: Record<string, unknown>) => upsertWorkpackage(db, pid, { id, ...input }, A);
const row = async (id: string) => (await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>())!;

/** A parent with a doing, a todo, a done and an already dropped child, and a blocked grandchild below the done one. */
async function family() {
  const pid = await project();
  const parent = (await add(pid, { code: "WP1" })).id;
  const doing = (await add(pid, { code: "A", parent_id: parent, progress: 40 })).id;
  const todo = (await add(pid, { code: "B", parent_id: parent })).id;
  const done = (await add(pid, { code: "C", parent_id: parent })).id;
  const gone = (await add(pid, { code: "D", parent_id: parent, status: "dropped", drop_reason: "its own reason" })).id;
  const grand = (await add(pid, { code: "C1", parent_id: done, status: "blocked", blocked_by: "ext:supplier" })).id;
  // a done work package with open work below it, as older data may hold it
  await db.prepare("UPDATE workpackage SET status = 'done', progress = 100 WHERE id = ?").bind(done).run();
  return { pid, parent, doing, todo, done, gone, grand };
}
type Family = Awaited<ReturnType<typeof family>>;

async function expectCascaded(f: Family) {
  const a = await row(f.doing);
  expect([a.status, a.drop_reason, a.progress]).toEqual(["dropped", "cancelled", 40]);
  expect(a.actual_start).not.toBeNull();
  expect([(await row(f.todo)).status, (await row(f.todo)).drop_reason]).toEqual(["dropped", "cancelled"]);
  const g = await row(f.grand);
  expect([g.status, g.drop_reason, g.blocked_since]).toEqual(["dropped", "cancelled", null]);
  expect((await row(f.done)).status).toBe("done");
  expect((await row(f.gone)).drop_reason).toBe("its own reason");
  const events = await listEvents(db, { project_id: f.pid });
  const along = events.filter((e) => /dropped with WP1 /.test(e.summary ?? ""));
  expect(along.map((e) => e.entity_id).sort()).toEqual([f.doing, f.todo, f.grand].sort());
}

const drop = { status: "dropped", drop_reason: "cancelled" };

beforeAll(async () => {
  await installTestKeys();
});

describe("dropping cascades down", () => {
  it("drops every open descendant with the same reason and reports it once", async () => {
    const f = await family();
    const out = await set(f.pid, f.parent, drop);
    const warnings = out.warnings.filter((w) => w.code === "CHILDREN_DROPPED");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toMatch(/^3 open sub-work packages below WP1 .*A "/);
    await expectCascaded(f);
  });

  it("does the same over REST", async () => {
    const f = await family();
    const res = await call(`/api/workpackages/${f.parent}`, {
      method: "PATCH",
      body: JSON.stringify({ project_id: f.pid, ...drop }),
      jwt: await userJwt(),
    });
    expect(res.status).toBe(200);
    await expectCascaded(f);
  });

  it("does the same in apply_changes, and a later op finds the dropped rows", async () => {
    const f = await family();
    const read = (await row(f.todo)).version;
    const out = await applyChanges(
      db,
      f.pid,
      [
        { op: "wp", id: f.doing, title: "Renamed first" },
        { op: "wp", id: f.parent, ...drop },
        { op: "wp", id: f.todo, title: "Renamed after", expected_version: read },
      ],
      A,
    );
    expect(out.warnings!.filter((w) => w.code === "CHILDREN_DROPPED")).toEqual([expect.objectContaining({ op: 1, entity_id: f.parent })]);
    expect(out.ops[0]).toMatchObject({ status: "dropped", version: (await row(f.doing)).version });
    expect((await row(f.todo)).title).toBe("Renamed after");
    await expectCascaded(f);
  });

  it("names at most five and gives the count", async () => {
    const pid = await project();
    const top = (await add(pid)).id;
    for (let i = 0; i < 7; i++) await add(pid, { parent_id: top });
    const out = await set(pid, top, drop);
    expect(out.warnings[0].message).toMatch(/^7 open sub-work packages .* and 2 more\.$/);
  });

  it("touches nothing when a dropped work package is edited again", async () => {
    const pid = await project();
    const top = (await add(pid, drop)).id;
    const child = (await add(pid, { parent_id: top, status: "done" })).id;
    await db.prepare("UPDATE workpackage SET status = 'todo' WHERE id = ?").bind(child).run();
    const out = await set(pid, top, { drop_reason: "another reason" });
    expect(out.warnings).toEqual([]);
    expect((await row(child)).status).toBe("todo");
  });
});
