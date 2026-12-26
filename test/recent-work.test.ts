// last_work on the project list: newest event of a person or agent in the last 7 days.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { testCaller } from "./helpers";
import { createProject, listProjects } from "../src/data/projects";
import { sendBackWorkpackage, upsertWorkpackage } from "../src/data/workpackages";
import { mcpApiHandler } from "../src/mcp/server";
import type { Env } from "../src/types";

const db = env.DB;
const SYS = testCaller();
let n = 0;

const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();

/** A project whose own creation events are removed, so only the events a test adds count. */
async function project(): Promise<string> {
  const p = await createProject(db, { title: `Recent work ${++n}`, owner: "Owner" }, SYS);
  await db.prepare("DELETE FROM event WHERE project_id = ?").bind(p.id).run();
  return p.id;
}
const event = (projectId: string, actor: string, ts: string) =>
  db
    .prepare("INSERT INTO event (ts, actor, project_id, entity, entity_id, action) VALUES (?, ?, ?, 'project', ?, 'update')")
    .bind(ts, actor, projectId, projectId)
    .run();
const lastWork = async (id: string) => (await listProjects(db)).find((c) => c.id === id)!.last_work;

describe("last_work", () => {
  it("is null without events and with only the session-end hook or system writes", async () => {
    const id = await project();
    expect(await lastWork(id)).toBeNull();
    await event(id, "hook:claude-code", ago(1));
    await event(id, "system", ago(1));
    expect(await lastWork(id)).toBeNull();
  });

  it.each(["user:user@example.com", "mcp:Claude", "webhook:github"])("counts %s", async (actor) => {
    const id = await project();
    const ts = ago(2);
    await event(id, actor, ts);
    await event(id, "hook:claude-code", ago(1));
    expect(await lastWork(id)).toBe(ts);
  });

  it("ignores events older than 7 days and takes the newest one", async () => {
    const id = await project();
    await event(id, "user:user@example.com", ago(8));
    expect(await lastWork(id)).toBeNull();
    const newest = ago(1);
    await event(id, "mcp:Claude", newest);
    await event(id, "mcp:Claude", ago(3));
    expect(await lastWork(id)).toBe(newest);
  });

  it("counts a send-back from review", async () => {
    const id = await project();
    const w = await upsertWorkpackage(db, id, { title: "Item", status: "review", review_check_md: "Compare the page." }, SYS);
    await db.prepare("DELETE FROM event WHERE project_id = ?").bind(id).run();
    expect(await lastWork(id)).toBeNull();
    await sendBackWorkpackage(db, w.id, "The total is wrong.", testCaller({ actor: "user:user@example.com" }));
    const sent = await db.prepare("SELECT ts FROM event WHERE project_id = ? AND action = 'send_back'").bind(id).first<{ ts: string }>();
    expect(await lastWork(id)).toBe(sent!.ts);
  });

  it("keeps projects apart", async () => {
    const a = await project();
    const b = await project();
    const [ta, tb] = [ago(1), ago(4)];
    await event(a, "mcp:Claude", ta);
    await event(b, "mcp:Claude", tb);
    expect([await lastWork(a), await lastWork(b)]).toEqual([ta, tb]);
  });

  it("is not part of the MCP list_projects result", async () => {
    const id = await project();
    await db.prepare("UPDATE project SET status = 'active' WHERE id = ?").bind(id).run();
    await event(id, "mcp:Claude", ago(1));
    const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
    ctx.props = { email: "user@example.com", clientName: "Claude" };
    const res = await mcpApiHandler.fetch(
      new Request("https://tracker.test/mcp", {
        method: "POST",
        headers: {
          Host: "tracker.test",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_projects", arguments: {} } }),
      }),
      env as unknown as Env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    const text = await res.text();
    const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
    const rows = JSON.parse(JSON.parse(line).result.content[0].text);
    const list = Array.isArray(rows) ? rows : rows.projects;
    const row = list.find((r: { id: string }) => r.id === id);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("last_work");
  });
});
