import { h, statusChip } from "./dom.js";
import { t, fmtDate, fmtDateTime } from "./i18n.js";
import { lateness, lateChip } from "./lateness.js";
import { compareCode } from "./order.js";
import { wpHash, msHash, projectLink } from "./links.js";
import { markCompleteDialog } from "./forms.js";
import { reviewNote, reviewCommand, sendBackDialog } from "./review-ui.js";

export const SECTIONS = ["check", "decisions", "ask", "doNext", "stale", "later", "recent"];

/** "Do next" shows this many; "Show all" opens the rest. */
export const NEXT_LIMIT = 7;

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

const button = (cls, label, onClick) =>
  h(`button.btn.small.${cls}`, { type: "button", on: { click: onClick } }, label);

/** The buttons of one row. A button for another section ("New date" for ask, doNext, stale) goes here. */
export function rowActionsFor(section, wp) {
  if (section !== "check") return [];
  const review = wp.status === "review";
  return [
    !review || wp.can_complete
      ? button("secondary.row-mark-done", t("markComplete"), () => markCompleteDialog(wp.project_id, wp))
      : null,
    review ? button("ghost.row-send-back", t("review.sendBack"), () => sendBackDialog(wp.project_id, wp)) : null,
  ].filter(Boolean);
}

// why a row is not to be worked on now
const reason = (wp) => {
  if (wp.status === "waiting" && wp.waiting_until)
    return t(wp.waiting_reason ? "waitingOnUntil" : "waitingUntil", {
      reason: wp.waiting_reason,
      date: fmtDate(wp.waiting_until),
    });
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
    { class: actions.length ? "mw-acting" : "", dataset: { project: wp.project_id } },
    wpLink(wp, true),
    actions.length ? h("div.mw-actions", actions) : null,
  );
};

// a review shows its note and command between the link and the buttons; finished work is one line
const checkRow = (wp) => {
  const review = wp.status === "review";
  return h(
    "li.mw-row",
    { class: review ? "mw-review" : "mw-acting mw-ready", dataset: { project: wp.project_id } },
    wpLink(wp, review),
    review ? reviewNote(wp.review_check_md) : null,
    review ? reviewCommand(wp.review_command) : null,
    h("div.mw-actions", rowActionsFor("check", wp)),
  );
};

const recentRow = (event) =>
  row(
    event.project_id,
    rowLink(
      recentHref(event),
      h("span.mw-date", fmtDateTime(event.ts)),
      h("span.mw-person", event.person_name || event.actor),
      h("span.mw-project", event.project_title),
      event.wp_code ? h("span.mw-code", event.wp_code) : null,
      h("span.mw-summary", event.summary),
    ),
  );

// a folded or partly shown list: the button says whether it is open
const toggleButton = (cls, label, apply) => {
  let open = false;
  const el = h(`button.${cls}`, { type: "button", "aria-expanded": "false" }, label(open));
  apply(open);
  el.addEventListener("click", () => {
    open = !open;
    apply(open);
    el.setAttribute("aria-expanded", String(open));
    el.textContent = label(open);
  });
  return el;
};

const renderSection = (key, rows, error) => {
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
    );
    return section(h("h3", fold), list);
  }
  const more =
    key === "doNext" && rows.length > NEXT_LIMIT
      ? toggleButton(
          "linkbtn.mw-more",
          (open) => (open ? t("mw.showLess") : t("mw.showAll", { n: rows.length })),
          (open) => rows.slice(NEXT_LIMIT).forEach((item) => (item.hidden = !open)),
        )
      : null;
  return section(h("h3", t(`mw.${key}`), h("span.mw-count", String(rows.length))), failed, list, more);
};

/**
 * @param {{ gates: object[], reviews?: object[], ready?: object[], wps: object[], recent: object[],
 *   reviewsError?: string, recentError?: string }} data
 * @param {{ today: string }} opts
 * @returns {HTMLElement} div.my-work with one section.mw-section per SECTIONS entry, in that order
 */
export function myWorkSections(data, { today }) {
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

  return h(
    "div.my-work",
    SECTIONS.map((key) => renderSection(key, rows[key], errors[key])),
  );
}
