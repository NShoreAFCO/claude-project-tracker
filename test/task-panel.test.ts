// Task panel: the work package name opens a floating panel with the detail; placement, content order and behaviour.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, FEl, installFakeDom, type FDoc } from "./fake-dom";

const api = vi.hoisted(() => ({ project: vi.fn(), persons: vi.fn(async () => []), events: vi.fn(async () => []), sendBack: vi.fn() }));
vi.mock("../public/js/api.js", async (orig) => ({ ...(await orig<object>()), api }));
vi.mock("../public/js/access.js", async (orig) => ({ ...(await orig<object>()), can: () => true, gate: (el: unknown) => el }));
const ctx = vi.hoisted(() => ({ renderContextPanel: vi.fn(), openDocViewer: vi.fn() }));
vi.mock("../public/js/context.js", () => ctx);
vi.mock("../public/js/risks.js", () => ({ renderRisks: vi.fn() }));
const forms = vi.hoisted(() => ({ wpForm: vi.fn(), markCompleteDialog: vi.fn() }));
vi.mock("../public/js/forms.js", async (orig) => ({ ...(await orig<object>()), ...forms }));

// @ts-expect-error plain browser module without types
import { panelPlacement } from "../public/js/task-panel.js";
// @ts-expect-error plain browser module without types
import { openProject } from "../public/js/project.js";
// @ts-expect-error plain browser module without types
import { fmtDate } from "../public/js/i18n.js";

const wp = (id: string, code: string, title: string, extra: Record<string, unknown> = {}, children: any[] = []) => ({
  id,
  code,
  title,
  status: "todo",
  progress: 0,
  effective_progress: 0,
  children,
  ...extra,
});
const detail = () => ({
  project: { id: "alpha", title: "Alpha", status: "active", origin: "manual", tags: [], created_at: "2026-11-01T00:00:00Z" },
  health: null,
  workpackages: [
    wp("a", "WP1", "Plan", {
      status: "doing",
      progress: 100,
      description_md: "Calibrate the **sensors**.",
      acceptance_criteria_md: "All within limits.",
      deliverable: "Protocol",
      verification: "review",
    }),
    wp("b", "WP2", "Build"),
  ],
  milestones: [],
  branches: [],
  scores: [],
  context_index: [
    { id: "d1", title: "Test plan", status: "released", owner_kind: "workpackage", owner_id: "a" },
    { id: "d2", title: "Project note", status: "draft", owner_kind: "project", owner_id: "alpha" },
  ],
  token_cost: { entries: [], claude_tokens: 0, copilot_prompts: 0 },
  events: [],
  progress: 40,
  baseline: null,
  risk_summary: null,
});

describe("panel placement", () => {
  const btn = (left: number, top: number) => ({ left, top, right: left + 120, bottom: top + 20 });
  it("opens below the name, left aligned, 560 px wide at most", () => {
    expect(panelPlacement({ btn: btn(300, 100), vw: 1920, vh: 1000 })).toEqual({
      left: 300,
      width: 560,
      up: false,
      top: 124,
      maxHeight: 1000 - 120 - 4 - 16,
    });
  });
  it("flips above near the bottom and never gets lower than 200 px", () => {
    const at = panelPlacement({ btn: btn(300, 900), vw: 1366, vh: 1000 });
    expect(at.up).toBe(true);
    expect(at.bottom).toBe(104);
    expect(at.maxHeight).toBe(900 - 4 - 16);
    // little room on both sides: the bigger side, at least 200 px
    const tight = panelPlacement({ btn: btn(300, 150), vw: 1366, vh: 400 });
    expect(tight.up).toBe(false);
    expect(tight.maxHeight).toBe(210);
    expect(panelPlacement({ btn: btn(300, 100), vw: 1366, vh: 300 }).maxHeight).toBe(200);
  });
  it("is clamped to the viewport with 16 px to spare", () => {
    expect(panelPlacement({ btn: btn(1200, 100), vw: 1366, vh: 1000 }).left).toBe(1366 - 16 - 560);
    expect(panelPlacement({ btn: btn(2, 100), vw: 1366, vh: 1000 }).left).toBe(16);
    expect(panelPlacement({ btn: btn(20, 100), vw: 500, vh: 800 }).width).toBe(468);
  });
});

describe("task panel in the project dialog", () => {
  let doc: FDoc;
  let loc: { hash: string };
  const added = ["showModal", "close", "remove"] as const;
  const proto = FEl.prototype as any;
  const before = added.map((k) => proto[k]);

  beforeEach(() => {
    doc = installFakeDom();
    proto.showModal = function (this: FEl) {
      this.setAttribute("open", "");
    };
    proto.close = function (this: FEl) {
      this.attrs.delete("open");
      dispatch(doc, this, "close");
    };
    proto.remove = function (this: FEl) {
      const p = this.parentNode;
      p?.childNodes.splice(p.childNodes.indexOf(this), 1);
      this.parentNode = null;
    };
    (doc.documentElement.classList as any).remove = (c: string) => void doc.documentElement.classes.delete(c);
    const toast = doc.createElement("div");
    toast.id = "toast";
    doc.body.append(toast);
    loc = { hash: "#/" };
    vi.stubGlobal("location", loc);
    vi.stubGlobal("history", { replaceState: (_s: unknown, _t: string, url: string) => void (loc.hash = url) });
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, matchMedia: () => ({ matches: false }) });
    api.project.mockReset();
    api.project.mockImplementation(async () => detail());
    ctx.openDocViewer.mockClear();
    ctx.renderContextPanel.mockClear();
    forms.wpForm.mockClear();
    forms.markCompleteDialog.mockClear();
  });
  afterEach(() => {
    dispatch(doc, doc, "keydown", { key: "Escape" }); // no panel left open between tests
    vi.unstubAllGlobals();
    added.forEach((k, i) => {
      if (before[i]) proto[k] = before[i];
      else delete proto[k];
    });
  });

  const open = async () => {
    loc.hash = "#/p/alpha";
    await openProject("alpha", {});
  };
  const row = (id: string) => doc.getElementById(`dep-wp-${id}`)!;
  const name = (id: string) => row(id).querySelector("button.tw-name")!;
  const panel = (id: string) => doc.getElementById(`wp-panel-${id}`)!;
  const isOpen = (id: string) => !panel(id).hidden;
  /** Lets the dialog's result reach the caller. */
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("a tree row without documents has no document badge; the project badge stays at 0", async () => {
    api.project.mockImplementation(async () => ({ ...detail(), context_index: detail().context_index.slice(0, 1) }));
    await open();
    const badges = (el: FEl) => el.querySelectorAll("button.badge").map((b) => b.textContent);
    expect(badges(row("a")).filter((s) => /doc/i.test(s))).toHaveLength(1);
    expect(badges(row("b")).filter((s) => /doc/i.test(s))).toHaveLength(0);
    expect(badges(doc.body).filter((s) => /^0 .*doc/i.test(s))).toHaveLength(1);
  });

  it("shows an open sent-back comment first, as plain text with the person and the day", async () => {
    const comment = "The **total** is missing.\nSee page 2.";
    api.project.mockImplementation(async () => ({ ...detail(), sent_back: { a: { comment, by: "Rita", at: "2026-12-24T17:30:00.000Z" } } }));
    await open();
    dispatch(doc, name("a"), "click");
    const body = panel("a").querySelector(".wp-panel-body")!;
    expect(body.childNodes[0].textContent).toBe("Sent back");
    expect(body.childNodes[1].textContent).toBe(`By Rita on ${fmtDate("2026-12-24")}`);
    expect(body.querySelector(".wp-panel-sent-back")!.textContent).toBe(comment);
    dispatch(doc, name("b"), "click");
    expect(panel("b").querySelector(".wp-panel-sent-back")).toBeNull();
  });

  it("the name is a button that toggles its panel; the folded description line is gone", async () => {
    await open();
    const btn = name("a");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.getAttribute("aria-controls")).toBe("wp-panel-a");
    expect(btn.getAttribute("aria-haspopup")).toBe("dialog");
    expect(btn.textContent).toContain("Plan");
    expect(row("a").querySelectorAll("details")).toHaveLength(0);
    expect(isOpen("a")).toBe(false);
    dispatch(doc, btn, "click");
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(isOpen("a")).toBe(true);
    expect(panel("a").getAttribute("role")).toBe("dialog");
    expect(panel("a").getAttribute("aria-labelledby")).toBe("wp-panel-a-title");
    expect(doc.activeElement).toBe(panel("a"));
    // opening does not fetch or redraw the rows
    expect(name("a")).toBe(btn);
    expect(api.project).toHaveBeenCalledTimes(1);
    dispatch(doc, btn, "click");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(isOpen("a")).toBe(false);
  });

  it("a waiting row names reason and check-back date and has no overdue chip before that day", async () => {
    const waiting = (id: string, extra: Record<string, unknown>) => wp(id, id, `Row ${id}`, { status: "waiting", end_date: "2026-01-05", ...extra });
    api.project.mockImplementation(async () => ({
      ...detail(),
      workpackages: [
        waiting("both", { waiting_reason: "the vendor", waiting_until: "2099-02-01" }),
        waiting("date", { waiting_until: "2099-02-01" }),
        waiting("reason", { waiting_reason: "the vendor" }),
      ],
    }));
    await open();
    const line = (id: string) => row(id).querySelectorAll("div.blocked").map((e: FEl) => e.textContent);
    const date = fmtDate("2099-02-01");
    expect(line("both")).toEqual([`Waiting on the vendor until ${date}`]);
    expect(line("date")).toEqual([`Waiting until ${date}`]);
    expect(line("reason")).toEqual(["Reason for waiting: the vendor"]);
    expect(["both", "date", "reason"].map((id) => row(id).querySelectorAll(".chip.late").length)).toEqual([0, 0, 1]);
  });

  it("marks only rows with a description, with a text alternative", async () => {
    await open();
    expect(name("a").querySelector("span.tw-desc-mark")!.getAttribute("aria-hidden")).toBe("true");
    expect(name("a").querySelector("span.sr-only")!.textContent).toContain("(has description)");
    expect(name("b").querySelector("span.tw-desc-mark")).toBeNull();
    expect(name("b").querySelector("span.sr-only")).toBeNull();
  });

  it("shows the parts in order: header, description, criteria, deliverable, verification, docs, actions", async () => {
    await open();
    dispatch(doc, name("a"), "click");
    const p = panel("a");
    const title = p.querySelector("h3")!;
    expect(title.id).toBe("wp-panel-a-title");
    expect(title.textContent).toBe("WP1 Plan");
    expect(p.querySelector(".wp-panel-head")!.querySelector("span.chip")!.textContent).toBe("In progress");
    const body = p.querySelector(".wp-panel-body")!;
    expect(body.children[0].classList.contains("md")).toBe(true);
    expect(body.querySelectorAll("h4").map((x) => x.textContent)).toEqual([
      "Acceptance criteria",
      "Deliverable",
      "Verification",
      "Attached documents",
    ]);
    const docs = body.querySelector(".wp-panel-docs")!.querySelectorAll("li");
    expect(docs).toHaveLength(1); // the project's own document is not listed
    expect(docs[0].textContent).toContain("Test plan");
    const actions = p.querySelector(".wp-panel-actions")!.querySelectorAll("button").map((b) => b.textContent);
    expect(actions).toEqual(["Mark complete", "Edit"]);
    expect(p.children.map((c) => c.className.split(" ")[0])).toEqual(["wp-panel-grab", "wp-panel-head", "wp-panel-body", "wp-panel-actions"]);
  });

  it("without a description it says so and leaves out empty parts", async () => {
    await open();
    dispatch(doc, name("b"), "click");
    const body = panel("b").querySelector(".wp-panel-body")!;
    expect(body.querySelector("p.wp-panel-empty")!.textContent).toBe("No description yet.");
    expect(body.querySelectorAll("h4")).toHaveLength(0);
    expect(panel("b").querySelector(".wp-panel-actions")!.textContent).toBe("Edit");
  });

  it("Open on a document switches to Context and opens the viewer", async () => {
    await open();
    dispatch(doc, name("a"), "click");
    const openBtn = panel("a").querySelector(".wp-panel-docs")!.querySelector("button")!;
    expect(openBtn.textContent).toBe("Open");
    dispatch(doc, openBtn, "click");
    expect(ctx.openDocViewer).toHaveBeenCalledWith("d1");
    expect(ctx.renderContextPanel).toHaveBeenCalled();
    expect(ctx.renderContextPanel.mock.lastCall![1].owner).toEqual({ owner_kind: "workpackage", owner_id: "a" });
  });

  it("Esc and × close it and return the focus to the name", async () => {
    await open();
    dispatch(doc, name("a"), "click");
    const esc = dispatch(doc, doc.activeElement, "keydown", { key: "Escape" });
    expect(esc.defaultPrevented).toBe(true); // the project dialog stays open
    expect(isOpen("a")).toBe(false);
    expect(name("a").getAttribute("aria-expanded")).toBe("false");
    expect(doc.activeElement).toBe(name("a"));
    dispatch(doc, name("a"), "click");
    dispatch(doc, panel("a").querySelector("button.wp-panel-close")!, "click");
    expect(isOpen("a")).toBe(false);
    expect(doc.activeElement).toBe(name("a"));
  });

  it("one panel at a time; an outside click closes it without moving the focus", async () => {
    await open();
    dispatch(doc, name("a"), "click");
    dispatch(doc, name("b"), "click");
    expect(isOpen("a")).toBe(false);
    expect(name("a").getAttribute("aria-expanded")).toBe("false");
    expect(isOpen("b")).toBe(true);
    // a click inside the panel keeps it open
    dispatch(doc, panel("b").querySelector(".wp-panel-body")!, "click");
    expect(isOpen("b")).toBe(true);
    dispatch(doc, row("a").querySelector("span.tw-code")!, "click");
    expect(isOpen("b")).toBe(false);
    expect(doc.activeElement).not.toBe(name("b"));
  });

  it("Edit closes the panel first and the reload's render puts the focus back on the name", async () => {
    forms.wpForm.mockResolvedValueOnce({ id: "b" }); // saved
    await open();
    dispatch(doc, name("b"), "click");
    const edit = panel("b").querySelector(".wp-panel-actions")!.querySelector("button")!;
    dispatch(doc, edit, "click");
    await settled();
    expect(isOpen("b")).toBe(false);
    expect(forms.wpForm).toHaveBeenCalledWith("alpha", expect.objectContaining({ id: "b" }), expect.anything(), null, expect.anything());
    // the save's reload renders again: the new name button gets the focus
    dispatch(doc, doc.querySelectorAll("button.fold-toggle")[0], "click"); // stands in for that render
    expect(doc.activeElement).toBe(name("b"));
  });

  it.each([
    ["Edit", forms.wpForm],
    ["Mark complete", forms.markCompleteDialog],
  ])("a cancelled %s leaves no focus waiting for a later render", async (label, dialog) => {
    dialog.mockResolvedValueOnce(null); // cancelled
    await open();
    dispatch(doc, name("a"), "click");
    const action = panel("a").querySelector(".wp-panel-actions")!.querySelectorAll("button").find((b) => b.textContent === label)!;
    dispatch(doc, action, "click");
    expect(dialog).toHaveBeenCalledTimes(1);
    await settled();
    dispatch(doc, doc.querySelectorAll("button.fold-toggle")[0], "click"); // an unrelated render
    expect(doc.activeElement).not.toBe(name("a"));
  });

  it("a completed Mark complete puts the focus back on the name after the reload", async () => {
    forms.markCompleteDialog.mockResolvedValueOnce({ ok: true });
    await open();
    dispatch(doc, name("a"), "click");
    const action = panel("a").querySelector(".wp-panel-actions")!.querySelector("button")!;
    expect(action.textContent).toBe("Mark complete");
    dispatch(doc, action, "click");
    await settled();
    dispatch(doc, doc.querySelectorAll("button.fold-toggle")[0], "click"); // stands in for that render
    expect(doc.activeElement).toBe(name("a"));
  });

  const inReview = () => ({
    ...detail(),
    workpackages: [wp("r", "WP3", "Check me", { status: "review", version: 2, progress: 30, review_check_md: "Look at **this**", review_command: "run it" })],
  });

  it("a work package in review shows the note once, the command, Mark complete and Send back", async () => {
    api.project.mockImplementation(async () => inReview());
    await open();
    dispatch(doc, name("r"), "click");
    const p = panel("r");
    expect(p.querySelectorAll("div.md")).toHaveLength(1);
    const actions = p.querySelector(".review-actions")!;
    expect(actions.querySelector("code")!.textContent).toBe("run it");
    expect(actions.querySelector(".review-buttons")!.querySelectorAll("button").map((b) => b.textContent)).toEqual(["Mark complete", "Send back…"]);
    // at 30 % too, and not a second time in the footer
    expect(p.querySelectorAll("button.row-mark-done")).toHaveLength(1);
    expect(p.querySelector(".wp-panel-actions")!.textContent).toBe("Edit");
    dispatch(doc, actions.querySelector("button.row-mark-done")!, "click");
    expect(forms.markCompleteDialog).toHaveBeenCalledWith("alpha", expect.objectContaining({ id: "r", version: 2 }));
    expect(isOpen("r")).toBe(false);
  });

  it("Send back closes the panel and the reload puts the focus back on the name", async () => {
    api.project.mockImplementation(async () => inReview());
    api.sendBack.mockResolvedValue({});
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true, matchMedia: () => ({ matches: false }) });
    // the form dialog focuses its first field by a selector list, which fake-dom does not parse
    const query = FEl.prototype.querySelector;
    vi.spyOn(FEl.prototype, "querySelector").mockImplementation(function (this: FEl, sel: string) {
      return (sel.includes(",") ? null : query.call(this, sel)) as FEl;
    });
    await open();
    dispatch(doc, name("r"), "click");
    dispatch(doc, panel("r").querySelector("button.row-send-back")!, "click");
    expect(isOpen("r")).toBe(false);
    const dialog = doc.body.querySelectorAll("dialog")[1];
    dialog.querySelector("textarea")!.value = "one part is missing";
    dispatch(doc, dialog.querySelector("form")!, "submit");
    await settled();
    await settled();
    expect(api.sendBack).toHaveBeenCalledWith("r", "one part is missing", 2);
    dispatch(doc, doc.querySelectorAll("button.fold-toggle")[0], "click"); // stands in for the reload render
    expect(doc.activeElement).toBe(name("r"));
    vi.restoreAllMocks();
  });

  it("a render closes an open panel", async () => {
    await open();
    dispatch(doc, name("a"), "click");
    const btn = name("a");
    dispatch(doc, doc.querySelectorAll("button.fold-toggle")[0], "click");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(name("a")).not.toBe(btn);
    expect(isOpen("a")).toBe(false);
  });

  it("uses the top layer when the browser has it", async () => {
    const calls: string[] = [];
    proto.showPopover = () => calls.push("show");
    proto.hidePopover = () => calls.push("hide");
    try {
      await open();
      dispatch(doc, name("a"), "click");
      expect(panel("a").getAttribute("popover")).toBe("manual");
      dispatch(doc, doc.activeElement, "keydown", { key: "Escape" });
      expect(calls).toEqual(["show", "hide"]);
    } finally {
      delete proto.showPopover;
      delete proto.hidePopover;
    }
  });
});
