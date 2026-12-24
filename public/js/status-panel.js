// Project status at a glance, above the tree: health, progress and four short lists, from the loaded project detail only.
import { t, fmtDate } from "./i18n.js";
import { h, progressBar } from "./dom.js";
import { healthChip, healthReasonText } from "./health.js";
import { compareCode } from "./order.js";
import { gateDecisionPending } from "./schedule-ui.js";

const LIMIT = 4;
const RECENT_DAYS = 14;
const WRITER_ROLES = ["editor", "decider", "admin"];

const walk = (tree, out = []) => {
  for (const w of tree || []) {
    out.push(w);
    walk(w.children, out);
  }
  return out;
};

const ymd = (v) => (v ? String(v).slice(0, 10) : "");

const daysBefore = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);

/** Ascending by a date field, missing dates last, then by code. */
const byDate = (field) => (a, b) => {
  const x = ymd(a[field]);
  const y = ymd(b[field]);
  if (x !== y) return !x ? 1 : !y ? -1 : x < y ? -1 : 1;
  return compareCode(a.code, b.code);
};

const entry = (kind, x, extra = {}) => ({ kind, id: x.id, code: x.code || "", title: x.title, ...extra });

/** The four columns of a project detail for the person `me` (or null) on the day `today` (YYYY-MM-DD). */
export function statusColumns(detail, { me, today }) {
  const all = walk(detail.workpackages);
  const leaves = all.filter((w) => !w.children?.length);
  const p = detail.project;
  const isMe = (ref) => !!me?.id && ref?.person_id === me.id;

  // mirrors the review list of "My work": no reviewer falls to the project's owner and decision maker
  const reviews =
    WRITER_ROLES.includes(me?.access_role) && !["done", "abandoned"].includes(p.status)
      ? all
          .filter((w) => w.status === "review" && (w.reviewer ? isMe(w.reviewer) : isMe(p.owner) || isMe(p.decision_maker)))
          .sort((a, b) => compareCode(a.code, b.code))
      : [];
  const gates = isMe(p.decision_maker)
    ? (detail.milestones || []).filter(gateDecisionPending).sort(byDate("due_date"))
    : [];
  const ask = all
    .filter((w) => w.status === "waiting" && w.waiting_until && ymd(w.waiting_until) <= today && isMe(w.effective_owner))
    .sort(byDate("waiting_until"));

  const since = daysBefore(today, RECENT_DAYS);
  return {
    now: leaves.filter((w) => w.status === "doing").sort(byDate("end_date")).map((w) => entry("wp", w)),
    waiting: [
      ...reviews.map((w) => entry("wp", w, { tag: "check" })),
      ...gates.map((m) => entry("ms", m, { gate: true, date: m.due_date })),
      ...ask.map((w) => entry("wp", w, { tag: "ask" })),
    ],
    next: leaves.filter((w) => w.status === "todo" && !w.locked).sort(byDate("start_date")).map((w) => entry("wp", w)),
    finished: leaves
      .filter((w) => w.status === "done" && ymd(w.actual_end) >= since)
      .sort((a, b) => ymd(b.actual_end).localeCompare(ymd(a.actual_end)) || compareCode(a.code, b.code))
      .map((w) => entry("wp", w)),
  };
}

function entryNode(item, onJump) {
  return h(
    "button.linkbtn.sp-entry",
    { type: "button", on: { click: () => onJump(item.kind, item.id) } },
    item.code ? [h("span.sp-code", item.code), " "] : null,
    item.gate ? t("statusPanel.gate", { name: item.title }) : item.title,
    item.date ? [" ", h("span.meta", fmtDate(item.date))] : null,
    item.tag ? [" ", h("span.sp-tag", t(`statusPanel.tag.${item.tag}`))] : null,
  );
}

/** One column; `more` remembers which columns are unfolded across renders. */
function column(key, items, onJump, more) {
  const rows = items.map((item, i) => h("li", { hidden: i >= LIMIT && !more.has(key) }, entryNode(item, onJump)));
  let toggle = null;
  if (items.length > LIMIT && !more.has(key)) {
    toggle = h(
      "button.btn.small.ghost.sp-more",
      {
        type: "button",
        on: {
          click: () => {
            more.add(key);
            for (const row of rows) row.hidden = false;
            rows[LIMIT].querySelector("button")?.focus(); // this button goes away
            toggle.remove();
          },
        },
      },
      t("statusPanel.more", { n: items.length - LIMIT }),
    );
  }
  const empty = key === "waiting" ? t("statusPanel.nothingWaiting") : t("none");
  return h(
    `section.sp-col.sp-${key}`,
    h("h3", t(`statusPanel.${key}`)),
    items.length ? h("ul", rows) : h("p.meta", empty),
    toggle,
  );
}

/** The panel: line 1 with health, full reason and progress; below it the four columns. */
export function statusPanel(detail, { me, today, onJump, more = new Set() }) {
  const columns = statusColumns(detail, { me, today });
  const reason = (detail.health?.reasons || []).map(healthReasonText).filter(Boolean).join(" · ");
  return h(
    "section.status-panel",
    { "aria-label": t("statusPanel.label") },
    h(
      "div.sp-head",
      healthChip(detail.health),
      reason ? h("span.sp-reason", reason) : null,
      progressBar(detail.progress, undefined, { plan: detail.progress_plan, basis: detail.project.progress_basis }),
    ),
    h("div.sp-cols", ["now", "waiting", "next", "finished"].map((key) => column(key, columns[key], onJump, more))),
  );
}
