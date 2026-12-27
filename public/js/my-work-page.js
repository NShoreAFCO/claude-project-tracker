// "My work" page (#/work): a strip of saved views, then either the sections (scope and project filter, my-work.js)
// or one saved view's list (rendering shared with mydash.js), and a "Manage views" panel.
import { h, clear, claimView } from "./dom.js";
import { t } from "./i18n.js";
import { api } from "./api.js";
import { myWorkSections, openedSection, restoreRowFocus, rowFocusPending } from "./my-work.js";
import {
  KINDS,
  normalisePrefs,
  fetchViewRows,
  viewResults,
  activeProjectsPicker,
  createPrefsQueue,
  renderViewsPanel,
} from "./mydash.js";

const SCOPES = ["assigned", "all"];

// the project filter survives the redraw after a write, not a new visit
let lastProjectId = "";

// "2": the default changed to "all", so a choice stored under the old key is not read
const storageKey = (personId) => `tracker.myWork2.${personId ?? "none"}`;

function loadScope(personId) {
  try {
    const value = globalThis.localStorage.getItem(storageKey(personId));
    return SCOPES.includes(value) ? value : "all";
  } catch {
    return "all";
  }
}

function saveScope(personId, scope) {
  try {
    globalThis.localStorage.setItem(storageKey(personId), scope);
  } catch {
    // storage may be blocked; the choice then only lasts for this page view
  }
}

/** `#/work?view=<id>` -> the saved view id ("" for none). */
export function viewIdFromHash(hash) {
  const query = String(hash ?? "").split("?")[1] ?? "";
  return new URLSearchParams(query).get("view") ?? "";
}

/**
 * The new hash for an old personal-view route, or null for any other hash. `#/my` and `#/mine` become `#/work`;
 * a query is kept, and a bare saved-view id (`#/my?<id>`) becomes `?view=<id>`.
 */
export function legacyWorkHash(hash) {
  const [path, query = ""] = String(hash ?? "").split("?");
  if (path !== "#/my" && path !== "#/mine") return null;
  let qs = query;
  if (query && !query.includes("=")) {
    let id = query;
    try {
      id = decodeURIComponent(query);
    } catch {
      // malformed escape: keep the raw text
    }
    qs = `view=${encodeURIComponent(id)}`;
  }
  return qs ? `#/work?${qs}` : "#/work";
}

/** Reflect the open view in the address bar without a route change (Back does not bounce). */
function setViewInUrl(id) {
  const hash = id ? `#/work?view=${encodeURIComponent(id)}` : "#/work";
  try {
    if (globalThis.history?.replaceState) globalThis.history.replaceState(null, "", hash);
  } catch {
    // the address bar stays as it is
  }
}

/**
 * Render the page into `main`; an answer that arrives after another render took `main` over is dropped.
 * `hash` is the address of this view, which differs from the address bar under an open project dialog.
 * `redraw`: the page is on screen already and is drawn again after a write, so its project filter stays.
 */
export async function renderMyWork(main, state, { hash = globalThis.location?.hash, redraw = false } = {}) {
  let current = claimView(main);
  clear(main, h("p", {}, t("loading")));

  let personId = null;
  try {
    const who = await api.whoami();
    personId = who?.person?.id ?? null;
  } catch (error) {
    if (current()) clear(main, h("p.mydash-error", {}, t("mydLoadFailed", { error: error?.message || String(error) })));
    return;
  }
  if (!current()) return;

  // Saved views live in the person's dashboard prefs; a caller without them just gets no strip entries.
  let prefs = normalisePrefs(null);
  try {
    prefs = normalisePrefs((await api.getDashboardPrefs())?.prefs);
  } catch {
    // no prefs: the sections still work
  }
  if (!current()) return;

  const projects = state?.projects ?? [];
  let scope = loadScope(personId);
  let projectId = redraw || rowFocusPending() ? lastProjectId : "";
  lastProjectId = projectId;
  let currentViewId = viewIdFromHash(hash);
  if (!prefs.views.some((v) => v.id === currentViewId)) currentViewId = "";
  // What "Save current view" stores: the open view's option and project, or the picks in the panel.
  const draft = { kind: "my_tasks", projectId: "" };

  const strip = h("div.mw-views", { role: "group", "aria-label": t("mwShell.stripLabel") });
  const content = h("div.mw-content");
  const managePanel = h("section.mydash-views-panel");
  const draftBar = h("div.mydash-bar");
  const manage = h("details.mw-manage", {}, h("summary", {}, t("mwShell.manage")), draftBar, managePanel);

  const currentView = () => prefs.views.find((v) => v.id === currentViewId) ?? null;

  const persist = createPrefsQueue({
    getPrefs: () => prefs,
    setPrefs: (next) => {
      prefs = next;
    },
    onApplied: async () => {
      const gone = currentViewId && !currentView();
      if (gone) currentViewId = "";
      drawStrip();
      drawManage();
      if (gone) {
        setViewInUrl("");
        await showContent();
      } else if (currentView()?.kind === "active_projects") await showContent();
    },
    onFailed: async (error) => {
      drawManage(error);
      if (currentView()?.kind === "active_projects") await showContent();
    },
  });

  function openView(id) {
    currentViewId = id;
    const view = currentView();
    if (view) {
      draft.kind = KINDS.includes(view.kind) ? view.kind : "my_tasks";
      draft.projectId = draft.kind === "active_projects" ? "" : view.project_id || "";
    }
    setViewInUrl(id);
    drawStrip();
    drawDraft();
    void showContent();
  }

  function drawStrip() {
    const pick = (id, label) =>
      h(
        "button",
        {
          type: "button",
          class: id === currentViewId ? "active" : "",
          "aria-pressed": String(id === currentViewId),
          on: { click: () => id !== currentViewId && openView(id) },
        },
        label,
      );
    clear(strip, h("span.mw-views-label", {}, t("mw.title")), pick("", t("mwShell.sectionsView")), prefs.views.map((v) => pick(v.id, v.name)));
  }

  function drawDraft() {
    const kindSelect = h(
      "select.mydash-kind",
      { "aria-label": t("mwShell.draftKind") },
      KINDS.map((k) => h("option", { value: k }, t(`mydKind.${k}`))),
    );
    kindSelect.value = draft.kind;
    kindSelect.addEventListener("change", () => {
      draft.kind = KINDS.includes(kindSelect.value) ? kindSelect.value : "my_tasks";
      if (draft.kind === "active_projects") draft.projectId = "";
      drawDraft();
    });
    const projectSelect = h(
      "select.mydash-project",
      { "aria-label": t("mydProject"), disabled: draft.kind === "active_projects" },
      h("option", { value: "" }, t("mydAllProjects")),
      projects.map((p) => h("option", { value: p.id }, p.title)),
    );
    projectSelect.value = draft.projectId;
    projectSelect.addEventListener("change", () => {
      draft.projectId = projectSelect.value;
    });
    clear(draftBar, h("span.meta", {}, t("mwShell.draftHint")), kindSelect, projectSelect);
  }

  function drawManage(error) {
    renderViewsPanel(
      managePanel,
      { prefs, showDefault: false, current: () => ({ kind: draft.kind, projectId: draft.projectId }), persist, onOpen: (view) => openView(view.id) },
      error,
    );
  }

  async function showContent() {
    if (!current()) return; // a saved preference answered after the page was left or drawn again
    const view = currentView();
    if (view) await showView(view);
    else await showSections();
  }

  async function showView(view) {
    const mine = (current = claimView(main));
    const kind = KINDS.includes(view.kind) ? view.kind : "my_tasks";
    const viewProject = kind === "active_projects" ? "" : view.project_id || "";
    const results = h("div.mydash-results", {}, h("p", {}, t("loading")));
    clear(content, kind === "active_projects" ? activeProjectsPicker(projects, prefs, persist) : null, results);
    try {
      const rows = await fetchViewRows(kind, viewProject, projects, prefs);
      if (!mine()) return;
      clear(results, viewResults(kind, rows));
    } catch (error) {
      if (mine()) clear(results, h("p.mydash-error", {}, t("mydLoadFailed", { error: error?.message || String(error) })));
    }
  }

  async function showSections() {
    const host = h("div.my-work-host");

    const scopeSelect = h(
      "select",
      { "aria-label": t("mw.scopeLabel") },
      SCOPES.map((value) => h("option", { value }, t(`mw.scope.${value}`))),
    );
    scopeSelect.value = scope;
    scopeSelect.addEventListener("change", () => {
      scope = SCOPES.includes(scopeSelect.value) ? scopeSelect.value : "all";
      saveScope(personId, scope);
      void load(host);
    });

    const projectSelect = h(
      "select",
      { "aria-label": t("mw.projectLabel") },
      h("option", { value: "" }, t("mw.allProjects")),
      projects.map((p) => h("option", { value: p.id }, p.title)),
    );
    projectSelect.value = projectId;
    projectSelect.addEventListener("change", () => {
      projectId = lastProjectId = projectSelect.value;
      void load(host);
    });

    clear(content, h("div.toolbar.mw-toolbar", {}, h("h2", { tabindex: "-1" }, t("mw.title")), scopeSelect, projectSelect), host);
    await load(host);
  }

  async function load(host) {
    const mine = (current = claimView(main));
    const assigned = scope === "assigned";
    const withProject = (params) => (projectId ? { ...params, project_id: projectId } : params);
    let data;
    const failed = (e) => ({ error: e?.message || String(e) });
    const scoped = { assigned_only: assigned ? 1 : "" };
    try {
      // the reviews and the recent feed may fail on their own: the other sections still render
      const [gates, reviews, ready, wps, recent] = await Promise.all([
        api.openGates(withProject({ scope: "me" })),
        api.reviewWps(withProject({})).catch(failed),
        api.readyWps(withProject(scoped)),
        api.myWps(withProject(scoped)),
        api.myRecent(withProject({ ...scoped, days: 7, limit: 20 })).catch(failed),
      ]);
      data = {
        gates,
        ready,
        wps,
        reviews: reviews.error ? [] : reviews,
        reviewsError: reviews.error,
        recent: recent.error ? [] : recent,
        recentError: recent.error,
      };
    } catch (error) {
      if (mine()) clear(host, h("p.mydash-error", {}, t("mydLoadFailed", { error: error?.message || String(error) })));
      return;
    }
    if (!mine()) return;
    const today = new Date().toISOString().slice(0, 10);
    clear(host, myWorkSections(data, { today, opened: openedSection() }));
    restoreRowFocus(host, content.querySelector("h2"));
  }

  if (currentView()) {
    draft.kind = KINDS.includes(currentView().kind) ? currentView().kind : "my_tasks";
    draft.projectId = draft.kind === "active_projects" ? "" : currentView().project_id || "";
  }
  drawStrip();
  drawDraft();
  drawManage();
  clear(main, strip, content, manage);
  await showContent();
}
