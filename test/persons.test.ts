import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { ensureUserPerson, initials, listPersons, resolvePersonRef, upsertPerson } from "../src/data/persons";
import { mcpCaller, serviceCaller, userCaller, SYSTEM_CALLER, isAgent } from "../src/auth/caller";
import { mcpApiHandler, errorText } from "../src/mcp/server";
import { errorResponse } from "../src/api/rest";
import { ConflictError, ForbiddenError, ValidationError } from "../src/data/util";
import { createProject, updateProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { applyChanges } from "../src/data/apply-changes";
import { upsertRisk } from "../src/data/risks";
import { POLICY } from "../src/policy";
import type { Env, EventRow, OwnerWarning, PersonRow } from "../src/types";

const db = env.DB;
const allow = (...emails: string[]) => ({ ALLOWED_EMAILS: ["user@example.com", ...emails].join(",") });

async function whoami(email: string, extraAllowed: string[] = [email.toLowerCase()]) {
  const res = await call("/api/whoami", { jwt: await userJwt(email), envOverride: allow(...extraAllowed) });
  return { status: res.status, body: (await res.json()) as { identity: { email: string }; person: PersonRow | null } };
}

const getPersonRow = async (id: string) => (await db.prepare("SELECT * FROM person WHERE id = ?").bind(id).first<PersonRow>())!;

const personsByEmail = async (email: string) =>
  (await db.prepare("SELECT * FROM person WHERE lower(email) = ?").bind(email.toLowerCase()).all<PersonRow>()).results;

/** Calls the MCP handler as the OAuth provider would, with grant props. */
async function mcp(props: { email?: string; clientName?: string }, name: string, args: Record<string, unknown>, envOverride = {}) {
  const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
  ctx.props = props;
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
  return res;
}

beforeAll(installTestKeys);

describe("persons and identity", () => {
  it("creates a person on first dashboard request", async () => {
    const { status, body } = await whoami("New@Example.com");
    expect(status).toBe(200);
    expect(body.identity.email).toBe("new@example.com");
    expect(body.person).toMatchObject({ email: "new@example.com", name: "new", access_role: "editor", internal: 1 });
    // a second request reuses the person
    const again = await whoami("new@example.com");
    expect(again.body.person!.id).toBe(body.person!.id);
    expect(await personsByEmail("new@example.com")).toHaveLength(1);
  });

  describe("admin bootstrap from policy.admins (Ruling 59)", () => {
    /** Runs `f` with no live admin: demotes the live admins and puts them back afterwards. */
    async function withoutAdmins(f: () => Promise<void>): Promise<void> {
      const { results } = await db
        .prepare("SELECT id FROM person WHERE access_role = 'admin' AND deleted_at IS NULL")
        .all<{ id: string }>();
      const ids = results.map((r) => r.id);
      await db
        .prepare("UPDATE person SET access_role = 'editor' WHERE id IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify(ids))
        .run();
      try {
        await f();
      } finally {
        await db
          .prepare("UPDATE person SET access_role = 'admin' WHERE id IN (SELECT value FROM json_each(?))")
          .bind(JSON.stringify(ids))
          .run();
      }
    }
    async function withListed(addr: string, f: () => Promise<void>): Promise<void> {
      POLICY.admins.push(addr);
      try {
        await f();
      } finally {
        POLICY.admins.splice(POLICY.admins.indexOf(addr), 1);
      }
    }
    const adminEvents = async (id: string) =>
      (
        await db.prepare("SELECT * FROM event WHERE entity = 'person' AND entity_id = ? ORDER BY id").bind(id).all<EventRow>()
      ).results.filter((e) => JSON.parse(e.diff_json ?? "{}").access_role?.[1] === "admin");

    it("a listed email that signed in before the list was set is promoted when no admin exists", async () => {
      // signed in first as an editor (policy.admins still empty)
      const early = await whoami("early-admin@example.com");
      expect(early.body.person!.access_role).toBe("editor");
      await withoutAdmins(() =>
        withListed("early-admin@example.com", async () => {
          const { body } = await whoami("Early-Admin@example.com");
          expect(body.person).toMatchObject({ id: early.body.person!.id, access_role: "admin" });
          const evs = await adminEvents(early.body.person!.id);
          expect(evs).toHaveLength(1);
          expect(JSON.parse(evs[0].diff_json!).access_role).toEqual(["editor", "admin"]);
          // idempotent: the next request changes nothing
          await whoami("early-admin@example.com");
          expect(await adminEvents(early.body.person!.id)).toHaveLength(1);
        }),
      );
    });

    it("no promotion while another live admin exists (a deliberate demotion stays)", async () => {
      const other = await ensureUserPerson(db, "standing-admin@example.com");
      await db.prepare("UPDATE person SET access_role = 'admin' WHERE id = ?").bind(other.id).run();
      const late = await whoami("late-listed@example.com");
      expect(late.body.person!.access_role).toBe("editor");
      await withListed("late-listed@example.com", async () => {
        const { body } = await whoami("late-listed@example.com");
        expect(body.person!.access_role).toBe("editor");
        expect(await adminEvents(late.body.person!.id)).toHaveLength(0);
      });
      // a trashed admin does not count as live: the listed login is promoted then
      await withoutAdmins(async () => {
        await db
          .prepare("UPDATE person SET access_role = 'admin', deleted_at = ?, deleted_by = 'test' WHERE id = ?")
          .bind(new Date().toISOString(), other.id)
          .run();
        try {
          await withListed("late-listed@example.com", async () => {
            expect((await whoami("late-listed@example.com")).body.person!.access_role).toBe("admin");
          });
        } finally {
          await db
            .prepare("UPDATE person SET deleted_at = NULL, deleted_by = NULL, access_role = 'editor' WHERE id = ?")
            .bind(other.id)
            .run();
          await db.prepare("UPDATE person SET access_role = 'editor' WHERE id = ?").bind(late.body.person!.id).run();
        }
      });
    });

    it("an email not in policy.admins is never promoted, even without any admin", async () => {
      await withoutAdmins(async () => {
        const { body } = await whoami("not-listed@example.com");
        expect(body.person!.access_role).toBe("editor");
        expect((await whoami("not-listed@example.com")).body.person!.access_role).toBe("editor");
        expect(await adminEvents(body.person!.id)).toHaveLength(0);
      });
    });
  });

  it("admin from policy.admins gets role admin", async () => {
    POLICY.admins.push("boss@example.com");
    try {
      const { body } = await whoami("Boss@example.com");
      expect(body.person).toMatchObject({ email: "boss@example.com", access_role: "admin" });
    } finally {
      POLICY.admins.splice(POLICY.admins.indexOf("boss@example.com"), 1);
    }
  });

  it("first login links to existing person with same email (case-insensitive)", async () => {
    const jane = await upsertPerson(db, { name: "Jane Doe", email: "jane@example.com", company: "Example Org" }, testCaller());
    expect(jane.access_role).toBeNull();
    const { body } = await whoami("JANE@example.com");
    const rows = await personsByEmail("jane@example.com");
    expect(rows).toHaveLength(1);
    const p = body.person!;
    expect(p.id).toBe(jane.id);
    expect(p.name).toBe("Jane Doe");
    expect(p.access_role).toBe("editor");
    expect(p.version).toBe(jane.version + 1);
  });

  it("removed email gets 403 but person row stays", async () => {
    const { body } = await whoami("gone@example.com");
    const id = body.person!.id;
    // still allowed: MCP works
    expect((await mcp({ email: "gone@example.com", clientName: "Claude" }, "list_projects", {}, allow("gone@example.com"))).status).toBe(
      200,
    );
    // removed from the allow-list: the MCP grant no longer works, the dashboard refuses as before
    expect((await mcp({ email: "gone@example.com", clientName: "Claude" }, "list_projects", {}, allow())).status).toBe(403);
    expect((await call("/api/whoami", { jwt: await userJwt("gone@example.com"), envOverride: allow() })).status).toBe(401);
    const rows = await personsByEmail("gone@example.com");
    expect(rows.map((r) => r.id)).toEqual([id]);
    expect(rows[0].deleted_at).toBeNull();
  });

  it("events record person_id for dashboard writes", async () => {
    const { body } = await whoami("user@example.com", []);
    const personId = body.person!.id;
    const res = await call("/api/projects", {
      method: "POST",
      jwt: await userJwt(),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Person attribution" }),
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const ev = await db
      .prepare("SELECT * FROM event WHERE entity = 'project' AND entity_id = ? AND action = 'create'")
      .bind(id)
      .first<EventRow>();
    expect(ev!.actor).toBe("user:user@example.com");
    expect(ev!.person_id).toBe(personId);
  });

  it("mcp calls resolve the OAuth email to a person", async () => {
    const res = await mcp({ email: "User@Example.com", clientName: "Claude Test" }, "create_project", { title: "MCP person attribution" });
    expect(res.status).toBe(200);
    const [person] = await personsByEmail("user@example.com");
    const ev = await db
      .prepare("SELECT * FROM event WHERE entity = 'project' AND summary = 'MCP person attribution' AND action = 'create'")
      .first<EventRow>();
    expect(ev!.actor).toBe("mcp:Claude Test");
    expect(ev!.person_id).toBe(person.id);
    // the raw-SQL event paths (milestone reach, context append) carry the person too
    const by = await mcpCaller(db, { email: "user@example.com", clientName: "Claude Test" });
    expect(by).toEqual({ actor: "mcp:Claude Test", personId: person.id, role: person.access_role, channel: "mcp" });
    expect(isAgent(by)).toBe(true);
  });

  it("context appends and milestone reach events carry person_id", async () => {
    const by = await userCaller(db, "user@example.com");
    const p = await call("/api/projects", {
      method: "POST",
      jwt: await userJwt(),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Raw events" }),
    });
    const { id } = (await p.json()) as { id: string };
    const { appendContext } = await import("../src/data/context-write");
    const { upsertWorkpackage } = await import("../src/data/workpackages");
    const { upsertMilestone } = await import("../src/data/milestones");
    await appendContext(db, { owner_kind: "project", owner_id: id, slug: "handover", text: "done" }, by);
    const wp = await upsertWorkpackage(db, id, { title: "Only WP" }, by);
    await upsertMilestone(db, id, { title: "M1", requires: [wp.id] }, by);
    await upsertWorkpackage(db, id, { id: wp.id, status: "done" }, by);
    const { results } = await db
      .prepare("SELECT action, person_id FROM event WHERE project_id = ? AND action IN ('append', 'reached')")
      .bind(id)
      .all<{ action: string; person_id: string | null }>();
    expect(results.map((r) => r.action).sort()).toEqual(["append", "reached"]);
    expect(results.every((r) => r.person_id === by.personId)).toBe(true);
  });

  it("resolvePersonRef: id, email, exact name, else text", async () => {
    const max = await upsertPerson(db, { name: "Max Mustermann", email: "max@example.org" }, testCaller());
    expect(await resolvePersonRef(db, max.id)).toEqual({ person_id: max.id, text: null });
    expect(await resolvePersonRef(db, " MAX@example.org ")).toEqual({ person_id: max.id, text: null });
    expect(await resolvePersonRef(db, "max mustermann")).toEqual({ person_id: max.id, text: null });
    expect(await resolvePersonRef(db, "Supplier QA lead")).toEqual({ person_id: null, text: "Supplier QA lead" });
    expect(await resolvePersonRef(db, "  ")).toEqual({ person_id: null, text: null });
    expect(await resolvePersonRef(db, null)).toEqual({ person_id: null, text: null });
    // an ambiguous name stays text rather than guessing
    await upsertPerson(db, { name: "Alex Smith" }, testCaller());
    await upsertPerson(db, { name: "alex smith", company: "Other" }, testCaller());
    expect(await resolvePersonRef(db, "Alex Smith")).toEqual({ person_id: null, text: "Alex Smith" });
  });

  it("upsertPerson validates, versions, logs events without contact data and keeps roles away from agents", async () => {
    const p = await upsertPerson(
      db,
      { name: " Erika Muster ", email: "Erika@Example.com", phone: "+00 1234", internal: true },
      testCaller(),
    );
    expect(p).toMatchObject({ name: "Erika Muster", email: "erika@example.com", internal: 1, version: 1, access_role: null });
    await expect(upsertPerson(db, { name: "Copy", email: "ERIKA@example.com" }, testCaller())).rejects.toBeInstanceOf(ConflictError);
    await expect(upsertPerson(db, { name: "" }, testCaller())).rejects.toBeInstanceOf(ValidationError);
    await expect(upsertPerson(db, { name: "X", email: "no-email" }, testCaller())).rejects.toBeInstanceOf(ValidationError);
    await expect(upsertPerson(db, { id: p.id, access_role: "owner" }, testCaller())).rejects.toBeInstanceOf(ValidationError);
    await expect(upsertPerson(db, { id: p.id, function: "QA" }, testCaller(), 99)).rejects.toBeInstanceOf(ConflictError);

    const agent = testCaller({ actor: "mcp:Claude", channel: "mcp", role: "admin" });
    await expect(upsertPerson(db, { id: p.id, access_role: "admin" }, agent)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(upsertPerson(db, { name: "New user", access_role: "editor" }, agent)).rejects.toBeInstanceOf(ForbiddenError);
    const edited = await upsertPerson(db, { id: p.id, function: "Customer QA lead", display_name: "EM" }, agent, 1);
    expect(edited).toMatchObject({ function: "Customer QA lead", display_name: "EM", version: 2, access_role: null });

    const { results } = await db
      .prepare("SELECT * FROM event WHERE entity = 'person' AND entity_id = ? ORDER BY id")
      .bind(p.id)
      .all<EventRow>();
    expect(results.map((e) => e.action)).toEqual(["create", "update"]);
    for (const e of results) {
      expect(e.project_id).toBeNull();
      expect(e.diff_json ?? "").not.toMatch(/erika@example\.com|1234/);
    }
  });

  it("agent cannot change a user's email", async () => {
    const user = await ensureUserPerson(db, "lead@example.com");
    expect(user.access_role).not.toBeNull();
    for (const agent of [
      testCaller({ actor: "mcp:Claude", channel: "mcp", role: "admin" }),
      testCaller({ actor: "hook:claude-code", channel: "service", role: "editor" }),
    ]) {
      await expect(upsertPerson(db, { id: user.id, email: "intruder@example.com" }, agent)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(upsertPerson(db, { id: user.id, email: null }, agent)).rejects.toBeInstanceOf(ForbiddenError);
    }
    // other fields of a user, and the email of a stakeholder, stay editable for agents
    const agent = testCaller({ actor: "mcp:Claude", channel: "mcp", role: "admin" });
    expect((await upsertPerson(db, { id: user.id, function: "Team lead", email: "LEAD@example.com" }, agent)).function).toBe("Team lead");
    const stake = await upsertPerson(db, { name: "Outside Contact" }, testCaller());
    expect((await upsertPerson(db, { id: stake.id, email: "contact@example.org" }, agent)).email).toBe("contact@example.org");
    expect((await getPersonRow(user.id)).email).toBe("lead@example.com");
  });

  it("editor cannot change a user's email; admin can", async () => {
    const user = await ensureUserPerson(db, "member@example.com");
    const editor = testCaller({ actor: "user:editor@example.com", channel: "dashboard", role: "editor" });
    const admin = testCaller({ actor: "user:admin@example.com", channel: "dashboard", role: "admin" });
    await expect(upsertPerson(db, { id: user.id, email: "member2@example.com" }, editor)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await getPersonRow(user.id)).email).toBe("member@example.com");
    expect((await upsertPerson(db, { id: user.id, email: "member2@example.com" }, admin)).email).toBe("member2@example.com");
  });

  it("listPersons filters users and deleted rows", async () => {
    const stake = await upsertPerson(db, { name: "Stakeholder Only" }, testCaller());
    await db.prepare("UPDATE person SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?").bind(stake.id).run();
    const all = await listPersons(db);
    expect(all.some((p) => p.id === stake.id)).toBe(false);
    expect((await listPersons(db, { include_deleted: true })).some((p) => p.id === stake.id)).toBe(true);
    const users = await listPersons(db, { users_only: true });
    expect(users.length).toBeGreaterThan(0);
    expect(users.every((p) => p.access_role !== null)).toBe(true);
  });

  it("initials come from display_name or name", () => {
    expect(initials({ name: "Jane Doe", display_name: null })).toBe("JD");
    expect(initials({ name: "Anna Maria Beispiel", display_name: null })).toBe("AB");
    expect(initials({ name: "new", display_name: null })).toBe("N");
    expect(initials({ name: "Jane Doe", display_name: "jd" })).toBe("JD");
    expect(initials({ name: "Jane Doe", display_name: "Janie" })).toBe("J");
    expect(initials({ name: "élodie durand", display_name: null })).toBe("ÉD");
  });

  it("service callers act as editor, for a person only via on_behalf_of", async () => {
    expect(await serviceCaller(db, "hook:claude-code")).toEqual({
      actor: "hook:claude-code",
      personId: null,
      role: "editor",
      channel: "service",
    });
    const [person] = await personsByEmail("user@example.com");
    expect((await serviceCaller(db, "hook:claude-code", "USER@example.com")).personId).toBe(person.id);
    expect((await serviceCaller(db, "hook:claude-code", person.id)).personId).toBe(person.id);
    await expect(serviceCaller(db, "hook:claude-code", "nobody@example.com")).rejects.toBeInstanceOf(ValidationError);
    expect(SYSTEM_CALLER).toEqual({ actor: "system", personId: null, role: "admin", channel: "system" });
    expect(isAgent(SYSTEM_CALLER)).toBe(false);
  });

  it("hook calls record no person", async () => {
    const { handleClaudeCodeHook } = await import("../src/api/hooks");
    await handleClaudeCodeHook({ session_id: "s-persons", cwd: "/nowhere/persons-test", reason: "exit" }, env as Env);
    const ev = await db.prepare("SELECT actor, person_id FROM event WHERE entity = 'hook' AND entity_id = 's-persons'").first<EventRow>();
    expect(ev).toEqual({ actor: "hook:claude-code", person_id: null });
  });

  it("ForbiddenError maps to 403 in REST and 'forbidden' in MCP", async () => {
    const e = new ForbiddenError("agents cannot change roles");
    const res = errorResponse(e);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden", message: "agents cannot change roles" });
    expect(JSON.parse(errorText(e))).toEqual({ error: "forbidden", message: "agents cannot change roles" });
  });

  it("ensureUserPerson is idempotent under concurrent first logins", async () => {
    const rows = await Promise.all(Array.from({ length: 5 }, () => ensureUserPerson(db, "race@example.com")));
    expect(new Set(rows.map((r) => r.id)).size).toBe(1);
    expect(await personsByEmail("race@example.com")).toHaveLength(1);
  });
});

describe("owner and sponsor by initials", () => {
  const person = async (name: string, more: Record<string, unknown> = {}) => upsertPerson(db, { name, ...more }, testCaller());
  const project = async (title: string, more: Record<string, unknown> = {}) => createProject(db, { title, ...more }, testCaller());
  const owned = (ref: string) => resolvePersonRef(db, ref, { initials: true });
  const brief = (warnings: unknown[]) =>
    (warnings as Array<Partial<OwnerWarning>>)
      .filter((w) => w.code?.startsWith("OWNER_"))
      .map((w) => [w.code, w.fields?.[0], w.value]);
  let solo: PersonRow;

  beforeAll(async () => {
    solo = await person("Quentin Xylander", { email: "quentin.x@example.org" });
  });

  it("matches id, email, name, then initials of exactly one live person, ignoring case", async () => {
    for (const ref of [solo.id, "QUENTIN.X@example.org", "quentin xylander", "qx", " QX "])
      expect(await owned(ref)).toEqual({ person_id: solo.id, text: null });
    // a full name wins over somebody else's initials
    const named = await person("Vy");
    await person("Victor Yellowstone");
    expect(await owned("vy")).toEqual({ person_id: named.id, text: null });
    // without the option nothing changes
    expect(await resolvePersonRef(db, "QX")).toEqual({ person_id: null, text: "QX" });
    expect(await owned("nobody here")).toEqual({ person_id: null, text: "nobody here", miss: "not_found" });
  });

  it("uses a short display_name as the initials", async () => {
    const p = await person("Alexandra Wintergreen", { display_name: "Zed" });
    expect((await owned("zed")).person_id).toBe(p.id);
    expect((await owned("AW")).miss).toBe("not_found");
  });

  it("leaves shared initials and shared names as text, and ignores trashed people", async () => {
    const a = await person("Kim Jansen");
    await person("Karl Jung");
    expect(await owned("KJ")).toEqual({ person_id: null, text: "KJ", miss: "ambiguous" });
    await db.prepare("UPDATE person SET deleted_at = ? WHERE id = ?").bind(new Date().toISOString(), a.id).run();
    expect((await owned("KJ")).person_id).not.toBeNull();
    // an ambiguous full name does not fall through to the one person with those initials
    await person("Wu");
    await person("Wu");
    await person("Wendy Underhill");
    expect(await owned("Wu")).toEqual({ person_id: null, text: "Wu", miss: "ambiguous" });
    const gone = await person("Ines Ortega");
    await db.prepare("UPDATE person SET deleted_at = ? WHERE id = ?").bind(new Date().toISOString(), gone.id).run();
    expect((await owned("IO")).miss).toBe("not_found");
  });

  it("never lets initials act on behalf of someone", async () => {
    await expect(serviceCaller(db, "hook:claude-code", "QX")).rejects.toBeInstanceOf(ValidationError);
  });

  it("never lets initials verify, hold a stake, decide or own a risk", async () => {
    const p = await project("Initials excluded", { decision_maker: "QX" });
    expect(p.decision_maker).toEqual({ text: "QX" });
    expect(brief(p.warnings)).toEqual([]);
    const w = await upsertWorkpackage(db, p.id, { title: "Task" }, testCaller());
    for (const field of [{ verified_by: "QX" }, { priority_stakeholders: ["QX"] }]) {
      await expect(upsertWorkpackage(db, p.id, { id: w.id, ...field }, testCaller())).rejects.toBeInstanceOf(ValidationError);
      await expect(applyChanges(db, p.id, [{ op: "wp", id: w.id, ...field }], testCaller())).rejects.toThrow("matches no person");
    }
    const risk = await upsertRisk(db, p.id, { type: "risk", title: "R", owner: "QX", probability: 2, impact: 2 }, testCaller());
    expect(risk.owner).toEqual({ text: "QX" });
    const edited = await upsertRisk(db, p.id, { id: risk.id, type: "risk", title: "R", owner: "QX", probability: 3, impact: 2 }, testCaller());
    expect(edited.owner).toEqual({ text: "QX" });
    // another spelling than the stored one, so it is resolved again
    const decided = await updateProject(db, p.id, { decision_maker: "qx", title: "Initials still excluded" }, testCaller());
    expect(decided.decision_maker).toEqual({ text: "qx" });
    expect(brief(decided.warnings)).toEqual([]);
  });

  it("warns on project create and update, never for null, empty or the unchanged text", async () => {
    const p = await project("Initials project", { owner: "QX", sponsor: "Nobody Known" });
    expect(p.owner).toMatchObject({ person_id: solo.id });
    expect(brief(p.warnings)).toEqual([["OWNER_NOT_FOUND", "sponsor", "Nobody Known"]]);
    const same = await updateProject(db, p.id, { sponsor: "Nobody Known" }, testCaller());
    expect(same.warnings).toEqual([]);
    const renamed = await updateProject(db, p.id, { sponsor: "Nobody Known", title: "Renamed" }, testCaller());
    expect(renamed.warnings).toEqual([]);
    const changed = await updateProject(db, p.id, { owner: "Someone Else", sponsor: "" }, testCaller());
    expect(brief(changed.warnings)).toEqual([["OWNER_NOT_FOUND", "owner", "Someone Else"]]);
    expect((await updateProject(db, p.id, { sponsor: null }, testCaller())).warnings).toEqual([]);
  });

  it("keeps a stored text that equals somebody's initials when another field changes", async () => {
    const sole = await person("Orla Zimmer", { email: "orla.z@example.org" });
    const p = await project("Stored initials");
    const setText = (table: "project" | "workpackage", id: string, field: "owner" | "sponsor", text: string) =>
      db.prepare(`UPDATE ${table} SET ${field}_person_id = NULL, ${field}_text = ? WHERE id = ?`).bind(text, id).run();
    const patch = async (path: string, body: unknown) =>
      (await (await call(path, { method: "PATCH", body: JSON.stringify(body), jwt: await userJwt() })).json()) as any;
    const wpRow = (id: string) =>
      db.prepare("SELECT title, owner_person_id, owner_text FROM workpackage WHERE id = ?").bind(id).first();
    const viaRest = async (id: string, body: Record<string, unknown>) =>
      brief((await patch(`/api/workpackages/${id}`, { project_id: p.id, ...body })).warnings);
    const viaOps = async (id: string, body: Record<string, unknown>) =>
      brief((await applyChanges(db, p.id, [{ op: "wp", id, ...body }], testCaller())).warnings ?? []);

    for (const send of [viaRest, viaOps]) {
      const w = await upsertWorkpackage(db, p.id, { title: "Task" }, testCaller());
      await setText("workpackage", w.id, "owner", "OZ");
      expect(await send(w.id, { owner: " OZ ", title: "Renamed" })).toEqual([]);
      expect(await wpRow(w.id)).toEqual({ title: "Renamed", owner_person_id: null, owner_text: "OZ" });
      // a different value resolves, by initials too
      expect(await send(w.id, { owner: "oz" })).toEqual([]);
      expect(await wpRow(w.id)).toEqual({ title: "Renamed", owner_person_id: sole.id, owner_text: null });
      // a stored full name still resolves when it is re-sent
      await setText("workpackage", w.id, "owner", "Orla Zimmer");
      await send(w.id, { owner: "Orla Zimmer" });
      expect(await wpRow(w.id)).toMatchObject({ owner_person_id: sole.id, owner_text: null });
    }

    for (const field of ["owner", "sponsor"] as const) {
      await setText("project", p.id, field, "OZ");
      const kept = await patch(`/api/projects/${p.id}`, { [field]: " OZ ", title: `Renamed ${field}` });
      expect(kept).toMatchObject({ title: `Renamed ${field}`, [field]: { text: "OZ" }, warnings: [] });
      const changed = await updateProject(db, p.id, { [field]: "oz" }, testCaller());
      expect(changed[field]).toMatchObject({ person_id: sole.id });
    }
  });

  it("cuts owner warnings at the warning cap and keeps the description reminder", async () => {
    const p = await project("Initials cap");
    const ops = Array.from({ length: 55 }, (_, i) => ({ op: "wp" as const, title: "Task " + i, owner: "Unknown " + i }));
    const out = await applyChanges(db, p.id, ops, testCaller());
    const codes = out.warnings!.map((w) => w.code);
    expect(codes).toHaveLength(50);
    expect(codes.filter((c) => c === "OWNER_NOT_FOUND")).toHaveLength(49);
    expect(codes[49]).toBe("NO_DESCRIPTION");
    expect(out.warnings_more).toBe(6);
  });

  it("gives the same owner and warning through REST and apply_changes", async () => {
    await person("Lee Moss");
    await person("Lou Marsh");
    const p = await project("Initials both paths");
    const rest = async (body: unknown, path: string, method: string) =>
      (await (await call(path, { method, body: JSON.stringify(body), jwt: await userJwt() })).json()) as any;
    const values: Array<[string, string | null]> = [
      ["qx", null],
      ["LM", "OWNER_AMBIGUOUS"],
      ["Unknown Person", "OWNER_NOT_FOUND"],
      ["", null],
    ];
    for (const [value, code] of values) {
      const one = await rest({ project_id: p.id, title: `rest ${value}`, owner: value }, "/api/workpackages", "POST");
      const many = await applyChanges(db, p.id, [{ op: "wp", title: `ops ${value}`, owner: value }], testCaller());
      const mine = (many.warnings ?? []).filter((w) => w.code.startsWith("OWNER_"));
      const expected = code ? [[code, "owner", value]] : [];
      expect(brief(one.warnings)).toEqual(expected);
      expect(brief(mine)).toEqual(expected);
      if (code) expect(mine[0]).toMatchObject({ op: 0, entity: "workpackage", entity_id: many.ops[0].id });
      const rows = await db
        .prepare("SELECT owner_person_id, owner_text FROM workpackage WHERE id IN (?, ?)")
        .bind(one.id, many.ops[0].id)
        .all<{ owner_person_id: string | null; owner_text: string | null }>();
      expect(rows.results[0]).toEqual(rows.results[1]);
      // re-sending the stored text says nothing
      if (!code) continue;
      expect(brief((await rest({ project_id: p.id, owner: value }, `/api/workpackages/${one.id}`, "PATCH")).warnings)).toEqual([]);
      const again = await applyChanges(db, p.id, [{ op: "wp", id: many.ops[0].id, owner: value, title: "again" }], testCaller());
      expect(again.warnings).toBeUndefined();
    }
  });
});
