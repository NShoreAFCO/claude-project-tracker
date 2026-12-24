// "New date" for one work package: a preview of what moves with it, or "I'm waiting for someone" instead.
import { api } from "./api.js";
import { clear, errorText, h, openModal, saveWithConflict, toast } from "./dom.js";
import { fmtDate, t } from "./i18n.js";

const label = (x) => (x.code ? `${x.code} ${x.title}` : x.title);
const span = (s) => `${fmtDate(s.start)} – ${fmtDate(s.end)}`;
const noteKey = { parent: "resched.noteParent", milestone: "resched.noteMilestone", gate: "resched.noteGate" };

function previewNodes(plan) {
  const section = (title, rows) => (rows.length ? [h("h3", title), h("ul.resched-list", rows)] : []);
  return [
    section(
      t("resched.moves"),
      plan.moves.map((m) => h("li", h("strong", label(m)), " ", h("span.meta", t("resched.span", { from: span(m.from), to: span(m.to) })))),
    ),
    section(
      t("resched.notMoved"),
      plan.not_moved.map((m) => h("li", h("strong", label(m)), " ", h("span.meta", t(`resched.reason.${m.reason}`)))),
    ),
    section(
      t("resched.notes"),
      plan.notes.map((n) =>
        h("li", t(noteKey[n.kind], { label: label(n), date: fmtDate(n.date), item: label(n.item), end: fmtDate(n.item.end) })),
      ),
    ),
  ];
}

/**
 * Open the dialog for `wp` ({id, code, title, end_date, version, waiting_reason?, waiting_until?}). Resolves a truthy
 * value when something was saved (or the caller has to reload), else null.
 */
export function rescheduleDialog(projectId, wp) {
  return new Promise((resolve) => {
    let result = null;
    let waiting = false;
    let preview = null; // the answer for the date in the field
    let latest = 0; // number of the newest preview request
    let busy = false;
    let closed = false;
    let version = wp.version;
    const m = openModal({ title: t("resched.title", { name: label(wp) }), onClose: () => ((closed = true), resolve(result)) });
    const done = (value) => {
      result = value;
      m.close();
    };
    const saved = () => {
      done({ saved: true });
      toast(t("saved")); // after close: the toast must not sit in the dialog that goes away
    };

    const dateId = `rs-date-${wp.id}`;
    const reasonId = `rs-reason-${wp.id}`;
    const untilId = `rs-until-${wp.id}`;
    const err = h("div.callout.conflict", { role: "alert", hidden: true });
    const showError = (text) => {
      err.textContent = text;
      err.hidden = !text;
    };
    const out = h("div.resched-preview", { "aria-live": "polite" });
    const date = h("input", { id: dateId, type: "date" });
    date.value = wp.end_date || "";
    const dateBox = h("div", h("div.field", h("label", { for: dateId }, t("resched.date")), date), out);

    const today = new Date().toISOString().slice(0, 10);
    const reason = h("input", { id: reasonId, type: "text" });
    reason.value = wp.waiting_reason || "";
    const until = h("input", { id: untilId, type: "date", min: today });
    until.value = wp.waiting_until || "";
    const waitBox = h(
      "div",
      { hidden: true },
      h("div.field", h("label", { for: reasonId }, t("resched.reasonLabel")), reason),
      h("div.field", h("label", { for: untilId }, t("resched.checkBack")), until),
    );

    const swap = h("button.linkbtn", { type: "button", on: { click: () => setWaiting(!waiting) } }, t("resched.waitingLink"));
    const cancel = h("button.btn.ghost", { type: "button", on: { click: () => m.close() } }, t("cancel"));
    const only = h("button.btn.secondary", { type: "button", on: { click: () => write(false, only) } }, t("resched.onlyThis"));
    const main = h("button.btn", { type: "button", on: { click: () => (waiting ? saveWaiting() : write(true, main)) } }, t("resched.save"));
    m.body.append(dateBox, waitBox, err, h("p", swap));
    m.foot.append(cancel, only, main);

    function sync() {
      const others = !waiting && preview ? preview.moves.length - 1 : 0;
      only.hidden = !others;
      main.textContent = others ? t("resched.moveToo", { n: others }) : t("resched.save");
      main.disabled = busy || (!waiting && !preview);
      only.disabled = busy || !preview;
    }

    function setWaiting(on) {
      waiting = on;
      dateBox.hidden = on;
      waitBox.hidden = !on;
      swap.textContent = t(on ? "resched.dateLink" : "resched.waitingLink");
      showError("");
      sync();
      (on ? reason : date).focus();
    }

    /** The pressed button lost the focus while it was disabled; give it back after a save that left the dialog open. */
    function refocus(pressed) {
      if (closed || result) return;
      const at = document.activeElement;
      if (at && at !== pressed && at !== m.dialog && m.dialog.contains(at)) return;
      const usable = !pressed.hidden && !pressed.disabled;
      (usable ? pressed : waiting ? reason : date).focus();
    }

    /** Preview for the date in the field; an answer to an earlier request is dropped. `why` stays visible. */
    async function load(why = "") {
      const mine = ++latest;
      const end = date.value;
      preview = null;
      showError(why);
      clear(out, end ? h("p.meta", t("resched.loading")) : null);
      sync();
      if (!end) return;
      try {
        const answer = await api.rescheduleWp(wp.id, { end_date: end, dry_run: true });
        if (mine !== latest) return;
        preview = { ...answer, end };
        clear(out, previewNodes(answer));
      } catch (e) {
        if (mine !== latest) return;
        clear(out);
        showError(errorText(e));
      }
      sync();
    }

    async function write(cascade, pressed) {
      if (!preview || busy) return;
      busy = true;
      sync();
      try {
        await api.rescheduleWp(wp.id, { end_date: preview.end, cascade, dry_run: false, versions: preview.versions });
        saved();
      } catch (e) {
        // no code: the rows of the preview changed; SCHEDULE_CONFLICT: the schedule did
        if (e?.isConflict && (!e.code || e.code === "SCHEDULE_CONFLICT")) await load(t("resched.changed"));
        else showError(errorText(e));
      } finally {
        busy = false;
        sync();
        refocus(pressed);
      }
    }

    async function saveWaiting() {
      if (busy) return;
      const why = reason.value.trim();
      for (const [field, value, name] of [
        [reason, why, "resched.reasonLabel"],
        [until, until.value, "resched.checkBack"],
      ])
        if (!value) {
          showError(t("required", { field: t(name) }));
          field.focus();
          return;
        }
      if (until.value < today) {
        showError(t("resched.checkBackPast"));
        until.focus();
        return;
      }
      busy = true;
      showError("");
      sync();
      try {
        const body = { project_id: projectId, status: "waiting", waiting_reason: why, waiting_until: until.value };
        const answer = await saveWithConflict((v) => api.updateWp(wp.id, body, v), version);
        if (answer?.reload) done({ reload: true });
        else if (!answer?.cancelled) saved();
      } catch (e) {
        showError(errorText(e));
      } finally {
        busy = false;
        sync();
        refocus(main);
      }
    }

    date.addEventListener("change", () => load());
    sync();
    date.focus();
  });
}
