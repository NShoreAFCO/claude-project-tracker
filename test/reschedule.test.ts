// New date with a preview of the dependents: the planner and the guarded write.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { createProject } from "../src/data/projects";
import { rescheduleWorkpackage, type Plan } from "../src/data/reschedule";
import { setAfterScheduleReadForTesting } from "../src/data/schedule";
import { upsertMilestone } from "../src/data/milestones";
import { ensureUserPerson, upsertPerson } from "../src/data/persons";
import { upsertWorkpackage } from "../src/data/workpackages";
import type { WorkpackageRow } from "../src/types";

const db = env.DB;
const SYS = testCaller();
let n = 0;
const proj = (extra: Record<string, unknown> = {}) =>
  createProject(db, { title: `Reschedule project ${++n}`, owner: "Owner", status: "active", ...extra }, SYS);
const d = (day: number) => `2030-03-${String(day).padStart(2, "0")}`;
const wp = (projectId: string, title: string, start: number | null, end: number | null, deps: Array<{ id: string }> = [], extra: Record<string, unknown> = {}) =>
  upsertWorkpackage(
    db,
    projectId,
    { title, start_date: start && d(start), end_date: end && d(end), depends_on: deps.map((x) => x.id), ...extra },
    SYS,
  );
const row = async (id: string) => (await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>())!;
const dates = async (id: string) => {
  const r = await row(id);
  return [r.start_date, r.end_date];
};
const preview = (id: string, end: number) => rescheduleWorkpackage(db, id, { end_date: d(end) }, SYS);
const write = (id: string, end: number, plan: Plan, cascade = true) =>
  rescheduleWorkpackage(db, id, { end_date: d(end), cascade, dry_run: false, versions: plan.versions }, SYS);
const movesOf = (p: Plan) => p.moves.map((m) => [m.title, m.to.start, m.to.end]);
const notMovedOf = (p: Plan) => p.not_moved.map((m) => [m.title, m.reason]);

describe("preview", () => {
  it("pushes a chain, keeps lengths and pulls nothing earlier", async () => {
    const p = await proj();
    const a = await wp(p.id, "A", 1, 5);
    const b = await wp(p.id, "B", 5, 8, [a]);
    const c = await wp(p.id, "C", 9, 10, [b]);
    const far = await wp(p.id, "Far", 25, 26, [a]);
    const plan = await preview(a.id, 10);
    expect(movesOf(plan)).toEqual([
      ["A", d(1), d(10)],
      ["B", d(10), d(13)],
      ["C", d(13), d(14)],
    ]);
    expect(plan.moves[0].from).toEqual({ start: d(1), end: d(5) });
    expect(plan.versions.rows[far.id]).toBeUndefined();
    expect(await dates(b.id)).toEqual([d(5), d(8)]);
    expect(movesOf(await preview(a.id, 3))).toEqual([["A", d(1), d(3)]]);
    expect(movesOf(await preview(c.id, 4))).toEqual([["C", d(4), d(4)]]);
  });

  it("takes the latest predecessor end in a diamond", async () => {
    const p = await proj();
    const a = await wp(p.id, "A", 1, 5);
    const long = await wp(p.id, "Long", 5, 12, [a]);
    const short = await wp(p.id, "Short", 5, 6, [a]);
    await wp(p.id, "Join", 12, 13, [short, long]);
    expect(movesOf(await preview(a.id, 7)).find((m) => m[0] === "Join")).toEqual(["Join", d(14), d(15)]);
  });

  it("does not hang on a cycle and lists it", async () => {
    const p = await proj();
    const a = await wp(p.id, "A", 1, 5);
    const b = await wp(p.id, "B", 5, 6, [a]);
    const c = await wp(p.id, "C", 6, 7, [b]);
    await db.prepare("UPDATE workpackage SET depends_on = ? WHERE id = ?").bind(JSON.stringify([a.id, c.id]), b.id).run();
    const plan = await preview(a.id, 9);
    expect(movesOf(plan)).toEqual([["A", d(1), d(9)]]);
    expect(notMovedOf(plan).sort()).toEqual([
      ["B", "cycle"],
      ["C", "cycle"],
    ]);
    // a cycle back into the item itself: its dependent still moves
    await db.prepare("UPDATE workpackage SET depends_on = ? WHERE id = ?").bind(JSON.stringify([a.id]), b.id).run();
    await db.prepare("UPDATE workpackage SET depends_on = ? WHERE id = ?").bind(JSON.stringify([b.id]), a.id).run();
    expect(movesOf(await preview(a.id, 9)).map((m) => m[0])).toEqual(["A", "B", "C"]);
  });

  it("leaves done, dropped, locked and undated items, which pass nothing on", async () => {
    const p = await proj();
    const a = await wp(p.id, "A", 1, 5);
    const done = await wp(p.id, "Done", 5, 6, [a], { status: "done" });
    await wp(p.id, "Behind done", 6, 7, [done]);
    await wp(p.id, "Dropped", 5, 6, [a], { status: "dropped", drop_reason: "no" });
    await wp(p.id, "Undated", null, 6, [a]);
    const locked = await wp(p.id, "Locked", 5, 6, [a]);
    const before = await wp(p.id, "Required", 1, 2);
    await upsertMilestone(db, p.id, { title: "Gate", gate: true, requires: [before.id], unlocks: [locked.id] }, SYS).catch(async () => {
      await upsertPerson(db, { name: "Decider", email: "decider@example.com" }, SYS);
      await db.prepare("UPDATE project SET decision_maker_person_id = (SELECT id FROM person WHERE email = 'decider@example.com') WHERE id = ?").bind(p.id).run();
      await upsertMilestone(db, p.id, { title: "Gate", gate: true, requires: [before.id], unlocks: [locked.id] }, SYS);
    });
    const plan = await preview(a.id, 10);
    expect(movesOf(plan)).toEqual([["A", d(1), d(10)]]);
    expect(notMovedOf(plan).sort()).toEqual([
      ["Done", "done"],
      ["Dropped", "dropped"],
      ["Locked", "locked"],
      ["Undated", "undated"],
    ]);
  });

  it("moves the item's start when it would lie after the new end", async () => {
    const p = await proj();
    const a = await wp(p.id, "A", 10, 20);
    expect((await preview(a.id, 4)).moves[0].to).toEqual({ start: d(4), end: d(4) });
  });

  it("notes a parent and a milestone that end too early", async () => {
    const p = await proj();
    const parent = await wp(p.id, "Parent", 1, 8);
    const a = await wp(p.id, "A", 1, 5, [], { parent_id: parent.id });
    await upsertMilestone(db, p.id, { title: "Ship", due_date: d(6), requires: [a.id] }, SYS);
    const plan = await preview(a.id, 10);
    expect(plan.notes.map((x) => [x.kind, x.title, x.date, x.item.end])).toEqual([
      ["parent", "Parent", d(8), d(10)],
      ["milestone", "Ship", d(6), d(10)],
    ]);
    expect(plan.versions.rows[parent.id]).toBe((await row(parent.id)).version);
  });

  it("refuses a done item, one in the trash, a closed project and a bad date", async () => {
    const p = await proj();
    const done = await wp(p.id, "Done", 1, 2, [], { status: "done" });
    const gone = await wp(p.id, "Gone", 1, 2);
    await db.prepare("UPDATE workpackage SET deleted_at = '2030-01-01' WHERE id = ?").bind(gone.id).run();
    await expect(preview(done.id, 5)).rejects.toMatchObject({ status: 409, current: { code: "WP_NOT_OPEN" } });
    await expect(preview(gone.id, 5)).rejects.toMatchObject({ status: 404 });
    await expect(rescheduleWorkpackage(db, done.id, { end_date: "2030-02-30" }, SYS)).rejects.toMatchObject({ status: 400 });
    const open = await wp(p.id, "Open", 1, 2);
    await db.prepare("UPDATE project SET status = 'done' WHERE id = ?").bind(p.id).run();
    await expect(preview(open.id, 5)).rejects.toMatchObject({ current: { code: "PROJECT_CLOSED" } });
  });
});

describe("write", () => {
  const chain = async (extra: Record<string, unknown> = {}) => {
    const p = await proj(extra);
    const a = await wp(p.id, "A", 1, 5);
    const b = await wp(p.id, "B", 5, 8, [a]);
    return { p, a, b };
  };

  it("writes all moves with one event each, or only the item", async () => {
    const { a, b } = await chain();
    const res = await write(a.id, 10, await preview(a.id, 10));
    expect(res.written).toEqual([a.id, b.id]);
    expect(await dates(b.id)).toEqual([d(10), d(13)]);
    const events = await db.prepare("SELECT COUNT(*) AS c FROM event WHERE entity_id = ? AND action = 'update'").bind(b.id).first<{ c: number }>();
    expect(events!.c).toBe(1);

    const alone = await chain();
    await write(alone.a.id, 10, await preview(alone.a.id, 10), false);
    expect(await dates(alone.a.id)).toEqual([d(1), d(10)]);
    expect(await dates(alone.b.id)).toEqual([d(5), d(8)]);
    expect(JSON.parse((await row(alone.b.id)).schedule_issues!)).toHaveLength(1);
  });

  it("writes nothing when nothing changes", async () => {
    const { a } = await chain();
    const res = await write(a.id, 5, await preview(a.id, 5));
    expect(res.written).toEqual([]);
    expect((await row(a.id)).version).toBe(a.version);
  });

  it("needs the versions of a preview", async () => {
    const { a } = await chain();
    await expect(rescheduleWorkpackage(db, a.id, { end_date: d(9), dry_run: false }, SYS)).rejects.toMatchObject({ status: 400 });
  });

  it("409 when a named row changed or a dependent is new, with nothing stored", async () => {
    const { p, a, b } = await chain();
    const plan = await preview(a.id, 10);
    await upsertWorkpackage(db, p.id, { id: b.id, title: "B renamed" }, SYS);
    await expect(write(a.id, 10, plan)).rejects.toMatchObject({ status: 409 });
    const again = await preview(a.id, 10);
    await wp(p.id, "New", 5, 6, [a]);
    await expect(write(a.id, 10, again)).rejects.toMatchObject({ status: 409 });
    expect(await dates(a.id)).toEqual([d(1), d(5)]);
  });

  it("409 when the plan changes between the reads and the batch", async () => {
    const { p, a } = await chain();
    const plan = await preview(a.id, 10);
    setAfterScheduleReadForTesting(async () => {
      setAfterScheduleReadForTesting(null);
      await wp(p.id, "Raced", 5, 6, [a]);
    });
    await expect(write(a.id, 10, plan)).rejects.toMatchObject({ status: 409 });
    expect(await dates(a.id)).toEqual([d(1), d(5)]);
  });

  it("passes a strict project's refusal on and stores nothing", async () => {
    const { a } = await chain({ schedule_strict: true });
    const plan = await preview(a.id, 10);
    await expect(write(a.id, 10, plan, false)).rejects.toMatchObject({ current: { code: "SCHEDULE_STRICT" } });
    expect(await dates(a.id)).toEqual([d(1), d(5)]);
    await write(a.id, 10, plan);
    expect(await dates(a.id)).toEqual([d(1), d(10)]);
  });
});

describe("route", () => {
  beforeAll(installTestKeys);

  it("answers 200 for an editor and 403 for a viewer", async () => {
    const p = await proj();
    const a = await wp(p.id, "A", 1, 5);
    for (const role of ["viewer", "editor"]) {
      const person = await ensureUserPerson(db, `${role}-resched@example.com`);
      await db.prepare("UPDATE person SET access_role = ? WHERE id = ?").bind(role, person.id).run();
    }
    const post = async (email: string) =>
      call(`/api/workpackages/${a.id}/reschedule`, {
        method: "POST",
        jwt: await userJwt(email),
        envOverride: { ALLOWED_EMAILS: "viewer-resched@example.com,editor-resched@example.com" },
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ end_date: d(9), dry_run: true }),
      });
    expect((await post("viewer-resched@example.com")).status).toBe(403);
    const ok = await post("editor-resched@example.com");
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Plan).moves).toHaveLength(1);
  });
});
