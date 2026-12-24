// progress_plan: where progress should be today; sent by the REST project routes only.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { computeWpProgress, progressPlan } from "../src/data/progress";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { mcpApiHandler } from "../src/mcp/server";
import type { Env, WorkpackageRow } from "../src/types";

const TODAY = "2026-10-26";
const PAST = "2026-10-25";
const FUTURE = "2026-11-30";

const wp = (id: string, end_date: string | null, extra: Partial<WorkpackageRow> = {}) =>
  ({ id, parent_id: null, status: "todo", progress: 0, weight: 1, end_date, ...extra }) as WorkpackageRow;
const plan = (...wps: WorkpackageRow[]) => progressPlan(wps, TODAY);

describe("progressPlan", () => {
  it("weights leaves that should be finished", () => {
    expect(plan(wp("a", PAST, { weight: 3 }), wp("b", FUTURE))).toBe(75);
    expect(plan(wp("a", PAST), wp("b", FUTURE), wp("c", FUTURE))).toBe(33.3);
  });
  it("counts an end date of today as not yet due", () => {
    expect(plan(wp("a", TODAY))).toBe(0);
  });
  it("rolls up nested work packages by their weights, ignoring the parent's own end date", () => {
    const wps = [
      wp("p", PAST, { weight: 2 }),
      wp("p1", PAST, { parent_id: "p" }),
      wp("p2", FUTURE, { parent_id: "p", weight: 3 }),
      wp("q", PAST, { weight: 2 }),
    ];
    expect(plan(...wps)).toBe(62.5);
  });
  it("leaves out an undated leaf, weight included", () => {
    expect(plan(wp("a", PAST), wp("b", null, { weight: 9 }))).toBe(100);
  });
  it("leaves out a parent with nothing dated below it", () => {
    const wps = [wp("p", PAST, { weight: 9 }), wp("p1", null, { parent_id: "p" }), wp("a", FUTURE)];
    expect(plan(...wps)).toBe(0);
  });
  it("ignores dropped items and treats a parent with only dropped children as a leaf", () => {
    expect(plan(wp("a", PAST), wp("x", FUTURE, { status: "dropped", weight: 9 }))).toBe(100);
    const wps = [wp("p", PAST), wp("p1", FUTURE, { parent_id: "p", status: "dropped" })];
    expect(plan(...wps)).toBe(100);
  });
  it("is null when nothing is dated, when there is nothing, and for manual progress", () => {
    expect(plan(wp("a", null))).toBeNull();
    expect(plan()).toBeNull();
    expect(progressPlan([wp("a", PAST)], TODAY, "manual")).toBeNull();
  });
  it("leaves the effective progress as it was, also for zero weights", () => {
    const wps = [wp("p", null, { progress: 30 }), wp("p1", null, { parent_id: "p", weight: 0, progress: 80 })];
    expect(computeWpProgress(wps).get("p")).toBe(30);
  });
});

describe("progress_plan on the project routes", () => {
  const db = env.DB;
  const A = testCaller({ actor: "test" });
  let dated = "";
  let manual = "";
  beforeAll(async () => {
    await installTestKeys();
    dated = (await createProject(db, { title: "Plan mark", owner: "Owner" }, A)).id;
    await upsertWorkpackage(db, dated, { title: "Over", end_date: "2000-01-01" }, A);
    await upsertWorkpackage(db, dated, { title: "Ahead", end_date: "2099-01-01" }, A);
    manual = (await createProject(db, { title: "Plan manual", owner: "Owner" }, A)).id;
    await upsertWorkpackage(db, manual, { title: "Over", end_date: "2000-01-01" }, A);
    await db.prepare("UPDATE project SET progress_mode = 'manual', progress_manual = 30 WHERE id = ?").bind(manual).run();
  });

  const get = async <T>(path: string) => (await (await call(path, { jwt: await userJwt() })).json()) as T;

  it("is on the list and on the detail, null for manual progress", async () => {
    const cards = await get<Array<{ id: string; progress_plan: number | null }>>("/api/projects");
    expect(cards.find((c) => c.id === dated)!.progress_plan).toBe(50);
    expect(cards.find((c) => c.id === manual)!.progress_plan).toBeNull();
    expect((await get<{ progress_plan: number | null }>(`/api/projects/${dated}`)).progress_plan).toBe(50);
    expect((await get<{ progress_plan: number | null }>(`/api/projects/${manual}`)).progress_plan).toBeNull();
  });

  it("is in no MCP result", async () => {
    await db.prepare("UPDATE project SET status = 'active' WHERE id = ?").bind(dated).run();
    let id = 0;
    const tool = async (name: string, args: Record<string, unknown>) => {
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
      return res.text();
    };
    for (const text of [
      await tool("list_projects", {}),
      await tool("get_project", { id: dated, view: "full" }),
      await tool("get_project", { id: dated }),
    ]) {
      expect(text).toContain(dated);
      expect(text).not.toContain("progress_plan");
    }
  });
});
