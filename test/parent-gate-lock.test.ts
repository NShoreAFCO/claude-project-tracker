// A gate lock stops starting work, not reopening a parent that has open work again.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { installTestKeys, testCaller } from "./helpers";
import { createProject } from "../src/data/projects";
import { upsertWorkpackage } from "../src/data/workpackages";
import { upsertMilestone } from "../src/data/milestones";
import { applyChanges } from "../src/data/apply-changes";
import { gateLockedWpIds } from "../src/data/gates";
import { mcpCaller } from "../src/auth/caller";
import type { WorkpackageRow } from "../src/types";

const db = env.DB;
const A = testCaller({ actor: "test" });
let n = 0;

const add = async (pid: string, input: Record<string, unknown> = {}) => upsertWorkpackage(db, pid, { title: `Item ${++n}`, ...input }, A);
const agent = () => mcpCaller(db, { email: "user@example.com", clientName: "Claude" });
const row = async (id: string) => (await db.prepare("SELECT * FROM workpackage WHERE id = ?").bind(id).first<WorkpackageRow>())!;

/** An undecided gate locks an unstarted top work package; below it a done sub-work package. */
async function locked() {
  const pid = (await createProject(db, { title: `Locked parent ${++n}`, owner: "Owner" }, A)).id;
  const required = (await add(pid)).id;
  const top = (await add(pid, { code: "WP3" })).id;
  const sub = (await add(pid, { code: "WP3.1", parent_id: top })).id;
  await db.prepare("UPDATE workpackage SET status = 'done', progress = 100 WHERE id = ?").bind(sub).run();
  const gate = (await upsertMilestone(db, pid, { title: "Design gate", gate: true, requires: [required], unlocks: [top] }, A)).id;
  expect((await gateLockedWpIds(db, pid)).has(sub)).toBe(true);
  return { pid, top, sub, gate };
}

beforeAll(async () => {
  await installTestKeys();
});

describe("reopening a gate-locked parent", () => {
  it("lets a new sub-work package pass and warns with the parent and the gate", async () => {
    const g = await locked();
    const out = await upsertWorkpackage(db, g.pid, { title: "New", parent_id: g.sub }, await agent());
    expect(out.status).toBe("todo");
    expect(out.warnings.filter((w) => w.code === "PARENT_GATE_LOCKED")).toEqual([
      expect.objectContaining({ entity_id: g.sub, related_id: g.gate, message: expect.stringMatching(/WP3\.1 .*"Design gate"/) }),
    ]);
    expect((await row(g.sub)).status).toBe("doing");
    expect((await row(g.top)).status).toBe("todo");
  });

  it("does the same in apply_changes", async () => {
    const g = await locked();
    const out = await applyChanges(db, g.pid, [{ op: "wp", title: "New", parent_id: g.sub, description_md: "d" }], await agent());
    expect(out.warnings).toEqual([
      expect.objectContaining({ code: "PARENT_REOPENED", entity_id: g.sub, op: 0 }),
      expect.objectContaining({ code: "PARENT_GATE_LOCKED", entity_id: g.sub, related_id: g.gate, op: 0 }),
    ]);
    expect((await row(g.sub)).status).toBe("doing");
  });

  it("keeps the lock on the written work package itself", async () => {
    const g = await locked();
    const gateLocked = { current: { code: "GATE_LOCKED" } };
    const bot = await agent();
    await expect(upsertWorkpackage(db, g.pid, { title: "New", parent_id: g.sub, status: "doing" }, bot)).rejects.toMatchObject(gateLocked);
    await expect(applyChanges(db, g.pid, [{ op: "wp", title: "New", parent_id: g.sub, status: "doing" }], bot)).rejects.toMatchObject({
      failed: { code: "GATE_LOCKED" },
    });
    await expect(upsertWorkpackage(db, g.pid, { id: g.sub, status: "doing" }, bot)).rejects.toMatchObject(gateLocked);
    expect((await row(g.sub)).status).toBe("done");
  });
});
