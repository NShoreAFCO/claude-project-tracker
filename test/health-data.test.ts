// Health on the dashboard routes: the loader, the REST fields, and in MCP only the portfolio summary's grouping.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { upsertMilestone } from "../src/data/milestones";
import { upsertRisk } from "../src/data/risks";
import { ensureUserPerson } from "../src/data/persons";
import { healthByProject, healthReasonText, healthReasonTexts } from "../src/data/health";
import { mcpApiHandler } from "../src/mcp/server";
import type { Env } from "../src/types";

const db = env.DB;
const A = testCaller({ actor: "test" });
let n = 0;
const uniq = (s: string) => `${s} ${++n}`;
const TODAY = "2026-10-26";
const proj = async (extra: Record<string, unknown> = {}) =>
  (await createProject(db, { title: uniq("Health"), owner: "Owner", target_date: "2099-01-01", ...extra }, A)).id;
const sql = (q: string, ...b: unknown[]) =>
  db
    .prepare(q)
    .bind(...b)
    .run();

beforeAll(installTestKeys);

describe("healthByProject", () => {
  it("overdue milestone: late, with the milestone as first reason", async () => {
    const p = await proj();
    await upsertMilestone(db, p, { title: "Prototype", due_date: "2026-10-20" }, A);
    const h = (await healthByProject(db, TODAY, [p])).get(p);
    expect(h?.state).toBe("late");
    expect(h?.reasons[0]).toMatchObject({ kind: "milestone_overdue", title: "Prototype", days: 6 });
  });

  it("on-hold project: on_hold; done project: null", async () => {
    const hold = await proj();
    await sql("UPDATE project SET status = 'on_hold' WHERE id = ?", hold);
    const done = await proj();
    await sql("UPDATE project SET status = 'done' WHERE id = ?", done);
    const map = await healthByProject(db, TODAY, [hold, done]);
    expect(map.get(hold)).toEqual({ state: "on_hold", reasons: [{ kind: "on_hold" }] });
    expect(map.get(done)).toBeNull();
  });

  it("loads all live projects when no ids are given, and skips deleted ones", async () => {
    const live = await proj();
    const gone = await proj();
    await sql("UPDATE project SET deleted_at = ? WHERE id = ?", "2026-10-01T00:00:00.000Z", gone);
    const map = await healthByProject(db, TODAY);
    expect(map.has(live)).toBe(true);
    expect(map.has(gone)).toBe(false);
    expect((await healthByProject(db, TODAY, [])).size).toBe(0);
  });

  it("high risk, blocked work package and late work package make the project at risk", async () => {
    const risky = await proj();
    await upsertRisk(db, risky, { title: "Supplier loss", probability: 4, impact: 4 }, A);
    const blocked = await proj();
    await upsertWorkpackage(db, blocked, { title: "Stuck", status: "blocked", blocked_by: "x" }, A);
    const slow = await proj();
    await upsertWorkpackage(db, slow, { title: "Slow", status: "doing", end_date: "2026-10-10" }, A);
    const map = await healthByProject(db, TODAY, [risky, blocked, slow]);
    expect(map.get(risky)?.state).toBe("at_risk");
    expect(map.get(risky)?.reasons[0]).toMatchObject({ kind: "high_risk", score: 16 });
    expect(map.get(blocked)?.reasons[0]).toMatchObject({ kind: "wp_blocked", title: "Stuck" });
    expect(map.get(slow)?.reasons[0]).toMatchObject({ kind: "wp_late", days: 16 });
  });

  it("a reached gate without a decision due soon is at risk; a decided one is not", async () => {
    const open = await proj();
    const decided = await proj();
    for (const p of [open, decided]) {
      const g = await upsertMilestone(db, p, { title: "Gate", gate: true, due_date: "2026-10-27" }, A);
      await sql("UPDATE milestone SET reached_at = ? WHERE id = ?", "2026-10-20T10:00:00.000Z", g.id);
      if (p === decided)
        await sql(
          "INSERT INTO decision (id, project_id, milestone_id, decision, decided_by, decided_at, actor, created_at) VALUES (?, ?, ?, 'go', 'test', ?, 'test', ?)",
          `d-${g.id}`,
          p,
          g.id,
          "2026-10-21T10:00:00.000Z",
          "2026-10-21T10:00:00.000Z",
        );
    }
    const map = await healthByProject(db, TODAY, [open, decided]);
    expect(map.get(open)?.state).toBe("at_risk");
    expect(map.get(open)?.reasons[0]).toMatchObject({ kind: "gate_due" });
    expect(map.get(decided)?.state).toBe("on_track");
  });

  it("soft-deleted milestone, work package and risk do not count", async () => {
    const p = await proj();
    const m = await upsertMilestone(db, p, { title: "Gone", due_date: "2026-10-01" }, A);
    const w = await upsertWorkpackage(db, p, { title: "GoneWp", status: "blocked", blocked_by: "x" }, A);
    const r = await upsertRisk(db, p, { title: "GoneRisk", probability: 4, impact: 4 }, A);
    const before = (await healthByProject(db, TODAY, [p])).get(p);
    expect(before?.state).toBe("late");
    const at = "2026-10-02T00:00:00.000Z";
    await sql("UPDATE milestone SET deleted_at = ? WHERE id = ?", at, m.id);
    await sql("UPDATE workpackage SET deleted_at = ? WHERE id = ?", at, w.id);
    await sql("UPDATE risk SET deleted_at = ? WHERE id = ?", at, r.id);
    const after = (await healthByProject(db, TODAY, [p])).get(p);
    expect(after?.state).toBe("on_track");
    expect(JSON.stringify(after)).not.toMatch(/Gone/);
  });

  it("an active project without progress for stale_days is stalled when it has open work", async () => {
    const p = await proj();
    await upsertWorkpackage(db, p, { title: "Open", status: "todo" }, A);
    await sql("UPDATE project SET last_progress_at = ?, created_at = ? WHERE id = ?", "2026-09-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z", p);
    const h = (await healthByProject(db, TODAY, [p])).get(p);
    expect(h?.state).toBe("stalled");
    expect(h?.reasons[0]).toEqual({ kind: "no_activity", days: 55 });
  });
});

describe("healthReasonText", () => {
  it("gives the short English reason texts and cuts long titles to 40 characters", () => {
    const long = "L".repeat(60);
    expect(healthReasonText({ kind: "milestone_overdue", code: null, title: "M2 Beta", gate: false, days: 5 })).toBe("M2 Beta overdue 5d");
    expect(healthReasonText({ kind: "milestone_overdue", code: "G1", title: "Gate", gate: true, days: 2 })).toBe("gate G1 overdue 2d");
    expect(healthReasonText({ kind: "target_passed", date: "2026-10-01", days: 3 })).toBe("target passed 3d");
    expect(healthReasonText({ kind: "high_risk", title: long, score: 16 })).toBe(`risk ${"L".repeat(39)}… score 16`);
    expect(healthReasonText({ kind: "wp_blocked", code: "WP2", title: "Stuck" })).toBe("WP2 blocked");
    expect(healthReasonText({ kind: "gate_due", code: null, title: "G1", due_date: "2026-10-28", days: 2 })).toBe("gate G1 due in 2d");
    expect(healthReasonText({ kind: "wp_late", code: null, title: "Slow", days: 16 })).toBe("Slow late 16d");
    expect(healthReasonText({ kind: "no_activity", days: 21 })).toBe("no activity 21d");
    expect(healthReasonText({ kind: "no_activity", days: null })).toBe("no activity");
    expect(healthReasonText({ kind: "on_hold" })).toBeNull();
    expect(healthReasonText({ kind: "next_milestone", code: null, title: "M3", due_date: null })).toBeNull();
  });

  it("healthReasonTexts: none for on track and on hold, at most three otherwise", () => {
    const r = { kind: "target_passed" as const, date: "2026-10-01", days: 1 };
    expect(healthReasonTexts({ state: "on_track", reasons: [{ kind: "next_milestone", code: null, title: "M", due_date: null }] })).toEqual([]);
    expect(healthReasonTexts({ state: "on_hold", reasons: [{ kind: "on_hold" }] })).toEqual([]);
    expect(healthReasonTexts({ state: "late", reasons: [r, r, r, r] })).toHaveLength(3);
  });
});

describe("REST health field", () => {
  it("project list cards and project detail carry health", async () => {
    const p = await proj();
    await upsertMilestone(db, p, { title: "Old", due_date: "2000-01-01" }, A);
    const jwt = await userJwt();
    const list = (await (await call("/api/projects", { jwt })).json()) as Array<{ id: string; health: unknown }>;
    const card = list.find((x) => x.id === p);
    expect(card?.health).toMatchObject({ state: "late" });
    const detail = (await (await call(`/api/projects/${p}`, { jwt })).json()) as { project: { id: string }; health: unknown };
    expect(detail.project.id).toBe(p);
    expect(detail.health).toMatchObject({ state: "late" });
  });

  it("a viewer's project list and detail carry the same health as an editor's", async () => {
    const addr = "health-viewer@example.com";
    const envOverride = { ALLOWED_EMAILS: `user@example.com,${addr}` };
    const person = await ensureUserPerson(db, addr);
    await sql("UPDATE person SET access_role = 'viewer' WHERE id = ?", person.id);
    const p = await proj();
    await upsertMilestone(db, p, { title: "Old", due_date: "2000-01-01" }, A);
    type Card = { id: string; health: unknown };
    const read = async (email: string) => {
      const jwt = await userJwt(email);
      const list = (await (await call("/api/projects", { jwt, envOverride })).json()) as Card[];
      const detail = (await (await call(`/api/projects/${p}`, { jwt, envOverride })).json()) as { health: unknown };
      return { card: list.find((x) => x.id === p), detail };
    };
    const editor = await read("user@example.com");
    const viewer = await read(addr);
    expect(viewer.card?.health).toMatchObject({ state: "late" });
    expect(viewer.card?.health).toEqual(editor.card?.health);
    expect(viewer.detail.health).toEqual(editor.detail.health);
  });

  it("a closed project has health null", async () => {
    const p = await proj();
    await sql("UPDATE project SET status = 'done' WHERE id = ?", p);
    const detail = (await (await call(`/api/projects/${p}`, { jwt: await userJwt() })).json()) as { health: unknown };
    expect(detail.health).toBeNull();
  });
});

describe("MCP results: health only in the portfolio summary", () => {
  let id = 0;
  async function tool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
    ctx.props = { email: "user@example.com", clientName: "Claude Test" };
    const res = await mcpApiHandler.fetch(
      new Request("https://tracker.test/mcp", {
        method: "POST",
        headers: {
          Host: "tracker.test",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
      }),
      env as Env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    const body = await res.text();
    const json = body.startsWith("{")
      ? JSON.parse(body)
      : JSON.parse(
          body
            .split("\n")
            .find((l) => l.startsWith("data: "))!
            .slice(6),
        );
    return JSON.parse(json.result.content[0].text);
  }

  it("list_projects and get_project have no health key; get_portfolio_summary groups it", async () => {
    const p = await proj();
    await upsertMilestone(db, p, { title: "Old", due_date: "2000-01-01" }, A);
    const listed = (await tool("list_projects", {})) as Array<Record<string, unknown>>;
    const card = listed.find((x) => x.id === p)!;
    expect(card).toBeDefined();
    expect("health" in card).toBe(false);
    const detail = (await tool("get_project", { id: p, view: "full" })) as Record<string, unknown>;
    expect(JSON.stringify(detail)).not.toContain('"health"');
    const summary = (await tool("get_portfolio_summary", {})) as { health: { late?: Array<{ id: string }> } };
    expect(summary.health.late?.map((e) => e.id)).toContain(p);
  });
});
