// "My work" feed: GET /api/me/recent and recentForMe.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, serviceJwt, testCaller, userJwt } from "./helpers";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { upsertMilestone } from "../src/data/milestones";
import { overrideGateLock } from "../src/data/gates";
import { deleteEntity } from "../src/data/entities";
import { ensureUserPerson } from "../src/data/persons";
import { readyToClose, recentForMe } from "../src/data/mywork";
import { logProgress } from "../src/data/logs";
import { ACTOR as HOOK_ACTOR } from "../src/api/hooks";

const db = env.DB;
const SYS = testCaller();
let n = 0;
const uniq = (s: string) => `${s} ${Date.now()}-${++n}`;

const EMAILS = "user@example.com,other@example.com,viewer@example.com,ready-editor@example.com,ready-decider@example.com";
async function api(path: string, init: { email?: string; svc?: boolean } = {}) {
  const res = await call(path, {
    jwt: init.svc ? await serviceJwt() : await userJwt(init.email ?? "user@example.com"),
    envOverride: { ALLOWED_EMAILS: EMAILS },
  });
  return { status: res.status, body: (await res.json()) as any };
}

let me: string;
let other: string;
let viewer: string;
let meCaller: ReturnType<typeof testCaller>;
let otherCaller: ReturnType<typeof testCaller>;
beforeAll(async () => {
  await installTestKeys();
  me = (await ensureUserPerson(db, "user@example.com")).id;
  other = (await ensureUserPerson(db, "other@example.com")).id;
  viewer = (await ensureUserPerson(db, "viewer@example.com")).id;
  await db.prepare("UPDATE person SET access_role = 'viewer' WHERE id = ?").bind(viewer).run();
  meCaller = testCaller({ actor: "dashboard:me", personId: me, channel: "dashboard" });
  otherCaller = testCaller({ actor: "dashboard:other", personId: other, channel: "dashboard" });
});

const mk = (pid: string, id: string, f: Record<string, unknown>, by = otherCaller) =>
  upsertWorkpackage(db, pid, { id, title: id, ...f }, by);
const recentIds = async (query = "", email?: string) =>
  (await api(`/api/me/recent${query}`, { email })).body.map((e: any) => e.entity_id);

describe("GET /api/me/recent", () => {
  it("includes a done WP of mine and leaves out my own events, other people's WPs, old events and trashed projects", async () => {
    const p = await createProject(db, { title: uniq("Recent project"), owner: "O" }, SYS);
    await mk(p.id, `${p.id}-mine`, { owner: me, status: "done", code: "W1" });
    await mk(p.id, `${p.id}-dropped`, { owner: me, status: "dropped", drop_reason: "not needed" });
    await mk(p.id, `${p.id}-ownact`, { owner: me }, meCaller);
    await mk(p.id, `${p.id}-theirs`, { owner: other });
    await mk(p.id, `${p.id}-old`, { owner: me });
    await db
      .prepare("UPDATE event SET ts = '2000-01-01T00:00:00.000Z' WHERE entity_id = ?")
      .bind(`${p.id}-old`)
      .run();
    const gone = await createProject(db, { title: uniq("Trashed project"), owner: "O" }, SYS);
    await mk(gone.id, `${gone.id}-w`, { owner: me });
    await deleteEntity(db, "project", gone.id, SYS);

    const ids = await recentIds();
    expect(ids).toContain(`${p.id}-mine`);
    expect(ids).toContain(`${p.id}-dropped`);
    expect(ids).not.toContain(`${p.id}-ownact`);
    expect(ids).not.toContain(`${p.id}-theirs`);
    expect(ids).not.toContain(`${p.id}-old`);
    expect(ids).not.toContain(`${gone.id}-w`);

    const row = (await api("/api/me/recent")).body.find((e: any) => e.entity_id === `${p.id}-mine`);
    expect(row.project_title).toBe(p.title);
    expect(row.wp_code).toBe("W1");
    expect(row.person_name).not.toBeUndefined();
  });

  it("assigned_only leaves out unassigned WPs of my projects; days and limit are bounded", async () => {
    const p = await createProject(db, { title: uniq("Scope project"), owner: "user@example.com" }, SYS);
    await mk(p.id, `${p.id}-un`, {});
    await mk(p.id, `${p.id}-as`, { owner: me });
    const all = await recentIds(`?project_id=${p.id}`);
    expect(all).toEqual(expect.arrayContaining([`${p.id}-un`, `${p.id}-as`]));
    const assigned = await recentIds(`?assigned_only=1&project_id=${p.id}`);
    expect(assigned).toContain(`${p.id}-as`);
    expect(assigned).not.toContain(`${p.id}-un`);
    expect((await api("/api/me/recent?limit=1")).body).toHaveLength(1);
    for (const bad of ["days=0", "days=31", "days=x", "limit=0", "limit=101", "limit=1.5"])
      expect((await api(`/api/me/recent?${bad}`)).status, bad).toBe(400);
  });

  it("counts milestones of projects where I am the decision maker", async () => {
    const mine = await createProject(db, { title: uniq("DM project"), owner: "O", decision_maker: "user@example.com" }, SYS);
    const theirs = await createProject(db, { title: uniq("Other DM"), owner: "O", decision_maker: "other@example.com" }, SYS);
    await upsertMilestone(db, mine.id, { id: `${mine.id}-g`, title: "Gate", gate: true }, otherCaller);
    await upsertMilestone(db, theirs.id, { id: `${theirs.id}-g`, title: "Gate", gate: true }, otherCaller);
    const ids = await recentIds();
    expect(ids).toContain(`${mine.id}-g`);
    expect(ids).not.toContain(`${theirs.id}-g`);
  });

  it("counts events on projects I own, not on projects someone else owns", async () => {
    const mine = await createProject(db, { title: uniq("Owned project"), owner: "user@example.com" }, otherCaller);
    const theirs = await createProject(db, { title: uniq("Their project"), owner: "other@example.com" }, otherCaller);
    expect(await recentIds(`?project_id=${mine.id}`)).toContain(mine.id);
    expect(await recentIds(`?project_id=${theirs.id}`)).not.toContain(theirs.id);
  });

  it("project_id keeps milestone and project events of that project only", async () => {
    const a = await createProject(db, { title: uniq("Filter A"), owner: "user@example.com", decision_maker: "user@example.com" }, otherCaller);
    const b = await createProject(db, { title: uniq("Filter B"), owner: "user@example.com", decision_maker: "user@example.com" }, otherCaller);
    await upsertMilestone(db, a.id, { id: `${a.id}-g`, title: "Gate", gate: true }, otherCaller);
    await upsertMilestone(db, b.id, { id: `${b.id}-g`, title: "Gate", gate: true }, otherCaller);
    const unfiltered = await recentIds("?limit=100");
    expect(unfiltered).toEqual(expect.arrayContaining([a.id, `${a.id}-g`, b.id, `${b.id}-g`]));
    const ids = await recentIds(`?project_id=${a.id}`);
    expect(ids).toEqual(expect.arrayContaining([a.id, `${a.id}-g`]));
    expect(ids).not.toContain(b.id);
    expect(ids).not.toContain(`${b.id}-g`);
  });

  it("leaves out session-hook rows on an owned project and still returns the real changes up to the limit", async () => {
    const hook = testCaller({ actor: HOOK_ACTOR });
    const p = await createProject(db, { title: uniq("Hook project"), owner: "user@example.com" }, otherCaller);
    await mk(p.id, `${p.id}-w`, { assignee: "user@example.com" });
    await logProgress(db, { project_id: p.id, summary: "Claude Code session ended (clear) on main" }, hook);
    expect(await recentIds(`?project_id=${p.id}`)).toContain(p.id);
    const before = await recentForMe(db, meCaller, { project_id: p.id });
    expect(before.some((e) => e.actor === HOOK_ACTOR)).toBe(false);
    expect(before.length).toBeGreaterThan(0);

    // more hook rows than the limit, all newer than the real changes
    for (let i = 0; i < 4; i++) await logProgress(db, { project_id: p.id, summary: `session ${i}` }, hook);
    const rows = await recentForMe(db, meCaller, { project_id: p.id, limit: 2 });
    expect(rows).toHaveLength(2);
    expect(rows.every((e) => e.actor !== HOOK_ACTOR)).toBe(true);
    const log = await db.prepare("SELECT COUNT(*) AS c FROM event WHERE project_id = ? AND actor = ?").bind(p.id, HOOK_ACTOR).first<{ c: number }>();
    expect(log!.c).toBeGreaterThanOrEqual(5);
  });

  it("reads events by the ts index, not by a full scan of event", async () => {
    // Run the same statement under EXPLAIN QUERY PLAN by prefixing whatever recentForMe prepares.
    const explain = { prepare: (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`) } as unknown as D1Database;
    for (const opts of [{}, { assigned_only: true }]) {
      const rows = (await recentForMe(explain, meCaller, opts)) as unknown as { detail: string }[];
      const plan = rows.map((r) => r.detail).join("\n");
      expect(plan).toMatch(/SEARCH e USING INDEX event_ts \(ts>\?\)/);
      expect(plan).not.toMatch(/SCAN e\b/);
    }
  });

  it("gives viewers redacted fields and callers without a person a 403", async () => {
    const p = await createProject(db, { title: uniq("Viewer project"), owner: "O" }, SYS);
    await mk(p.id, `${p.id}-v`, { owner: viewer });
    await db
      .prepare("UPDATE event SET diff_json = ? WHERE entity_id = ?")
      .bind(JSON.stringify({ local_path: [null, "/secret/place"] }), `${p.id}-v`)
      .run();
    const asViewer = (await api("/api/me/recent", { email: "viewer@example.com" })).body.find((e: any) => e.entity_id === `${p.id}-v`);
    expect(asViewer).toBeTruthy();
    expect(asViewer.diff_json).not.toContain("secret");

    expect((await api("/api/me/recent", { svc: true })).status).toBe(403);
    await expect(recentForMe(db, SYS, {})).rejects.toThrow(/dashboard login/);
  });
});

describe("ready to close", () => {
  const as = (role: "viewer" | "editor" | "decider", personId = me) =>
    testCaller({ actor: "dashboard:me", personId, role, channel: "dashboard" });
  const ids = async (pid: string, by = as("editor"), opts: Record<string, unknown> = {}) =>
    (await readyToClose(db, by, { project_id: pid, ...opts })).map((w) => w.id.slice(pid.length + 1));
  const add = (pid: string, id: string, f: Record<string, unknown> = {}) =>
    mk(pid, `${pid}-${id}`, { owner: me, status: "doing", progress: 100, ...f }, SYS);
  const project = (fields: Record<string, unknown> = {}) => createProject(db, { title: uniq("Ready project"), owner: "O", ...fields }, SYS);

  it("lists open work at 100 %, and parents whose children are all done", async () => {
    const p = await project();
    await add(p.id, "full", { code: "2" });
    await add(p.id, "half", { progress: 50 });
    await add(p.id, "done", { status: "done" });
    await add(p.id, "dropped", { status: "dropped", drop_reason: "not needed" });
    await add(p.id, "theirs", { owner: other });
    await add(p.id, "parent", { progress: 0, status: "todo", code: "10" });
    await add(p.id, "kid1", { parent_id: `${p.id}-parent`, status: "done", owner: other });
    await add(p.id, "kid2", { parent_id: `${p.id}-parent`, status: "done", owner: other });
    await add(p.id, "mixed", { progress: 100 });
    await add(p.id, "kid3", { parent_id: `${p.id}-mixed`, progress: 40, owner: other });

    expect(await ids(p.id)).toEqual(["full", "parent"]);
    const rows = await readyToClose(db, as("editor"), { project_id: p.id });
    // the parent follows its done children to doing
    expect(rows[1]).toMatchObject({ project_title: p.title, code: "10", status: "doing", progress: 0, effective_progress: 100, verification: "none" });
  });

  it("leaves out trashed and closed projects and trashed work packages", async () => {
    const trashed = await project();
    await add(trashed.id, "w");
    await deleteEntity(db, "project", trashed.id, SYS);
    const closed = await project();
    await add(closed.id, "w");
    await db.prepare("UPDATE project SET status = 'abandoned' WHERE id = ?").bind(closed.id).run();
    const p = await project();
    await add(p.id, "gone");
    await deleteEntity(db, "workpackage", `${p.id}-gone`, SYS);

    expect(await ids(trashed.id)).toEqual([]);
    expect(await ids(closed.id)).toEqual([]);
    expect(await ids(p.id)).toEqual([]);
  });

  it("leaves out work locked by a closed gate or by a milestone not reached yet", async () => {
    const p = await project();
    await add(p.id, "root", { status: "todo", progress: 0 });
    await add(p.id, "behind", { parent_id: `${p.id}-root`, status: "todo", progress: 0 });
    await add(p.id, "old", { status: "todo", progress: 0 });
    await add(p.id, "oldkid", { parent_id: `${p.id}-old` });
    await add(p.id, "later", {});
    await add(p.id, "free", {});
    await upsertMilestone(db, p.id, { title: "Closed gate", gate: true, unlocks: [`${p.id}-root`, `${p.id}-old`] }, SYS);
    await upsertMilestone(db, p.id, { title: "Not reached", unlocks: [`${p.id}-later`] }, SYS);
    // A person lets behind start before the decision: root follows it to doing and stays the lock root.
    await overrideGateLock(db, `${p.id}-behind`, "needed early", as("editor"));
    await add(p.id, "behind", { parent_id: `${p.id}-root` });
    expect((await db.prepare("SELECT status FROM workpackage WHERE id = ?").bind(`${p.id}-root`).first<{ status: string }>())!.status).toBe("doing");
    // A parent stored todo over started work before parents followed their sub-work packages: locked with its subtree.
    await db.prepare("UPDATE workpackage SET status = 'todo' WHERE id = ?").bind(`${p.id}-old`).run();

    expect((await ids(p.id)).sort()).toEqual(["behind", "free"]);
  });

  it("offers sign_off work to deciders only, also to the decision maker who does not own it; viewers get nothing", async () => {
    const p = await project({ decision_maker: "user@example.com" });
    await add(p.id, "plain", { code: "1" });
    await add(p.id, "signed", { code: "2", verification: "sign_off" });
    await add(p.id, "theirsign", { code: "3", verification: "sign_off", owner: other });
    await add(p.id, "theirplain", { code: "4", owner: other });

    expect(await ids(p.id, as("editor"))).toEqual(["plain"]);
    expect(await ids(p.id, as("decider"))).toEqual(["plain", "signed", "theirsign"]);
    expect(await ids(p.id, as("viewer"))).toEqual([]);
    expect(await ids(p.id, as("decider", other))).toEqual(["theirsign", "theirplain"]);
    expect(await readyToClose(db, testCaller())).toEqual([]);
  });

  it("honours assigned_only and runs one query", async () => {
    const p = await project({ owner: "user@example.com" });
    await add(p.id, "mine", { code: "1" });
    await add(p.id, "unassigned", { code: "2", owner: undefined });
    expect(await ids(p.id)).toEqual(["mine", "unassigned"]);
    expect(await ids(p.id, as("editor"), { assigned_only: true })).toEqual(["mine"]);

    const prepared: string[] = [];
    const counting = { prepare: (sql: string) => (prepared.push(sql), db.prepare(sql)) } as unknown as D1Database;
    await readyToClose(counting, as("decider"));
    expect(prepared).toHaveLength(1);
  });

  it("serves GET /api/workpackages/ready by the caller's role", async () => {
    const editor = (await ensureUserPerson(db, "ready-editor@example.com")).id;
    const decider = (await ensureUserPerson(db, "ready-decider@example.com")).id;
    await db.prepare("UPDATE person SET access_role = 'editor' WHERE id = ?").bind(editor).run();
    await db.prepare("UPDATE person SET access_role = 'decider' WHERE id = ?").bind(decider).run();
    const p = await project({ decision_maker: "ready-decider@example.com" });
    await add(p.id, "plain", { owner: editor });
    await add(p.id, "signed", { owner: editor, verification: "sign_off" });
    await add(p.id, "seen", { owner: viewer });
    const get = async (email: string) =>
      (await api(`/api/workpackages/ready?assigned_only=1&project_id=${p.id}`, { email })).body.map((w: any) => w.id);

    expect(await get("ready-editor@example.com")).toEqual([`${p.id}-plain`]);
    expect(await get("ready-decider@example.com")).toEqual([`${p.id}-signed`]);
    expect(await get("viewer@example.com")).toEqual([]);
    expect((await api("/api/workpackages/ready", { svc: true })).status).toBe(403);
  });
});
