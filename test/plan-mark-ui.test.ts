// Progress bar with plan mark: markup, tooltip, screen reader text; the manual label; the three places that draw it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeDom, FEl, type FDoc } from "./fake-dom";

const api = vi.hoisted(() => ({ project: vi.fn(), persons: vi.fn(async () => []), events: vi.fn(async () => []) }));
vi.mock("../public/js/api.js", async (orig) => ({ ...(await orig<object>()), api }));
vi.mock("../public/js/access.js", async (orig) => ({ ...(await orig<object>()), can: () => true, gate: (el: unknown) => el }));
vi.mock("../public/js/context.js", () => ({ renderContextPanel: vi.fn(), openDocViewer: vi.fn() }));
vi.mock("../public/js/risks.js", () => ({ renderRisks: vi.fn() }));
vi.mock("../public/js/portfolio.js", async (orig) => ({ ...(await orig<object>()), summaryBar: () => null }));

// @ts-expect-error plain browser module without types
import { progressBar } from "../public/js/dom.js";
// @ts-expect-error plain browser module without types
import { basisLabel } from "../public/js/progress-view.js";
// @ts-expect-error plain browser module without types
import { renderGrid } from "../public/js/grid.js";
// @ts-expect-error plain browser module without types
import { listView } from "../public/js/list-view.js";
// @ts-expect-error plain browser module without types
import { openProject } from "../public/js/project.js";

const derived = { mode: "derived", done: 17, total: 27, weighted_percent: 63, reason: null };
const manual = { mode: "manual", done: 1, total: 2, weighted_percent: 75, reason: "estimate" };

describe("progressBar", () => {
  beforeEach(() => void installFakeDom());
  const bar = (row: FEl) => row.querySelector("div.bar")!;

  it("without plan and basis renders as before", () => {
    const row: FEl = progressBar(40);
    expect(row.getAttribute("title")).toBeNull();
    expect(bar(row).getAttribute("aria-valuetext")).toBeNull();
    expect(row.querySelector(".plan-mark")).toBeNull();
    expect(bar(row).children).toHaveLength(1);
  });

  it("marks the plan position and names counts, percent and plan", () => {
    const row: FEl = progressBar(63, undefined, { plan: 70, basis: derived });
    expect(row.querySelector(".plan-mark")!.dataset.plan).toBe("70");
    const tip = row.getAttribute("title")!;
    expect(tip).toMatch(/^17 of 27 done · 63\s?% · plan 70\s?%$/);
    expect(bar(row).getAttribute("aria-valuetext")).toBe(tip);
  });

  it("shows a mark at 0 %", () => {
    expect(progressBar(0, undefined, { plan: 0 }).querySelector(".plan-mark")).not.toBeNull();
  });

  it("keeps the count in the tooltip without a plan", () => {
    const row: FEl = progressBar(63, undefined, { plan: null, basis: derived });
    expect(row.querySelector(".plan-mark")).toBeNull();
    expect(row.getAttribute("title")).toMatch(/^17 of 27 done · 63\s?%$/);
  });

  it("adds nothing for manual progress, whose label stays visible", () => {
    expect(progressBar(30, undefined, { plan: null, basis: manual }).getAttribute("title")).toBeNull();
    expect(basisLabel(manual).textContent).toContain("estimate");
    expect(basisLabel(derived)).toBeNull();
  });
});

describe("call sites pass plan and basis to the bar", () => {
  let doc: FDoc;
  const proto = FEl.prototype as any;
  const added = ["showModal", "close"] as const;
  const before = added.map((k) => proto[k]);
  const card = {
    id: "a",
    title: "Alpha",
    status: "active",
    origin: "manual",
    category: null,
    tags: [],
    health: null,
    target_date: null,
    owner_id: null,
    owner_initials: null,
    progress: 63,
    progress_plan: 70,
    progress_basis: derived,
    wp_counts: { open: 1, in_progress: 0, in_review: 0, waiting_blocked: 0, done: 0 },
    next_milestone: null,
    current_gate: null,
    open_branches: 0,
    context_docs: 0,
    last_activity: null,
    blocked: [],
    summary: "",
  };
  const expectMark = (root: FEl) => {
    expect(root.querySelector(".plan-mark")!.dataset.plan).toBe("70");
    expect(root.querySelector("div.progress-row")!.getAttribute("title")).toMatch(/^17 of 27 done/);
  };

  beforeEach(() => {
    doc = installFakeDom();
    proto.showModal = function (this: FEl) {
      this.setAttribute("open", "");
    };
    proto.close = function (this: FEl) {
      this.attrs.delete("open");
    };
    vi.stubGlobal("location", { hash: "#/p/a" });
    vi.stubGlobal("history", { replaceState: () => {} });
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, matchMedia: () => ({ matches: false }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    added.forEach((k, i) => {
      if (before[i]) proto[k] = before[i];
      else delete proto[k];
    });
  });

  it("card", () => {
    const main = doc.createElement("main");
    doc.body.append(main);
    renderGrid(main as any, { filter: { status: "", tag: "", category: "", owner: "", view: "cards" }, projects: [card], persons: [], summary: null });
    expectMark(main.querySelector("article.card")!);
  });

  it("list row", () => {
    const table = listView([card], { persons: new Map(), onOpen: () => {} }) as FEl;
    expectMark(table.querySelector("tr.list-row")!);
  });

  it("project header", async () => {
    api.project.mockResolvedValue({
      project: { id: "a", title: "Alpha", status: "active", origin: "manual", tags: [], created_at: "2026-11-01T00:00:00Z", progress_basis: derived },
      health: null,
      workpackages: [],
      milestones: [],
      branches: [],
      scores: [],
      context_index: [],
      token_cost: { entries: [], claude_tokens: 0, copilot_prompts: 0 },
      events: [],
      progress: 63,
      progress_plan: 70,
      baseline: null,
      risk_summary: null,
    });
    await openProject("a", {});
    expectMark(doc.body);
  });
});
