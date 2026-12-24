import { h, statusChip } from "./dom.js";
import { t, fmtDate, fmtDateTime } from "./i18n.js";
import { lateness, lateChip } from "./lateness.js";
import { compareCode } from "./order.js";
import { wpHash, msHash, projectLink } from "./links.js";
import { markCompleteDialog } from "./forms.js";

export const SECTIONS = ["decisions", "ready", "overdue", "due14", "blocked", "recent"];

const DAY_MS = 86400000;

const compareText = (a, b) => {
  const x = a ?? "";
  const y = b ?? "";
  return x < y ? -1 : x > y ? 1 : 0;
};

const addDays = (ymd, days) => {
  const [year, month, day] = ymd.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
};

/**
 * Pure: splits work packages into sections. A WP goes into the FIRST of overdue, due14, blocked that fits.
 * overdue: end_date before today, unless waiting with a check-back date still to come (then blocked). due14: end_date from today to today + 14 days (both included).
 * blocked: status "waiting" or "blocked". Rows with status "done" or "dropped" are left out. Others are left out too.
 * @param {Array<object>} wps rows of GET /api/workpackages/mine
 * @param {string} today "YYYY-MM-DD" (UTC)
 * @param {Set<string>} [taken] ids already listed in an earlier section ("ready to close"): left out here
 * @returns {{ overdue: object[], due14: object[], blocked: object[] }}
 * overdue and due14 sorted by end_date, then project_title, then code (compareCode); blocked by project_title, code
 */
export function splitWork(wps, today, taken = new Set()) {
  const result = {
    overdue: [],
    due14: [],
    blocked: [],
  };
  const lastDueDate = addDays(today, 14);
  const now = new Date(`${today}T00:00:00Z`);

  for (const wp of wps ?? []) {
    if (wp.status === "done" || wp.status === "dropped" || taken.has(wp.id)) continue;

    const endDate = typeof wp.end_date === "string" ? wp.end_date.slice(0, 10) : null;
    if (lateness(endDate, wp.status, now, { until: wp.waiting_until }).late) {
      result.overdue.push(wp);
    } else if (endDate && endDate >= today && endDate <= lastDueDate) {
      result.due14.push(wp);
    } else if (wp.status === "waiting" || wp.status === "blocked") {
      result.blocked.push(wp);
    }
  }

  const byDate = (a, b) =>
    compareText(a.end_date, b.end_date) ||
    compareText(a.project_title, b.project_title) ||
    compareCode(a.code, b.code);
  const byProject = (a, b) =>
    compareText(a.project_title, b.project_title) || compareCode(a.code, b.code);

  result.overdue.sort(byDate);
  result.due14.sort(byDate);
  result.blocked.sort(byProject);

  return result;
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

const workPackageRow = (wp) =>
  row(
    wp.project_id,
    rowLink(
      wpHash(wp.project_id, wp.id),
      h("span.mw-code", wp.code),
      h("span.mw-title", wp.title),
      h("span.mw-project", wp.project_title),
      statusChip(wp.status),
      h("span.mw-date", fmtDate(wp.end_date)),
      lateChip(lateness(wp.end_date, wp.status, undefined, { until: wp.waiting_until })),
    ),
  );

// ready to close: the link, and beside it (not inside it) the same "Mark complete" dialog the project view uses
const readyRow = (wp) =>
  h(
    "li.mw-row.mw-ready",
    { dataset: { project: wp.project_id } },
    rowLink(
      wpHash(wp.project_id, wp.id),
      h("span.mw-code", wp.code),
      h("span.mw-title", wp.title),
      h("span.mw-project", wp.project_title),
      h("span.mw-date", fmtDate(wp.end_date)),
      lateChip(lateness(wp.end_date, wp.status, undefined, { until: wp.waiting_until })),
      wp.verification === "sign_off" ? h("span.badge.mw-signoff", t("mw.signOff")) : null,
    ),
    h(
      "button.btn.small.secondary.row-mark-done",
      { type: "button", on: { click: () => markCompleteDialog(wp.project_id, wp) } },
      t("markComplete"),
    ),
  );
// /ready to close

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

const renderSection = (key, rows) =>
  h(
    "section.mw-section",
    { dataset: { section: key } },
    h("h3", t(`mw.${key}`), h("span.mw-count", String(rows.length))),
    rows.length
      ? h("ul.mw-list", rows)
      : h("p.empty", t(`mw.empty.${key}`)),
  );

/**
 * @param {{ gates: object[], ready?: object[], wps: object[], recent: object[] }} data
 * @param {{ today: string }} opts
 * @returns {HTMLElement} div.my-work with one section.mw-section per SECTIONS entry, in that order
 */
export function myWorkSections(data, { today }) {
  const ready = data?.ready ?? [];
  const work = splitWork(data?.wps ?? [], today, new Set(ready.map((wp) => wp.id)));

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
    decisions: decisions.map(decisionRow),
    ready: ready.map(readyRow),
    overdue: work.overdue.map(workPackageRow),
    due14: work.due14.map(workPackageRow),
    blocked: work.blocked.map(workPackageRow),
    recent: recent.map(recentRow),
  };

  return h(
    "div.my-work",
    SECTIONS.map((key) => renderSection(key, rows[key])),
  );
}
