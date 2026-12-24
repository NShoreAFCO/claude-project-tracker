// my_review_ids on the REST project detail, and what the panel and the tree mark make of it.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { ensureUserPerson } from "../src/data/persons";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { mcpApiHandler } from "../src/mcp/server";
import type { Env, Role } from "../src/types";
// @ts-expect-error plain browser module without types
import { pipFor } from "../public/js/my-pip.js";
// @ts-expect-error plain browser module without types
import { statusColumns } from "../public/js/status-panel.js";

const db = env.DB;
const SYS = testCaller();
const REVIEWER = "ids-reviewer@example.com";
const OWNER = "ids-owner@example.com";
const DM = "ids-dm@example.com";
const VIEWER = "ids-viewer@example.com";
const EMAILS = [REVIEWER, OWNER, DM, VIEWER].join(",");
const ids: Record<string, string> = {};
let n = 0;

beforeAll(async () => {
  await installTestKeys();
  const roles: Array<[string, Role]> = [
    [REVIEWER, "editor"],
    [OWNER, "editor"],
    [DM, "decider"],
    [VIEWER, "viewer"],
  ];
  for (const [email, role] of roles) {
    ids[email] = (await ensureUserPerson(db, email)).id;
    await db.prepare("UPDATE person SET access_role = ? WHERE id = ?").bind(role, ids[email]).run();
  }
});

/** A project with one work package "a" in review, checked by `reviewer`; its free-text owner keeps the ownership mark out. */
async function inReview(reviewer: string) {
  const p = await createProject(db, { title: `Ids project ${Date.now()}-${++n}`, owner: OWNER, decision_maker: DM }, SYS);
  const id = `${p.id}-a`;
  await upsertWorkpackage(db, p.id, { id, title: "a", owner: "Somebody else", status: "review", review_check_md: "check", reviewer }, SYS);
  return { pid: p.id, id };
}

/** The detail as `email` gets it, with what the page shows for that person. */
async function seenBy(pid: string, email: string) {
  const res = await call(`/api/projects/${pid}`, { jwt: await userJwt(email), envOverride: { ALLOWED_EMAILS: EMAILS } });
  const d = (await res.json()) as any;
  const me = { id: ids[email] };
  return {
    named: d.my_review_ids as string[],
    panel: statusColumns(d, { me, today: "2026-12-24" }).waiting.map((e: any) => e.id) as string[],
    pip: pipFor(d.workpackages[0], me.id, new Set(d.my_review_ids)) as string | null,
  };
}

const nothing = { named: [], panel: [], pip: null };
const waits = (id: string) => ({ named: [id], panel: [id], pip: "own" });

describe("my_review_ids on the project detail", () => {
  it("names the reviewer's review, and nobody else's", async () => {
    const { pid, id } = await inReview(REVIEWER);
    expect(await seenBy(pid, REVIEWER)).toEqual(waits(id));
    expect(await seenBy(pid, OWNER)).toEqual(nothing);
    expect(await seenBy(pid, DM)).toEqual(nothing);
  });

  it("gives a review without a reviewer to the owner and the decision maker", async () => {
    const { pid, id } = await inReview(REVIEWER);
    await db.prepare("UPDATE workpackage SET reviewer_person_id = NULL WHERE id = ?").bind(id).run();
    expect(await seenBy(pid, OWNER)).toEqual(waits(id));
    expect(await seenBy(pid, DM)).toEqual(waits(id));
    expect(await seenBy(pid, REVIEWER)).toEqual(nothing);
  });

  it("passes over a stored reviewer who may not write", async () => {
    const { pid, id } = await inReview(VIEWER);
    expect(await seenBy(pid, VIEWER)).toEqual(nothing);
    expect(await seenBy(pid, OWNER)).toEqual(waits(id));
    expect(await seenBy(pid, DM)).toEqual(waits(id));
  });

  it("names nothing in a closed project", async () => {
    const { pid } = await inReview(REVIEWER);
    for (const status of ["done", "abandoned"]) {
      await db.prepare("UPDATE project SET status = ? WHERE id = ?").bind(status, pid).run();
      expect(await seenBy(pid, REVIEWER)).toEqual(nothing);
    }
  });

  it("is in no MCP result", async () => {
    const { pid } = await inReview(REVIEWER);
    let rpc = 0;
    for (const args of [{ id: pid, view: "full" }, { id: pid }]) {
      const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
      ctx.props = { email: REVIEWER, clientName: "Claude Test" };
      const res = await mcpApiHandler.fetch(
        new Request("https://tracker.test/mcp", {
          method: "POST",
          headers: {
            Host: "tracker.test",
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2025-06-18",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name: "get_project", arguments: args } }),
        }),
        { ...env, ALLOWED_EMAILS: EMAILS } as Env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      const text = await res.text();
      expect(text).toContain(pid);
      expect(text).not.toContain("my_review_ids");
    }
  });
});
