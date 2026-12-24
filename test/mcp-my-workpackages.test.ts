import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { myOpenLeaves } from "../src/data/portfolio";
import { mcpApiHandler } from "../src/mcp/server";
import type { Env } from "../src/types";

let id = 0;
async function rpc(method: string, params: Record<string, unknown> = {}): Promise<any> {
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
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    }),
    env as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  return text.startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
}
const call = async (name: string, args: Record<string, unknown>) => (await rpc("tools/call", { name, arguments: args })).result;
const data = async (name: string, args: Record<string, unknown>): Promise<any> => {
  const r = await call(name, args);
  expect(r.isError, r.content?.[0]?.text).toBeFalsy();
  return JSON.parse(r.content[0].text);
};

/** The listed rows of one project. */
const mine = async (projectId: string, extra: Record<string, unknown> = {}): Promise<any[]> =>
  (await data("list_my_workpackages", { project_id: projectId, ...extra })).workpackages;
const titles = async (projectId: string, extra: Record<string, unknown> = {}) => (await mine(projectId, extra)).map((w) => w.title).sort();
const project = async (title: string, extra: Record<string, unknown> = {}): Promise<string> =>
  (await data("create_project", { title, ...extra })).id;
const wp = async (project_id: string, title: string, extra: Record<string, unknown> = {}): Promise<string> =>
  (await data("upsert_workpackage", { project_id, title, ...extra })).id;
const me = async (): Promise<string> => {
  const row = await (env as Env).DB.prepare("SELECT id FROM person WHERE email = ?").bind("user@example.com").first<{ id: string }>();
  return row!.id;
};
const other = async (name: string): Promise<string> => (await data("upsert_person", { name })).id;

describe("MCP list_my_workpackages", () => {
  it("nothing open: the list is there and empty", async () => {
    const r = await call("list_my_workpackages", {});
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toBe('{"workpackages":[]}');
  });

  it("lists own leaves, not parents, finished work or work of others", async () => {
    const someone = await other("Mine Someone");
    const p = await project("Mine leaves");
    await wp(p, "unassigned in my project");
    await wp(p, "assigned to me", { owner: await me() });
    const parent = await wp(p, "parent");
    await wp(p, "child", { parent_id: parent });
    await wp(p, "finished", { status: "done" });
    await wp(p, "of another person", { owner: someone });
    await wp(p, "free-text owner", { owner: "Some Contractor" });
    expect(await titles(p)).toEqual(["assigned to me", "child", "unassigned in my project"]);

    const theirs = await project("Mine theirs", { owner: someone });
    await wp(theirs, "unassigned elsewhere");
    expect(await titles(theirs)).toEqual([]);
  });

  it("lists a work package whose sub-work packages are all dropped", async () => {
    const p = await project("Mine dropped subs");
    const parent = await wp(p, "was a parent");
    await wp(p, "dropped child", { parent_id: parent, status: "dropped", drop_reason: "not needed" });
    expect(await titles(p)).toEqual(["was a parent"]);
  });

  it("assigned_only keeps what is assigned to me, also in another person's project", async () => {
    const theirs = await project("Mine assigned elsewhere", { owner: await other("Mine Owner") });
    await wp(theirs, "given to me", { owner: await me() });
    expect(await titles(theirs)).toEqual(["given to me"]);
    expect(await titles(theirs, { assigned_only: true })).toEqual(["given to me"]);

    const own = await project("Mine assigned only");
    await wp(own, "unassigned");
    expect(await titles(own, { assigned_only: true })).toEqual([]);
  });

  it("returns every field with its type, nearest end date first", async () => {
    const p = await project("Mine full row");
    await wp(p, "no date");
    const dated = await wp(p, "Dated", { code: "C1", end_date: "2099-03-01", human: true });
    const rows = await mine(p);
    expect(rows[0]).toStrictEqual({
      id: dated,
      project_id: p,
      project_title: "Mine full row",
      code: "C1",
      title: "Dated",
      status: "todo",
      end_date: "2099-03-01",
      human: true,
      verification: "none",
      locked: false,
    });
    expect(rows[1].title).toBe("no date");
    expect(rows[1]).not.toHaveProperty("end_date");
  });

  it("keeps paused work in the list, with its check-back date", async () => {
    const p = await project("Mine paused");
    await wp(p, "paused", { status: "waiting", end_date: "2026-01-05", waiting_until: "2099-01-01" });
    await wp(p, "waiting without a date", { status: "waiting" });
    const rows = await mine(p);
    expect(rows.map((w) => [w.title, w.waiting_until])).toEqual([
      ["paused", "2099-01-01"],
      ["waiting without a date", undefined],
    ]);
    expect(rows[1]).not.toHaveProperty("waiting_until");
  });

  it("leaves out work in an abandoned or done project", async () => {
    for (const status of ["abandoned", "done"]) {
      const p = await project(`Mine ${status}`);
      await wp(p, "open work");
      expect(await titles(p)).toEqual(["open work"]);
      await (env as Env).DB.prepare("UPDATE project SET status = ? WHERE id = ?").bind(status, p).run();
      expect(await titles(p)).toEqual([]);
    }
  });

  it("marks work below a gate-locked work package as locked", async () => {
    const p = await project("Mine gated");
    const behind = await wp(p, "behind the gate");
    await wp(p, "below", { parent_id: behind });
    await wp(p, "free");
    await data("upsert_milestone", { project_id: p, title: "Go", gate: true, unlocks: [behind] });
    const locked = Object.fromEntries((await mine(p)).map((w) => [w.title, w.locked]));
    expect(locked).toStrictEqual({ below: true, free: false });
  });

  it("reports the gate lock only: a milestone not reached yet that is no gate does not set it", async () => {
    const p = await project("Mine behind a milestone");
    const need = await wp(p, "needed first");
    const next = await wp(p, "comes after");
    await data("upsert_milestone", { project_id: p, title: "Ready", requires: [need], unlocks: [next] });
    const locked = Object.fromEntries((await mine(p)).map((w) => [w.title, w.locked]));
    expect(locked).toStrictEqual({ "needed first": false, "comes after": false });
  });

  it("refuses an unknown project and a login without a person", async () => {
    const r = await call("list_my_workpackages", { project_id: "no-such" });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text)).toEqual({ error: "not_found", message: "project no-such not found" });
    await expect(myOpenLeaves((env as Env).DB, null)).rejects.toMatchObject({ status: 403 });
  });
});
