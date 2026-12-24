// "My work" data: GET /api/workpackages/reviews, and the row fields of /mine and /ready.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, serviceJwt, testCaller, userJwt } from "./helpers";
import { deleteEntity } from "../src/data/entities";
import { upsertMilestone } from "../src/data/milestones";
import { readyToClose, reviewsForMe } from "../src/data/mywork";
import { ensureUserPerson, upsertPerson } from "../src/data/persons";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import type { Role } from "../src/types";

const db = env.DB;
const SYS = testCaller();
let n = 0;

const REVIEWER = "check-reviewer@example.com";
const OTHER = "check-other@example.com";
const OWNER = "check-owner@example.com";
const DM = "check-dm@example.com";
const VIEWER = "check-viewer@example.com";
const EMAILS = [REVIEWER, OTHER, OWNER, DM, VIEWER].join(",");
const ids: Record<string, string> = {};

async function api(path: string, email?: string) {
  const res = await call(path, {
    jwt: email ? await userJwt(email) : await serviceJwt(),
    envOverride: { ALLOWED_EMAILS: EMAILS },
  });
  return { status: res.status, body: (await res.json()) as any };
}

beforeAll(async () => {
  await installTestKeys();
  const roles: Array<[string, Role]> = [
    [REVIEWER, "editor"],
    [OTHER, "editor"],
    [OWNER, "editor"],
    [DM, "decider"],
    [VIEWER, "viewer"],
  ];
  for (const [email, role] of roles) {
    ids[email] = (await ensureUserPerson(db, email)).id;
    await db.prepare("UPDATE person SET access_role = ? WHERE id = ?").bind(role, ids[email]).run();
  }
});

const project = (fields: Record<string, unknown> = {}) =>
  createProject(db, { title: `Check project ${Date.now()}-${++n}`, owner: OWNER, decision_maker: DM, ...fields }, SYS);
const add = (pid: string, key: string, f: Record<string, unknown> = {}) =>
  upsertWorkpackage(db, pid, { id: `${pid}-${key}`, title: key, ...f }, SYS);
const inReview = (pid: string, key: string, f: Record<string, unknown> = {}) =>
  add(pid, key, { status: "review", review_check_md: `check ${key}`, reviewer: REVIEWER, ...f });
/** Keys of the listed work packages. */
const list = async (pid: string, email: string) =>
  (await api(`/api/workpackages/reviews?project_id=${pid}`, email)).body.map((w: any) => w.id.slice(pid.length + 1));

describe("GET /api/workpackages/reviews", () => {
  it("lists my reviews with note, command and state, and nobody else's", async () => {
    const p = await project();
    await inReview(p.id, "a", { code: "1", end_date: "2026-05-01", review_command: "run check" });
    await add(p.id, "open", { status: "doing", owner: REVIEWER });

    const { status, body } = await api(`/api/workpackages/reviews?project_id=${p.id}`, REVIEWER);
    expect(status).toBe(200);
    expect(body).toEqual([
      {
        id: `${p.id}-a`,
        project_id: p.id,
        project_title: p.title,
        code: "1",
        title: "a",
        status: "review",
        end_date: "2026-05-01",
        verification: "none",
        version: 1,
        review_check_md: "check a",
        review_command: "run check",
        can_complete: true,
        in_review_since: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      },
    ]);
    for (const email of [OTHER, OWNER, DM]) expect(await list(p.id, email), email).toEqual([]);
    expect((await api("/api/workpackages/reviews", REVIEWER)).body.map((w: any) => w.id)).toContain(`${p.id}-a`);
  });

  it("gives an item without a live reviewer to the project's owner and decision maker", async () => {
    const p = await project();
    await inReview(p.id, "none");
    await inReview(p.id, "gone");
    await db.prepare("UPDATE workpackage SET reviewer_person_id = NULL WHERE id = ?").bind(`${p.id}-none`).run();
    const left = await ensureUserPerson(db, "check-left@example.com");
    await db.prepare("UPDATE workpackage SET reviewer_person_id = ? WHERE id = ?").bind(left.id, `${p.id}-gone`).run();
    await db.prepare("UPDATE person SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?").bind(left.id).run();

    for (const email of [OWNER, DM]) expect((await list(p.id, email)).sort(), email).toEqual(["gone", "none"]);
    for (const email of [OTHER, REVIEWER]) expect(await list(p.id, email), email).toEqual([]);
  });

  it("gives an item whose reviewer cannot write to the project's owner and decision maker", async () => {
    const p = await project();
    const contact = await upsertPerson(db, { name: `Check contact ${++n}` }, SYS);
    const noLogin = await upsertPerson(db, { name: `Check no email ${++n}`, access_role: "editor" }, SYS);
    await inReview(p.id, "viewer", { reviewer: VIEWER });
    await inReview(p.id, "contact", { reviewer: contact.id });
    await inReview(p.id, "noemail", { reviewer: noLogin.id });

    for (const email of [OWNER, DM]) expect((await list(p.id, email)).sort(), email).toEqual(["contact", "noemail", "viewer"]);
    for (const email of [VIEWER, OTHER]) expect(await list(p.id, email), email).toEqual([]);
    const stored = await db.prepare("SELECT reviewer_person_id AS id FROM workpackage WHERE id = ?").bind(`${p.id}-viewer`).first();
    expect(stored).toEqual({ id: ids[VIEWER] });
  });

  it("keeps an item with its reviewer once that contact signs in and gets a role", async () => {
    const p = await project();
    const email = "check-later@example.com";
    const contact = await upsertPerson(db, { name: "Check later", email }, SYS);
    await inReview(p.id, "a", { reviewer: contact.id });
    expect(await list(p.id, OWNER)).toEqual(["a"]);

    const res = await call(`/api/workpackages/reviews?project_id=${p.id}`, {
      jwt: await userJwt(email),
      envOverride: { ALLOWED_EMAILS: `${EMAILS},${email}` },
    });
    expect(((await res.json()) as any[]).map((w) => w.title)).toEqual(["a"]);
    expect(await list(p.id, OWNER)).toEqual([]);
  });

  it("keeps an item of an editor reviewer from the project's owner and decision maker", async () => {
    const p = await project();
    await inReview(p.id, "a", { reviewer: OTHER });
    for (const email of [OWNER, DM]) expect(await list(p.id, email), email).toEqual([]);
    expect(await list(p.id, OTHER)).toEqual(["a"]);
  });

  it("gives viewers and callers without a person nothing, even when the viewer is the reviewer", async () => {
    const p = await project({ owner: VIEWER });
    await inReview(p.id, "v", { reviewer: VIEWER, review_command: "run secret" });
    await inReview(p.id, "none", { review_command: "run secret" });
    await db.prepare("UPDATE workpackage SET reviewer_person_id = NULL WHERE id = ?").bind(`${p.id}-none`).run();

    expect((await api(`/api/workpackages/reviews?project_id=${p.id}`, VIEWER)).body).toEqual([]);
    expect(await reviewsForMe(db, testCaller({ personId: null }))).toEqual([]);
    expect((await api("/api/workpackages/reviews")).status).toBe(403);
  });

  it("leaves out trashed and closed projects and trashed work packages", async () => {
    const trashed = await project();
    await inReview(trashed.id, "w");
    await deleteEntity(db, "project", trashed.id, SYS);
    const closed = await project();
    await inReview(closed.id, "w");
    await db.prepare("UPDATE project SET status = 'abandoned' WHERE id = ?").bind(closed.id).run();
    const p = await project();
    await inReview(p.id, "w");
    await deleteEntity(db, "workpackage", `${p.id}-w`, SYS);

    for (const pid of [trashed.id, closed.id, p.id]) expect(await list(pid, REVIEWER)).toEqual([]);
  });

  it("offers completing a sign_off item to deciders only", async () => {
    const p = await project();
    await inReview(p.id, "signed", { verification: "sign_off" });
    await inReview(p.id, "plain");
    await inReview(p.id, "dm", { verification: "sign_off", reviewer: DM });

    const rows = (await api(`/api/workpackages/reviews?project_id=${p.id}`, REVIEWER)).body;
    expect(rows.map((w: any) => [w.title, w.can_complete])).toEqual(expect.arrayContaining([["signed", false], ["plain", true]]));
    expect(rows).toHaveLength(2);
    expect((await api(`/api/workpackages/reviews?project_id=${p.id}`, DM)).body[0]).toMatchObject({ title: "dm", can_complete: true });
  });

  it("puts the longest waiting first, falling back to the last change without an event", async () => {
    const p = await project();
    for (const key of ["a", "b", "c"]) await inReview(p.id, key);
    const stamp = (key: string, ts: string) => db.prepare("UPDATE event SET ts = ? WHERE entity_id = ?").bind(ts, `${p.id}-${key}`).run();
    await stamp("a", "2026-03-01T00:00:00.000Z");
    await stamp("b", "2026-01-01T00:00:00.000Z");
    await db.prepare("DELETE FROM event WHERE entity_id = ?").bind(`${p.id}-c`).run();
    await db.prepare("UPDATE workpackage SET updated_at = '2026-02-01T00:00:00.000Z' WHERE id = ?").bind(`${p.id}-c`).run();

    const rows = (await api(`/api/workpackages/reviews?project_id=${p.id}`, REVIEWER)).body;
    expect(rows.map((w: any) => w.title)).toEqual(["b", "c", "a"]);
    expect(rows[0].in_review_since).toBe("2026-01-01T00:00:00.000Z");
    expect(rows[1]).not.toHaveProperty("in_review_since");
  });
});

describe("GET /api/workpackages/mine rows", () => {
  it("carry the waiting fields, the lock, the version and whether the project makes them mine", async () => {
    const p = await project();
    await add(p.id, "wait", { owner: OWNER, status: "waiting", waiting_reason: "parts", waiting_until: "2099-01-01" });
    await add(p.id, "via", {});
    await add(p.id, "locked", { owner: OWNER });
    await upsertMilestone(db, p.id, { title: "Closed gate", gate: true, unlocks: [`${p.id}-locked`] }, SYS);

    const rows = (await api(`/api/workpackages/mine?project_id=${p.id}`, OWNER)).body;
    const by = Object.fromEntries(rows.map((w: any) => [w.title, w]));
    expect(by.wait).toMatchObject({ waiting_reason: "parts", waiting_until: "2099-01-01", locked: false, version: 1, via_project: false });
    expect(by.via).toMatchObject({ waiting_reason: null, waiting_until: null, locked: false, via_project: true });
    expect(by.locked).toMatchObject({ locked: true, via_project: false });
    for (const w of rows) {
      expect(w).not.toHaveProperty("review_command");
      expect(w).not.toHaveProperty("review_check_md");
    }
  });

  it("are locked behind a milestone not reached yet, started work too, and free once it is reached", async () => {
    const p = await project();
    await add(p.id, "need", { owner: OTHER });
    await add(p.id, "next", { owner: OWNER });
    await add(p.id, "started", { owner: OWNER, status: "doing" });
    await add(p.id, "free", { owner: OWNER });
    await upsertMilestone(db, p.id, { title: "Plain", requires: [`${p.id}-need`], unlocks: [`${p.id}-next`, `${p.id}-started`] }, SYS);
    const locks = async () =>
      Object.fromEntries(((await api(`/api/workpackages/mine?project_id=${p.id}`, OWNER)).body as any[]).map((w) => [w.title, w.locked]));

    expect(await locks()).toEqual({ next: true, started: true, free: false });
    await add(p.id, "need", { status: "done" });
    expect(await locks()).toEqual({ next: false, started: false, free: false });
  });
});

describe("ready to close and reviews", () => {
  const caller = () => testCaller({ personId: ids[OWNER], role: "editor", channel: "dashboard" });

  it("leaves items in review out, they have their own list", async () => {
    const p = await project();
    await inReview(p.id, "checked", { owner: OWNER, progress: 100 });
    await add(p.id, "full", { owner: OWNER, status: "doing", progress: 100 });
    expect((await readyToClose(db, caller(), { project_id: p.id })).map((w) => w.title)).toEqual(["full"]);
  });

  it("returns waiting_until, so paused work is not shown as overdue", async () => {
    const p = await project();
    await add(p.id, "paused", { owner: OWNER, status: "waiting", waiting_reason: "parts", waiting_until: "2099-01-01", progress: 100 });
    await add(p.id, "plain", { owner: OWNER, status: "doing", progress: 100 });
    const rows = await readyToClose(db, caller(), { project_id: p.id });
    expect(Object.fromEntries(rows.map((w) => [w.title, w.waiting_until]))).toEqual({ paused: "2099-01-01", plain: null });
  });
});
