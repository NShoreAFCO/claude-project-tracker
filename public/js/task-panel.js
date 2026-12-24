// Task panel: the work package name opens a floating panel with the detail (description, criteria, docs, actions).
// One panel at a time, in the top layer (popover) like the row menus; a bottom sheet on narrow screens (CSS).
import { t, fmtDate } from "./i18n.js";
import { h } from "./dom.js";

const GAP = 4; // between the name button and the panel
const MARGIN = 16; // to the viewport edges
const MIN_BELOW = 280; // less room than this below the name: open above when there is more room there
const MIN_HEIGHT = 200;
const MAX_WIDTH = 560;
/** Below this viewport width the panel is a bottom sheet (positioned by CSS only). */
export const SHEET_BELOW = 600;

/** Where the panel goes for a name button rect: fixed edges in px, its width and its max height. */
export function panelPlacement({ btn, vw, vh }) {
  const width = Math.min(MAX_WIDTH, vw - 2 * MARGIN);
  const left = Math.max(MARGIN, Math.min(btn.left, vw - MARGIN - width));
  const below = vh - btn.bottom - GAP;
  const above = btn.top - GAP;
  const up = below < MIN_BELOW && above > below;
  const maxHeight = Math.max(MIN_HEIGHT, (up ? above : below) - MARGIN);
  return up ? { left, width, up, bottom: vh - btn.top + GAP, maxHeight } : { left, width, up, top: btn.bottom + GAP, maxHeight };
}

/** "Waiting on <reason> until <date>" for a check-back date; only for a work package that has one. */
export const waitingText = (w) =>
  t(w.waiting_reason ? "waitingOnUntil" : "waitingUntil", { reason: w.waiting_reason, date: fmtDate(w.waiting_until) });

/**
 * Content of a panel in the fixed order: header, sent back, to check or waiting, description, criteria, deliverable, verification,
 * docs, actions. `reviewActions` is a node shown at the end of "To check", only while the status is review.
 * `sentBack` is the reviewer's open comment `{ comment, by, at }`.
 */
export function panelParts(w, { titleId, md, status, verified = "", docs = [], onOpenDoc, actions = [], onClose, reviewActions = null, sentBack = null }) {
  const section = (key, ...content) => [h("h4", t(key)), ...content];
  const verification = w.verification && w.verification !== "none";
  const toCheck =
    w.status === "review"
      ? section(
          "taskPanelToCheck",
          h("p.meta", w.reviewer ? t("taskPanelReviewer", { name: w.reviewer.name }) : t("taskPanelNoReviewer")),
          w.review_check_md ? md(w.review_check_md) : null,
          reviewActions,
        )
      : null;
  const back = sentBack
    ? section("taskPanelSentBack", h("p.meta", t("taskPanelSentBackBy", { name: sentBack.by, date: fmtDate(sentBack.at.slice(0, 10)) })), h("p.wp-panel-sent-back", sentBack.comment))
    : null;
  const until = w.waiting_until ? waitingText(w) : w.waiting_reason;
  const waiting = w.status === "waiting" && until ? section("status.waiting", h("p", until)) : null;
  return {
    head: h(
      "div.wp-panel-head",
      h("h3", { id: titleId }, w.code ? h("span.wp-panel-code", w.code) : null, w.code ? " " : null, w.title),
      status,
      h("button.wp-panel-close", { type: "button", "aria-label": t("close"), on: { click: onClose } }, "×"),
    ),
    body: h(
      "div.wp-panel-body",
      back,
      toCheck,
      waiting,
      w.description_md ? md(w.description_md) : h("p.meta.wp-panel-empty", t("taskPanelNoDescription")),
      w.acceptance_criteria_md ? section("fAcceptance", md(w.acceptance_criteria_md)) : null,
      w.deliverable ? section("fDeliverable", h("p", w.deliverable)) : null,
      verification ? section("fVerification", h("p", t(`verification.${w.verification}`), verified ? ` · ${verified}` : "")) : null,
      docs.length
        ? section(
            "taskPanelDocs",
            h(
              "ul.wp-panel-docs",
              docs.map((d) =>
                h(
                  "li",
                  h("span.wp-panel-doc-title", d.title),
                  h(`span.badge.doc-status.doc-${d.status || "draft"}`, t(`docStatus.${d.status || "draft"}`)),
                  h("button.btn.small.ghost", { type: "button", on: { click: () => onOpenDoc(d) } }, t("ctxOpen")),
                ),
              ),
            ),
          )
        : null,
    ),
    actions: actions.filter(Boolean).length ? h("div.wp-panel-actions", actions.filter(Boolean)) : null,
  };
}
let active = null; // { btn, panel, off }

/** Closes the open panel, if any; `focus` puts the keyboard focus back on its name button. */
export function closeTaskPanel({ focus = false } = {}) {
  if (!active) return;
  const { btn, panel, off } = active;
  active = null;
  off();
  try {
    panel.hidePopover?.();
  } catch {
    /* not open */
  }
  panel.hidden = true;
  btn.setAttribute("aria-expanded", "false");
  if (focus) btn.focus();
}

/**
 * Name button of a work package row and its (empty, hidden) panel right after it. `fill()` returns the panel parts
 * (`panelParts`) and runs on each open, so a closed panel costs nothing and an open one shows fresh data.
 */
export function taskName(w, title, fill) {
  const panelId = `wp-panel-${w.id}`;
  const btn = h(
    "button.tw-name.linkish",
    {
      type: "button",
      "aria-expanded": "false",
      "aria-controls": panelId,
      "aria-haspopup": "dialog",
    },
    title,
    w.description_md ? [h("span.tw-desc-mark", { "aria-hidden": "true" }, " ≡"), h("span.sr-only", ` ${t("taskPanelHasDescription")}`)] : null,
  );
  const panel = h("div.wp-panel", { id: panelId, role: "dialog", "aria-labelledby": `${panelId}-title`, tabindex: "-1", hidden: true });
  btn.addEventListener("click", () => (active?.panel === panel ? closeTaskPanel({ focus: true }) : open(btn, panel, fill)));
  return [btn, panel];
}

function open(btn, panel, fill) {
  closeTaskPanel();
  const parts = fill();
  panel.replaceChildren(...[h("div.wp-panel-grab", { "aria-hidden": "true" }), parts.head, parts.body, parts.actions].filter(Boolean));
  const popover = typeof panel.showPopover === "function";
  if (popover) panel.setAttribute("popover", "manual");
  panel.hidden = false;
  if (popover) {
    try {
      panel.showPopover();
    } catch {
      /* already open */
    }
  }
  let frame = 0;
  const place = () => {
    frame = 0;
    if (typeof btn.getBoundingClientRect !== "function") return;
    const root = document.documentElement;
    const vw = globalThis.innerWidth || root?.clientWidth || 0;
    const vh = globalThis.innerHeight || root?.clientHeight || 0;
    const sheet = vw < SHEET_BELOW;
    panel.classList.toggle("sheet", sheet);
    const s = panel.style;
    const props = ["left", "top", "bottom", "width", "max-height"];
    if (sheet) return props.forEach((k) => s.removeProperty?.(k));
    const b = btn.getBoundingClientRect();
    // the name scrolled out of sight: nothing left to point at
    if (b.bottom < 0 || b.top > vh) return closeTaskPanel();
    const at = panelPlacement({ btn: b, vw, vh });
    const px = (n) => `${Math.round(n)}px`;
    s.setProperty("left", px(at.left));
    s.setProperty("width", px(at.width));
    s.setProperty("max-height", px(at.maxHeight));
    s.setProperty("top", at.up ? "auto" : px(at.top));
    s.setProperty("bottom", at.up ? px(at.bottom) : "auto");
  };
  const later = (e) => {
    if (e?.target && panel.contains?.(e.target)) return; // the panel's own scroll
    if (!frame) frame = (globalThis.requestAnimationFrame || ((f) => setTimeout(f, 16)))(place);
  };
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    // the panel goes first; the project dialog stays open
    e.preventDefault();
    e.stopPropagation();
    closeTaskPanel({ focus: true });
  };
  const onDoc = (e) => {
    if (e.target === btn || btn.contains(e.target)) return; // the name button toggles itself
    if (panel.contains(e.target)) {
      // a tap on the sheet's scrim lands on the panel itself, outside its box
      if (e.target !== panel || typeof panel.getBoundingClientRect !== "function" || e.clientX === undefined) return;
      const r = panel.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return;
    }
    if (panel.classList.contains("sheet")) {
      // the scrim lets clicks through: a tap there only closes the sheet, it does not reach the row below
      e.preventDefault();
      e.stopPropagation();
    }
    closeTaskPanel();
  };
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("click", onDoc, true);
  document.addEventListener("scroll", later, true);
  globalThis.addEventListener?.("resize", later);
  active = {
    btn,
    panel,
    off: () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("click", onDoc, true);
      document.removeEventListener("scroll", later, true);
      globalThis.removeEventListener?.("resize", later);
      if (frame) (globalThis.cancelAnimationFrame || clearTimeout)(frame);
    },
  };
  btn.setAttribute("aria-expanded", "true");
  place();
  if (active?.panel === panel) panel.focus();
}
