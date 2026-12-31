import { h, statusChip } from "./dom.js";
import { t, fmtDate, fmtDateTime } from "./i18n.js";
import { lateness, lateChip } from "./lateness.js";
import { compareCode } from "./order.js";
import { wpHash, msHash, projectLink } from "./links.js";
import { can } from "./access.js";
import { changed } from "./forms.js";
import { reviewNote, reviewCommand, reviewButtons } from "./review-ui.js";
import { rescheduleDialog } from "./reschedule-dialog.js";
import { waitingText } from "./task-panel.js";
import { whoDid } from "./actor.js";

export const SECTIONS = ["check", "decisions", "ask", "doNext", "stale", "later", "recent"];

// Side by side on a wide screen, each column with its own height; what is left of SECTIONS runs below both.
const COLUMNS = [
  ["check", "decisions", "ask"],
  ["doNext", "stale", "later"],
];

/** "Do next" and "Later and waiting" show this many; "Show all" opens the rest. */
export const ROW_LIMIT = 7;
const LIMITED = ["doNext", "later"];

const STALE_DAYS = 14;

const compareText = (a, b) => {
  const x = a ?? "";
  const y = b ?? "";
  return x < y ? -1 : x > y ? 1 : 0;
};

const addDays = (day, days) => {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
};

const ymd = (value) => (typeof value === "string" && value ? value.slice(0, 10) : null);

// by date (rows without one last), then project, then natural code
const byDate = (key) => (a, b) =>
  Number(!a[key]) - Number(!b[key]) ||
  compareText(a[key], b[key]) ||
  compareText(a.project_title, b.project_title) ||
  compareCode(a.code, b.code);

/**
 * Pure: puts every item into the first section that fits; each item is in one section only.
 * check: the reviews that wait for me, then finished work I may close. ask: waiting, check-back date reached.
 * doNext: overdue (oldest first), then due today to today + 14 days, then in progress without a date; nothing
 * locked, blocked, waiting or in review. stale: overdue by more than 14 days and not in progress.
 * later: every other open row of mine.
 * @param {{ reviews?: object[], ready?: object[], wps?: object[] }} data wps: rows of GET /api/workpackages/mine
 * @param {string} today "YYYY-MM-DD" (UTC)
 * @returns {{ check: object[], ask: object[], doNext: object[], stale: object[], later: object[] }}
 */
export function workSections(data, today) {
  const now = new Date(`${today}T00:00:00Z`);
  const mine = data?.wps ?? [];
  const inherited = new Set(mine.filter((w) => w.via_project).map((w) => w.id));
  const taken = new Set();

  const check = [];
  for (const wp of [...(data?.reviews ?? []), ...(data?.ready ?? [])]) {
    if (taken.has(wp.id)) continue;
    taken.add(wp.id);
    check.push(inherited.has(wp.id) ? { ...wp, via_project: true } : wp);
  }

  const sections = { check, ask: [], doNext: [], stale: [], later: [] };
  const overdue = [];
  const soon = [];
  const undated = [];
  const lastSoon = addDays(today, 14);

  for (const wp of mine) {
    if (wp.status === "done" || wp.status === "dropped" || taken.has(wp.id)) continue;
    taken.add(wp.id);
    const until = ymd(wp.waiting_until);
    if (wp.status === "waiting" && until && until <= today) {
      sections.ask.push(wp);
      continue;
    }
    const end = ymd(wp.end_date);
    const late = lateness(end, wp.status, now, { until });
    const free = !wp.locked && !["blocked", "waiting", "review"].includes(wp.status);
    if (late.days > STALE_DAYS && wp.status !== "doing") sections.stale.push(wp);
    else if (free && late.late) overdue.push(wp);
    else if (free && end && end >= today && end <= lastSoon) soon.push(wp);
    else if (free && !end && wp.status === "doing") undated.push(wp);
    else sections.later.push(wp);
  }

  sections.doNext = [overdue, soon, undated].flatMap((rows) => rows.sort(byDate("end_date")));
  sections.ask.sort(byDate("waiting_until"));
  sections.stale.sort(byDate("end_date"));
  sections.later.sort(byDate("end_date"));
  return sections;
}

// A row is a real link (hash navigation opens the project), so middle-click and "copy link" work.
const rowLink = (href, ...children) => h("a.mw-link", { href }, children);

const row = (projectId, link) =>
  h("li.mw-row", { dataset: { project: projectId } }, link);

/** A recent change links to the row it names, when it names one that still exists; anything else to the project. */
const recentHref = (event) => {
  if (event.entity === "workpackage" && event.wp_code != null) return wpHash(event.project_id, event.entity_id);
  if (event.entity === "milestone") return msHash(event.project_id, event.entity_id);
  return projectLink(event.project_id);
};

const decisionRow = (gate) =>
  row(
    gate.project_id,
    rowLink(
      msHash(gate.project_id, gate.milestone_id),
      h("span.mw-title", gate.title),
      h("span.mw-project", gate.project_title),
      h(
        "span.mw-date",
        gate.reached ? t("mw.reached") : fmtDate(gate.due_date),
      ),
      gate.reached ? null : lateChip(lateness(gate.due_date, "open")),
    ),
  );

// Keyboard focus: a row action removes its button, and the page is drawn anew. What is remembered here says where the
// focus goes then (restoreRowFocus).
let pending = null;

const rowsOf = (section) => [...section.querySelectorAll("li.mw-row")];
const toggleOf = (section) => section.querySelector("button.mw-fold") ?? section.querySelector("button.mw-more");

function rememberRow(button) {
  const row = button.closest("li.mw-row");
  const section = row.closest("section.mw-section");
  const rows = rowsOf(section);
  const at = rows.indexOf(row);
  const mine = {
    id: row.dataset.wp,
    section: section.dataset.section,
    open: toggleOf(section)?.getAttribute("aria-expanded") === "true",
    // the rows below, then the ones above: where the focus goes when this row has left the section
    near: [...rows.slice(at + 1), ...rows.slice(0, at).reverse()].map((r) => r.dataset.wp),
  };
  pending = mine;
  return (result) => {
    if (!result && pending === mine) pending = null;
  };
}

/** The section that was unfolded when an action was taken, else null. */
export const openedSection = () => (pending?.open ? pending.section : null);

/** True between a row action and the redraw that follows it. */
export const rowFocusPending = () => pending !== null;

/**
 * After a redraw: focus the row of the action if it stayed in its section, else its neighbour there, else the row
 * wherever it went, else `fallback`. Does nothing when no row action was taken.
 */
export function restoreRowFocus(root, fallback) {
  const was = pending;
  pending = null;
  if (!was) return;
  const sections = [...root.querySelectorAll("section.mw-section")];
  const visible = (row) => !row.hidden && !row.parentElement.hidden;
  const find = (rows, id) => rows.find((r) => r.dataset.wp === id && visible(r));
  const home = sections.filter((s) => s.dataset.section === was.section).flatMap(rowsOf);
  const row = [was.id, ...was.near].map((id) => find(home, id)).find(Boolean) ?? find(sections.flatMap(rowsOf), was.id);
  (row?.querySelector("a.mw-link") ?? fallback)?.focus();
}

const before = (event) => rememberRow(event.currentTarget);

/** The buttons of one row. "New date" needs write; so does closing and sending back. */
export function rowActionsFor(section, wp) {
  if (section === "check") {
    const sign = wp.verification === "sign_off" ? "verify_sign_off" : "write";
    const canComplete = wp.status !== "review" || (!!wp.can_complete && can(sign));
    return reviewButtons(wp.project_id, wp, { canComplete, before });
  }
  if (!["ask", "doNext", "stale"].includes(section) || !can("write")) return [];
  const click = (event) => {
    const after = before(event);
    rescheduleDialog(wp.project_id, wp).then((result) => {
      after(result);
      if (result) changed(wp.project_id);
    });
  };
  return [h("button.btn.small.secondary.row-new-date", { type: "button", on: { click } }, t("mw.newDate"))];
}

// why a row is not to be worked on now
const reason = (wp) => {
  if (wp.status === "waiting" && wp.waiting_until) return waitingText(wp);
  if (wp.status === "waiting" && wp.waiting_reason) return t("mw.waitingOn", { reason: wp.waiting_reason });
  return wp.locked ? t("mw.locked") : null;
};

const wpLink = (wp, chip) => {
  const why = reason(wp);
  return rowLink(
    wpHash(wp.project_id, wp.id),
    h("span.mw-code", wp.code),
    h("span.mw-title", wp.title),
    h("span.mw-project", wp.project_title),
    wp.via_project ? h("span.mw-via", t("mw.viaProject")) : null,
    chip ? statusChip(wp.status) : null,
    why ? h("span.mw-reason", why) : null,
    h("span.mw-date", fmtDate(wp.end_date)),
    lateChip(lateness(wp.end_date, wp.status, undefined, { until: wp.waiting_until })),
    wp.verification === "sign_off" && !chip ? h("span.badge.mw-signoff", t("mw.signOff")) : null,
  );
};

// buttons sit beside the row link, never inside it
const workPackageRow = (section) => (wp) => {
  const actions = rowActionsFor(section, wp);
  return h(
    "li.mw-row",
    { class: actions.length ? "mw-acting" : "", dataset: { project: wp.project_id, wp: wp.id } },
    wpLink(wp, true),
    actions.length ? h("div.mw-actions", actions) : null,
  );
};

// a review shows its note and command below the link, the buttons beside the last of them; finished work is one line
const checkRow = (wp) => {
  const review = wp.status === "review";
  const actions = h("div.mw-actions", rowActionsFor("check", wp));
  return h(
    "li.mw-row",
    { class: review ? "mw-review" : "mw-acting mw-ready", dataset: { project: wp.project_id, wp: wp.id } },
    wpLink(wp, review),
    review
      ? h(
          "div.mw-review-body",
          { class: wp.review_command ? "has-cmd" : "" },
          reviewNote(wp.review_check_md),
          reviewCommand(wp.review_command),
          actions,
        )
      : actions,
  );
};

const recentRow = (event) =>
  row(
    event.project_id,
    rowLink(
      recentHref(event),
      h("span.mw-date", fmtDateTime(event.ts)),
      h("span.mw-person", whoDid(event)),
      h("span.mw-project", event.project_title),
      event.wp_code ? h("span.mw-code", event.wp_code) : null,
      h("span.mw-summary", event.summary),
    ),
  );

// a folded or partly shown list: the button says whether it is open
const toggleButton = (cls, label, apply, open = false) => {
  const el = h(`button.${cls}`, { type: "button", "aria-expanded": String(open) }, label(open));
  apply(open);
  el.addEventListener("click", () => {
    open = !open;
    apply(open);
    el.setAttribute("aria-expanded", String(open));
    el.textContent = label(open);
  });
  return el;
};

const renderSection = (key, rows, error, opened) => {
  const section = (...children) => h("section.mw-section", { dataset: { section: key } }, ...children);
  const failed = error ? h("p.mydash-error", t("mydLoadFailed", { error })) : null;
  // an empty section is one muted line, without a heading
  if (!rows.length) return section(failed ?? h("p.empty", t(`mw.empty.${key}`)));

  const list = h("ul.mw-list", rows);
  if (key === "stale") {
    const fold = toggleButton(
      "mw-fold",
      () => t("mw.staleTitle", { n: rows.length }),
      (open) => (list.hidden = !open),
      opened,
    );
    return section(h("h3", fold), list);
  }
  const more =
    LIMITED.includes(key) && rows.length > ROW_LIMIT
      ? toggleButton(
          "linkbtn.mw-more",
          (open) => (open ? t("mw.showLess") : t("mw.showAll", { n: rows.length })),
          (open) => rows.slice(ROW_LIMIT).forEach((item) => (item.hidden = !open)),
          opened,
        )
      : null;
  return section(h("h3", t(`mw.${key}`), h("span.mw-count", String(rows.length))), failed, list, more);
};

/**
 * @param {{ gates: object[], reviews?: object[], ready?: object[], wps: object[], recent: object[],
 *   reviewsError?: string, recentError?: string }} data
 * @param {{ today: string, opened?: string | null }} opts opened: the section to draw unfolded
 * @returns {HTMLElement} div.my-work with one section.mw-section per SECTIONS entry, in that order; the COLUMNS sit
 *   in div.mw-cols, which has the class "single" (one full-width column) when one of them has no rows and no error
 */
export function myWorkSections(data, { today, opened = null }) {
  const work = workSections(data, today);

  const decisions = [...(data?.gates ?? [])].sort(
    (a, b) =>
      Number(Boolean(b.reached)) - Number(Boolean(a.reached)) ||
      Number(!a.due_date) - Number(!b.due_date) ||
      compareText(a.due_date, b.due_date) ||
      compareText(a.project_title, b.project_title),
  );

  const recent = [...(data?.recent ?? [])]
    .sort((a, b) => compareText(b.ts, a.ts))
    .slice(0, 20);

  const rows = {
    check: work.check.map(checkRow),
    decisions: decisions.map(decisionRow),
    ask: work.ask.map(workPackageRow("ask")),
    doNext: work.doNext.map(workPackageRow("doNext")),
    stale: work.stale.map(workPackageRow("stale")),
    later: work.later.map(workPackageRow("later")),
    recent: recent.map(recentRow),
  };
  const errors = { check: data?.reviewsError, recent: data?.recentError };

  const draw = (key) => renderSection(key, rows[key], errors[key], key === opened);
  const filled = (keys) => keys.some((key) => rows[key].length || errors[key]);
  return h(
    "div.my-work",
    h(
      "div.mw-cols",
      { class: COLUMNS.every(filled) ? "" : "single" },
      COLUMNS.map((keys) => h("div.mw-col", keys.map(draw))),
    ),
    SECTIONS.filter((key) => !COLUMNS.flat().includes(key)).map(draw),
  );
}
