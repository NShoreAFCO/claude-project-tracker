// Parts of a review, for every page that shows one: the check note, the command, and "Send back".
import { h, copyText, formDialog, saveWithConflict, toast } from "./dom.js";
import { t } from "./i18n.js";
import { api } from "./api.js";
import { changed, markCompleteDialog } from "./forms.js";
import { can } from "./access.js";
import { mdBlock } from "./project.js";

/** The check note as sanitised Markdown, folded after four lines (app.css), with "Show more" when something is cut off. */
export function reviewNote(md) {
  const body = mdBlock(md);
  body.classList.add("review-note-body");
  body.classList.add("folded");
  const toggle = h("button.linkbtn.review-note-toggle", { type: "button", "aria-expanded": "false" }, t("review.showMore"));
  let open = false;
  toggle.addEventListener("click", () => {
    open = !open;
    body.classList.toggle("folded", !open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = t(open ? "review.showLess" : "review.showMore");
  });
  // the button goes away while the note fits; without ResizeObserver it just stays
  if (typeof globalThis.ResizeObserver === "function") {
    new globalThis.ResizeObserver(() => {
      if (!open) toggle.hidden = body.scrollHeight <= body.clientHeight + 1;
    }).observe(body);
  }
  return h("div.review-note", body, toggle);
}

/** The command as one line of text with a Copy button; null without a command. It is only shown and copied. */
export function reviewCommand(cmd) {
  if (!cmd) return null;
  return h(
    "div.review-cmd",
    h("code", cmd),
    h("button.btn.small.secondary.review-copy", { type: "button", on: { click: () => copyText(cmd) } }, t("review.copyCommand")),
  );
}

/**
 * "Mark complete" and "Send back" for a work package in review (finished work outside a review: "Mark complete" only).
 * `canComplete` is the caller of this function knowing whether the person may close it; Send back needs write.
 * `before` runs ahead of the dialog; a function it returns gets the dialog's result.
 */
export function reviewButtons(projectId, wp, { canComplete = true, before = null } = {}) {
  const open = (dialog) => (event) => {
    const after = before?.(event);
    const result = dialog(projectId, wp);
    if (after) Promise.resolve(result).then(after);
  };
  const button = (cls, label, dialog) => h(`button.btn.small.${cls}`, { type: "button", on: { click: open(dialog) } }, label);
  return [
    canComplete ? button("secondary.row-mark-done", t("markComplete"), markCompleteDialog) : null,
    wp.status === "review" && can("write") ? button("ghost.row-send-back", t("review.sendBack"), sendBackDialog) : null,
  ].filter(Boolean);
}

/** "Send back": a comment is required, and the work package goes back to "doing". */
export function sendBackDialog(projectId, wp) {
  return formDialog({
    title: t("review.sendBackTitle", { name: wp.title }),
    narrow: true,
    submitLabel: t("review.sendBackSubmit"),
    intro: h("p.meta", t("review.sendBackHint")),
    fields: [{ name: "comment", label: t("review.comment"), type: "textarea", rows: 4, required: true }],
    onSubmit: async (v) => {
      const res = await saveWithConflict(
        (ver) => api.sendBack(wp.id, v.comment, ver),
        wp.version,
        (cur) => h("p", `${cur.title ?? ""} · v${cur.version}`),
      );
      if (res?.cancelled) return undefined;
      if (!res?.reload) toast(t("review.sentBack"));
      changed(projectId);
      return res || { ok: true };
    },
  });
}
