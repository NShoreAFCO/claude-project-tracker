// People of one project, derived from the project's own references: data layer and REST.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { call, installTestKeys, testCaller, userJwt } from "./helpers";
import { listPersons, upsertPerson } from "../src/data/persons";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { deleteEntity } from "../src/data/entities";
import { NotFoundError } from "../src/data/util";
import type { PersonRow } from "../src/types";

const db = env.DB;
const by = testCaller();
const names = ["owner", "sponsor", "decider", "wpowner", "stake", "both", "elsewhere", "gone", "freed"] as const;
const p = {} as Record<(typeof names)[number], PersonRow>;
let projectId = "";
let emptyId = "";

beforeAll(async () => {
  await installTestKeys();
  for (const n of names) p[n] = await upsertPerson(db, { name: `Ref ${n}`, email: `ref-${n}@example.test`, phone: "123" }, by);
  const project = await createProject(
    db,
    { title: "People refs", owner: p.owner.id, sponsor: p.sponsor.id, decision_maker: p.decider.id },
    by,
  );
  projectId = project.id;
  await upsertWorkpackage(db, projectId, { title: "A", owner: p.wpowner.id, priority_stakeholders: [p.stake.id, p.both.id] }, by);
  await upsertWorkpackage(db, projectId, { title: "B", owner: p.both.id, priority_stakeholders: [p.both.id] }, by);
  await upsertWorkpackage(db, projectId, { title: "Free text", owner: "Somebody Unknown" }, by);
  const trashed = await upsertWorkpackage(db, projectId, { title: "C", owner: p.gone.id, priority_stakeholders: [p.freed.id] }, by);
  await deleteEntity(db, "workpackage", trashed.id, by);
  const other = await createProject(db, { title: "People refs other", owner: p.elsewhere.id }, by);
  await upsertWorkpackage(db, other.id, { title: "X", owner: p.gone.id }, by);
  emptyId = (await createProject(db, { title: "People refs none", status: "idea", owner: null }, by)).id;
});

const rolesByName = async (opts: Parameters<typeof listPersons>[1]) =>
  Object.fromEntries((await listPersons(db, opts)).map((x) => [x.name.replace("Ref ", ""), x.project_roles]));

describe("listPersons by project", () => {
  it("counts every reference kind once; other projects, trashed WPs and free text do not count", async () => {
    const rows = await listPersons(db, { project_id: projectId });
    expect(rows.map((x) => x.name)).toEqual(["Ref both", "Ref decider", "Ref owner", "Ref sponsor", "Ref stake", "Ref wpowner"]);
    expect(await rolesByName({ project_id: projectId })).toEqual({
      both: ["stakeholder", "wp_owner"],
      decider: ["decision_maker"],
      owner: ["owner"],
      sponsor: ["sponsor"],
      stake: ["stakeholder"],
      wpowner: ["wp_owner"],
    });
  });

  it("a project without references is empty, and the plain list carries no roles", async () => {
    expect(await listPersons(db, { project_id: emptyId })).toEqual([]);
    expect((await listPersons(db)).every((x) => !("project_roles" in x))).toBe(true);
  });

  it("combines with users_only and never returns a trashed person, even with include_deleted", async () => {
    await db.prepare("UPDATE person SET access_role = 'editor' WHERE id = ?").bind(p.owner.id).run();
    expect((await listPersons(db, { project_id: projectId, users_only: true })).map((x) => x.id)).toEqual([p.owner.id]);
    await db.prepare("UPDATE person SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?").bind(p.sponsor.id).run();
    const ids = (await listPersons(db, { project_id: projectId, include_deleted: true })).map((x) => x.id);
    expect(ids).not.toContain(p.sponsor.id);
    await db.prepare("UPDATE person SET deleted_at = NULL WHERE id = ?").bind(p.sponsor.id).run();
  });

  it("unknown and trashed projects are not found", async () => {
    await expect(listPersons(db, { project_id: "no-such" })).rejects.toThrow("project no-such not found");
    const doomed = await createProject(db, { title: "People refs doomed", owner: p.owner.id }, by);
    await deleteEntity(db, "project", doomed.id, by);
    await expect(listPersons(db, { project_id: doomed.id })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("GET /api/persons?project_id=", () => {
  const get = async (path: string, email = "user@example.com") =>
    call(path, { jwt: await userJwt(email), envOverride: { ALLOWED_EMAILS: `user@example.com,${email}` } });

  it("filters, and answers 404 for an unknown project", async () => {
    const res = await get(`/api/persons?project_id=${projectId}`);
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Array<PersonRow & { project_roles: string[] }>;
    expect(rows.map((x) => x.id)).toContain(p.stake.id);
    expect(rows.map((x) => x.id)).not.toContain(p.elsewhere.id);
    const missing = await get("/api/persons?project_id=no-such");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "not_found", message: "project no-such not found" });
  });

  it("gives a viewer the same person fields as the plain list", async () => {
    const viewer = "ref-viewer@example.test";
    await upsertPerson(db, { name: "Ref viewer", email: viewer, access_role: "viewer" }, by);
    const plain = (await (await get("/api/persons", viewer)).json()) as PersonRow[];
    const filtered = (await (await get(`/api/persons?project_id=${projectId}`, viewer)).json()) as Array<
      PersonRow & { project_roles?: string[] }
    >;
    for (const { project_roles, ...row } of filtered) {
      expect(project_roles).toBeDefined();
      expect(row).toEqual(plain.find((x) => x.id === row.id));
    }
  });
});
