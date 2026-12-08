// A done work package has no open work below it: done is refused, and new open work reopens done parents.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { listEvents } from "../src/data/logs";
import type { WorkpackageRow } from "../src/types";

const db = env.DB;
const A = testCaller({ actor: "test" });
let n = 0;

const project = async () => (await createProject(db, { title: `Done parent ${++n}`, owner: "Owner" }, A)).id;
const add = async (pid: string, input: Record<string, unknown>) =>
  upsertWorkpackage(db, pid, { title: `Item ${++n}`, ...input }, A);
const set = (pid: string, id: string, input: Record<string, unknown>) => upsertWorkpackage(db, pid, { id, ...input }, A);
const row = (id: string) => db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>();

/** A done top work package with a done sub-work package. */
async function doneChain() {
  const pid = await project();
  const top = (await add(pid, { code: "WP1", status: "done" })).id;
  const sub = (await add(pid, { code: "WP1.1", parent_id: top, status: "done" })).id;
  return { pid, top, sub };
}

beforeAll(async () => {
  await installTestKeys();
});

describe("done with open sub-work packages", () => {
  it("is refused at any depth, over REST too, and allowed once they are closed", async () => {
    const pid = await project();
    const top = (await add(pid, { code: "WP1" })).id;
    const sub = (await add(pid, { code: "WP1.1", parent_id: top, status: "done" })).id;
    const task = (await add(pid, { code: "T01", title: "Deep task", parent_id: sub })).id;
    // the task reopened the done sub-work package
    await expect(set(pid, top, { status: "done" })).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/2 open sub-work packages: .*T01 "Deep task".*mark them done or dropped first/),
      current: { code: "OPEN_SUBWPS", open_workpackages: expect.arrayContaining([{ id: task, title: "Deep task", status: "todo" }]) },
    });
    const res = await call(`/api/workpackages/${top}`, {
      method: "PATCH",
      body: JSON.stringify({ project_id: pid, status: "done" }),
      jwt: await userJwt(),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).current.code).toBe("OPEN_SUBWPS");
    // doing: the reopened sub-work package keeps its progress, so it counts as started
    expect((await row(top))!.status).toBe("doing");

    await set(pid, task, { status: "done" });
    await set(pid, sub, { status: "done" });
    expect((await set(pid, top, { status: "done" })).status).toBe("done");
  });

  it("names at most five of them", async () => {
    const pid = await project();
    const top = (await add(pid, {})).id;
    for (let i = 0; i < 7; i++) await add(pid, { parent_id: top });
    await expect(set(pid, top, { status: "done" })).rejects.toThrow(/has 7 open sub-work packages: .* and 2 more/);
  });

  it("leaves other edits of an already done parent possible", async () => {
    const pid = await project();
    const top = (await add(pid, {})).id;
    const child = (await add(pid, { parent_id: top })).id;
    await db.prepare("UPDATE workpackage SET status = 'done', progress = 100 WHERE id = ?").bind(top).run();
    const out = await set(pid, top, { title: "Renamed", status: "done" });
    expect(out.title).toBe("Renamed");
    expect(out.status).toBe("done");
    // an edit of the open child that keeps its status reopens nothing
    await set(pid, child, { title: "Child renamed" });
    expect((await row(top))!.status).toBe("done");
  });
});

describe("open work below a done work package", () => {
  it("reopens the whole done chain, with a warning and an event each", async () => {
    const { pid, top, sub } = await doneChain();
    const before = (await row(top))!;
    const out = await add(pid, { code: "T01", parent_id: sub });
    expect(out.warnings.filter((w) => w.code === "PARENT_REOPENED").map((w) => w.entity_id)).toEqual([sub, top]);
    // reopened by the parent rule: sub has only the new unstarted task (todo), top has sub at 100 % (doing)
    for (const [id, status] of [
      [sub, "todo"],
      [top, "doing"],
    ]) {
      const w = (await row(id))!;
      expect([w.status, w.progress, w.actual_end]).toEqual([status, 100, null]);
    }
    expect((await row(top))!.version).toBe(before.version + 1);
    const events = await listEvents(db, { project_id: pid });
    expect(events.filter((e) => /reopened because T01/.test(e.summary ?? "")).map((e) => e.entity_id).sort()).toEqual([sub, top].sort());
  });

  it("clears the parent's verification", async () => {
    const pid = await project();
    const top = (await add(pid, {})).id;
    await db
      .prepare("UPDATE workpackage SET status = 'done', verification = 'review', verified_by = owner_person_id, verified_at = '2026-01-01' WHERE id = ?")
      .bind(top)
      .run();
    await add(pid, { parent_id: top });
    const w = (await row(top))!;
    expect([w.status, w.verification, w.verified_by, w.verified_at]).toEqual(["todo", "review", null, null]);
  });

  it("reopens on a reopened child and on a moved one, not on a done child", async () => {
    const { pid, top, sub } = await doneChain();
    await add(pid, { parent_id: sub, status: "done" });
    expect((await row(top))!.status).toBe("done");
    const reopened = await set(pid, sub, { status: "doing" });
    expect(reopened.warnings.map((w) => w.code)).toContain("PARENT_REOPENED");
    expect((await row(top))!.status).toBe("doing");

    const other = (await add(pid, { status: "done" })).id;
    const loose = (await add(pid, {})).id;
    const moved = await set(pid, loose, { parent_id: other });
    expect(moved.warnings.map((w) => w.code)).toContain("PARENT_REOPENED");
    // the moved child is not started, so the reopened parent is todo
    expect((await row(other))!.status).toBe("todo");
  });

  it("is refused below a dropped work package", async () => {
    const pid = await project();
    const dropped = (await add(pid, { status: "dropped", drop_reason: "not needed" })).id;
    await expect(add(pid, { parent_id: dropped })).rejects.toMatchObject({ status: 409, current: { code: "PARENT_DROPPED" } });
    const loose = (await add(pid, {})).id;
    await expect(set(pid, loose, { parent_id: dropped })).rejects.toMatchObject({ current: { code: "PARENT_DROPPED" } });
    expect((await row(loose))!.parent_id).toBeNull();
    expect((await add(pid, { parent_id: dropped, status: "done" })).status).toBe("done");
  });
});
