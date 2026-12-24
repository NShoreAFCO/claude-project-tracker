// Cards / List toggle: URL key wins over the remembered choice, the choice is kept per person, the card is trimmed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, installFakeDom, type FDoc, type FEl } from "./fake-dom";

const who = vi.hoisted(() => ({ me: null as { id: string } | null }));
vi.mock("../public/js/access.js", async (orig) => ({ ...(await orig<object>()), getMe: () => who.me }));
vi.mock("../public/js/project.js", () => ({ openProject: vi.fn() }));
vi.mock("../public/js/forms.js", () => ({ projectForm: vi.fn() }));
vi.mock("../public/js/portfolio.js", () => ({ summaryBar: () => null, KPI_KEYS: ["blocked", "stale"] }));
// @ts-expect-error plain browser module without types
import { renderGrid, applyGridQuery, filterToQuery, gridViewKey, loadGridView, saveGridView, orderProjects } from "../public/js/grid.js";

const mem = () => {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};

const project = (id: string) => ({
  id,
  title: `Project ${id}`,
  status: "active",
  origin: "manual",
  category: null,
  tags: [],
  target_date: "2099-12-01",
  owner_id: null,
  owner_initials: null,
  progress: 40,
  progress_basis: "wp",
  wp_counts: { open: 1, in_progress: 2, waiting_blocked: 0, done: 3 },
  next_milestone: { title: "Kickoff", due_date: "2099-11-20" },
  current_gate: null,
  open_branches: 3,
  context_docs: 4,
  last_activity: null,
  blocked: [],
  summary: "",
  health: null,
});

describe("grid view toggle", () => {
  let doc: FDoc;
  let main: FEl;
  let store: ReturnType<typeof mem>;
  let state: any;
  const fresh = (over: Record<string, unknown> = {}) => ({
    filter: { status: "", tag: "", category: "", owner: "", ...over },
    projects: [project("a"), project("b")],
    persons: [],
    summary: null,
  });
  const toggleButtons = () => main.querySelector(".view-toggle")!.querySelectorAll("button");
  const pressed = (label: string) =>
    toggleButtons()
      .find((b: FEl) => b.textContent === label)!
      .getAttribute("aria-pressed");

  beforeEach(() => {
    doc = installFakeDom();
    main = doc.createElement("main");
    doc.body.append(main);
    store = mem();
    who.me = null;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
    state = fresh();
  });
  afterEach(() => {
    delete (globalThis as any).localStorage;
  });

  it("renders the list by default and the cards after a click on the Cards button", () => {
    renderGrid(main as any, state);
    expect(main.querySelectorAll("tr.list-row")).toHaveLength(2);
    expect(pressed("List")).toBe("true");
    dispatch(doc, toggleButtons()[0], "click");
    expect(main.querySelectorAll("article.card")).toHaveLength(2);
    expect(main.querySelectorAll("table.list-view")).toHaveLength(0);
    expect(pressed("Cards")).toBe("true");
    expect(pressed("List")).toBe("false");
    expect(store.m.get("tracker.gridView.anon")).toBe("cards");

    dispatch(doc, toggleButtons()[1], "click");
    expect(main.querySelectorAll("article.card")).toHaveLength(0);
    expect(main.querySelectorAll("tr.list-row")).toHaveLength(2);
    expect(pressed("List")).toBe("true");
    expect(state.filter.view).toBe("list");
  });

  it("renders one flat list without category blocks, filtered like the cards", () => {
    state.projects = [project("a"), { ...project("b"), status: "done" }, { ...project("c"), category: "other-cat" }];
    state.filter.view = "list";
    renderGrid(main as any, state);
    expect(main.querySelectorAll(".cat-block")).toHaveLength(0);
    expect(main.querySelectorAll("table.list-view")).toHaveLength(1);
    expect(main.querySelectorAll("tr.list-row").map((r: FEl) => r.dataset.id)).toEqual(["a", "c"]);

    state.filter.category = "other-cat";
    renderGrid(main as any, state);
    expect(main.querySelectorAll("tr.list-row").map((r: FEl) => r.dataset.id)).toEqual(["c"]);
    state.filter.category = "nobody";
    renderGrid(main as any, state);
    expect(main.querySelectorAll("table.list-view")).toHaveLength(0);
    expect(main.querySelector("p.empty")).not.toBeNull();
  });

  it("orders by recent work, then late, then title, in both views", () => {
    const now = Date.now();
    const at = (days: number) => new Date(now - days * 86400000).toISOString();
    const p = (id: string, last_work: string | null, late = false) => ({ ...project(id), last_work, health: late ? { state: "late", reasons: [] } : null });
    const list = [p("f", null), p("e", at(8)), p("d", null, true), p("c", at(3), true), p("b", at(1)), p("a", null, true)];
    expect(orderProjects(list, now).map((x: { id: string }) => x.id)).toEqual(["b", "c", "a", "d", "e", "f"]);
    state.projects = list;
    renderGrid(main as any, state);
    expect(main.querySelectorAll("tr.list-row").map((r: FEl) => r.dataset.id)).toEqual(["b", "c", "a", "d", "e", "f"]);
    state.filter.view = "cards";
    renderGrid(main as any, state);
    expect(main.querySelectorAll("button.card-link").map((b: FEl) => b.textContent)).toEqual(["b", "c", "a", "d", "e", "f"].map((x) => "Project " + x));
  });

  it("view=list wins over a stored cards choice, survives a reload and leaves the choice alone", () => {
    store.setItem(gridViewKey(), "cards");
    const filter: any = { status: "", tag: "", category: "", owner: "" };
    expect(applyGridQuery(filter, new URLSearchParams("view=list"))).toBe(true);
    renderGrid(main as any, { ...state, filter });
    expect(main.querySelectorAll("table.list-view")).toHaveLength(1);

    // round trip: the address still says list, so a reload shows the list again
    const q = filterToQuery(filter);
    expect(q.get("view")).toBe("list");
    const reloaded: any = { status: "", tag: "", category: "", owner: "" };
    expect(applyGridQuery(reloaded, q)).toBe(true);
    renderGrid(main as any, { ...state, filter: reloaded });
    expect(main.querySelectorAll("table.list-view")).toHaveLength(1);
    expect(store.m.get(gridViewKey())).toBe("cards");
  });

  it("view=list stays out of the URL with nothing or list stored", () => {
    expect(filterToQuery({ view: "list" }).has("view")).toBe(false);
    store.setItem(gridViewKey(), "list");
    expect(filterToQuery({ view: "list" }).has("view")).toBe(false);
  });

  it("view=cards in the URL wins over a stored list choice", () => {
    store.setItem(gridViewKey(), "list");
    const filter: any = { status: "", tag: "", category: "", owner: "" };
    applyGridQuery(filter, new URLSearchParams("view=cards"));
    renderGrid(main as any, { ...state, filter });
    expect(main.querySelectorAll("article.card")).toHaveLength(2);
  });

  it("without a URL key the stored choice applies", () => {
    store.setItem(gridViewKey(), "list");
    renderGrid(main as any, state);
    expect(main.querySelectorAll("table.list-view")).toHaveLength(1);
  });

  it("stores the choice per person id and uses anon without one", () => {
    expect(gridViewKey()).toBe("tracker.gridView.anon");
    who.me = { id: "p-1" };
    renderGrid(main as any, state);
    dispatch(doc, toggleButtons()[1], "click");
    expect(store.m.get("tracker.gridView.p-1")).toBe("list");
    expect(store.m.has("tracker.gridView.p-2")).toBe(false);

    who.me = { id: "p-2" };
    expect(loadGridView()).toBe("list");
    store.setItem(gridViewKey(), "cards");
    expect(loadGridView()).toBe("cards");
    who.me = { id: "p-1" };
    expect(loadGridView()).toBe("list");
  });

  it("a throwing localStorage falls back to the list and never throws", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw new Error("blocked");
      },
    });
    expect(loadGridView()).toBe("list");
    expect(() => saveGridView("cards")).not.toThrow();
    renderGrid(main as any, fresh());
    expect(main.querySelectorAll("tr.list-row")).toHaveLength(2);
  });

  it("the card no longer shows branches, documents or the Gantt button", () => {
    state.filter.view = "cards";
    renderGrid(main as any, state);
    const text = main.querySelector("article.card")!.textContent;
    expect(text).not.toContain("Open branches");
    expect(text).not.toContain("Context documents");
    expect(main.querySelector(".card-actions")).toBeNull();
    expect(main.querySelector("article.card")!.querySelectorAll("a")).toHaveLength(0);
  });
});
