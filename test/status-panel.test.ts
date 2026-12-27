// Status panel: the rule and order of each column, the limit, empty texts, jumps and the folded details.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, FEl, installFakeDom, type FDoc } from "./fake-dom";

const api = vi.hoisted(() => ({ project: vi.fn(), persons: vi.fn(async () => []), events: vi.fn(async () => []) }));
vi.mock("../public/js/api.js", async (orig) => ({ ...(await orig<object>()), api }));
vi.mock("../public/js/access.js", async (orig) => ({
  ...(await orig<object>()),
  can: () => true,
  gate: (el: unknown) => el,
  getMe: () => ({ id: "me", access_role: "editor" }),
}));
vi.mock("../public/js/context.js", () => ({ renderContextPanel: vi.fn(), openDocViewer: vi.fn() }));
vi.mock("../public/js/risks.js", () => ({ renderRisks: vi.fn() }));
const dialogs = vi.hoisted(() => ({ decisionDialog: vi.fn(), rescheduleDialog: vi.fn() }));
vi.mock("../public/js/gates-ui.js", async (orig) => ({ ...(await orig<object>()), decisionDialog: dialogs.decisionDialog }));
vi.mock("../public/js/reschedule-dialog.js", () => ({ rescheduleDialog: dialogs.rescheduleDialog }));

// @ts-expect-error plain browser module without types
import { statusColumns, statusPanel } from "../public/js/status-panel.js";
// @ts-expect-error plain browser module without types
import { openProject } from "../public/js/project.js";

const me = { id: "me", access_role: "editor" };
const mine = { person_id: "me", name: "Me" };
const other = { person_id: "x", name: "Other" };
const today = "2026-12-24";

const wp = (code: string, status: string, extra: Record<string, unknown> = {}, children: any[] = []) => ({
  id: `id-${code}`,
  code,
  title: `T ${code}`,
  status,
  progress: 0,
  effective_progress: 0,
  effective_owner: other,
  reviewer: null,
  locked: false,
  children,
  ...extra,
});
const detail = (workpackages: any[] = [], extra: Record<string, unknown> = {}, project: Record<string, unknown> = {}) => ({
  project: {
    id: "alpha",
    title: "Alpha",
    status: "active",
    origin: "manual",
    tags: ["web"],
    created_at: "2026-11-01T00:00:00Z",
    owner: other,
    decision_maker: other,
    session_id: "s-1",
    local_path: "/work/alpha",
    repo_url: "https://git.example.com/alpha",
    ...project,
  },
  health: null,
  workpackages,
  milestones: [],
  branches: [],
  scores: [],
  context_index: [],
  token_cost: { entries: [], claude_tokens: 0, copilot_prompts: 0 },
  events: [],
  progress: 40,
  progress_plan: 50,
  baseline: null,
  risk_summary: null,
  ...extra,
});
const codes = (items: any[]) => items.map((i) => i.code || i.title);
const columns = (d: any, who: any = me) => statusColumns(d, { me: who, today });

describe("statusColumns", () => {
  it("Now: doing leaves by end date, then code, undated last", () => {
    const d = detail([
      wp("1", "doing", {}, [wp("1.1", "doing", { end_date: "2027-01-02" }), wp("1.2", "todo")]),
      wp("10", "doing"),
      wp("9", "doing", { end_date: "2027-01-01" }),
      wp("2", "doing", { end_date: "2027-01-01" }),
    ]);
    expect(codes(columns(d).now)).toEqual(["2", "9", "1.1", "10"]);
  });

  it("Next: unlocked todo leaves by start date, then code, undated last", () => {
    const d = detail([
      wp("1", "todo"),
      wp("2", "todo", { start_date: "2027-02-01" }),
      wp("3", "todo", { start_date: "2027-01-01" }),
      wp("4", "todo", { start_date: "2027-01-01", locked: true }),
      wp("5", "blocked"),
      wp("6", "todo", {}, [wp("6.1", "doing")]),
    ]);
    expect(codes(columns(d).next)).toEqual(["3", "2", "1"]);
  });

  it("Finished lately: leaves done in the last 14 days, newest first", () => {
    const d = detail([
      wp("1", "done", { actual_end: "2026-12-10" }),
      wp("2", "done", { actual_end: "2026-12-09" }),
      wp("3", "done", { actual_end: "2026-12-23" }),
      wp("4", "done"),
      wp("5", "dropped", { actual_end: "2026-12-23" }),
    ]);
    expect(codes(columns(d).finished)).toEqual(["3", "1"]);
  });

  it("Waiting on you: my reviews, gates to decide, ask-again items", () => {
    const d = detail(
      [
        wp("1", "review", { reviewer: mine }),
        wp("2", "review", { reviewer: other }),
        wp("3", "review"),
        wp("4", "waiting", { waiting_until: today, effective_owner: mine }),
        wp("5", "waiting", { waiting_until: "2026-12-25", effective_owner: mine }),
        wp("6", "waiting", { waiting_until: today, effective_owner: { text: "me" } }),
      ],
      {
        my_review_ids: ["id-1", "id-3"],
        milestones: [
          { id: "g1", title: "Go", gate: true, decision_state: "pending", due_date: "2026-12-20" },
          { id: "g2", title: "Done gate", gate: true, decision_state: "go" },
          { id: "g3", title: "Later", gate: true, decision_state: "none", reached: false },
          { id: "m1", title: "Plain", gate: false, reached: true },
        ],
      },
      { decision_maker: mine },
    );
    expect(codes(columns(d).waiting)).toEqual(["1", "3", "Go", "4"]);
  });

  it("Waiting on you: reviews are the ones the server names, none without the field", () => {
    const wps = [wp("2", "review"), wp("1", "review", { reviewer: other }), wp("3", "review", { reviewer: mine })];
    const d = detail(wps, { my_review_ids: ["id-2", "id-1"] });
    expect(codes(columns(d).waiting)).toEqual(["1", "2"]);
    expect(columns(detail(wps)).waiting).toEqual([]);
  });

  it("a viewer still gets ask-again items; nobody signed in gets nothing", () => {
    const d = detail([wp("2", "waiting", { waiting_until: today, effective_owner: mine })], { my_review_ids: [] });
    expect(codes(columns(d, { id: "me", access_role: "viewer" }).waiting)).toEqual(["2"]);
    expect(columns(d, null).waiting).toEqual([]);
  });

  it("Waiting on you: no gates of a closed project", () => {
    const milestones = [{ id: "g1", title: "Go", gate: true, decision_state: "pending" }];
    for (const status of ["done", "abandoned"]) {
      expect(columns(detail([], { milestones }, { status, decision_maker: mine })).waiting).toEqual([]);
    }
    expect(columns(detail([], { milestones }, { decision_maker: mine })).waiting).toHaveLength(1);
  });

  it("a work package whose sub-work packages are all dropped stays in its column", () => {
    const gone = () => [wp("x", "dropped")];
    const d = detail([
      wp("1", "doing", {}, gone()),
      wp("2", "todo", {}, gone()),
      wp("3", "done", { actual_end: today }, gone()),
    ]);
    const c = columns(d);
    expect([codes(c.now), codes(c.next), codes(c.finished)]).toEqual([["1"], ["2"], ["3"]]);
  });
});

describe("statusPanel", () => {
  let doc: FDoc;
  beforeEach(() => void (doc = installFakeDom()));

  const col = (panel: FEl, key: string) => panel.querySelector(`.sp-${key}`)!;

  it("shows health, the full reason and the bar", () => {
    const health = {
      state: "late",
      reasons: [
        { kind: "wp_late", code: "1", title: "A", days: 3 },
        { kind: "wp_blocked", code: "2", title: "B" },
        { kind: "no_activity", days: 9 },
      ],
    };
    const panel: FEl = statusPanel(detail([], { health }), { me, today, onJump: () => {} });
    expect(panel.querySelector(".chip.health")).not.toBeNull();
    expect(panel.querySelector(".sp-reason")!.textContent).toContain("9 days");
    expect(panel.querySelector(".plan-mark")!.dataset.plan).toBe("50");
  });

  it("says when nothing waits, also without a person", () => {
    const panel: FEl = statusPanel(detail(), { me: null, today, onJump: () => {} });
    expect(col(panel, "waiting").textContent).toContain("Nothing waiting on you");
  });

  it("shows 4 entries, unfolds and folds the rest in place, keeping that over renders", () => {
    const d = detail([1, 2, 3, 4, 5, 6].map((n) => wp(String(n), "doing")));
    const more = new Set<string>();
    const panel: FEl = statusPanel(d, { me, today, onJump: () => {}, more });
    const shown = (p: FEl) => col(p, "now").querySelectorAll("li").filter((li) => !li.hidden).length;
    const button = col(panel, "now").querySelector("button.sp-more")!;
    expect(shown(panel)).toBe(4);
    expect(button.textContent).toBe("+2 more");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    dispatch(doc, button, "click");
    expect(shown(panel)).toBe(6);
    expect(button.textContent).toBe("Show less");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const again: FEl = statusPanel(d, { me, today, onJump: () => {}, more });
    expect(shown(again)).toBe(6);
    dispatch(doc, again.querySelector("button.sp-more")!, "click");
    expect(shown(again)).toBe(4);
    expect(again.querySelector("button.sp-more")!.textContent).toBe("+2 more");
    expect(more.size).toBe(0);
  });

  it("an entry calls the jump with its kind and id", () => {
    const onJump = vi.fn();
    const d = detail(
      [wp("1", "doing")],
      { milestones: [{ id: "g1", title: "Go", gate: true, decision_state: "pending" }] },
      { decision_maker: mine },
    );
    const panel: FEl = statusPanel(d, { me, today, onJump });
    for (const b of panel.querySelectorAll("button.sp-entry")) dispatch(doc, b, "click");
    expect(onJump.mock.calls).toEqual([
      ["ms", "g1"],
      ["wp", "id-1"],
    ]);
  });

  it("a waiting entry names its step: a button that runs it, or text when the person may not take it", () => {
    const run = vi.fn();
    const d = detail(
      [wp("1", "review"), wp("2", "waiting", { waiting_until: today, effective_owner: mine })],
      { my_review_ids: ["id-1"], milestones: [{ id: "g1", title: "Go", gate: true, decision_state: "pending", due_date: today }] },
      { decision_maker: mine },
    );
    const panel: FEl = statusPanel(d, { me, today, onJump: () => {}, actionFor: (i: any) => (i.act === "ask" ? null : () => run(i.act, i.id)) });
    const box = col(panel, "waiting");
    expect(box.querySelector("h3")!.textContent).toBe("Waiting on you (3)");
    expect(box.textContent).toContain("due 24 Dec 2026");
    const buttons = box.querySelectorAll("button.sp-do");
    expect(buttons.map((b) => [b.textContent, b.getAttribute("aria-label")])).toEqual([
      ["Check", "Check: 1 T 1"],
      ["Decide", "Decide: Gate: Go"],
    ]);
    expect(box.querySelector(".sp-step")!.textContent).toBe("Ask again");
    for (const b of buttons) dispatch(doc, b, "click");
    expect(run.mock.calls).toEqual([["check", "id-1"], ["decide", "g1"]]);
  });
});

describe("status panel in the project dialog", () => {
  let doc: FDoc;
  const proto = FEl.prototype as any;
  const added = ["showModal", "close"] as const;
  const before = added.map((k) => proto[k]);

  beforeEach(() => {
    doc = installFakeDom();
    proto.showModal = function (this: FEl) {
      this.setAttribute("open", "");
    };
    proto.close = function (this: FEl) {
      this.attrs.delete("open");
    };
    vi.stubGlobal("location", { hash: "#/p/alpha" });
    vi.stubGlobal("history", { replaceState: () => {} });
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, matchMedia: () => ({ matches: false }) });
    api.project.mockReset();
    api.project.mockImplementation(async () => detail([wp("1", "doing", {}, [wp("1.1", "doing")])], { health: { state: "on_track", reasons: [] } }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    added.forEach((k, i) => {
      if (before[i]) proto[k] = before[i];
      else delete proto[k];
    });
  });

  const panel = () => doc.body.querySelector(".status-panel")!;
  const detailsButton = () => doc.body.querySelectorAll("button.fold-toggle").find((b) => b.textContent.includes("Details"))!;

  it("shows health and project progress once", async () => {
    await openProject("alpha", {});
    expect(doc.body.querySelectorAll(".chip.health")).toHaveLength(1);
    expect(doc.body.querySelectorAll(".plan-mark")).toHaveLength(1);
  });

  it("an entry unfolds the way to its row", async () => {
    await openProject("alpha", {});
    expect(doc.getElementById("dep-wp-id-1.1")).toBeNull();
    dispatch(doc, panel().querySelector("button.sp-entry")!, "click");
    expect(doc.getElementById("dep-wp-id-1.1")).not.toBeNull();
  });

  const step = (label: string) => panel().querySelectorAll("button.sp-do").find((b) => b.textContent === label)!;

  it("Check opens the panel of the work package with its note", async () => {
    const child = wp("1.1", "review", { reviewer: mine });
    api.project.mockImplementation(async () => detail([wp("1", "doing", {}, [child])], { my_review_ids: ["id-1.1"] }));
    await openProject("alpha", {});
    (FEl.prototype as any).click = function (this: FEl) {
      dispatch(doc, this, "click");
    };
    dispatch(doc, step("Check"), "click");
    delete (FEl.prototype as any).click;
    const open = doc.getElementById("wp-panel-id-1.1")!;
    expect(open.hidden).toBe(false);
    expect(open.textContent).toContain("To check");
    expect(open.querySelector("button.row-mark-done")).not.toBeNull();
  });

  it("Decide and Ask again open their dialogs", async () => {
    api.project.mockImplementation(async () =>
      detail(
        [wp("2", "waiting", { waiting_until: "2026-01-01", effective_owner: mine })],
        { milestones: [{ id: "g1", title: "Budget", gate: true, decision_state: "pending" }] },
        { decision_maker: mine },
      ),
    );
    await openProject("alpha", {});
    const sent = vi.fn();
    (globalThis as any).window.dispatchEvent = sent;
    dialogs.decisionDialog.mockResolvedValue(null);
    dispatch(doc, step("Decide"), "click");
    expect(dialogs.decisionDialog).toHaveBeenCalledWith({ project: expect.objectContaining({ id: "alpha" }), milestone: expect.objectContaining({ id: "g1" }) });

    dialogs.rescheduleDialog.mockResolvedValue(null); // cancelled: nothing reloads
    dispatch(doc, step("Ask again"), "click");
    await new Promise((r) => setTimeout(r, 0));
    expect(dialogs.rescheduleDialog).toHaveBeenCalledWith("alpha", expect.objectContaining({ id: "id-2" }));
    expect(sent).not.toHaveBeenCalled();

    dialogs.rescheduleDialog.mockResolvedValue({ saved: true });
    dispatch(doc, step("Ask again"), "click");
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("a tree row gets its work pip: a ring on the folded parent, a dot on the item", async () => {
    api.project.mockImplementation(async () => detail([wp("1", "doing", {}, [wp("1.1", "doing", { effective_owner: mine })])]));
    await openProject("alpha", {});
    expect(doc.getElementById("dep-wp-id-1")!.querySelectorAll(".tw-pip.below")).toHaveLength(1);
    dispatch(doc, panel().querySelector("button.sp-entry")!, "click");
    expect(doc.getElementById("dep-wp-id-1")!.querySelectorAll(".tw-pip")).toHaveLength(0);
    expect(doc.getElementById("dep-wp-id-1.1")!.querySelectorAll(".tw-pip.own")).toHaveLength(1);
  });

  it("origin, repository, command, folder and tags are folded under Details", async () => {
    await openProject("alpha", {});
    expect(doc.body.textContent).not.toContain("claude --resume s-1");
    expect(doc.body.textContent).not.toContain("/work/alpha");
    dispatch(doc, detailsButton(), "click");
    const text = doc.body.textContent;
    for (const s of ["claude --resume s-1", "/work/alpha", "git.example.com/alpha", "web", "Origin"]) expect(text).toContain(s);
  });
});
