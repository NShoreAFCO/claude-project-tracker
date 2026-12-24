// waiting_until: the write rule on both paths, clearing on every way out of waiting, and paused work that is not late.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { testCaller } from "./helpers";
import { applyChanges } from "../src/data/apply-changes";
import { getBriefing, rowLine } from "../src/data/briefing";
import { healthByProject } from "../src/data/health";
import { logProgress } from "../src/data/logs";
import { isPaused, pausedSql } from "../src/data/paused";
import { mineWorkpackages, openWorkpackages, upcomingWorkpackages } from "../src/data/portfolio";
import { createProject, getProjectDetail } from "../src/data/projects";
import { shapeProjectDetail } from "../src/data/project-views";
import { moveWorkpackages } from "../src/data/rules";
import { upsertPerson } from "../src/data/persons";
import { upsertWorkpackage } from "../src/data/workpackages";
import { projectHealth, type HealthFacts } from "../src/report/health";
import type { WorkpackageRow } from "../src/types";
// @ts-expect-error plain browser module without types
import { lateness } from "../public/js/lateness.js";

const db = env.DB;
const SYS = testCaller();
const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
let n = 0;
const proj = (extra: Record<string, unknown> = {}) =>
  createProject(db, { title: `Waiting project ${++n}`, owner: "Owner", status: "active", target_date: day(300), ...extra }, SYS);
const row = async (id: string) => (await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>())!;
/** A check-back date that has passed since it was set. */
const setUntil = (id: string, until: string) => db.prepare("UPDATE workpackage SET waiting_until = ? WHERE id = ?").bind(until, id).run();

const TODAY = "2026-05-10";
/** status, end date, check-back date, paused, late on 2026-05-10 */
const CASES: Array<[string, string | null, string | null, boolean, boolean]> = [
  ["waiting", "2026-05-01", "2026-05-11", true, false],
  ["waiting", "2026-05-01", "2027-01-01", true, false],
  ["waiting", "2026-05-01", "2026-05-10", false, true],
  ["waiting", "2026-05-01", "2026-05-09", false, true],
  ["waiting", "2026-05-01", null, false, true],
  ["waiting", "2026-05-10", "2026-05-11", true, false],
  ["waiting", "2026-05-10", null, false, false],
  ["waiting", null, "2026-05-11", true, false],
  ["todo", "2026-05-01", "2026-05-11", false, true],
  ["doing", "2026-05-01", "2026-05-11", false, true],
  ["review", "2026-05-01", "2026-05-11", false, true],
  ["blocked", "2026-05-01", "2026-05-11", false, true],
  ["done", "2026-05-01", "2026-05-11", false, false],
  ["dropped", "2026-05-01", "2026-05-11", false, false],
];

describe("one rule: paused work is not late", () => {
  it.each(CASES)("%s, end %s, until %s: paused %s, late %s", async (status, end_date, waiting_until, paused, late) => {
    const wp = { code: "W1", title: "W", status, end_date, waiting_until };
    expect(isPaused(wp, TODAY)).toBe(paused);

    const sql = await db
      .prepare(`SELECT ${pausedSql("w")} AS p FROM (SELECT ? AS status, ? AS waiting_until) w`)
      .bind(TODAY, status, waiting_until)
      .first<{ p: number }>();
    expect(sql!.p).toBe(paused ? 1 : 0);

    const facts: HealthFacts = {
      status: "active",
      target_date: null,
      milestones: [],
      workpackages: [wp],
      high_risks: [],
      stale: false,
      days_since_activity: 0,
    };
    const kinds = (f: HealthFacts, days: number) => projectHealth(f, TODAY, { wp_late_days: days, gate_soon_days: 2 })!.reasons.map((r) => r.kind);
    expect(kinds(facts, 0).includes("wp_late")).toBe(late);
    // Second reason of a late project: any late work package counts, whatever the threshold.
    expect(kinds({ ...facts, target_date: "2026-05-09" }, 100)).toEqual(late ? ["target_passed", "wp_late"] : ["target_passed"]);

    expect(lateness(end_date, status, new Date(`${TODAY}T23:00:00Z`), { until: waiting_until }).late).toBe(late);
  });

  it("milestones and the target date are never paused", () => {
    const health = projectHealth(
      {
        status: "active",
        target_date: "2026-05-01",
        milestones: [{ code: null, title: "M", due_date: "2026-05-02", reached: false, gate: true, decided: false }],
        workpackages: [{ code: "W1", title: "W", status: "waiting", end_date: "2026-05-01", waiting_until: "2026-06-01" }],
        high_risks: [],
        stale: false,
        days_since_activity: 0,
      },
      TODAY,
    )!;
    expect(health.state).toBe("late");
    expect(health.reasons.map((r) => r.kind)).toEqual(["target_passed", "milestone_overdue"]);
  });
});

/** Both write paths: create or update one work package, return its stored row. */
type Write = (projectId: string, fields: Record<string, unknown>) => Promise<WorkpackageRow>;
const PATHS: Array<[string, Write]> = [
  ["upsert_workpackage", async (projectId, fields) => row((await upsertWorkpackage(db, projectId, fields, SYS)).id)],
  ["apply_changes", async (projectId, fields) => row(String((await applyChanges(db, projectId, [{ op: "wp", ...fields }], SYS)).ops[0].id))],
];

describe.each(PATHS)("write rule: %s", (_name, write) => {
  it("takes today or later with status waiting, on create and on update", async () => {
    const p = await proj();
    const w = await write(p.id, { title: "a", status: "waiting", waiting_reason: "parts", waiting_until: day(0) });
    expect(w).toMatchObject({ status: "waiting", waiting_reason: "parts", waiting_until: day(0) });
    expect((await write(p.id, { id: w.id, waiting_until: day(9) })).waiting_until).toBe(day(9));
    expect((await write(p.id, { id: w.id, waiting_until: "" })).waiting_until).toBeNull();
    const t = await write(p.id, { title: "b" });
    expect(await write(p.id, { id: t.id, status: "waiting", waiting_until: day(1) })).toMatchObject({ status: "waiting", waiting_until: day(1) });
  });

  it("refuses a past day and any status but waiting", async () => {
    const p = await proj();
    const past = { status: 400, message: expect.stringContaining("today or later") };
    const notWaiting = { status: 400, message: expect.stringContaining("needs status waiting") };
    await expect(write(p.id, { title: "a", status: "waiting", waiting_until: day(-1) })).rejects.toMatchObject(past);
    await expect(write(p.id, { title: "a", waiting_until: day(5) })).rejects.toMatchObject(notWaiting);
    const w = await write(p.id, { title: "b", status: "waiting", waiting_until: day(5) });
    await expect(write(p.id, { id: w.id, waiting_until: day(-1) })).rejects.toMatchObject(past);
    await expect(write(p.id, { id: w.id, status: "doing", waiting_until: day(5) })).rejects.toMatchObject(notWaiting);
    expect(await row(w.id)).toMatchObject({ status: "waiting", waiting_until: day(5), version: w.version });
  });

  it("a stored date that has passed stays valid, sent again or left out; another past one is refused", async () => {
    const p = await proj();
    const w = await write(p.id, { title: "a", status: "waiting", waiting_until: day(5) });
    await setUntil(w.id, day(-3));
    expect(await write(p.id, { id: w.id, title: "a2" })).toMatchObject({ title: "a2", waiting_until: day(-3) });
    expect(await write(p.id, { id: w.id, title: "a3", waiting_until: day(-3) })).toMatchObject({ title: "a3", waiting_until: day(-3) });
    await expect(write(p.id, { id: w.id, waiting_until: day(-2) })).rejects.toMatchObject({ status: 400 });
  });

  it("every status but waiting clears the date", async () => {
    const p = await proj();
    const exits: Array<Record<string, unknown>> = [
      { status: "todo" },
      { status: "doing" },
      { status: "review", review_check_md: "look at it" },
      { status: "blocked", blocked_by: "ext:x" },
      { status: "done" },
      { status: "dropped", drop_reason: "not needed" },
    ];
    for (const exit of exits) {
      const w = await write(p.id, { title: `x ${exit.status}`, status: "waiting", waiting_reason: "parts", waiting_until: day(5) });
      expect(await write(p.id, { id: w.id, ...exit }), String(exit.status)).toMatchObject({ status: exit.status, waiting_reason: null, waiting_until: null });
    }
  });

  it("dropping the parent clears it on the dropped sub-work packages", async () => {
    const p = await proj();
    const top = await write(p.id, { title: "top" });
    const sub = await write(p.id, { title: "sub", parent_id: top.id, status: "waiting", waiting_until: day(5) });
    await write(p.id, { id: top.id, status: "dropped", drop_reason: "not needed" });
    expect(await row(sub.id)).toMatchObject({ status: "dropped", waiting_until: null });
  });
});

describe("log_progress and move", () => {
  it("progress 100 finishes the work package and clears the date; less keeps both", async () => {
    const p = await proj();
    const w = await upsertWorkpackage(db, p.id, { title: "a", status: "waiting", waiting_reason: "parts", waiting_until: day(5) }, SYS);
    await logProgress(db, { project_id: p.id, workpackage_id: w.id, summary: "some", progress: 40 }, SYS);
    expect(await row(w.id)).toMatchObject({ status: "waiting", progress: 40, waiting_reason: "parts", waiting_until: day(5) });
    await logProgress(db, { project_id: p.id, workpackage_id: w.id, summary: "all", progress: 100 }, SYS);
    expect(await row(w.id)).toMatchObject({ status: "done", progress: 100, waiting_reason: null, waiting_until: null });
  });

  it("moving to another project keeps the date", async () => {
    const [a, b] = [await proj(), await proj()];
    const w = await upsertWorkpackage(db, a.id, { title: "a", status: "waiting", waiting_until: day(5) }, SYS);
    await moveWorkpackages(db, a.id, b.id, [w.id], SYS);
    expect(await row(w.id)).toMatchObject({ project_id: b.id, status: "waiting", waiting_until: day(5) });
  });
});

describe("reads", () => {
  it("outline, summary count, briefing and health leave a paused work package out until its day", async () => {
    const p = await proj();
    const w = await upsertWorkpackage(
      db,
      p.id,
      { title: "Paused", code: "W1", status: "waiting", waiting_reason: "parts", start_date: day(-40), end_date: day(-20), waiting_until: day(5) },
      SYS,
    );
    const read = async () => {
      const detail = await getProjectDetail(db, p.id, SYS);
      const outline = shapeProjectDetail(detail, { view: "outline" }) as any;
      const summary = shapeProjectDetail(detail, { view: "summary" }) as any;
      return {
        overdue: outline.workpackages[0].overdue,
        until: outline.workpackages[0].waiting_until,
        count: summary.counts.overdue,
        briefing: / 1 overdue/.test(await getBriefing(db, p.id, undefined, SYS)),
        state: (await healthByProject(db, day(0), [p.id])).get(p.id)!.state,
      };
    };
    expect(await read()).toEqual({ overdue: false, until: day(5), count: 0, briefing: false, state: "on_track" });
    await setUntil(w.id, day(0));
    expect(await read()).toEqual({ overdue: true, until: day(0), count: 1, briefing: true, state: "at_risk" });
  });

  it("a briefing row names the date", () => {
    const base = { code: "W1", title: "Parts", status: "waiting", progress: 0, owner: null, end_date: null, overdue: false };
    expect(rowLine({ ...base, waiting_reason: "vendor", waiting_until: "2027-02-01" })).toBe("- W1 Parts | waiting 0% | waiting: vendor | until 2027-02-01");
    expect(rowLine({ ...base, waiting_reason: "vendor" })).toBe("- W1 Parts | waiting 0% | waiting: vendor");
  });

  it("the work package lists carry the date", async () => {
    const person = await upsertPerson(db, { name: "Wanda Waiter", email: "wanda@example.com" }, SYS);
    const p = await proj({ owner: "wanda@example.com" });
    await upsertWorkpackage(db, p.id, { title: "a", status: "waiting", end_date: day(-1), waiting_until: day(5) }, SYS);
    const lists = [
      await upcomingWorkpackages(db, { project_id: p.id }),
      await openWorkpackages(db, { project_id: p.id }),
      await mineWorkpackages(db, person.id, { project_id: p.id }),
    ];
    for (const list of lists) expect(list.map((w) => w.waiting_until)).toEqual([day(5)]);
  });
});
