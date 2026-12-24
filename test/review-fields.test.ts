// Migration 0009: reviewer, review_check_md, review_command and waiting_until on work packages, and who never gets the command.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { errorResponse } from "../src/api/rest";
import { buildSnapshot } from "../src/audit/export";
import { applyChanges } from "../src/data/apply-changes";
import { deleteEntity, purgeEntity } from "../src/data/entities";
import { ensureUserPerson, upsertPerson } from "../src/data/persons";
import { createProject, getProjectDetail } from "../src/data/projects";
import { ConflictError } from "../src/data/util";
import { listWorkpackagesOut, upsertWorkpackage } from "../src/data/workpackages";
import { mcpApiHandler } from "../src/mcp/server";
import type { Env, Role, WorkpackageRow } from "../src/types";

const db = env.DB;
const SYS = testCaller();
const VIEWER = "rev-viewer@example.com";
const EDITOR = "rev-editor@example.com";
const envOverride = { ALLOWED_EMAILS: ["user@example.com", VIEWER, EDITOR].join(",") };
/** In every review_command of the redaction tests, so one search finds any leak. */
const SECRET = "zz-secret-cmd";
let n = 0;
const proj = (owner = "Owner") => createProject(db, { title: `Review project ${++n}`, owner }, SYS);
const row = async (id: string) => (await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>())!;
const eventsOf = async (id: string) =>
  (await db.prepare("SELECT action, summary, diff_json FROM event WHERE entity_id = ? ORDER BY id").bind(id).all<{ action: string; summary: string; diff_json: string }>()).results;

async function setRole(addr: string, role: Role): Promise<void> {
  const p = await ensureUserPerson(db, addr);
  await db.prepare("UPDATE person SET access_role = ? WHERE id = ?").bind(role, p.id).run();
}
const rest = async (addr: string, method: string, path: string, body?: unknown) =>
  call(path, {
    method,
    jwt: await userJwt(addr),
    envOverride,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function mcp(addr: string, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
  const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
  ctx.props = { email: addr, clientName: "Claude" };
  const res = await mcpApiHandler.fetch(
    new Request("https://tracker.test/mcp", {
      method: "POST",
      headers: {
        Host: "tracker.test",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    { ...env, ...envOverride } as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  const line = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((l) => l.startsWith("data: "))!
        .slice(6);
  const result = JSON.parse(line).result as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: result.isError, text: result.content[0].text };
}

beforeAll(async () => {
  await installTestKeys();
  await setRole(VIEWER, "viewer");
  await setRole(EDITOR, "editor");
  await upsertPerson(db, { name: "Rita Reviewer", email: "rita@example.com" }, SYS);
  await upsertPerson(db, { name: "Same Name", email: "same1@example.com" }, SYS);
  await upsertPerson(db, { name: "Same Name", email: "same2@example.com" }, SYS);
});

describe("migration 0009", () => {
  it("adds four empty columns to a filled database; an insert that does not name them still works", async () => {
    const p = await proj();
    const cols = ["reviewer_person_id", "review_check_md", "review_command", "waiting_until"];
    for (const c of cols) await db.prepare(`ALTER TABLE workpackage DROP COLUMN ${c}`).run();
    const insert = (id: string) =>
      db
        .prepare(
          "INSERT INTO workpackage (id, project_id, title, status, waiting_reason, progress, created_at, updated_at) VALUES (?, ?, 'Old', 'waiting', 'parts', 30, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .bind(id, p.id)
        .run();
    await insert("mig-before");
    const before = await row("mig-before");
    expect(before).not.toHaveProperty("review_command");
    const mig = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0009"))!;
    for (const q of mig.queries) await db.prepare(q).run();
    const none = Object.fromEntries(cols.map((c) => [c, null]));
    expect(await row("mig-before")).toEqual({ ...before, ...none });
    await insert("mig-after");
    expect(await row("mig-after")).toMatchObject({ status: "waiting", ...none });
  });
});

/** Both write paths: create or update one work package, return its stored row. */
type Write = (projectId: string, fields: Record<string, unknown>) => Promise<WorkpackageRow>;
const PATHS: Array<[string, Write]> = [
  ["upsert_workpackage", async (projectId, fields) => row((await upsertWorkpackage(db, projectId, fields, SYS)).id)],
  ["apply_changes", async (projectId, fields) => row(String((await applyChanges(db, projectId, [{ op: "wp", ...fields }], SYS)).ops[0].id))],
];

describe.each(PATHS)("input checks: %s", (_name, write) => {
  it("review_check_md: text up to 4000 characters, empty is null", async () => {
    const p = await proj();
    const w = await write(p.id, { title: "a", review_check_md: "- open the page\n- compare" });
    expect(w.review_check_md).toBe("- open the page\n- compare");
    expect((await write(p.id, { id: w.id, review_check_md: "x".repeat(4000) })).review_check_md).toHaveLength(4000);
    await expect(write(p.id, { id: w.id, review_check_md: "x".repeat(4001) })).rejects.toMatchObject({ status: 400 });
    await expect(write(p.id, { id: w.id, review_check_md: 5 })).rejects.toMatchObject({ status: 400 });
    expect((await write(p.id, { id: w.id, review_check_md: " \n" })).review_check_md).toBeNull();
  });

  it("review_command: one visible line of up to 500 characters after trimming", async () => {
    const p = await proj();
    const w = await write(p.id, { title: "b", review_command: "  npm test -- --run \"ä ö\"  " });
    expect(w.review_command).toBe('npm test -- --run "ä ö"');
    expect((await write(p.id, { id: w.id, review_command: ` ${"x".repeat(500)} ` })).review_command).toHaveLength(500);
    await expect(write(p.id, { id: w.id, review_command: "x".repeat(501) })).rejects.toMatchObject({ status: 400 });
    // line feed, carriage return, tab, NUL, escape, DEL, NEL, line and paragraph separator, bidi controls, zero width space
    const hidden = [0x0a, 0x0d, 0x09, 0x00, 0x1b, 0x7f, 0x85, 0x2028, 0x2029, 0x061c, 0x200e, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069, 0x200b];
    // fillers, combining grapheme joiner, Khmer inherent vowel, Mongolian and other variation selectors, blank Braille pattern
    hidden.push(0x3164, 0x115f, 0x1160, 0xffa0, 0x034f, 0x17b4, 0x180b, 0xfe0f, 0xe0100, 0x2800);
    // spaces: no-break, Ogham, em, narrow no-break, mathematical, ideographic
    hidden.push(0xa0, 0x1680, 0x2003, 0x202f, 0x205f, 0x3000);
    for (const c of hidden)
      await expect(write(p.id, { id: w.id, review_command: `echo a${String.fromCodePoint(c)}rm b` }), c.toString(16)).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining("one line without control characters, invisible characters or spaces other than the plain space"),
      });
    await expect(write(p.id, { id: w.id, review_command: ["ls"] })).rejects.toMatchObject({ status: 400 });
    expect((await row(w.id)).review_command).toHaveLength(500);
    expect((await write(p.id, { id: w.id, review_command: "" })).review_command).toBeNull();
  });

  it("waiting_until: only null for now, a wrong day is named as such", async () => {
    const p = await proj();
    const w = await write(p.id, { title: "c", waiting_until: null });
    expect(w.waiting_until).toBeNull();
    for (const bad of ["2027-02-30", "soon", 5]) await expect(write(p.id, { id: w.id, waiting_until: bad })).rejects.toThrow(/YYYY-MM-DD/);
    await expect(write(p.id, { id: w.id, waiting_until: "2027-02-28" })).rejects.toMatchObject({ status: 400 });
  });

  it("reviewer: id, email or full name; no initials, unknown or ambiguous is refused", async () => {
    const p = await proj();
    const rita = (await db.prepare("SELECT id FROM person WHERE email = 'rita@example.com'").first<{ id: string }>())!.id;
    const w = await write(p.id, { title: "d", reviewer: "Rita Reviewer" });
    expect(w.reviewer_person_id).toBe(rita);
    expect((await write(p.id, { id: w.id, reviewer: null })).reviewer_person_id).toBeNull();
    expect((await write(p.id, { id: w.id, reviewer: "RITA@example.com" })).reviewer_person_id).toBe(rita);
    expect((await write(p.id, { id: w.id, reviewer: "" })).reviewer_person_id).toBeNull();
    expect((await write(p.id, { id: w.id, reviewer: rita })).reviewer_person_id).toBe(rita);
    for (const bad of ["RR", "Nobody Known", "Same Name", 7]) await expect(write(p.id, { id: w.id, reviewer: bad })).rejects.toMatchObject({ status: 400 });
    expect((await row(w.id)).reviewer_person_id).toBe(rita);
    const out = (await listWorkpackagesOut(db, p.id)).find((x) => x.id === w.id)!;
    expect(out.reviewer).toEqual({ person_id: rita, name: "Rita Reviewer", initials: "RR" });
  });

  it("the event says that the command changed, never its value", async () => {
    const p = await proj();
    const w = await write(p.id, { title: "e", review_command: `run ${SECRET} 1` });
    await write(p.id, { id: w.id, review_command: `run ${SECRET} 2` });
    await write(p.id, { id: w.id, review_command: null });
    expect((await row(w.id)).review_command).toBeNull();
    const evs = await eventsOf(w.id);
    expect(JSON.stringify(evs)).not.toContain(SECRET);
    expect(evs.map((e) => JSON.parse(e.diff_json).review_command)).toEqual([
      [null, "[changed]"],
      ["[changed]", "[changed]"],
      ["[changed]", null],
    ]);
  });
});

describe("MCP and REST", () => {
  it("round trip; get_project wp shows the fields, summary and outline do not", async () => {
    const p = await proj();
    const up = await mcp(EDITOR, "upsert_workpackage", {
      project_id: p.id,
      title: "m",
      code: "M1",
      reviewer: "rita@example.com",
      review_check_md: "zz-check-note",
      review_command: `run ${SECRET}`,
      waiting_until: null,
    });
    expect(up.isError).toBeFalsy();
    const own = JSON.parse((await mcp(EDITOR, "get_project", { id: p.id, wp: "M1" })).text).workpackage;
    expect(own).toMatchObject({ review_check_md: "zz-check-note", review_command: `run ${SECRET}`, reviewer: { name: "Rita Reviewer" } });
    for (const view of ["summary", "outline"]) {
      const t = (await mcp(EDITOR, "get_project", { id: p.id, view })).text;
      expect(t).not.toContain(SECRET);
      expect(t).not.toContain("zz-check-note");
      expect(t).not.toContain("reviewer");
    }
    const ops = await mcp(EDITOR, "apply_changes", { project_id: p.id, ops: [{ op: "wp", wp_code: "M1", review_command: "run b" }] });
    expect(ops.isError).toBeFalsy();
    expect((await rest(EDITOR, "PATCH", `/api/workpackages/${own.id}`, { project_id: p.id, review_command: "a\nb" })).status).toBe(400);
    const ok = await rest(EDITOR, "PATCH", `/api/workpackages/${own.id}`, { project_id: p.id, review_command: "run c" });
    expect(await ok.json()).toMatchObject({ review_command: "run c", reviewer: { name: "Rita Reviewer" } });
  });
});

describe("review_command never reaches viewers", () => {
  let pid = "";
  let parent = "";
  let child = "";
  beforeAll(async () => {
    // The viewer owns the project, so the "my work" feeds return it too.
    pid = (await proj(VIEWER)).id;
    parent = (await upsertWorkpackage(db, pid, { title: "Parent", code: "P1", review_command: `run ${SECRET} p` }, SYS)).id;
    child = (await upsertWorkpackage(db, pid, { title: "Child", code: "C1", parent_id: parent, progress: 100, review_command: `run ${SECRET} c` }, SYS)).id;
    await upsertWorkpackage(db, pid, { id: child, review_command: `run ${SECRET} c2` }, SYS);
  });

  it("work package list and project tree: editors get it, viewers do not", async () => {
    for (const path of [`/api/workpackages?project_id=${pid}`, `/api/projects/${pid}`]) {
      expect(await (await rest(EDITOR, "GET", path)).text(), path).toContain(SECRET);
      const res = await rest(VIEWER, "GET", path);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text, path).toContain("Child");
      // The key; an event summary may name the changed field.
      expect(text, path).not.toContain('"review_command"');
      expect(text, path).not.toContain(SECRET);
    }
    const viewer = testCaller({ role: "viewer", channel: "dashboard" });
    expect(JSON.stringify((await getProjectDetail(db, pid, viewer)).workpackages)).not.toContain(SECRET);
    expect(JSON.stringify(await listWorkpackagesOut(db, pid, viewer))).not.toContain(SECRET);
  });

  it("other REST reads", async () => {
    const paths = [
      "/api/projects",
      `/api/events?project_id=${pid}`,
      `/api/me/recent?project_id=${pid}`,
      `/api/workpackages/ready?project_id=${pid}`,
      `/api/workpackages/mine?project_id=${pid}`,
      `/api/workpackages/open?project_id=${pid}`,
      `/api/workpackages/upcoming?project_id=${pid}`,
      `/api/delete-preview?kind=workpackage&id=${parent}`,
      `/api/projects/${pid}/report?format=md`,
      `/api/context/bundle?project_id=${pid}&workpackage_id=${child}`,
    ];
    for (const path of paths) {
      const res = await rest(VIEWER, "GET", path);
      expect(res.status, path).toBe(200);
      const text = await res.text();
      expect(text, path).not.toContain(SECRET);
      expect(text, path).not.toContain('"review_command"');
    }
    expect(await (await rest(VIEWER, "GET", `/api/search?q=${SECRET}`)).json()).toEqual([]);
  });

  it("ready to close returns its own columns only, also to editors", async () => {
    await db.prepare("UPDATE person SET access_role = 'editor' WHERE email = ?").bind(VIEWER).run();
    const list = (await (await rest(VIEWER, "GET", `/api/workpackages/ready?project_id=${pid}`)).json()) as Array<{ id: string }>;
    await db.prepare("UPDATE person SET access_role = 'viewer' WHERE email = ?").bind(VIEWER).run();
    expect(list.map((w) => w.id)).toContain(child);
    expect(JSON.stringify(list)).not.toContain(SECRET);
  });

  it("MCP reads", async () => {
    const reads: Array<[string, Record<string, unknown>]> = [
      ["get_project", { id: pid, wp: "C1" }],
      ["get_project", { id: pid, view: "full" }],
      ["get_briefing", { project_id: pid, wp_code: "C1" }],
      ["get_context_bundle", { project_id: pid, workpackage_id: child }],
      ["list_my_workpackages", { project_id: pid }],
    ];
    for (const [tool, args] of reads) {
      const r = await mcp(VIEWER, tool, args);
      expect(r.isError, tool).toBeFalsy();
      expect(r.text, tool).not.toContain(SECRET);
    }
    expect((await mcp(EDITOR, "get_project", { id: pid, wp: "C1" })).text).toContain(SECRET);
  });

  it("a 409 body leaves it out of `current` for viewers; other details stay", async () => {
    const e = new ConflictError("version conflict", await row(child));
    const viewer = testCaller({ role: "viewer", channel: "dashboard" });
    const slim = (await errorResponse(e, viewer).json()) as { current: Record<string, unknown> };
    expect(slim.current).toMatchObject({ id: child, title: "Child" });
    expect(slim.current).not.toHaveProperty("review_command");
    expect(JSON.stringify(await errorResponse(e, testCaller({ role: "editor" })).json())).toContain(SECRET);
    expect(await errorResponse(new ConflictError("x", null), viewer).json()).toMatchObject({ current: null });
    // A viewer's write is refused before any row is read.
    const res = await rest(VIEWER, "PATCH", `/api/workpackages/${child}`, { project_id: pid, title: "x", expected_version: 1 });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(SECRET);
  });

  it("snapshot export has no command for anyone, but the other review fields", async () => {
    await upsertWorkpackage(db, pid, { id: child, review_check_md: "zz-check-exported" }, SYS);
    const snap = await buildSnapshot(db);
    expect(snap).toContain("zz-check-exported");
    expect(snap).not.toContain("review_command");
    expect(snap).not.toContain(SECRET);
  });

  it("trash list, delete and purge events (with the sub-work packages' rows)", async () => {
    await deleteEntity(db, "workpackage", parent, SYS);
    const trash = await (await rest(VIEWER, "GET", "/api/trash")).text();
    expect(trash).toContain(parent);
    expect(trash).not.toContain(SECRET);
    await purgeEntity(db, "workpackage", parent, SYS, new Date(Date.now() + 3650 * 86_400_000));
    const evs = await eventsOf(parent);
    expect(evs.map((e) => e.action)).toEqual(expect.arrayContaining(["delete", "purge"]));
    const purged = JSON.parse(evs.find((e) => e.action === "purge")!.diff_json);
    expect(purged.review_command).toEqual(["[redacted]", null]);
    expect(purged.purged_children[0].workpackages[0]).toMatchObject({ id: child, title: "Child" });
    const all = await db.prepare("SELECT COUNT(*) AS n FROM event WHERE diff_json LIKE ?1 OR summary LIKE ?1").bind(`%${SECRET}%`).first<{ n: number }>();
    expect(all!.n).toBe(0);
  });
});
