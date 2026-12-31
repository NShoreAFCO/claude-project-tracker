// Project popup: Overview (description, WP tree, branches, scorecard, token cost, timeline, copy buttons) and Context.
import { t, fmtDate, fmtDateTime, fmtNum, fmtPct, STRINGS } from "./i18n.js";
import { lateness, lateChip } from "./lateness.js";
import { renderRisks } from "./risks.js";
import { basisLabel, riskChip, staleChip, lastActivity } from "./progress-view.js";
import { utcDateString } from "./portfolio.js";
import { api } from "./api.js";
import { h, clear, openModal, statusChip, progressBar, copyText, toast, toastError, menuButton, personBadge, ageDays } from "./dom.js";
import { closureDialog } from "./closure.js";
import { can, gate as roleGate, getMe } from "./access.js";
import { statusPanel } from "./status-panel.js";
import { rescheduleDialog } from "./reschedule-dialog.js";
import { pipFor } from "./my-pip.js";
import { renderMarkdown } from "./markdown.js";
import { sortTreeByCode } from "./order.js";
import { catChip } from "./categories.js";
import { healthChip } from "./health.js";
import { projectLink, resolveTarget } from "./links.js";
import { whoDid } from "./actor.js";

import {
  changed,
  projectForm,
  wpForm,
  branchForm,
  scoresForm,
  tokenCostForm,
  logProgressForm,
  milestoneForm,
  adjustProgressDialog,
  adjustProjectProgressForm,
  markCompleteDialog,
  deleteEntity,
} from "./forms.js";
import { renderContextPanel, openDocViewer } from "./context.js";
import { collectIssues, issuesByEntity, gateDecisionPending } from "./schedule-ui.js";
import { issueList, issueBadge, scheduleMeta, placeMilestones, pruneTree } from "./schedule-view.js";
import {
  wpRow,
  wpItem,
  treeHead,
  hasFoldableSubs,
  openWorkHint,
  doneSubCount,
  doneToggleLabel,
  canMarkDone,
  rowActions,
  slimMilestoneRow,
  wpDependencies,
  depTargetId,
  depLink,
  depLine,
  blockedRef,
  sortRefs,
  revealFold,
  revealTarget,
  isInProgress,
  searchWords,
  matchesText,
  matchesOnlyDescription,
  filterTree,
  markText,
} from "./wp-tree.js";
import { decisionDialog, baselineDialog } from "./gates-ui.js";
import { taskName, panelParts, closeTaskPanel, waitingText } from "./task-panel.js";
import { reviewCommand, reviewButtons } from "./review-ui.js";

/** Re-renders, then puts keyboard focus back on the control that was toggled (the render replaces it). */
export function renderRefocus(render, find) {
  render();
  find()?.focus();
}

/** Dialog heading: title, health chip (only when health is known), status chip. */
export function headingNodes(p, health) {
  const hc = healthChip(health);
  return hc ? [p.title, " ", hc, " ", statusChip(p.status)] : [p.title, " ", statusChip(p.status)];
}

/** Render sanitised markdown into a container (the only innerHTML use in the app). */
export function mdBlock(src) {
  const el = h("div.md");
  el.innerHTML = renderMarkdown(src || "");
  return el;
}

const block = (title, actions, ...content) => h("section.block", h("header", h("h3", title), actions || null), ...content);

/** Same-origin URL of a project report. */
const reportUrl = (projectId, format) => `/api/projects/${encodeURIComponent(projectId)}/report?format=${format}`;

/** Click a temporary anchor (new tab, or a download when `download` is set). */
function clickAnchor(attrs) {
  const a = h("a", attrs);
  document.body.append(a);
  a.click();
  a.remove();
}

/** Report button (spec F9): PDF by default (fetched, so a 503 can be shown); the menu opens HTML in a tab and downloads Markdown. */
function reportActions(projectId) {
  const openHtml = () => clickAnchor({ href: reportUrl(projectId, "html"), target: "_blank", rel: "noopener" });
  const downloadMd = () => clickAnchor({ href: reportUrl(projectId, "md"), download: `${projectId}.md` });
  const downloadPdf = async () => {
    try {
      const blob = await api.report(projectId, "pdf");
      const url = URL.createObjectURL(blob);
      clickAnchor({ href: url, download: `${projectId}.pdf` });
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      if (e.status === 503 && e.body?.error === "pdf_unavailable")
        toast(t("reportPdfUnavailable"), true, { label: t("reportOpenHtml"), onClick: openHtml });
      else toastError(e);
    }
  };
  return h(
    "span.report-actions",
    h("button.btn.small.secondary", { type: "button", on: { click: downloadPdf } }, t("report")),
    menuButton(t("reportFormats"), [
      { label: t("reportHtml"), onClick: openHtml },
      { label: t("reportMd"), onClick: downloadMd },
    ]),
  );
}

const smallBtn = (label, onClick, cls = "ghost", extra = {}) =>
  h(`button.btn.small.${cls}`, { type: "button", ...extra, on: { click: onClick } }, label);
/** Buttons and menus that change data: hidden below the editor role (the server is the gate, this is convenience). */
const writeBtn = (label, onClick, cls) => roleGate(smallBtn(label, onClick, cls), "write");
const writeMenu = (label, items) => roleGate(menuButton(label, items), "write");

/** An open leaf has no children and is neither done nor dropped; only it takes a progress value of its own. */
export const isOpenLeaf = (w) => !w.children?.length && w.status !== "done" && w.status !== "dropped";

/** Visible "Log progress" button of an open leaf row (null for other rows and for viewers). Opens the dialog on that work package. */
export function logProgressRowButton(projectId, tree, w) {
  if (!isOpenLeaf(w)) return null;
  return writeBtn(t("logProgress"), () => logProgressForm(projectId, tree, { wp: w }), "secondary");
}

/** Whether the caller may mark this work package done (the work package itself must pass `canMarkDone` as well). */
export const canMarkDoneNow = (w) => canMarkDone(w) && !w.locked && can(w.verification === "sign_off" ? "verify_sign_off" : "write");

/** The open gate that locks this work package or, since a lock reaches down the tree, one of its parents. */
function lockingGate(w, milestones, tree) {
  const byId = new Map(flatten(tree).map((x) => [x.id, x]));
  for (let x = w; x; x = byId.get(x.parent_id)) {
    const gate = milestones?.find((ms) => ms.unlocks?.includes(x.id) && ms.reached_at === null);
    if (gate) return gate;
  }
  return null;
}

/**
 * Why a work package at 100 % cannot be closed by the caller: `{ key, vars }` for `t`, or null (it is not ready, or
 * the caller may close it). `project` carries `decision_maker`, `milestones` and the `workpackages` tree.
 */
export function markDoneReason(w, project = {}) {
  if (!canMarkDone(w) || canMarkDoneNow(w)) return null;
  if (w.locked) {
    const gate = lockingGate(w, project.milestones, project.workpackages);
    return { key: "closeWaitsGate", vars: { gate: gate?.code || gate?.title || "" } };
  }
  if (w.verification === "sign_off") {
    // a decision maker that is only free text has no `name`
    const name = project.decision_maker?.name;
    return name ? { key: "closeWaitsSignOffBy", vars: { name } } : { key: "closeWaitsSignOff", vars: {} };
  }
  return { key: "closeWaitsEditor", vars: {} };
}

/**
 * Visible "Mark done" button of a work package at 100 %, or the note saying why the caller cannot close it (null below
 * 100 %, when done or dropped). `before` runs ahead of the dialog (the task panel closes itself there); a function it
 * returns gets the dialog's result.
 */
export function markDoneRowButton(projectId, w, before = null, project = {}) {
  const reason = markDoneReason(w, project);
  if (reason) return h("span.meta.row-done-why", t(reason.key, reason.vars));
  if (!canMarkDoneNow(w)) return null;
  const click = () => {
    const after = before?.();
    const dialog = markCompleteDialog(projectId, w);
    if (after) Promise.resolve(dialog).then(after);
  };
  return h("button.btn.small.secondary.row-mark-done", { type: "button", on: { click } }, t("markComplete"));
}

/** The URL the project dialog was opened from; closing it puts this back instead of `#/`. */
let baseHash = "#/";

/** Hash to return to for a dialog opened at `hash`; `dialogOpen` = another project dialog is already showing. */
export function returnHashFor(hash, dialogOpen, previous = "#/", lastBase = "#/") {
  if (!hash || hash === "#") return "#/";
  if (hash.startsWith("#/p/")) return dialogOpen ? previous : lastBase || "#/";
  return hash;
}

/**
 * Hash of the view to (re)render. While a project dialog is open the hash is `#/p/<id>`; a reload then
 * redraws the view the dialog closes back to (`back`), not the grid.
 */
export function viewHashFor(hash, back = baseHash) {
  return hash && hash.startsWith("#/p/") ? back || "#/" : hash;
}

/**
 * What a `#/p/<id>` route puts under the dialog and where closing it goes back to.
 * Something already on screen stays (closing returns to the view it came from, `lastBase`);
 * an empty page (deep link, reload) gets the plain grid and closes to `#/`.
 */
export function dialogUnderlay(hasContent, lastBase = "#/") {
  return hasContent ? { renderGrid: false, closeTo: lastBase || "#/" } : { renderGrid: true, closeTo: "#/" };
}

/** Tab named by the last route segment; `kontext` is the old name of `context`. */
export function tabFromSegment(seg) {
  return seg === "context" || seg === "kontext" ? "context" : seg === "risks" ? "risks" : "overview";
}

/** Route hash of a project tab; `params` (URLSearchParams: deep link target, filter state) are kept as the query. */
export function projectHash(id, tab, params) {
  const query = params?.toString();
  return `${projectLink(id)}${tab === "context" ? "/context" : tab === "risks" ? "/risks" : ""}${query ? `?${query}` : ""}`;
}

export async function openProject(id, { tab = "overview", owner = null, openDoc = null, target = null, filter = null, lastBase = "#/" } = {}) {
  baseHash = returnHashFor(location.hash, !!document.querySelector("dialog[open]"), baseHash, lastBase);
  const back = baseHash;
  let detail;
  // a deep link target names a row of the Overview
  let current = { tab: target ? "overview" : tab, owner };
  const fold = {
    open: new Set(),
    issuesOnly: false,
    doneOpen: false,
    more: new Set(), // unfolded columns of the status panel
    blocks: { details: false, description: false, scorecard: false, branches: false, tokenCost: false, timeline: true },
  };
  const tabs = h("div.tabs", { role: "tablist" });
  const m = openModal({
    title: t("loading"),
    headExtra: tabs,
    fixed: true,
    onClose: () => {
      closeTaskPanel(); // task panel
      cancelFilterEdit();
      window.removeEventListener("tracker:changed", onChanged);
      // only reset the URL if it still points at this project (close events fire asynchronously)
      if (location.hash.startsWith(`#/p/${encodeURIComponent(id)}`) && !document.querySelector("dialog[open]"))
        history.replaceState(null, "", back);
    },
  });
  // deep link
  let pending = target; // row to show once the project has loaded
  let linked = target ? { kind: target.kind, id: target.id ?? target.code } : null; // row named in the hash
  let missing = null; // kind of a target that was not found: a note, on one render

  function writeHash() {
    const params = new URLSearchParams();
    if (linked) params.set(linked.kind, linked.id);
    if (filter?.q) params.set("q", filter.q);
    if (filter?.inprog) params.set("inprog", "1");
    history.replaceState(null, "", projectHash(id, current.tab, params));
  }
  /** The link has been used (folding, filtering): the hash stops naming a row. */
  function dropLink() {
    if (!linked) return;
    linked = null;
    writeHash();
  }
  /** First render of the loaded project; with a pending target it also jumps there, or says that the row is gone. */
  function renderLoaded() {
    const link = pending;
    pending = null;
    if (!link) return render();
    const hit = resolveTarget(link, flatten(detail.workpackages), detail.milestones);
    if (!hit) missing = link.kind;
    render();
    if (hit) jumpTo(hit.kind, hit.id);
  }
  function linkNote(kind) {
    const dismiss = () => {
      note.remove();
      m.body.querySelector("input.wp-filter-input")?.focus(); // the focused button went with the note
    };
    const note = h(
      "div.callout",
      { role: "status" },
      t(kind === "ms" ? "linkMilestoneMissing" : "linkWorkpackageMissing"),
      " ",
      h("button.btn.small.ghost", { type: "button", "aria-label": t("close"), on: { click: dismiss } }, "×"),
    );
    return note;
  }
  writeHash();
  // /deep link

  // project filters
  const bar = (filter ||= { q: "", inprog: false }); // the object writeHash reads: mutated, never replaced
  let filterTimer = null;
  let barView = null; // the active text / In progress filter of the tree being drawn, else null

  function cancelFilterEdit() {
    clearTimeout(filterTimer);
    filterTimer = null;
  }

  /** Words, direct matches and shown rows (matches and ancestors) while the bar filters, else null. */
  function barFilter(d) {
    const words = searchWords(bar.q);
    if (!words.length && !bar.inprog) return null;
    const all = collectIssues(d);
    const issues = fold.issuesOnly && all.length ? issuesByEntity(all) : null;
    const test = (w) => (!bar.inprog || isInProgress(w)) && (!words.length || matchesText(w, words)) && (!issues || issues.has(w.id));
    return { words, matches: new Set(flatten(d.workpackages).filter(test).map((w) => w.id)), shown: filterTree(d.workpackages, test) };
  }

  /** A link always shows its row: the filters go when they would hide it (milestone rows are not shown while filtering). */
  function clearFilterFor(kind, targetId) {
    const view = barFilter(detail);
    if (!view || (kind === "wp" && view.shown.has(targetId))) return;
    bar.q = "";
    bar.inprog = false;
    fold.issuesOnly = false;
  }

  /** The filter bar with the tree actions on its right; `redraw` rebuilds only the tree, so typing keeps the focus. */
  function filterBar(actions, redraw) {
    const input = h("input.wp-filter-input", {
      type: "search",
      "aria-label": t("wpFilterLabel"),
      placeholder: t("wpFilterPlaceholder"),
      autocomplete: "off",
    });
    input.value = bar.q;
    const clearText = h(
      "button.btn.small.ghost.wp-filter-clear",
      { type: "button", "aria-label": t("wpFilterClearText"), on: { click: () => reset({ q: "" }) } },
      "×",
    );
    const toggle = h(
      "button.btn.small.ghost.wp-filter-inprog",
      { type: "button", on: { click: () => apply({ inprog: !bar.inprog }) } },
      t("wpFilterInProgress"),
    );
    const count = h("span.meta.wp-filter-count", { role: "status", "aria-live": "polite" });
    const sync = (view, total) => {
      clearText.hidden = !bar.q;
      toggle.setAttribute("aria-pressed", String(!!bar.inprog));
      count.textContent = view ? t("wpFilterCount", { n: view.matches.size, m: total }) : "";
    };
    /** A filter edit: the link has been used, the hash carries the new filter, the tree is rebuilt. */
    function apply(change = {}) {
      cancelFilterEdit();
      Object.assign(bar, change);
      linked = null;
      writeHash();
      redraw();
    }
    function reset(change) {
      input.value = "";
      apply(change);
      input.focus();
    }
    input.addEventListener("input", () => {
      // the value counts at once (a re-render keeps it), tree and hash follow after a pause
      bar.q = input.value;
      cancelFilterEdit();
      filterTimer = setTimeout(() => apply(), 150);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !input.value) return; // an empty field leaves Esc to the dialog
      e.preventDefault();
      e.stopPropagation();
      reset({ q: "" });
    });
    return {
      el: h("div.wp-filter-bar", h("div.wp-filter", h("div.wp-filter-field", input, clearText), toggle, count), actions),
      sync,
      reset,
    };
  }
  // /project filters

  const cblock = (key, title, actions, ...content) => {
    const open = fold.blocks[key];
    return h(
      "section.block",
      h(
        "header",
        h(
          "h3",
          h(
            "button.fold-toggle",
            {
              type: "button",
              "aria-expanded": String(open),
              on: {
                click: () => {
                  fold.blocks[key] = !fold.blocks[key];
                  render();
                },
              },
            },
            h("span.fold-glyph", { "aria-hidden": "true" }, open ? "▾" : "▸"),
            title,
          ),
        ),
        open ? actions || null : null,
      ),
      ...(open ? content : []),
    );
  };

  let personNames = new Map();
  let reviewIds = new Set(); // reviews waiting for the signed-in person, for the tree marks
  async function load() {
    try {
      const [d, persons] = await Promise.all([api.project(id), api.persons().catch(() => [])]);
      detail = d;
      reviewIds = new Set(d.my_review_ids ?? []);
      personNames = new Map(persons.map((x) => [x.id, x.name]));
    } catch (e) {
      if (e.status !== 404) return toastError(e);
      m.close();
      // opening a project that is gone: say why nothing shows up
      if (!detail) toastError(e);
      return;
    }
    renderLoaded();
  }

  const onChanged = (e) => {
    if (!e.detail?.project_id || e.detail.project_id === id) load();
  };
  window.addEventListener("tracker:changed", onChanged);

  function setTab(name, owner) {
    current = { tab: name, owner: owner ?? (name === "context" ? current.owner : null) };
    linked = null;
    writeHash();
    render();
  }

  let renderSeq = 0;
  // task panel: after Edit or Mark complete from a panel the reload's render puts the focus back on that name
  let refocusWp = null;
  let refocusSteps = false;
  function render() {
    closeTaskPanel(); // task panel: a render replaces the rows it points at
    const seq = ++renderSeq;
    const p = detail.project;
    // the status panel of the overview shows the health itself
    m.heading.replaceChildren(...headingNodes(p, current.tab === "overview" ? null : detail.health));
    clear(
      tabs,
      ["overview", "risks", "context"].map((name) =>
        h(
          "button",
          { type: "button", role: "tab", "aria-selected": String(current.tab === name), on: { click: () => setTab(name) } },
          name === "overview" ? t("tabOverview") : name === "risks" ? t("tabRisks") : t("tabContext"),
        ),
      ),
      h(
        "a.gantt-link",
        { href: `#/gantt?project=${encodeURIComponent(p.id)}`, on: { click: () => setTimeout(() => m.close(), 0) } },
        t("cardGantt"),
      ),
    );
    clear(m.foot);
    if (current.tab === "context") {
      const own = current.owner || { owner_kind: "project", owner_id: p.id };
      clear(m.body);
      renderContextPanel(m.body, { detail, owner: own, onOwner: (o) => setTab("context", o) });
    } else if (current.tab === "risks") {
      renderRisks(m.body, { detail, projectId: id, isCurrent: () => seq === renderSeq && current.tab === "risks" });
    } else {
      // project filters: a reload while typing leaves the caret in the field
      const typing = !!document.activeElement?.classList?.contains("wp-filter-input");
      clear(m.body, overview(detail));
      if (typing) m.body.querySelector("input.wp-filter-input")?.focus();
      // task panel
      const nameBtn = refocusWp && !typing ? document.getElementById(depTargetId("wp", refocusWp))?.querySelector("button.tw-name") : null;
      refocusWp = null;
      nameBtn?.focus();
      // status panel: after a step taken there the reload's render puts the focus on what waits next
      if (refocusSteps && !typing) m.body.querySelector(".sp-waiting button")?.focus();
      refocusSteps = false;
      m.foot.append(
        ...[
          writeMenu(t("moreActions"), [
            { label: t("setBaseline"), onClick: () => baselineDialog(p.id) },
            { label: t("delete"), danger: true, onClick: () => deleteEntity("project", p.id, p.title, p.id).then((ok) => ok && m.close()) },
          ]),
          ["done", "abandoned"].includes(p.status)
            ? null
            : roleGate(
                smallBtn(t("closeProject"), () => closureDialog({ project: p, workpackages: detail.workpackages }), "secondary"),
                "close",
              ),
          reportActions(p.id),
          writeBtn(t("logProgress"), () => logProgressForm(p.id, detail.workpackages), "secondary"),
          writeBtn(t("edit"), () => projectForm(p, { workpackages: detail.workpackages }), ""),
        ].filter(Boolean),
      );
    }
  }

  function ctxCount(kind, ownerId) {
    return detail.context_index.filter((d) => d.owner_kind === kind && d.owner_id === ownerId).length;
  }

  // a tree row without documents carries no badge; project and branch badges are the way in
  const ctxBadge = (kind, ownerId) =>
    kind === "workpackage" && !ctxCount(kind, ownerId)
      ? null
      : h(
      "button.badge",
      {
        type: "button",
        title: t("tabContext"),
        "aria-label": t("contextBadge", { n: ctxCount(kind, ownerId) }),
        on: { click: () => setTab("context", { owner_kind: kind, owner_id: ownerId }) },
      },
      t(ctxCount(kind, ownerId) === 1 ? "ctxDocsCount_one" : "ctxDocsCount", { n: ctxCount(kind, ownerId) }),
    );

  /** blocked_by is wp:<id>, ms:<id>, ext:<text> or free text; wp: and ms: show a link, the rest stays text. */
  const blockedLabel = (raw) => blockedRef(raw, flatten(detail.workpackages), detail.milestones, jumpTo);

  // dependency links
  /** Links to work packages (kind "wp") by id, comma separated; an unknown id stays text. */
  function wpRefs(ids) {
    const all = flatten(detail.workpackages);
    const refs = sortRefs((ids || []).map((x) => all.find((w) => w.id === x)).filter(Boolean));
    const nodes = refs.map((w) => depLink("wp", w, jumpTo));
    const unknown = (ids || []).filter((x) => !all.some((w) => w.id === x));
    return [...nodes, ...unknown].flatMap((n, i) => [i ? ", " : null, n]);
  }

  /**
   * Unfolds the way to a work package or milestone, re-renders, then scrolls to it, focuses it and highlights it.
   * `open` also opens the panel of the work package; the scroll is instant then, as a panel closes while its name is out of view.
   */
  function jumpTo(kind, targetId, { open = false } = {}) {
    const domId = depTargetId(kind, targetId);
    const found = () => document.getElementById(domId);
    if (current.tab !== "overview") current = { tab: "overview", owner: null };
    // reload and "copy link" lead back to the same row
    linked = { kind, id: targetId };
    cancelFilterEdit(); // project filters
    clearFilterFor(kind, targetId);
    writeHash();
    if (kind === "wp") {
      const shown = fold.issuesOnly && collectIssues(detail).length ? issueWpIds(detail) : null;
      revealFold(sortTreeByCode(detail.workpackages), targetId, fold, shown);
    }
    render();
    let el = found();
    if (!el) {
      // the row may be a hidden sub-work package or be filtered out
      fold.issuesOnly = false;
      fold.doneOpen = true;
      render();
      el = found();
    }
    revealTarget(el, { reduceMotion: open || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches });
    if (open) el?.querySelector("button.tw-name")?.click();
  }

  /** The step of an entry under "Waiting on you", or null when the person may not take it (statusPanel). */
  function stepFor({ act, id: targetId }) {
    if (act === "check") return () => jumpTo("wp", targetId, { open: true });
    const after = (result) => {
      if (result) refocusSteps = true;
      return result;
    };
    if (act === "decide" && can("decide")) {
      const milestone = detail.milestones.find((ms) => ms.id === targetId);
      return () => decisionDialog({ project: detail.project, milestone }).then(after);
    }
    if (act === "ask" && can("write")) {
      const w = flatten(detail.workpackages).find((x) => x.id === targetId);
      return () => rescheduleDialog(id, w).then((result) => after(result) && changed(id));
    }
    return null;
  }
  // /dependency links
  function blockedAge(w) {
    const n = w.status === "blocked" ? ageDays(w.blocked_since) : null;
    return n === null ? null : ` · ${t("blockedSince", { n, date: fmtDate(w.blocked_since) })}`;
  }

  const wpName = (w) => (w.code ? `${w.code} ${w.title}` : w.title);

  /** Title of a work package or milestone of this project (schedule issue texts name the other party). */
  const titleOf = (x) => {
    const wp = flatten(detail.workpackages).find((w) => w.id === x);
    return wp ? wpName(wp) : detail.milestones.find((ms) => ms.id === x)?.title;
  };

  /** Work packages shown in the list: all, or (issues filter) those with issues and their ancestors. */
  function issueWpIds(d) {
    const withIssues = issuesByEntity(collectIssues(d));
    const keep = new Set();
    const walk = (w) => {
      let hit = withIssues.has(w.id);
      for (const c of w.children || []) hit = walk(c) || hit;
      if (hit) keep.add(w.id);
      return hit;
    };
    d.workpackages.forEach(walk);
    return keep;
  }

  /** Rows of one tree level: gate rows before, milestone rows after their WP (running context). */
  function levelRows(list, shown, plan, rowOf, depth = 1) {
    const rows = (items) =>
      items.flatMap((c) => [
        ...(plan.before.get(c.id) ?? []).map(rowOf),
        wpNode(c, shown, plan, rowOf, depth),
        ...(plan.after.get(c.id) ?? []).map(rowOf),
      ]);
    return rows(list.filter((c) => !shown || shown.has(c.id)));
  }

  /** True for a finished top-level work package whose sub-work packages the done toggle currently hides. */
  function subsHidden(w) {
    // project filters: a match under a finished top-level work package shows
    return !barView && !fold.doneOpen && hasFoldableSubs(w) && detail.workpackages.some((x) => x.id === w.id);
  }

  function wpNode(w, shown, plan, rowOf, depth) {
    const hidden = subsHidden(w);
    const leaf = !w.children?.length;
    // project filters: every shown parent is unfolded and has no chevron; the fold state waits for the filter to go
    const open = barView
      ? !leaf && w.children.some((c) => shown.has(c.id))
      : !leaf && !hidden && (fold.open.has(w.id) || (shown && fold.issuesOnly));
    const words = barView?.words ?? [];
    const matched = !!barView?.matches.has(w.id);
    let slider = null;
    const doneBtn = markDoneRowButton(id, w, null, closeContext());
    if (leaf) {
      // read-only slider: changes go through "Log progress" (visible button) or "Adjust progress" (menu), spec F7
      const input = h("input", {
        type: "range",
        min: 0,
        max: 100,
        step: 5,
        value: String(w.progress),
        disabled: true,
        "aria-label": `${t("progress")}: ${w.title}`,
      });
      slider = h("div.slider", input, h("output", fmtPct(w.progress)));
      const logBtn = logProgressRowButton(id, detail.workpackages, w);
      logBtn?.classList.add("row-log-progress");
      if (logBtn || doneBtn) slider = h("div.row-progress", slider, logBtn, doneBtn);
    } else {
      slider = progressBar(w.effective_progress);
      if (doneBtn) slider = h("div.row-progress", slider, doneBtn);
    }

    const dates =
      w.start_date || w.end_date
        ? h("span.meta", `${fmtDate(w.start_date)} – ${fmtDate(w.end_date)}`, " ", lateChip(lateness(w.end_date, w.status, undefined, { until: w.waiting_until })))
        : null;
    const lockingMilestone = w.locked ? lockingGate(w, detail.milestones, detail.workpackages) : null;
    const name = lockingMilestone?.title || "";
    const schedMeta = scheduleMeta(w).filter((n) => !n.classList.contains("critical"));
    if (w.effort_planned_pd != null || w.effort_actual_pd != null)
      schedMeta.push(
        h(
          "span",
          t("effortLabel"),
          ": ",
          h("b", t("effortValue", { actual: fmtNum(w.effort_actual_pd ?? 0), planned: fmtNum(w.effort_planned_pd) })),
        ),
      );
    if (leaf && w.last_progress_at) schedMeta.push(lastActivity(w.last_progress_at));

    const deps = wpDependencies(w, flatten(detail.workpackages), detail.milestones);
    const row = wpRow({
      depth,
      id: depTargetId("wp", w.id),
      fold: {
        leaf: leaf || hidden || !!barView, // hidden sub-work packages: no chevron, the toolbar toggle shows them
        open,
        label: `${t(open ? "collapse" : "expand")} ${w.title}`,
        onToggle: () => {
          dropLink();
          if (open) fold.open.delete(w.id);
          else fold.open.add(w.id);
          renderRefocus(render, () => document.getElementById(depTargetId("wp", w.id))?.querySelector("button.chev"));
        },
      },
      code: matched && w.code ? markText(w.code, words) : w.code,
      // task panel: the name opens the detail
      name: taskName(w, matched ? markText(w.title, words) : w.title, () => panelFill(w)),
      badges: [
        matched && matchesOnlyDescription(w, words) ? h("span.meta.wp-filter-desc", t("wpFilterInDescription")) : null,
        w.effective_category ? catChip("w", w.effective_category, !w.category && !!w.effective_category) : null,
        w.is_human ? h("span.badge.human", { title: t("human"), "aria-label": t("human") }, "👤") : null,
        w.locked ? h("span.badge.locked", { title: t("lockedBy", { name }) }, "🔒 ", t("locked")) : null,
        issueBadge(w, titleOf),
        w.critical ? h("span.badge.critical", t("criticalMark")) : null,
        verifyBadge(w),
        !leaf ? h("span.meta", t("subCount", { n: w.children.length })) : null,
        ctxBadge("workpackage", w.id),
      ],
      status: [statusChip(w.status), openWorkHint(w)],
      dates,
      owner: personBadge(w.effective_owner, { inherited: !w.owner, label: w.owner ? t("fOwner") : t("inheritedOwner") }),
      progress: slider,
      pip: pipFor(w, getMe()?.id ?? null, reviewIds),
      below: [
        depLine("dep-on", t("fDependsOn"), deps.dependsOn, jumpTo),
        depLine("dep-by", t("neededBy"), deps.neededBy, jumpTo),
        rowActions({
          edit: { label: t("edit"), onClick: () => wpForm(id, w, detail.workpackages, null, detail.milestones) },
          menuLabel: t("moreActions"),
          gate: (el) => roleGate(el, "write"),
          items: [
            leaf && w.status !== "done" && w.status !== "dropped"
              ? { label: t("adjustProgress"), onClick: () => adjustProgressDialog(id, w) }
              : null,
            // "Mark complete" is the visible button in the progress column (doneBtn), never in this menu
            { label: t("addSubWorkpackage"), onClick: () => wpForm(id, null, detail.workpackages, w.id, detail.milestones) },
            { label: t("addMilestone"), onClick: () => milestoneForm(id, null, detail.workpackages) },
            { label: t("moveWorkpackage"), onClick: () => wpForm(id, w, detail.workpackages, null, detail.milestones) },
            { label: t("delete"), danger: true, onClick: () => deleteEntity("workpackage", w.id, w.title, id) },
          ],
        }),
        schedMeta.length ? h("div.meta", schedMeta) : null,
        issueList(w, titleOf),
        w.blocked_by ? h("div.blocked", `${t("blockedBy")}: `, blockedLabel(w.blocked_by), blockedAge(w)) : null,
        w.waiting_until
          ? h("div.blocked", waitingText(w))
          : w.waiting_reason
            ? h("div.blocked", `${t("fWaitingReason")}: ${w.waiting_reason}`)
            : null,
        w.drop_reason ? h("div.blocked", `${t("fDropReason")}: ${w.drop_reason}`) : null,
      ].filter(Boolean),
    });
    if (barView && !matched) row.classList.add("tw-context"); // project filters: shown only as an ancestor
    return wpItem(depth, row, !leaf && open ? h("ul", levelRows(w.children, shown, plan, rowOf, depth + 1)) : null);
  }

  /** What the "why can't I close this" note needs from the loaded project. */
  const closeContext = () => ({
    decision_maker: detail.project.decision_maker,
    milestones: detail.milestones,
    workpackages: detail.workpackages,
  });

  // task panel
  /** Parts of a work package's panel, built when it opens. Edit and Mark complete close it first, focus on the name. */
  function panelFill(w) {
    /** Returns what takes the dialog's result: a cancelled dialog reloads nothing, so no focus may stay waiting. */
    const leave = () => {
      refocusWp = w.id;
      closeTaskPanel({ focus: true });
      return (result) => {
        if (!result && refocusWp === w.id) refocusWp = null;
      };
    };
    return panelParts(w, {
      titleId: `wp-panel-${w.id}-title`,
      md: mdBlock,
      status: statusChip(w.status),
      verified: w.status === "done" ? verifiedText(w) : "",
      docs: detail.context_index.filter((d) => d.owner_kind === "workpackage" && d.owner_id === w.id),
      onOpenDoc: (d) => {
        closeTaskPanel();
        setTab("context", { owner_kind: "workpackage", owner_id: w.id });
        openDocViewer(d.id);
      },
      sentBack: detail.sent_back?.[w.id],
      reviewActions: w.status === "review" ? reviewParts(w, leave) : null,
      actions: [
        w.status === "review" ? null : markDoneRowButton(id, w, leave, closeContext()),
        writeBtn(t("edit"), () => {
          const after = leave();
          Promise.resolve(wpForm(id, w, detail.workpackages, null, detail.milestones)).then(after);
        }),
      ],
      onClose: () => closeTaskPanel({ focus: true }),
    });
  }
  /** Command, "Mark complete" (at any progress) and "Send back" under the check note of a work package in review. */
  function reviewParts(w, before) {
    const canComplete = !w.locked && can(w.verification === "sign_off" ? "verify_sign_off" : "write");
    const buttons = reviewButtons(id, w, { canComplete, before });
    const command = reviewCommand(w.review_command);
    return command || buttons.length ? h("div.review-actions", command, buttons.length ? h("div.review-buttons", buttons) : null) : null;
  }
  // /task panel

  /** "Verified by {name} on {date}", or "" while nobody has verified it. */
  function verifiedText(w) {
    if (!w.verified_by || !w.verified_at) return "";
    return t("verifiedTip", { name: personNames.get(w.verified_by) || w.verified_by, date: fmtDate(String(w.verified_at).slice(0, 10)) });
  }

  /** Verified (person + date) or done-but-unverified (legacy rows, verification required). */
  function verifyBadge(w) {
    if (w.verified_by && w.verified_at) {
      const tip = verifiedText(w);
      return h("span.badge.verified", { title: tip, "aria-label": tip }, "✔");
    }
    if (w.status === "done" && w.verification && w.verification !== "none")
      return h("span.badge.unverified", { title: t("unverifiedTip"), "aria-label": t("unverifiedTip") }, "⚠");
    return null;
  }

  function objectivesBlock(p) {
    const parts = [
      ["fObjectives", p.objectives_md],
      ["fScopeIn", p.scope_in_md],
      ["fScopeOut", p.scope_out_md],
      ["fSuccess", p.success_criteria_md],
    ].filter(([, v]) => v);
    return h(
      "details.block.objectives",
      h("summary", h("h3", t("objectivesScope"))),
      parts.length ? parts.map(([k, v]) => [h("h4", t(k)), mdBlock(v)]) : h("p.empty", t("objectivesEmpty")),
    );
  }

  function overview(d) {
    const p = d.project;
    const allWps = flatten(d.workpackages);
    const wpTitle = Object.fromEntries(allWps.map((w) => [w.id, wpName(w)]));
    const allIssues = collectIssues(d);
    const shownWps = fold.issuesOnly && allIssues.length ? issueWpIds(d) : null;
    barView = null; // project filters: the tree actions below are those of the unfiltered tree
    // sub-work packages of done top-level work packages are hidden while the done toggle is off: Expand all skips them
    const hiddenIds = new Set(fold.doneOpen ? [] : flatten(d.workpackages.filter(hasFoldableSubs).flatMap((w) => w.children)).map((w) => w.id));
    const expandableWps = allWps.filter((w) => w.children?.length && !hiddenIds.has(w.id) && !subsHidden(w));
    const doneTops = d.workpackages.filter((w) => !shownWps || shownWps.has(w.id));
    const doneN = doneSubCount(doneTops);
    const hasFoldedWp = expandableWps.some((w) => !fold.open.has(w.id));

    // internal fields (session, local path, repo) are for editors and above; viewer reads omit them server-side too
    const internal = can("write");
    const copies = h(
      "div",
      internal && p.session_id
        ? h(
            "div.copyrow",
            h("code", `claude --resume ${p.session_id}`),
            smallBtn(t("copy"), () => copyText(`claude --resume ${p.session_id}`)),
          )
        : null,
      internal && p.local_path
        ? h(
            "div.copyrow",
            h("code", p.local_host ? `${p.local_host} · ${p.local_path}` : p.local_path),
            smallBtn(t("copy"), () => copyText(p.local_path)),
          )
        : null,
    );

    const facts = h(
      "div.meta",
      h("span", `${t("start")}: `, h("b", fmtDate(p.start_date))),
      h("span", `${t("target")}: `, h("b", fmtDate(p.target_date)), lateChip(lateness(p.target_date, p.status === "active" ? "open" : "done"))),
      ctxBadge("project", p.id),
      allIssues.length
        ? h(
            "button.badge.issue",
            {
              type: "button",
              "aria-pressed": String(fold.issuesOnly),
              title: fold.issuesOnly ? t("issuesOnlyOn") : t("issuesOnlyHint"),
              on: {
                click: () => {
                  dropLink();
                  fold.issuesOnly = !fold.issuesOnly;
                  renderRefocus(render, () => document.querySelector("button.badge.issue"));
                },
              },
            },
            `⚠ ${t("scheduleIssues", { n: allIssues.length })}`,
          )
        : null,
    );

    const details = h(
      "div.meta",
      h("span", `${t("originLabel")}: `, h("b", `${STRINGS.originIcon[p.origin] || ""} ${t(`origin.${p.origin}`)}`)),
      internal && p.repo_url ? h("span", `${t("repo")}: `, safeLink(p.repo_url)) : null,
      (p.tags || []).length
        ? h(
            "span",
            (p.tags || []).map((x) => h("span.badge", x)),
          )
        : null,
      d.baseline ? h("span", t("baselineInfo", { label: d.baseline.label, date: fmtDate(d.baseline.created_at.slice(0, 10)) })) : null,
    );

    // owner, sponsor, decision maker (spec F1): chip + name, or the free text
    const personLine = h(
      "div.meta.people",
      [
        ["owner", p.owner],
        ["sponsor", p.sponsor],
        ["decision_maker", p.decision_maker],
      ].map(([role, ref]) =>
        h(
          "span",
          `${t(`role.${role}`)}: `,
          ref ? [personBadge(ref, { label: t(`role.${role}`) }), " ", h("b", ref.name || ref.text)] : h("b", t("noOwner")),
        ),
      ),
    );
    const followLinks = [
      ...(p.follows || []).map((x) => [t("followsProject"), x]),
      ...(p.followed_by || []).map((x) => [t("followedByProject"), x]),
    ];
    const closureBlocks = [];
    if (p.closure_due)
      closureBlocks.push(
        h(
          "div.callout",
          { role: "status" },
          h("strong", t("closureDue")),
          " ",
          t("closureDueHint"),
          " ",
          roleGate(
            smallBtn(t("closeProject"), () => closureDialog({ project: p, workpackages: d.workpackages }), "secondary"),
            "close",
          ),
        ),
      );
    if (p.stalled_blocked)
      closureBlocks.push(h("div.callout.conflict", { role: "status" }, h("strong", t("chipBlocked")), " ", t("stalledHint")));
    if (p.closure_note_md || p.lessons_learned_md)
      closureBlocks.push(
        block(
          t("closureRecord"),
          null,
          p.closure_note_md ? [h("h4", t("fClosureNote")), mdBlock(p.closure_note_md)] : null,
          p.lessons_learned_md ? [h("h4", t("fLessons")), mdBlock(p.lessons_learned_md)] : null,
        ),
      );

    const branchRows = d.branches.map((b) =>
      h(
        "tr",
        h("td", b.repo),
        h("td", h("strong", b.name), b.note ? h("div.meta", b.note) : null),
        h("td", t(`kind.${b.kind}`)),
        h("td", statusChip(b.status)),
        h("td", b.pr_number ? (b.pr_url ? safeLink(b.pr_url, `#${b.pr_number}`) : `#${b.pr_number}`) : t("none")),
        h("td", b.last_commit || t("none"), b.last_activity ? h("div.meta", fmtDateTime(b.last_activity)) : null),
        h("td", b.workpackage_id ? wpTitle[b.workpackage_id] || b.workpackage_id : t("none")),
        h(
          "td",
          h(
            "div.actions",
            ctxBadge("branch", b.id),
            writeBtn(t("edit"), () => branchForm(id, b, d.workpackages)),
            writeMenu(t("moreActions"), [
              { label: t("delete"), danger: true, onClick: () => deleteEntity("branch", b.id, `${b.repo}@${b.name}`, id) },
            ]),
          ),
        ),
      ),
    );

    const today = utcDateString();

    const rowOf = (ms) => {
      const decide = ms.gate && can("decide") ? { label: t("recordDecision"), onClick: () => decisionDialog({ project: p, milestone: ms }) } : null;
      // a reached gate waiting for its decision shows the decision as the primary button, not in the menu
      const primary = decide && gateDecisionPending(ms) ? decide : null;
      return slimMilestoneRow(ms, {
        today,
        titleOf,
        id: depTargetId("ms", ms.id),
        requiresText: ms.requires?.length ? wpRefs(ms.requires) : t("none"),
        unlocksText: ms.unlocks?.length ? wpRefs(ms.unlocks) : t("none"),
        actions: rowActions({
          edit: { label: t("edit"), onClick: () => milestoneForm(id, ms, detail.workpackages) },
          primary,
          menuLabel: t("moreActions"),
          gate: (el) => roleGate(el, "write"),
          items: [
            primary ? null : decide,
            { label: t("delete"), danger: true, onClick: () => deleteEntity("milestone", ms.id, ms.title, id) },
          ],
        }),
      });
    };

    const note = missing ? linkNote(missing) : null;
    missing = null;

    const sortedTree = sortTreeByCode(d.workpackages);

    const foldAllBtn = smallBtn(hasFoldedWp ? t("unfoldAll") : t("foldAll"), () => {
      dropLink();
      if (hasFoldedWp) {
        expandableWps.forEach((w) => fold.open.add(w.id));
      } else {
        fold.open.clear();
      }
      render();
    });
    const doneToggle = doneN
      ? smallBtn(doneToggleLabel(doneN, fold.doneOpen), () => {
          dropLink();
          fold.doneOpen = !fold.doneOpen;
          renderRefocus(render, () => document.querySelector("button.tw-done-toggle"));
        }, "ghost.tw-done-toggle", { "aria-expanded": String(!!fold.doneOpen) })
      : null;
    const workpackageActions = h(
      "div.actions",
      foldAllBtn,
      doneToggle,
      writeBtn(`+ ${t("addWorkpackage")}`, () => wpForm(id, null, d.workpackages, null, d.milestones), "secondary"),
      writeBtn(`+ ${t("addMilestone")}`, () => milestoneForm(id, null, detail.workpackages), "secondary"),
    );

    // project filters: only this box is rebuilt on a filter edit
    const treeBox = h("div.wp-tree-box");
    const filters = filterBar(workpackageActions, () => {
      note?.remove();
      drawTree();
    });
    function drawTree() {
      closeTaskPanel(); // task panel
      barView = barFilter(d);
      const shown = barView ? barView.shown : shownWps;
      const shownTree = pruneTree(sortedTree, shown);
      // milestones and gates are not work packages: hidden while the bar filters
      const plan = placeMilestones(
        shownTree,
        barView ? [] : d.milestones,
        (w) => !!barView || (!subsHidden(w) && (fold.open.has(w.id) || (!!shownWps && fold.issuesOnly))),
      );
      filters.sync(barView, allWps.length);
      // folding has no effect on a filtered tree
      for (const b of [foldAllBtn, doneToggle]) if (b) b.disabled = !!barView;
      let content;
      if (barView && !barView.matches.size)
        content = [
          h("p.empty", t("wpFilterEmpty")),
          h("button.btn.small.secondary.wp-filter-reset", { type: "button", on: { click: () => filters.reset({ q: "", inprog: false }) } }, t("wpFilterClear")),
        ];
      else if (d.workpackages.length || d.milestones.length)
        content = h("ul.tree.tw-tree", [h("li.tw-headrow", treeHead()), ...levelRows(sortedTree, shown, plan, rowOf), ...plan.tail.map(rowOf)]);
      else content = h("p.empty", t("noWorkpackages"));
      clear(treeBox, content);
    }
    drawTree();

    return h(
      "div",
      statusPanel(d, { me: getMe(), today, onJump: jumpTo, more: fold.more, actionFor: stepFor }),
      h(
        "div.meta",
        basisLabel(p.progress_basis),
        writeBtn(t("adjustProgress"), () => adjustProjectProgressForm(p)),
        riskChip(d.risk_summary),
        staleChip(p.stale),
        lastActivity(p.last_progress_at ?? p.created_at),
      ),
      h("div", { style: { margin: "0.8rem 0" } }, facts, personLine),
      followLinks.length
        ? h(
            "div.meta",
            followLinks.map(([label, x]) =>
              h("span", `${label}: `, h("button.linkbtn", { type: "button", on: { click: () => openProject(x) } }, x)),
            ),
          )
        : null,
      cblock("details", t("projectDetails"), null, details, copies),
      objectivesBlock(p),
      closureBlocks,
      block(t("workpackages"), null, filters.el, note, treeBox),
      cblock(
        "description",
        t("description"),
        writeBtn(t("edit"), () => projectForm(p, { workpackages: d.workpackages })),
        p.description_md ? mdBlock(p.description_md) : h("p.meta", p.summary || t("noDescription")),
      ),
      cblock(
        "scorecard",
        t("scorecard"),
        writeBtn(t("setScores"), () => scoresForm(id, d.scores), "secondary"),
        d.scores.length
          ? h(
              "div.table-wrap",
              h(
                "table",
                h(
                  "thead",
                  h(
                    "tr",
                    [t("colCriterion"), t("colValue"), t("colNote"), t("colWhen")].map((x) => h("th", x)),
                  ),
                ),
                h(
                  "tbody",
                  d.scores.map((s) =>
                    h(
                      "tr",
                      h("td", t(`criteria.${s.criterion}`)),
                      h("td.num", `${fmtNum(s.value)} / 10`),
                      h("td", s.note || t("none")),
                      h("td", fmtDateTime(s.recorded_at)),
                    ),
                  ),
                ),
              ),
            )
          : h("p.empty", t("noScores")),
      ),
      cblock(
        "branches",
        t("branches"),
        writeBtn(`+ ${t("addBranch")}`, () => branchForm(id, null, d.workpackages), "secondary"),
        d.branches.length
          ? h(
              "div.table-wrap",
              h(
                "table",
                h(
                  "thead",
                  h(
                    "tr",
                    [t("colRepo"), t("colName"), t("colKind"), t("colStatus"), t("colPr"), t("colLastCommit"), t("colWp"), ""].map((x) =>
                      h("th", x),
                    ),
                  ),
                ),
                h("tbody", branchRows),
              ),
            )
          : h("p.empty", t("noBranches")),
      ),
      cblock(
        "tokenCost",
        t("tokenCost"),
        writeBtn(`+ ${t("addTokenCost")}`, () => tokenCostForm(id, d.workpackages), "secondary"),
        d.token_cost.entries.length
          ? h(
              "div.table-wrap",
              h(
                "table",
                h(
                  "thead",
                  h(
                    "tr",
                    [t("colWhen"), t("colWp"), t("colClaudeTokens"), t("colCopilotPrompts"), t("colNote")].map((x) => h("th", x)),
                  ),
                ),
                h(
                  "tbody",
                  d.token_cost.entries.map((c) =>
                    h(
                      "tr",
                      h("td", fmtDateTime(c.recorded_at)),
                      h("td", c.workpackage_id ? wpTitle[c.workpackage_id] || c.workpackage_id : t("none")),
                      h("td.num", fmtNum(c.claude_tokens)),
                      h("td.num", fmtNum(c.copilot_prompts)),
                      h("td", c.note || t("none")),
                    ),
                  ),
                  h(
                    "tr",
                    h("td", h("strong", t("sum"))),
                    h("td"),
                    h("td.num", h("strong", fmtNum(d.token_cost.claude_tokens))),
                    h("td.num", h("strong", fmtNum(d.token_cost.copilot_prompts))),
                    h("td"),
                  ),
                ),
              ),
            )
          : h("p.empty", t("noTokenCost")),
      ),
      timeline(d.events),
    );
  }

  function timeline(events) {
    const list = h("ul.timeline");
    const more = smallBtn(t("moreEvents"), async () => {
      const last = list.lastElementChild?.dataset.id;
      try {
        const older = await api.events({ project_id: id, before_id: last, limit: 30 });
        older.forEach((e) => list.append(eventItem(e)));
        if (older.length < 30) more.remove();
      } catch (e) {
        toastError(e);
      }
    });
    events.forEach((e) => list.append(eventItem(e)));
    return cblock("timeline", t("timeline"), null, events.length ? list : h("p.empty", t("noEvents")), events.length >= 10 ? more : null);
  }

  await load();
  if (openDoc) openDocViewer(openDoc);
  return m;
}

export function eventItem(e) {
  return h(
    "li",
    { dataset: { id: String(e.id) } },
    h("time", { datetime: e.ts }, fmtDateTime(e.ts)),
    h("div", h("span.who", whoDid(e)), " · ", `${e.entity} ${e.action}`, e.summary ? h("div", e.summary) : null),
  );
}

/** Only http(s) links are rendered as anchors. */
export function safeLink(url, text) {
  return /^https?:\/\//i.test(url || "")
    ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, text || url)
    : h("span", text || url);
}

export function flatten(tree, out = []) {
  for (const w of tree || []) {
    out.push(w);
    flatten(w.children, out);
  }
  return out;
}
