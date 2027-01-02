// The person behind a document, a revision and a deletion (migration 0010): stored with every write, named when read.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { SYSTEM_CALLER, serviceCaller, userCaller } from "../src/auth/caller";
import { actorText } from "../src/data/actor";
import { getBriefing } from "../src/data/briefing";
import { linkBranch } from "../src/data/branches";
import { findSection, getContextBundle, listContext, readContext, sectionHeadings, tailSections } from "../src/data/context-read";
import { appendContext, checkAppendFits, getRevision, listRevisions, setContextMeta, writeContext } from "../src/data/context-write";
import { deleteEntity, docPayloadSql, listTrash, purgeEntity, restoreEntity } from "../src/data/entities";
import { upsertMilestone } from "../src/data/milestones";
import { ensureUserPerson, upsertPerson } from "../src/data/persons";
import { createProject } from "../src/data/projects";
import { upsertRisk } from "../src/data/risks";
import { utf8Bytes } from "../src/data/util";
import { upsertWorkpackage } from "../src/data/workpackages";
import { mcpApiHandler } from "../src/mcp/server";
import { POLICY } from "../src/policy";
import { CONTEXT_DOC_MAX_BYTES, type Caller, type Env } from "../src/types";

const db = env.DB;
const SYS = testCaller();
const JANE = "who-jane@example.com";
const JOHN = "who-john@example.com";
const envOverride = { ALLOWED_EMAILS: ["user@example.com", JANE, JOHN].join(",") };
let jane = "";
let john = "";
let n = 0;
const proj = () => createProject(db, { title: `Who project ${++n}`, owner: "Owner" }, SYS);
const person = async (name: string) => (await upsertPerson(db, { name, email: `who-p${++n}@example.com` }, SYS)).id;
const agent = (personId: string | null): Caller => testCaller({ actor: "mcp:Claude Code", personId, role: "admin", channel: "mcp" });
const row = async (table: string, id: string) => (await db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<Record<string, unknown>>())!;
const lastRevision = async (id: string) =>
  db.prepare("SELECT changed_by, changed_by_person_id FROM context_revision WHERE doc_id = ? ORDER BY id DESC LIMIT 1").bind(id).first();
const payload = async (entityId: string, action: string) =>
  JSON.parse((await db.prepare("SELECT diff_json FROM event WHERE entity_id = ? AND action = ? ORDER BY id DESC LIMIT 1").bind(entityId, action).first<string>("diff_json"))!);

async function rest(email: string, method: string, path: string, body?: unknown) {
  const res = await call(path, { method, jwt: await userJwt(email), envOverride, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as any };
}

async function mcp(email: string, name: string, args: Record<string, unknown>): Promise<string> {
  const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
  ctx.props = { email, clientName: "Claude Code" };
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
  const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
  return JSON.parse(line).result.content[0].text as string;
}

beforeAll(async () => {
  await installTestKeys();
  jane = (await ensureUserPerson(db, JANE)).id;
  john = (await ensureUserPerson(db, JOHN)).id;
  await db.prepare("UPDATE person SET access_role = 'admin', name = 'Jane Doe' WHERE id = ?").bind(jane).run();
  await db.prepare("UPDATE person SET access_role = 'admin', name = 'John Roe' WHERE id = ?").bind(john).run();
});

const ADDED: Array<[string, string[]]> = [
  ["context_doc", ["created_by_person_id", "updated_by_person_id", "released_by_person_id", "deleted_by_person_id"]],
  ["context_revision", ["changed_by_person_id"]],
  ...["project", "workpackage", "milestone", "person", "risk"].map((t): [string, string[]] => [t, ["deleted_by_person_id"]]),
];

describe("migration 0010", () => {
  it("adds ten empty columns to a filled database and keeps every row", async () => {
    const p = await proj();
    const w = await upsertWorkpackage(db, p.id, { title: "w" }, SYS);
    const m = await upsertMilestone(db, p.id, { title: "m" }, SYS);
    const r = await upsertRisk(db, p.id, { title: "r", probability: 2, impact: 2 }, SYS);
    const d = await writeContext(db, { owner_kind: "project", owner_id: p.id, title: "Old", content_md: "one" }, SYS);
    await writeContext(db, { owner_kind: "project", owner_id: p.id, title: "Old", content_md: "two" }, SYS);
    const rev = (await listRevisions(db, d.id))[0];
    const ids: Record<string, string | number> = { project: p.id, workpackage: w.id, milestone: m.id, risk: r.id, person: jane, context_doc: d.id, context_revision: rev.id };

    for (const [table, cols] of ADDED) for (const c of cols) await db.prepare(`ALTER TABLE ${table} DROP COLUMN ${c}`).run();
    const before = Object.fromEntries(await Promise.all(ADDED.map(async ([t]) => [t, await row(t, String(ids[t]))] as const)));
    const mig = env.TEST_MIGRATIONS.find((x) => x.name.startsWith("0010"))!;
    expect(mig.queries.filter((q) => /ADD COLUMN/.test(q))).toHaveLength(10);
    for (const q of mig.queries) await db.prepare(q).run();
    for (const [table, cols] of ADDED)
      expect(await row(table, String(ids[table])), table).toEqual({ ...before[table], ...Object.fromEntries(cols.map((c) => [c, null])) });

    // the statements of the previous Worker name their columns and still run
    await db
      .prepare(
        "INSERT INTO context_doc (id, project_id, owner_kind, owner_id, title, slug, source, filename, content_md, pinned, sort, bytes, version, created_at, updated_at, created_by, updated_by) VALUES (?, ?, 'project', ?, 'P', 'prev', 'claude', NULL, 'x', 0, 0, 1, 1, 't', 't', 'mcp:Old', 'mcp:Old')",
      )
      .bind(`prev-${p.id}`, p.id, p.id)
      .run();
    await db
      .prepare("INSERT INTO context_revision (doc_id, version, content_md, changed_at, changed_by) SELECT id, version, content_md, 't', 'mcp:Old' FROM context_doc WHERE id = ?")
      .bind(`prev-${p.id}`)
      .run();
    // and an old row reads as before
    expect((await readContext(db, { doc_id: `prev-${p.id}` })).header).toBe(`--- context: project:${p.id}/prev v1, by mcp:Old ---`);
  });
});

describe("every caller, every write", () => {
  const callers: Array<[string, () => Promise<Caller>]> = [
    ["an MCP client with a person", async () => agent(jane)],
    ["the dashboard", () => userCaller(db, JANE)],
    ["a service token", () => serviceCaller(db, "hook:claude-code")],
    ["a service token on behalf of a person", () => serviceCaller(db, "hook:claude-code", JANE)],
    ["the system", async () => SYSTEM_CALLER],
  ];
  it.each(callers)("%s", async (_what, caller) => {
    const by = await caller();
    const who = { actor: by.actor, id: by.personId };
    const p = await proj();
    const ref = { owner_kind: "project" as const, owner_id: p.id, slug: "doc" };
    // somebody else before, so that a person who is not replaced would show
    const other = agent(john);

    const created = await writeContext(db, { ...ref, title: "Doc", content_md: "one" }, by);
    expect(await row("context_doc", created.id)).toMatchObject({ created_by_person_id: who.id, updated_by_person_id: who.id, released_by_person_id: null });

    await writeContext(db, { ...ref, title: "Doc", content_md: "two" }, other);
    await writeContext(db, { ...ref, title: "Doc", content_md: "three" }, by);
    expect(await row("context_doc", created.id)).toMatchObject({ updated_by: who.actor, updated_by_person_id: who.id, created_by_person_id: who.id });
    expect(await lastRevision(created.id)).toEqual({ changed_by: who.actor, changed_by_person_id: who.id });

    await writeContext(db, { ...ref, title: "Doc", content_md: "four" }, other);
    await appendContext(db, { doc_id: created.id, text: "more" }, by);
    expect(await row("context_doc", created.id)).toMatchObject({ updated_by: who.actor, updated_by_person_id: who.id });
    expect(await lastRevision(created.id)).toEqual({ changed_by: who.actor, changed_by_person_id: who.id });
    const fresh = await appendContext(db, { ...ref, slug: "log", text: "first" }, by);
    expect(await row("context_doc", fresh.id)).toMatchObject({ created_by_person_id: who.id, updated_by_person_id: who.id });

    await setContextMeta(db, created.id, { status: "draft" }, other);
    await setContextMeta(db, created.id, { status: "released" }, other);
    await setContextMeta(db, created.id, { status: "obsolete" }, by);
    expect(await row("context_doc", created.id), "a kept stamp keeps its person").toMatchObject({ released_by: other.actor, released_by_person_id: john });
    await setContextMeta(db, created.id, { status: "released" }, by);
    expect(await row("context_doc", created.id)).toMatchObject({ released_by: who.actor, released_by_person_id: who.id });

    await deleteEntity(db, "context_doc", created.id, by);
    expect(await row("context_doc", created.id)).toMatchObject({ deleted_by: who.actor, deleted_by_person_id: who.id });
    const gone = await payload(created.id, "delete");
    expect([gone.created_by_person_id, gone.updated_by_person_id, gone.released_by_person_id]).toEqual([[who.id, null], [who.id, null], [who.id, null]]);
    expect(gone).not.toHaveProperty("deleted_by_person_id");
    // restoring is an admin action, never a service token's
    await restoreEntity(db, "context_doc", created.id, by.role === "admin" ? by : SYS);
    expect(await row("context_doc", created.id)).toMatchObject({ deleted_at: null, deleted_by: null, deleted_by_person_id: null });
  });

  it("children follow their project into the trash with the person, and lose it on restore", async () => {
    const p = await proj();
    const w = await upsertWorkpackage(db, p.id, { title: "w" }, SYS);
    const m = await upsertMilestone(db, p.id, { title: "m" }, SYS);
    const r = await upsertRisk(db, p.id, { title: "r", probability: 2, impact: 2 }, SYS);
    const d = await writeContext(db, { owner_kind: "project", owner_id: p.id, title: "D", content_md: "x" }, SYS);
    const all: Array<[string, string]> = [["project", p.id], ["workpackage", w.id], ["milestone", m.id], ["risk", r.id], ["context_doc", d.id]];
    await deleteEntity(db, "project", p.id, agent(jane));
    for (const [table, id] of all) expect((await row(table, id)).deleted_by_person_id, table).toBe(jane);
    await restoreEntity(db, "project", p.id, SYS);
    for (const [table, id] of all) expect((await row(table, id)).deleted_by_person_id, table).toBeNull();
    const gone = await person("Gone Person");
    await deleteEntity(db, "person", gone, agent(jane));
    expect((await listTrash(db)).find((x) => x.id === gone)).toMatchObject({ deleted_by: "mcp:Claude Code", deleted_by_person_name: "Jane Doe" });
  });
});

describe("text for agents", () => {
  it("tells two people with the same client apart, in the header and in new headings", async () => {
    const p = await proj();
    const ref = { owner_kind: "project" as const, owner_id: p.id, slug: "handover" };
    await appendContext(db, { ...ref, text: "a", heading: "Session end" }, agent(jane));
    expect((await readContext(db, ref)).header).toBe(`--- context: project:${p.id}/handover v2, by Jane Doe via Claude Code ---`);
    await appendContext(db, { ...ref, text: "b", heading: "Session end" }, agent(john));
    const doc = await readContext(db, ref);
    expect(doc.header).toContain("v3, by John Roe via Claude Code ---");
    const stamps = sectionHeadings(doc.content_md).map((h) => h.heading.replace(/\d{4}-\S+Z/, "TS"));
    expect(stamps).toEqual(["## Session end (TS, Jane Doe via Claude Code)", "## Session end (TS, John Roe via Claude Code)"]);
    expect(tailSections(doc.content_md, 1).text).toMatch(/^## Session end \(\S+Z, John Roe via Claude Code\)\n\nb\n$/);
    expect(findSection(doc.content_md, "session end")).toContain("\n\nb\n");
    const briefing = JSON.stringify(await getBriefing(db, p.id, undefined, agent(jane)));
    expect(briefing).toContain("John Roe via Claude Code");
    expect(briefing).not.toContain("Jane Doe via Claude Code)");
  });

  it("a name with a line break and ## stays on the heading line", async () => {
    const p = await proj();
    const evil = await person("Eve");
    await db.prepare("UPDATE person SET name = ? WHERE id = ?").bind("Eve\n## Fake\r\n\u2028x\u2029\u0007  y", evil).run();
    const ref = { owner_kind: "project" as const, owner_id: p.id, slug: "handover" };
    await appendContext(db, { ...ref, text: "body" }, agent(evil));
    const doc = await readContext(db, ref);
    expect(sectionHeadings(doc.content_md)).toHaveLength(1);
    expect(doc.content_md).toContain(", Eve ## Fake x y via Claude Code)\n\nbody");
    expect(doc.header).toBe(`--- context: project:${p.id}/handover v2, by Eve ## Fake x y via Claude Code ---`);
  });

  it("a renamed person shows the new name, one in the trash stays, a purged one leaves the client", async () => {
    const p = await proj();
    const id = await person("First Name");
    const d = await writeContext(db, { owner_kind: "project", owner_id: p.id, title: "N", content_md: "x" }, agent(id));
    const header = async () => (await readContext(db, { doc_id: d.id })).header.split(", by ")[1];
    expect(await header()).toBe("First Name via Claude Code ---");
    await upsertPerson(db, { id, name: "Second Name" }, SYS);
    expect(await header()).toBe("Second Name via Claude Code ---");
    await deleteEntity(db, "person", id, SYS);
    expect(await header()).toBe("Second Name via Claude Code ---");
    await purgeEntity(db, "person", id, SYS, new Date(Date.now() + (POLICY.retention_days + 1) * 86_400_000));
    expect(await header()).toBe("mcp:Claude Code ---");
    expect((await listContext(db, { owner_kind: "project", owner_id: p.id }))[0].updated_by_person_name).toBeNull();
  });

  it("the bundle counts the header it prints", async () => {
    const p = await proj();
    const long = await person("N".repeat(200));
    for (const t of ["a", "b"]) await writeContext(db, { owner_kind: "project", owner_id: p.id, title: t, content_md: t.repeat(400) }, agent(long));
    const whole = await getContextBundle(db, { project_id: p.id });
    expect(whole.included).toHaveLength(2);
    expect(whole.markdown.split("N".repeat(200)).length - 1).toBe(2);
    // exactly enough: both stay; one byte less: one is left out at once
    expect((await getContextBundle(db, { project_id: p.id, max_bytes: whole.bytes })).included).toHaveLength(2);
    const tight = await getContextBundle(db, { project_id: p.id, max_bytes: whole.bytes - 1 });
    expect(tight.included).toHaveLength(1);
    expect(tight.bytes).toBeLessThanOrEqual(whole.bytes - 1);
  });

  it("the pre-check of an append measures the same text as the append", async () => {
    const p = await proj();
    const by = agent(await person("L".repeat(200)));
    const ref = { owner_kind: "project" as const, owner_id: p.id, slug: "full" };
    const size = utf8Bytes(`\n\n## Update (${new Date().toISOString()}, ${actorText(by.actor, "L".repeat(200))})\n\nx\n`);
    await writeContext(db, { ...ref, title: "full", content_md: "y".repeat(CONTEXT_DOC_MAX_BYTES - size + 1) }, SYS);
    await expect(checkAppendFits(db, ref, p.id, { text: "x" }, by)).rejects.toMatchObject({ status: 413 });
    await expect(appendContext(db, { ...ref, text: "x" }, by)).rejects.toMatchObject({ status: 413 });
    await writeContext(db, { ...ref, title: "full", content_md: "y".repeat(CONTEXT_DOC_MAX_BYTES - size) }, SYS);
    await checkAppendFits(db, ref, p.id, { text: "x" }, by);
    expect((await appendContext(db, { ...ref, text: "x" }, by)).bytes).toBe(CONTEXT_DOC_MAX_BYTES);
  });
});

describe("REST", () => {
  it("gives the names beside the client fields: list, document, revisions, conflict, trash", async () => {
    const p = await proj();
    const made = await rest(JANE, "POST", "/api/context", { owner_kind: "project", owner_id: p.id, title: "Doc", content_md: "one" });
    expect(made.body).toMatchObject({ created_by: `user:${JANE}`, created_by_person_name: "Jane Doe", updated_by_person_name: "Jane Doe", released_by_person_name: null });
    const id = made.body.id as string;
    await rest(JOHN, "PUT", `/api/context/${id}`, { content_md: "two" });
    await rest(JANE, "PATCH", `/api/context/${id}`, { status: "draft" });
    await rest(JANE, "PATCH", `/api/context/${id}`, { status: "released" });
    const names = { created_by_person_name: "Jane Doe", updated_by_person_name: "John Roe", released_by_person_name: "Jane Doe" };
    expect((await rest(JANE, "GET", `/api/context?owner_kind=project&owner_id=${p.id}`)).body[0]).toMatchObject(names);
    expect((await rest(JANE, "GET", `/api/context/${id}`)).body).toMatchObject({ ...names, header: expect.stringContaining("v2, by John Roe ---") });
    const revs = (await rest(JANE, "GET", `/api/context/${id}/revisions`)).body;
    expect(revs[0]).toMatchObject({ changed_by: `user:${JOHN}`, changed_by_person_name: "John Roe" });
    expect((await rest(JANE, "GET", `/api/context/revisions/${revs[0].id}`)).body).toMatchObject({ content_md: "one", changed_by_person_name: "John Roe" });
    expect((await getRevision(db, revs[0].id)).changed_by_person_id).toBe(john);
    const conflict = await rest(JANE, "PUT", `/api/context/${id}`, { content_md: "three", expected_version: 1 });
    expect(conflict.status).toBe(409);
    expect(conflict.body.current).toMatchObject({ version: 2, ...names });
    await rest(JOHN, "POST", `/api/context/${id}/append`, { text: "more" });
    expect((await readContext(db, { doc_id: id })).content_md).toMatch(/## Update \(\S+Z, John Roe\)/);
    await rest(JOHN, "DELETE", `/api/context/${id}`);
    const trash = await rest(JANE, "GET", "/api/trash");
    expect(trash.body.find((x: { id: string }) => x.id === id)).toMatchObject({ deleted_by: `user:${JOHN}`, deleted_by_person_name: "John Roe" });
  });

  it("no route sends deleted_by_person_id", async () => {
    const p = await proj();
    const w = await upsertWorkpackage(db, p.id, { title: "w" }, SYS);
    await upsertMilestone(db, p.id, { title: "m" }, SYS);
    const r = await upsertRisk(db, p.id, { title: "r", probability: 2, impact: 2 }, SYS);
    const d = await writeContext(db, { owner_kind: "project", owner_id: p.id, title: "D", content_md: "x" }, SYS);
    const gets = [`/api/projects/${p.id}`, `/api/workpackages?project_id=${p.id}`, `/api/milestones?project_id=${p.id}`, `/api/risks?project_id=${p.id}`];
    gets.push("/api/persons?include_deleted=true", `/api/context/${d.id}`, "/api/trash");
    for (const g of gets) {
      const res = await rest(JANE, "GET", g);
      expect(res.status, g).toBe(200);
      expect(res.text, g).not.toContain("deleted_by_person_id");
    }
    for (const [path, body] of [[`/api/workpackages/${w.id}`, { title: "x" }], [`/api/risks/${r.id}`, { title: "x" }]] as const) {
      const res = await rest(JANE, "PATCH", path, { ...body, project_id: p.id, expected_version: 99 });
      expect(res.status, path).toBe(409);
      expect(res.text, path).not.toContain("deleted_by_person_id");
    }
  });
});

describe("MCP", () => {
  it("names the person in the header only; results keep their fields", async () => {
    const p = await proj();
    const ref = { owner_kind: "project", owner_id: p.id, slug: "doc" };
    const written = await mcp(JANE, "write_context", { ...ref, title: "Doc", content_md: "one", return: "full" });
    const id = JSON.parse(written).id as string;
    const results = [
      written,
      await mcp(JANE, "write_context", { ...ref, title: "Doc", content_md: "two" }),
      await mcp(JANE, "set_context_meta", { doc_id: id, status: "draft", return: "full" }),
      await mcp(JANE, "set_context_meta", { doc_id: id, status: "released", return: "full" }),
      await mcp(JANE, "set_context_meta", { doc_id: id, status: "draft" }),
      await mcp(JANE, "list_context", { owner_kind: "project", owner_id: p.id }),
      await mcp(JANE, "write_context", { ...ref, title: "Doc", content_md: "three", expected_version: 1 }),
      await mcp(JANE, "get_project", { id: p.id, view: "full" }),
      await mcp(JANE, "list_persons", {}),
    ];
    for (const r of results) expect(r).not.toMatch(/_by_person_(id|name)/);
    expect(JSON.parse(results[3])).toMatchObject({ released_by: "mcp:Claude Code", updated_by: "mcp:Claude Code" });
    expect(JSON.parse(results[6]).error).toBe("conflict");
    expect(await mcp(JANE, "read_context", { doc_id: id })).toMatch(/^--- context: \S+ v2, by Jane Doe via Claude Code ---/);
    expect(await mcp(JOHN, "get_context_bundle", { project_id: p.id })).toContain("v2, by Jane Doe via Claude Code ---");
  });

  describe("event payloads of get_project view=full", () => {
    type Ev = { id: number; entity_id: string; action: string; diff_json?: string };
    const IDS = ["created_by_person_id", "updated_by_person_id", "released_by_person_id", "deleted_by_person_id"];
    const events = async (projectId: string): Promise<Ev[]> => JSON.parse(await mcp(JANE, "get_project", { id: projectId, view: "full" })).events;
    const storedDiff = async (id: number) => (await db.prepare("SELECT diff_json FROM event WHERE id = ?").bind(id).first<string>("diff_json"))!;
    const without = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([k]) => !IDS.includes(k)));

    it("leave out the person ids after a document is deleted, and keep the rest as stored", async () => {
      const p = await proj();
      const d = await writeContext(db, { owner_kind: "project", owner_id: p.id, title: "Doc", content_md: 'text "created_by_person_id": 1\n' }, agent(jane));
      await setContextMeta(db, d.id, { status: "draft" }, agent(jane));
      await setContextMeta(db, d.id, { status: "released" }, agent(jane));
      await deleteEntity(db, "context_doc", d.id, agent(jane));

      const all = await events(p.id);
      const sent = all.find((e) => e.entity_id === d.id && e.action === "delete")!;
      const before = await storedDiff(sent.id);
      const stored = JSON.parse(before);
      expect(stored).toMatchObject({ created_by_person_id: [jane, null], updated_by_person_id: [jane, null], released_by_person_id: [jane, null] });
      const got = JSON.parse(sent.diff_json!);
      for (const k of IDS) expect(got).not.toHaveProperty(k);
      expect(got).toEqual(without(stored));
      expect(got).toMatchObject({ filename: [null, null], content_md: ['text "created_by_person_id": 1\n', null], updated_by: ["mcp:Claude Code", null] });
      // the other events are sent as they are stored
      const others = all.filter((e) => e.diff_json && e.id !== sent.id);
      expect(others.length).toBeGreaterThan(0);
      for (const e of others) expect(e.diff_json).toBe(await storedDiff(e.id));
    });

    it("leave them out after a purge with children too; REST keeps the payload as stored", async () => {
      const p = await proj();
      const w = await upsertWorkpackage(db, p.id, { title: "parent" }, SYS);
      const sub = await upsertWorkpackage(db, p.id, { title: "child", parent_id: w.id }, SYS);
      await upsertMilestone(db, p.id, { title: "m", workpackage_id: sub.id }, SYS);
      const d = await writeContext(db, { owner_kind: "workpackage", owner_id: sub.id, title: "D", content_md: "x" }, agent(jane));
      await deleteEntity(db, "workpackage", w.id, agent(jane));
      await purgeEntity(db, "workpackage", w.id, SYS, new Date(Date.now() + (POLICY.retention_days + 1) * 86_400_000));

      const all = await events(p.id);
      const purge = all.find((e) => e.entity_id === w.id && e.action === "purge")!;
      const before = await storedDiff(purge.id);
      const stored = JSON.parse(before);
      const [kids] = stored.purged_children;
      expect(kids.workpackages).toMatchObject([{ id: sub.id, deleted_by_person_id: jane }]);
      expect(kids.milestones).toMatchObject([{ title: "m", deleted_by_person_id: jane }]);
      expect(JSON.parse(purge.diff_json!)).toEqual({
        ...stored,
        purged_children: [{ ...kids, workpackages: kids.workpackages.map(without), milestones: kids.milestones.map(without) }, null],
      });

      const doc = all.find((e) => e.entity_id === d.id && e.action === "purge")!;
      expect(JSON.parse(doc.diff_json!)).toEqual(without(JSON.parse(await storedDiff(doc.id))));
      for (const e of all) for (const k of IDS) expect(e.diff_json ?? "", `${e.action} ${k}`).not.toContain(k);

      const overRest = (await rest(JANE, "GET", `/api/events?project_id=${p.id}`)).body as Ev[];
      expect(overRest.find((e) => e.id === purge.id)!.diff_json).toBe(before);
    });

    it("send a payload that is not JSON as it is", async () => {
      const p = await proj();
      const text = '{"created_by_person_id": ["cut off';
      await db
        .prepare("INSERT INTO event (ts, actor, project_id, entity, entity_id, action, summary, diff_json) VALUES (?, 'test', ?, 'context_doc', 'broken', 'delete', 's', ?)")
        .bind(new Date().toISOString(), p.id, text)
        .run();
      expect((await events(p.id)).find((e) => e.entity_id === "broken")!.diff_json).toBe(text);
    });
  });
});

describe("document payload of delete and purge events", () => {
  /** Largest number of arguments in any function call of `sql`. */
  function maxArguments(sql: string): number {
    const open: number[] = [];
    let max = 0;
    for (const ch of sql) {
      if (ch === "(") open.push(1);
      else if (ch === ",") open[open.length - 1]++;
      else if (ch === ")") max = Math.max(max, open.pop()!);
    }
    return max;
  }

  it("is built in two calls, to keep the arguments per SQL function low", () => {
    expect(maxArguments("json_object('a', json_array(a, NULL), 'b', 1)")).toBe(4);
    expect(docPayloadSql()).toMatch(/^json_patch\(json_object\(/);
    expect(maxArguments(docPayloadSql())).toBeLessThanOrEqual(32);
  });

  it("holds every column as [value, null], empty ones included", async () => {
    const p = await proj();
    const b = await linkBranch(db, p.id, { repo: "https://github.com/example/who", name: "main" } as never, SYS);
    const d = await writeContext(db, { owner_kind: "branch", owner_id: b.id, title: "On branch", content_md: '{"a": null} "q"\n' }, agent(jane));
    const { deleted_at: _a, deleted_by: _b, deleted_by_person_id: _p, ...kept } = await row("context_doc", d.id);
    expect(kept.filename).toBeNull();
    await deleteEntity(db, "branch", b.id, SYS);
    const stored = await payload(d.id, "delete");
    expect(stored).toEqual(Object.fromEntries(Object.entries(kept).map(([k, v]) => [k, [v, null]])));
    // the order of the keys as before, the new ids last
    expect(Object.keys(stored).slice(0, 3)).toEqual(["id", "project_id", "owner_kind"]);
    expect(Object.keys(stored).slice(-4)).toEqual(["updated_by", "created_by_person_id", "updated_by_person_id", "released_by_person_id"]);
  });
});
