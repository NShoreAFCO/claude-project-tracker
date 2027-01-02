import type { Caller, Env, Identity, OwnerKind } from "../types";
import { createProject, getProjectDetail, listProjects, updateProject } from "../data/projects";
import { progressPlan } from "../data/progress";
import { healthByProject } from "../data/health";
import { listWorkpackagesOut, sendBackWorkpackage, sentBackByWp, upsertWorkpackage } from "../data/workpackages";
import { rescheduleWorkpackage } from "../data/reschedule";
import { mineWorkpackages, openWorkpackages, summary, upcomingWorkpackages } from "../data/portfolio";
import { listMilestones, upsertMilestone } from "../data/milestones";
import { listRisks, upsertRisk, type RiskType } from "../data/risks";
import { createBaseline } from "../data/baselines";
import { overrideGateLock, recordGateDecision, type DecisionInput } from "../data/gates";
import { linkBranch } from "../data/branches";
import { assignInboxEvent, listEvents, logProgress, logTokenCost, setScores } from "../data/logs";
import { countInbox, createRule, deleteRule, dismissInbox, listInbox, listRules, restoreInbox } from "../data/inbox";
import { deleteEntity, deletePreview, listTrash, purgeEntity, restoreEntity, type EntityKind } from "../data/entities";
import { getContextBundle, listContext, readContext } from "../data/context-read";
import {
  appendContext,
  deleteContext,
  getRevision,
  listRevisions,
  restoreRevision,
  setContextMeta,
  writeContext,
} from "../data/context-write";
import { search } from "../data/search";
import { omitInternal, redactEvents } from "../data/internal";
import { moveWorkpackages } from "../data/rules";
import { ConflictError, ForbiddenError, ValidationError } from "../data/util";
import { getDashboardPrefs, openGates, putDashboardPrefs } from "../data/mydash";
import { readyToClose, recentForMe, reviewsForMe } from "../data/mywork";
import { handleUpload } from "./upload";
import pkg from "../../package.json";
import { userCaller } from "../auth/caller";
import { REST_ACTIONS, requireAction, restAction, type Action } from "../auth/permissions";
import { GITHUB_WEBHOOK_ROUTE } from "../webhook/github";
import { getPerson, listPersons, upsertPerson } from "../data/persons";
import { HOOK_ROUTE, handleClaudeCodeHook, type HookBody } from "./hooks";
import { printCssResponse, reportResponse } from "../report/respond";
import { isAuditConfigured, runAuditExport } from "../audit/export";

const MAX_JSON = 1024 * 1024;

/**
 * deleted_by_person_id is never sent as a field of a row: the rows read with SELECT * are live, where it is always null, and the trash
 * gives the name. One place for all routes, so a new one cannot send it by accident. The payload of a purge event (diff_json, a string)
 * is sent as stored and has it.
 */
const withoutDeleter = (key: string, value: unknown): unknown => (key === "deleted_by_person_id" ? undefined : value);

export function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  h.set("Cache-Control", "no-store");
  h.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(body, withoutDeleter), { status, headers: h });
}

/** Typed data-layer errors → HTTP; anything else → 500 without details. `by`: a 409's `current` row leaves out what the caller may not see. */
export function errorResponse(e: unknown, by?: Caller): Response {
  const err = e as { status?: number; message?: string; current?: unknown };
  if (err?.status === 409) {
    const cur = err.current;
    const current = cur && typeof cur === "object" && !Array.isArray(cur) ? omitInternal(cur, by) : cur;
    return json({ error: "conflict", message: err.message, current }, 409);
  }
  if (err?.status === 403) return json({ error: "forbidden", message: err.message }, 403);
  if (err?.status === 404) return json({ error: "not_found", message: err.message }, 404);
  if (err?.status === 413) return json({ error: "too_large", message: err.message }, 413);
  if (err?.status === 400) return json({ error: "invalid", message: err.message }, 400);
  console.error("api error", e);
  return json({ error: "internal" }, 500);
}

async function readJson(request: Request, keepOnBehalfOf = false): Promise<Record<string, unknown>> {
  if (Number(request.headers.get("Content-Length") ?? "0") > MAX_JSON) throw new ValidationError("request body too large");
  const text = await request.text();
  if (text.length > MAX_JSON) throw new ValidationError("request body too large");
  if (!text) return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
  } catch {
    throw new ValidationError("body must be a JSON object");
  }
  // Dashboard writes are always attributed to the logged-in person; on_behalf_of only matters for
  // service tokens (hook endpoint), so it is dropped here rather than reaching the data layer.
  if (keepOnBehalfOf) return v as Record<string, unknown>;
  const { on_behalf_of: _ignored, ...body } = v as Record<string, unknown>;
  return body;
}

const optNum = (v: unknown): number | undefined =>
  typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : undefined;
const reqStr = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new ValidationError(`${name} is required`);
  return v;
};

type Ctx = { req: Request; url: URL; env: Env; db: D1Database; by: Caller; identity: Identity; params: string[] };
type Handler = (c: Ctx) => Promise<unknown>;
/** [method, path regex, handler, route key "METHOD pattern", action (undefined = unmapped → refused)]. */
const routes: Array<[string, RegExp, Handler, string, Action | undefined]> = [];
/** Registers a route; its Action comes from the central table (src/auth/permissions.ts), checked before the handler. */
const route = (method: string, pattern: string, h: Handler) => {
  const key = `${method} ${pattern}`;
  routes.push([method, new RegExp(`^${pattern.replace(/:[a-z]+/g, "([^/]+)")}$`), h, key, restAction(key)]);
};

// ---- session (registered first: these paths would otherwise match /api/context/:id)
route("GET", "/api/whoami", async ({ db, by, identity }) => ({
  identity,
  person: by.personId ? await getPerson(db, by.personId) : null,
  version: pkg.version,
}));
route("GET", "/api/context/bundle", async ({ db, url }) => bundle(url, db));

// ---- projects
const todayUtc = (): string => new Date().toISOString().slice(0, 10);
// Health, the sent-back comments (and the detail progress_plan and my_review_ids) are added here, not in listProjects / getProjectDetail: the MCP
// tools share those and must not change.
route("GET", "/api/projects", async ({ db, url, by }) => {
  const cards = await listProjects(
    db,
    {
      status: url.searchParams.get("status") ?? undefined,
      tag: url.searchParams.get("tag") ?? undefined,
      owner: url.searchParams.get("owner") ?? undefined,
    },
    by,
  );
  const health = await healthByProject(db, todayUtc(), cards.map((c) => c.id));
  return cards.map((c) => ({ ...c, health: health.get(c.id) ?? null }));
});
route("POST", "/api/projects", async ({ db, req, by }) => createProject(db, await readJson(req), by));
route("GET", "/api/projects/:id", async ({ db, params, by }) => {
  const project = await getProjectDetail(db, params[0], by);
  const health = await healthByProject(db, todayUtc(), [params[0]]);
  const flat = (list: typeof project.workpackages): typeof project.workpackages => list.flatMap((w) => [w, ...flat(w.children as typeof list)]);
  const plan = progressPlan(flat(project.workpackages), todayUtc(), project.project.progress_mode);
  // the page asks the query of My work which reviews wait for the caller, so both follow one rule; ids only
  const myReviewIds = (await reviewsForMe(db, by, { project_id: params[0] })).map((w) => w.id);
  return { ...project, progress_plan: plan, health: health.get(params[0]) ?? null, sent_back: await sentBackByWp(db, params[0]), my_review_ids: myReviewIds };
});
/** F9: read-only project report; format=md|html|pdf. Returns a ready Response (not JSON). */
route("GET", "/api/projects/:id/report", async ({ db, env, url, params }) =>
  reportResponse(db, env, params[0], url.searchParams.get("format") ?? "html"),
);
route("GET", "/api/report/print.css", async () => printCssResponse());
route("PATCH", "/api/projects/:id", async ({ db, req, by, params }) => {
  const { expected_version, ...patch } = await readJson(req);
  return updateProject(db, params[0], patch, by, optNum(expected_version));
});
route("DELETE", "/api/projects/:id", async ({ db, by, params }) => deleteEntity(db, "project", params[0], by));
/** F3: move open WPs (with sub-WPs) to a follow-up project; body {to_project_id, ids}. */
route("POST", "/api/projects/:id/move-workpackages", async ({ db, req, by, params }) => {
  const { to_project_id, ids } = await readJson(req);
  return moveWorkpackages(db, params[0], reqStr(to_project_id, "to_project_id"), ids as string[], by);
});

/** F4: snapshot the project's WP and milestone dates; body {label}. */
route("POST", "/api/projects/:id/baselines", async ({ db, req, by, params }) => {
  const { label } = await readJson(req);
  return createBaseline(db, params[0], reqStr(label, "label"), by);
});

// ---- risk and nonconformity log (F6)
route("GET", "/api/risks", async ({ db, url }) =>
  listRisks(db, {
    project_id: url.searchParams.get("project_id") ?? undefined,
    status: url.searchParams.get("status") ?? undefined,
    type: (url.searchParams.get("type") ?? undefined) as RiskType | undefined,
  }),
);
route("POST", "/api/risks", async ({ db, req, by }) => {
  const { project_id, expected_version, ...input } = await readJson(req);
  return upsertRisk(db, reqStr(project_id, "project_id"), input, by, optNum(expected_version));
});
route("PATCH", "/api/risks/:id", async ({ db, req, by, params }) => {
  const { project_id, expected_version, ...input } = await readJson(req);
  return upsertRisk(db, reqStr(project_id, "project_id"), { ...input, id: params[0] }, by, optNum(expected_version));
});
route("DELETE", "/api/risks/:id", async ({ db, by, params }) => deleteEntity(db, "risk", params[0], by));

// ---- portfolio overview (F9), read-only
route("GET", "/api/portfolio/summary", async ({ db }) => summary(db, new Date().toISOString().slice(0, 10)));
route("GET", "/api/workpackages/upcoming", async ({ db, url }) =>
  upcomingWorkpackages(db, {
    project_id: url.searchParams.get("project_id") ?? undefined,
    limit: optNum(url.searchParams.get("limit")),
  }),
);
route("GET", "/api/workpackages/mine", async ({ db, url, by }) =>
  mineWorkpackages(db, by.personId, {
    assigned_only: ["1", "true"].includes(url.searchParams.get("assigned_only") ?? ""),
    sort: (url.searchParams.get("sort") ?? undefined) as "project" | "in_progress" | "start" | "end" | undefined,
    human_only: ["1", "true"].includes(url.searchParams.get("human_only") ?? ""),
    project_id: url.searchParams.get("project_id") || undefined,
  }),
);
// my-dashboard data (QoL D5): for people with a dashboard login only, like /mine
route("GET", "/api/workpackages/open", async ({ db, url, by }) => {
  if (!by.personId) throw new ForbiddenError("this is for people with a dashboard login");
  return openWorkpackages(db, {
    human_only: ["1", "true"].includes(url.searchParams.get("human_only") ?? ""),
    project_id: url.searchParams.get("project_id") || undefined,
    limit: optNum(url.searchParams.get("limit")),
  });
});
route("GET", "/api/gates/open", async ({ db, url, by }) => {
  const scope = url.searchParams.get("scope") ?? "me";
  if (scope !== "me" && scope !== "all") throw new ValidationError("scope must be me|all");
  return openGates(db, by, { scope, project_id: url.searchParams.get("project_id") || undefined });
});

// ---- my work: what changed on my work packages, gates and projects while I was away
route("GET", "/api/me/recent", async ({ db, url, by }) => {
  const bounded = (name: string, def: number, max: number): number => {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === "") return def;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > max) throw new ValidationError(`${name} must be a whole number from 1 to ${max}`);
    return n;
  };
  const days = bounded("days", 7, 30);
  const limit = bounded("limit", 20, 100);
  return redactEvents(
    await recentForMe(db, by, {
      days,
      limit,
      assigned_only: ["1", "true"].includes(url.searchParams.get("assigned_only") ?? ""),
      project_id: url.searchParams.get("project_id") || undefined,
    }),
    by,
  );
});

// ---- ready to close: finished work packages the caller may close now (viewers and personless callers: none)
route("GET", "/api/workpackages/ready", async ({ db, url, by }) =>
  readyToClose(db, by, {
    assigned_only: ["1", "true"].includes(url.searchParams.get("assigned_only") ?? ""),
    project_id: url.searchParams.get("project_id") || undefined,
  }),
);
// ---- /ready to close

// ---- waiting for my check (viewers and personless callers: none)
route("GET", "/api/workpackages/reviews", async ({ db, url, by }) =>
  reviewsForMe(db, by, { project_id: url.searchParams.get("project_id") || undefined }),
);

// ---- work packages
route("GET", "/api/workpackages", async ({ db, url, by }) => listWorkpackagesOut(db, reqStr(url.searchParams.get("project_id"), "project_id"), by));
route("POST", "/api/workpackages", async ({ db, req, by }) => {
  const { project_id, expected_version, ...input } = await readJson(req);
  return upsertWorkpackage(db, reqStr(project_id, "project_id"), input, by, optNum(expected_version));
});
route("PATCH", "/api/workpackages/:id", async ({ db, req, by, params }) => {
  const { project_id, expected_version, ...input } = await readJson(req);
  return upsertWorkpackage(db, reqStr(project_id, "project_id"), { ...input, id: params[0] }, by, optNum(expected_version));
});
route("DELETE", "/api/workpackages/:id", async ({ db, by, params }) => deleteEntity(db, "workpackage", params[0], by));
/** F5: let a gate-locked WP start before the decision; body {reason}. Dashboard persons only (editor or above). */
route("POST", "/api/workpackages/:id/gate-override", async ({ db, req, by, params }) => {
  const { reason } = await readJson(req);
  return overrideGateLock(db, params[0], reqStr(reason, "reason"), by);
});
/** The reviewer sends a WP in review back to doing; body {comment, expected_version}. */
route("POST", "/api/workpackages/:id/send-back", async ({ db, req, by, params }) => {
  const { comment, expected_version } = await readJson(req);
  return sendBackWorkpackage(db, params[0], comment, by, optNum(expected_version));
});

/** A new end date: preview (dry_run) or write; body {end_date, cascade, dry_run, versions}. */
route("POST", "/api/workpackages/:id/reschedule", async ({ db, req, by, params }) =>
  rescheduleWorkpackage(db, params[0], await readJson(req), by),
);

route("GET", "/api/milestones", async ({ db, url }) => listMilestones(db, reqStr(url.searchParams.get("project_id"), "project_id")));
route("POST", "/api/milestones", async ({ db, req, by }) => {
  const { project_id, expected_version, ...input } = await readJson(req);
  return upsertMilestone(db, reqStr(project_id, "project_id"), input, by, optNum(expected_version));
});
route("PATCH", "/api/milestones/:id", async ({ db, req, by, params }) => {
  const { project_id, expected_version, ...input } = await readJson(req);
  return upsertMilestone(db, reqStr(project_id, "project_id"), { ...input, id: params[0] }, by, optNum(expected_version));
});
route("DELETE", "/api/milestones/:id", async ({ db, by, params }) => deleteEntity(db, "milestone", params[0], by));
/** F5: record a gate decision; body {decision, note_md?, evidence?, conditions?, on_behalf_of_decision_maker?}. */
route("POST", "/api/milestones/:id/decisions", async ({ db, req, by, params }) => {
  const { decision, note_md, evidence, conditions, on_behalf_of_decision_maker } = await readJson(req);
  return recordGateDecision(db, params[0], { decision, note_md, evidence, conditions, on_behalf_of_decision_maker } as DecisionInput, by);
});

// ---- persons (spec §4.1): editors add and edit stakeholders; only admins change access roles or a user's email
route("GET", "/api/persons", async ({ db, url }) =>
  listPersons(db, {
    users_only: url.searchParams.get("users_only") === "true",
    include_deleted: url.searchParams.get("include_deleted") === "true",
    // only the persons this project references, each with project_roles
    project_id: url.searchParams.get("project_id") ?? undefined,
  }),
);
route("POST", "/api/persons", async ({ db, req, by }) => {
  const { id: _id, expected_version: _v, ...input } = await readJson(req);
  return upsertPerson(db, input, by);
});
/** Own profile: only locale, display_name and phone. Registered before /:id so "me" is not taken as an id. */
const OWN_PROFILE_FIELDS = ["locale", "display_name", "phone"];
route("GET", "/api/persons/me/dashboard", async ({ db, by }) => getDashboardPrefs(db, by));
route("PUT", "/api/persons/me/dashboard", async ({ db, req, by }) => putDashboardPrefs(db, (await readJson(req)).prefs, by));
route("PATCH", "/api/persons/me", async ({ db, req, by }) => {
  const { expected_version, ...input } = await readJson(req);
  const other = Object.keys(input).filter((k) => !OWN_PROFILE_FIELDS.includes(k));
  if (other.length) throw new ValidationError(`only ${OWN_PROFILE_FIELDS.join(", ")} can be changed here (got ${other.join(", ")})`);
  if (!by.personId) throw new ValidationError("no person for this login");
  return upsertPerson(db, { ...input, id: by.personId }, by, optNum(expected_version));
});
route("PATCH", "/api/persons/:id", async ({ db, req, by, params }) => {
  const { expected_version, ...input } = await readJson(req);
  return upsertPerson(db, { ...input, id: params[0] }, by, optNum(expected_version));
});
route("DELETE", "/api/persons/:id", async ({ db, by, params }) => deleteEntity(db, "person", params[0], by));

// ---- trash (spec F10): deletes are soft; restore (admins only), purge (admins) after policy.retention_days
route("GET", "/api/trash", async ({ db }) => listTrash(db));
route("POST", "/api/trash/:kind/:id/restore", async ({ db, by, params }) => restoreEntity(db, params[0] as EntityKind, params[1], by));
route("DELETE", "/api/trash/:kind/:id", async ({ db, by, params }) => purgeEntity(db, params[0] as EntityKind, params[1], by));
/** What a delete would take along, for the confirm text: {kind, id, title, children: {workpackages, milestones, context_docs}}. */
route("GET", "/api/delete-preview", async ({ db, url }) =>
  deletePreview(db, reqStr(url.searchParams.get("kind"), "kind") as EntityKind, reqStr(url.searchParams.get("id"), "id")),
);

// ---- audit (manual trigger of the hourly export; user identities only, like every /api route)
route("POST", "/api/audit/run", async ({ env }) => {
  if (!isAuditConfigured(env)) throw new ConflictError("audit not configured", null);
  return runAuditExport(env);
});

// ---- branches, scores, token cost, progress
route("POST", "/api/branches", async ({ db, req, by }) => {
  const { project_id, ...input } = await readJson(req);
  return linkBranch(db, reqStr(project_id, "project_id"), input as never, by);
});
route("DELETE", "/api/branches/:id", async ({ db, by, params }) => deleteEntity(db, "branch", params[0], by));
route("POST", "/api/scores", async ({ db, req, by }) => {
  const { project_id, scores } = await readJson(req);
  return setScores(db, reqStr(project_id, "project_id"), scores as never, by);
});
route("POST", "/api/token-cost", async ({ db, req, by }) => {
  const { project_id, ...input } = await readJson(req);
  return logTokenCost(db, reqStr(project_id, "project_id"), input as never, by);
});
route("POST", "/api/progress", async ({ db, req, by }) => logProgress(db, (await readJson(req)) as never, by));

// ---- events, inbox, search
route("GET", "/api/events", async ({ db, url, by }) =>
  redactEvents(
    await listEvents(db, {
      project_id: url.searchParams.get("project_id") ?? undefined,
      limit: optNum(url.searchParams.get("limit")),
      before_id: optNum(url.searchParams.get("before_id")),
    }),
    by,
  ),
);
route("GET", "/api/search", async ({ db, url }) => search(db, url.searchParams.get("q") ?? ""));

// ---- inbox triage (unassigned hook and webhook events; no MCP tool). The fixed paths below never match
// the /api/inbox/:id/assign pattern, which needs the /assign suffix. Dismiss and restore answer 200 (no create).
route("GET", "/api/inbox", async ({ db, url, by }) =>
  redactEvents(await listInbox(db, { state: url.searchParams.get("state") ?? undefined, limit: optNum(url.searchParams.get("limit")) }), by),
);
route("GET", "/api/inbox/count", async ({ db }) => ({ open: await countInbox(db) }));
route("POST", "/api/inbox/dismiss", async ({ db, req, by }) => json({ dismissed: await dismissInbox(db, (await readJson(req)).ids, by) }));
route("POST", "/api/inbox/restore", async ({ db, req, by }) => json({ restored: await restoreInbox(db, (await readJson(req)).ids, by) }));
route("POST", "/api/inbox/:id/assign", async ({ db, req, by, params }) => {
  const { project_id } = await readJson(req);
  await assignInboxEvent(db, Number(params[0]), reqStr(project_id, "project_id"), by);
  return { ok: true };
});
// Rules hold folder paths, which viewers may not see (spec F12): even the list needs write.
route("GET", "/api/inbox/rules", async ({ db }) => listRules(db));
route("POST", "/api/inbox/rules", async ({ db, req, by }) => createRule(db, await readJson(req), by));
route("DELETE", "/api/inbox/rules/:id", async ({ db, by, params }) => {
  await deleteRule(db, params[0], by);
  return { ok: true };
});

// ---- context
route("GET", "/api/context", async ({ db, url }) =>
  listContext(
    db,
    {
      owner_kind: reqStr(url.searchParams.get("owner_kind"), "owner_kind") as OwnerKind,
      owner_id: reqStr(url.searchParams.get("owner_id"), "owner_id"),
    },
    url.searchParams.get("inherited") === "true",
  ),
);
route("POST", "/api/context/upload", async ({ req, db, by }) => handleUpload(req, db, by));
route("POST", "/api/context", async ({ db, req, by }) => {
  const b = await readJson(req);
  const source = b.source === "paste" || b.source === "upload" ? b.source : "paste";
  const args = { ...b, source, replace: typeof b.replace === "boolean" ? b.replace : undefined } as Parameters<typeof writeContext>[1];
  return writeContext(db, args, by);
});
route("GET", "/api/context/revisions/:rev", async ({ db, params }) => getRevision(db, Number(params[0])));
route("GET", "/api/context/:id", async ({ db, params }) => readContext(db, { doc_id: params[0] }));
route("PUT", "/api/context/:id", async ({ db, req, by, params }) => {
  // Replace content of an existing doc, addressed by id (owner and slug stay the same).
  const b = await readJson(req);
  const doc = await readContext(db, { doc_id: params[0] });
  return writeContext(
    db,
    {
      owner_kind: doc.owner_kind,
      owner_id: doc.owner_id,
      slug: doc.slug,
      title: typeof b.title === "string" && b.title.trim() ? b.title : doc.title,
      content_md:
        typeof b.content_md === "string"
          ? b.content_md
          : (() => {
              throw new ValidationError("content_md is required");
            })(),
      source: doc.source,
      expected_version: optNum(b.expected_version),
    },
    by,
  );
});
route("PATCH", "/api/context/:id", async ({ db, req, by, params }) => {
  const b = await readJson(req);
  return setContextMeta(
    db,
    params[0],
    {
      title: typeof b.title === "string" ? b.title : undefined,
      pinned: typeof b.pinned === "boolean" ? b.pinned : undefined,
      sort: optNum(b.sort),
      status: typeof b.status === "string" ? b.status : undefined,
    },
    by,
  );
});
route("POST", "/api/context/:id/append", async ({ db, req, by, params }) => {
  const b = await readJson(req);
  return appendContext(
    db,
    { doc_id: params[0], text: reqStr(b.text, "text"), heading: typeof b.heading === "string" ? b.heading : undefined },
    by,
  );
});
route("DELETE", "/api/context/:id", async ({ db, by, params }) => deleteContext(db, params[0], by));
route("GET", "/api/context/:id/revisions", async ({ db, params }) => listRevisions(db, params[0]));
route("POST", "/api/context/:id/restore", async ({ db, req, by, params }) => {
  const b = await readJson(req);
  const rev = optNum(b.revision_id);
  if (rev === undefined) throw new ValidationError("revision_id is required");
  return restoreRevision(db, params[0], rev, by, optNum(b.expected_version));
});

async function bundle(url: URL, db: D1Database): Promise<Response> {
  const b = await getContextBundle(db, {
    project_id: reqStr(url.searchParams.get("project_id"), "project_id"),
    workpackage_id: url.searchParams.get("workpackage_id") || null,
    branch_id: url.searchParams.get("branch_id") || null,
    max_bytes: optNum(url.searchParams.get("max_bytes")),
    include_obsolete: url.searchParams.get("include_obsolete") === "true",
  });
  if (url.searchParams.get("format") !== "md") return json(b);
  const name = `context-${url.searchParams.get("branch_id") || url.searchParams.get("workpackage_id") || url.searchParams.get("project_id")}.md`;
  return new Response(b.markdown, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name.replace(/[^\w.-]/g, "_")}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** /api/* for a user identity (Access-authenticated). */
export async function handleApi(request: Request, env: Env, identity: Identity & { kind: "user" }): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const db = env.DB;
  let by: Caller | undefined;
  try {
    // Person resolution happens once per request (creates the person on first login); the role is read
    // from the person row here, so a role change applies from the next request on (nothing is cached).
    by = await userCaller(db, identity.email);
    for (const [method, re, h, , action] of routes) {
      const m = re.exec(path);
      if (m && method === request.method) {
        // F11: one Action per route, checked before the handler runs; an unmapped route is refused.
        if (!action) throw new ForbiddenError(`no permission is defined for ${method} ${path}`);
        requireAction(by, action);
        const params = m.slice(1).map(decodeURIComponent);
        const out = await h({ req: request, url, env, db, by, identity, params });
        const created =
          request.method === "POST" &&
          path !== "/api/context/upload" &&
          !path.endsWith("/assign") &&
          !path.endsWith("/move-workpackages") &&
          !path.endsWith("/gate-override") &&
          !path.endsWith("/send-back") &&
          !path.endsWith("/reschedule") &&
          !path.startsWith("/api/trash/");
        if (out instanceof Response) return out;
        return json(out, created ? 201 : 200);
      }
    }
    return routes.some(([, re]) => re.test(path)) ? json({ error: "method_not_allowed" }, 405) : json({ error: "not_found" }, 404);
  } catch (e) {
    return errorResponse(e, by);
  }
}

/** /api/hooks/* — user or allow-listed service token. */
export async function handleHooks(request: Request, env: Env, identity?: Identity): Promise<Response> {
  const path = new URL(request.url).pathname;
  try {
    if (`${request.method} ${path}` === HOOK_ROUTE) {
      const body = (await readJson(request, true)) as HookBody;
      // on_behalf_of is for service tokens; a logged-in user posting here acts for themselves only, and
      // needs the route's role (a viewer must not write through the hook's service caller). Service
      // tokens are checked in handleClaudeCodeHook (they act as editor).
      if (identity?.kind === "user") {
        const user = await userCaller(env.DB, identity.email);
        requireAction(user, REST_ACTIONS[HOOK_ROUTE]);
        body.on_behalf_of = user.personId;
      }
      return json(await handleClaudeCodeHook(body, env));
    }
    return json({ error: "not_found" }, 404);
  } catch (e) {
    return errorResponse(e);
  }
}

/** Every REST route key ("METHOD pattern"), for the permission coverage test. */
export const restRouteKeys = (): string[] => [...routes.map(([, , , key]) => key), HOOK_ROUTE, GITHUB_WEBHOOK_ROUTE];
