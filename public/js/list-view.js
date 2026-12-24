import { h, statusChip, personBadge, progressBar } from "./dom.js";
import { t, fmtDate, fmtDateTime } from "./i18n.js";
import { lateness, lateChip } from "./lateness.js";
import { healthChip, healthLine } from "./health.js";
import { catDot, catLabel, knownCategory } from "./categories.js";

export const LIST_COLUMNS = ["health", "project", "status", "target", "next", "progress", "owner", "wps", "activity"];

const cell = (...children) => h("td", ...children);

const WP_COUNT_KEYS = ["open", "in_progress", "in_review", "waiting_blocked", "done"];

/** "3 open · 2 doing · 9 done": zeros are left out, a missing count is zero. */
function wpCounts(counts = {}) {
  const words = WP_COUNT_KEYS.filter((key) => counts[key]).map((key) => t(`list.wp.${key}`, { n: counts[key] }));
  return h("span.wp-counts", words.length ? words.join(" · ") : t("none"));
}

function projectRow(project, persons, onOpen) {
  const open = () => onOpen(project.id);
  const title = h(
    "button.list-link",
    {
      type: "button",
      on: {
        click: (event) => {
          event.stopPropagation();
          open();
        },
      },
    },
    project.title,
  );

  const category = knownCategory("p", project.category);
  const projectCell = cell(
    h("div.list-project", title),
    h("div.list-cat", catDot("p", category), catLabel("p", category)),
    healthLine(project.health),
  );

  const targetInfo = lateness(project.target_date, project.status === "active" ? "open" : "done");
  const milestone = project.next_milestone;
  const owner =
    project.owner_id || project.owner_initials
      ? personBadge({
          initials: project.owner_initials,
          name: persons.get(project.owner_id) || project.owner_initials,
        })
      : null;

  return h(
    "tr.list-row",
    {
      dataset: { id: project.id },
      on: { click: open },
    },
    cell(healthChip(project.health)),
    projectCell,
    cell(statusChip(project.status)),
    project.target_date ? cell(fmtDate(project.target_date), lateChip(targetInfo)) : cell(t("none")),
    milestone
      ? cell(
          h("div.list-next-title", milestone.title),
          h("div.list-next-date", fmtDate(milestone.due_date), lateChip(lateness(milestone.due_date, "open"))),
        )
      : cell(t("none")),
    cell(progressBar(project.progress, undefined, { plan: project.progress_plan, basis: project.progress_basis })),
    cell(owner),
    cell(wpCounts(project.wp_counts)),
    cell(fmtDateTime(project.last_activity)),
  );
}

/**
 * @param {Array<object>} projects dashboard project cards, already filtered and sorted by the caller
 * @param {{ persons: Map<string,string>, onOpen: (id: string) => void }} opts
 * @returns {HTMLElement} table.list-view
 */
export function listView(projects, { persons, onOpen }) {
  const head = h(
    "thead",
    h(
      "tr",
      LIST_COLUMNS.map((key) => h("th", { scope: "col" }, t(`list.col.${key}`))),
    ),
  );

  const body = h("tbody");
  if (projects.length) {
    body.append(...projects.map((project) => projectRow(project, persons, onOpen)));
  } else {
    body.append(h("tr", h("td.empty", { colspan: LIST_COLUMNS.length }, t("list.empty"))));
  }

  return h("table.list-view", head, body);
}
