// Entry point: hash router (#/, #/gantt, #/inbox, #/search?q=…, #/p/<id>[/context][?wp=…|?ms=…]), nav and search.
import config from "../instance/config.js";
import { t, setLocale } from "./i18n.js";
import { loadMe, getVersion, POLICY } from "./access.js";
import { renderUserBar } from "./userbar.js";
import { api } from "./api.js";
import { h, clear, claimView, toastError } from "./dom.js";
import { renderGrid, applyGridQuery } from "./grid.js";
import { renderGantt } from "./gantt.js";
import { renderUpcoming, loadSummary } from "./portfolio.js";
import { renderMyWork, legacyWorkHash } from "./my-work-page.js";
import { renderInbox } from "./inbox.js";
import { openProject, tabFromSegment, dialogUnderlay, viewHashFor } from "./project.js";
import { parseHash, linkTarget, linkFilter, wpHash, msHash } from "./links.js";
import { renderPeople } from "./people.js";
import { renderTrash } from "./trash.js";
import { sidebarModel, renderSidebar, createDrawer, goHome } from "./sidebar.js";
import { PROJECT_CATEGORIES, catLabel } from "./categories.js";

document.getElementById("logo").src = `/instance/${config.app.logo}`;
document.getElementById("favicon").href = `/instance/${config.app.favicon}`;
const main = document.getElementById("main");
const nav = document.getElementById("nav");
const navToggle = document.getElementById("nav-toggle");
const searchForm = document.getElementById("search");
const userbar = document.getElementById("userbar");

/** Shared state: the project list (cards) is reused by forms, inbox and gantt. */
export const state = {
  projects: [],
  summary: null,
  persons: [],
  filter: { status: "", tag: "", category: "", owner: "" },
  inboxCount: 0,
  view: "grid",
};

export async function loadProjects() {
  // persons are only needed for owner names on cards; a failure must not block the grid
  const [projects, persons, summary] = await Promise.all([api.projects(), api.persons().catch(() => state.persons), loadSummary()]);
  state.projects = projects;
  state.summary = summary;
  state.persons = persons;
  return state.projects;
}

/** Re-render the current base view (after any write). */
export async function refresh() {
  try {
    await loadProjects();
    await renderView({ redraw: true });
    updateInboxCount();
  } catch (e) {
    toastError(e);
  }
}

async function updateInboxCount() {
  try {
    state.inboxCount = (await api.inboxCount()).open ?? 0;
  } catch {
    state.inboxCount = 0;
  }
  renderNav();
}

function renderNav() {
  const model = sidebarModel({
    view: state.view,
    categories: PROJECT_CATEGORIES,
    filterCategory: state.filter.category,
    inboxCount: state.inboxCount,
    hostname: location.hostname,
    version: getVersion(),
  });
  renderSidebar(nav, model, { h, clear, t, catLabel, onCategory: pickCategory });
  navToggle.textContent = t("navMenu");
}

/** Category entry: set the grid category filter and show the grid. The dashboard entry passes "" (all categories). */
function pickCategory(ev, key) {
  ev.preventDefault();
  state.filter.category = key;
  closeDrawer();
  if (location.hash === "#/" || location.hash === "" || location.hash === "#") route();
  else location.hash = "#/";
}

const drawer = createDrawer({ doc: document, nav, toggle: navToggle });
const closeDrawer = drawer.close;

// Logo/title: home. Reset filters, close dialogs, scroll to top (also when already on #/).
document
  .getElementById("home")
  .addEventListener("click", () =>
    goHome({ filter: state.filter, getStorage: () => localStorage, doc: document, win: window, closeDrawer, hash: location.hash, route }),
  );

/** Shell texts come from the instance config and the UI locale (index.html carries no brand text). Re-run after a language switch. */
function renderShell() {
  document.title = t("appTitle");
  document.getElementById("app-title").textContent = t("appTitle");
  nav.setAttribute("aria-label", t("navMain"));
  renderSearch();
  renderNav();
  renderUserBar(userbar, onLocaleChange);
}

/** Runtime language switch: no reload; the shell and the current view render again (open dialogs close). */
async function onLocaleChange() {
  renderShell();
  document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  await route();
}

function renderSearch() {
  const input = h("input", { type: "search", name: "q", placeholder: t("searchPlaceholder"), "aria-label": t("searchLabel") });
  clear(searchForm, input, h("button.btn.secondary", { type: "submit" }, t("searchButton")));
  searchForm.onsubmit = (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (q.length < 2) return toastError(new Error(t("searchTooShort")));
    location.hash = `#/search?q=${encodeURIComponent(q)}`;
  };
}

// ---- search hit link: a work package or milestone hit is a real link to its row; project and context document
// hits open the project dialog directly
function searchHitLink(hit) {
  const text = `${hit.title} (${hit.project_id})`;
  const rowHash = { workpackage: wpHash, milestone: msHash }[hit.kind];
  if (rowHash) return h("a.linkbtn", { href: rowHash(hit.project_id, hit.id) }, text);
  const open = () => openProject(hit.project_id, hit.kind === "context_doc" ? { tab: "context", openDoc: hit.id } : {});
  return h("button.linkbtn", { type: "button", on: { click: open } }, text);
}

async function renderSearchResults(q) {
  const current = claimView(main);
  clear(main, h("h2", t("searchResults", { q })), h("p", t("loading")));
  const hits = await api.search(q);
  if (!current()) return;
  const list = h("ul.timeline");
  for (const hit of hits) {
    const label = { project: t("ownerKind.project"), workpackage: t("ownerKind.workpackage"), milestone: t("milestone"), context_doc: t("tabContext") }[hit.kind];
    list.append(h("li", h("span.who", label), h("div", searchHitLink(hit), h("div.meta", hit.snippet))));
  }
  clear(main, h("h2", t("searchResults", { q })), hits.length ? list : h("p.empty", t("searchNone")));
}

/** `redraw`: the same view again after a write; filters that are not in the address stay. */
async function renderView({ redraw = false } = {}) {
  // under an open project dialog the hash is #/p/<id>: redraw the view the dialog closes back to
  const hash = viewHashFor(location.hash);
  const { parts, params } = parseHash(hash);
  const view = ["gantt", "inbox", "search", "people", "trash", "upcoming", "work"].includes(parts[0]) ? parts[0] : "grid";
  state.view = view;
  renderNav();
  if (view === "people") await renderPeople(main, state);
  else if (view === "trash") await renderTrash(main, state);
  else if (view === "upcoming") await renderUpcoming(main);
  else if (view === "work") await renderMyWork(main, state, { hash, redraw });
  else if (view === "gantt") await renderGantt(main, state, redraw, hash);
  else if (view === "inbox") await renderInbox(main, state, hash);
  else if (view === "search") await renderSearchResults(params.get("q") || "");
  else {
    applyGridQuery(state.filter, params);
    renderGrid(main, state);
  }
}

async function route() {
  // the old personal views live on the My work page now; replace the entry so Back does not bounce
  const moved = legacyWorkHash(location.hash);
  if (moved) history.replaceState(null, "", moved);
  const { parts, params } = parseHash(location.hash);
  try {
    if (!state.projects.length) await loadProjects();
    if (parts[0] === "p" && parts[1]) {
      // link to a project: keep the view it came from under the modal; an empty page gets the grid
      const under = dialogUnderlay(!!main.childElementCount, lastBaseHash);
      if (under.renderGrid) {
        state.view = "grid";
        renderNav();
        renderGrid(main, state);
      }
      document.querySelectorAll("dialog[open]").forEach((d) => d.close());
      openProject(parts[1], { tab: tabFromSegment(parts[2]), target: linkTarget(params), filter: linkFilter(params), lastBase: under.closeTo });
      return;
    }
    // navigating to a base view closes any open popup (project, forms, dialogs)
    document.querySelectorAll("dialog[open]").forEach((d) => d.close());
    await renderView();
  } catch (e) {
    clear(main, h("div.callout.conflict", e?.isAuth ? t("errorAuth") : t("errorGeneric", { msg: e?.message || String(e) })));
  }
}

/** Last hash that was not a project dialog; a link that jumps straight to `#/p/...` closes back to it. */
let lastBaseHash = "#/";
window.addEventListener("hashchange", (e) => {
  try {
    const old = new URL(e.oldURL).hash;
    if (old && old !== "#" && !old.startsWith("#/p/")) lastBaseHash = old;
  } catch {
    /* keep the previous value */
  }
  route();
});
// A language saved in the profile form changes the shell too.
window.addEventListener("tracker:locale", () => onLocaleChange());
// Any successful write anywhere (forms, context panel, inbox) → reload cards and the current view.
window.addEventListener("tracker:changed", () => refresh());
// The person's saved language wins over the browser's remembered one, which wins over the instance default.
loadMe().then((me) => {
  if (me?.locale && POLICY.locales.includes(me.locale)) setLocale(me.locale);
  renderShell();
  return route().then(updateInboxCount);
});
