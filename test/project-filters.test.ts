// Project view filters: the In progress rule, text matching and marks, the filter bar, its URL state and deep links.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, FEl, installFakeDom, type FDoc } from "./fake-dom";

const api = vi.hoisted(() => ({ project: vi.fn(), persons: vi.fn(async () => []), events: vi.fn(async () => []) }));
vi.mock("../public/js/api.js", async (orig) => ({ ...(await orig<object>()), api }));
vi.mock("../public/js/access.js", async (orig) => ({ ...(await orig<object>()), can: () => true, gate: (el: unknown) => el }));
vi.mock("../public/js/context.js", () => ({ renderContextPanel: vi.fn(), openDocViewer: vi.fn() }));
vi.mock("../public/js/risks.js", () => ({ renderRisks: vi.fn() }));

// @ts-expect-error plain browser module without types
import { isInProgress, normaliseForSearch, searchWords, matchesText, matchesOnlyDescription, filterTree, markRanges } from "../public/js/wp-tree.js";
// @ts-expect-error plain browser module without types
import { parseHash, linkTarget, linkFilter } from "../public/js/links.js";
// @ts-expect-error plain browser module without types
import { openProject } from "../public/js/project.js";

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
const done = { status: "done", progress: 100, effective_progress: 100 };
const detail = () => ({
  project: { id: "alpha", title: "Alpha", status: "active", origin: "manual", tags: [], created_at: "2026-11-01T00:00:00Z" },
  health: null,
  workpackages: [
    wp("a", "WP1", "Finished top", done, [wp("a1", "WP1.1", "Prüfung Straße", done)]),
    wp("b", "WP2", "Beta", { status: "doing", effective_progress: 40 }, [
      wp("b1", "WP2.1", "Über alles", { progress: 40, schedule_issues: [{ code: "X", entity: "workpackage", entity_id: "b1" }] }),
      wp("b2", "WP2.2", "Gamma", { description_md: "Needs a Prüfung first" }),
    ]),
    wp("c", "WP3", "Delta", { status: "doing", progress: 100, effective_progress: 100 }),
  ],
  milestones: [{ id: "m1", code: "M1", title: "Prüfung passed", gate: false, requires: [], unlocks: [] }],
  branches: [],
  scores: [],
  context_index: [],
  token_cost: { entries: [], claude_tokens: 0, copilot_prompts: 0 },
  events: [],
  progress: 40,
  baseline: null,
  risk_summary: null,
});

describe("In progress rule", () => {
  const leaf = (status: string, progress: number) => wp("x", "X", "x", { status, progress });
  it("counts doing and anything started, not done, dropped or at 100 %", () => {
    expect(isInProgress(leaf("doing", 0))).toBe(true);
    expect(isInProgress(leaf("review", 0))).toBe(true);
    expect(isInProgress(leaf("review", 100))).toBe(false);
    expect(isInProgress(leaf("todo", 30))).toBe(true);
    expect(isInProgress(leaf("blocked", 30))).toBe(true);
    expect(isInProgress(leaf("waiting", 70))).toBe(true);
    expect(isInProgress(leaf("todo", 0))).toBe(false);
    expect(isInProgress(leaf("blocked", 0))).toBe(false);
    expect(isInProgress(leaf("doing", 100))).toBe(false);
    expect(isInProgress(leaf("todo", 100))).toBe(false);
    expect(isInProgress(leaf("done", 50))).toBe(false);
    expect(isInProgress(leaf("dropped", 50))).toBe(false);
  });
  it("takes the effective progress of a parent", () => {
    const parent = (progress: number, effective_progress: number) => wp("p", "P", "p", { progress, effective_progress }, [leaf("todo", 0)]);
    expect(isInProgress(parent(0, 25))).toBe(true);
    expect(isInProgress(parent(50, 0))).toBe(false);
    expect(isInProgress(parent(50, 100))).toBe(false);
  });
});

describe("text matching", () => {
  const found = (title: string, q: string) => matchesText(wp("x", "X", title), searchWords(q));
  it("folds case, accents, ß and whitespace", () => {
    expect(normaliseForSearch("  GROẞE \n Straße ")).toBe("grosse strasse");
    expect(found("Prüfung", "prufung")).toBe(true);
    expect(found("Prüfung", "PRÜF")).toBe(true);
    expect(found("Straße", "Strasse")).toBe(true);
    expect(found("Über", "uber")).toBe(true);
    expect(found("Prüfung", "pruefung")).toBe(false);
    expect(searchWords("   ")).toEqual([]);
  });
  it("needs every word, each in code, title or description", () => {
    const w = wp("x", "WP7", "Pumpe", { description_md: "Dichtheit prüfen", acceptance_md: "Abnahme" });
    expect(matchesText(w, searchWords("wp7 pumpe dicht"))).toBe(true);
    expect(matchesText(w, searchWords("pumpe ventil"))).toBe(false);
    expect(matchesText(w, searchWords("abnahme"))).toBe(false);
    expect(matchesOnlyDescription(w, searchWords("dicht"))).toBe(true);
    expect(matchesOnlyDescription(w, searchWords("dicht pumpe"))).toBe(false);
  });
  it("keeps the ancestors of a match", () => {
    const keep = filterTree(detail().workpackages, (w: any) => w.id === "a1");
    expect([...keep].sort()).toEqual(["a", "a1"]);
  });
  it("maps matches back to the original text", () => {
    const marked = (text: string, q: string) => markRanges(text, searchWords(q)).map(([a, b]: number[]) => text.slice(a, b));
    expect(marked("Große Prüfung", "prufung gross")).toEqual(["Groß", "Prüfung"]);
    expect(marked("Prüfung", "pru")).toEqual(["Prü"]);
    expect(marked("aaa", "aa")).toEqual(["aaa"]);
    expect(marked("Beta", "zzz")).toEqual([]);
  });
});

describe("filter bar", () => {
  let doc: FDoc;
  let loc: { hash: string };
  const added = ["showModal", "close", "remove"] as const;
  const proto = FEl.prototype as any;
  const before = added.map((k) => proto[k]);

  beforeEach(() => {
    vi.useFakeTimers();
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
  });
  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    added.forEach((k, i) => {
      if (before[i]) proto[k] = before[i];
      else delete proto[k];
    });
  });

  const open = async (hash = "#/p/alpha") => {
    loc.hash = hash;
    const { params } = parseHash(hash);
    return openProject("alpha", { target: linkTarget(params), filter: linkFilter(params) });
  };
  const rows = () => doc.querySelectorAll(".tw-row").map((r) => r.id.replace("dep-wp-", ""));
  const row = (id: string) => doc.getElementById(`dep-wp-${id}`)!;
  const one = (sel: string) => doc.querySelectorAll(sel)[0] as FEl;
  const input = () => one("input.wp-filter-input");
  const toggle = () => one("button.wp-filter-inprog");
  const count = () => one("span.wp-filter-count").textContent;
  const msRows = () => doc.querySelectorAll("li.tw-ms").length;
  const type = (value: string) => {
    input().value = value;
    dispatch(doc, input(), "input");
    vi.advanceTimersByTime(151);
  };

  it("filters after a pause without fetching again, keeps ancestors, marks matches and counts them", async () => {
    await open();
    expect(rows()).toEqual(["a", "b", "c"]);
    expect(msRows()).toBe(1);
    expect(count()).toBe("");
    const field = input();
    field.value = "prufung";
    dispatch(doc, field, "input");
    expect(rows()).toEqual(["a", "b", "c"]);
    vi.advanceTimersByTime(151);
    // the match under the finished top-level work package shows, although the done toggle is off
    expect(rows()).toEqual(["a", "a1", "b", "b2"]);
    expect(input()).toBe(field);
    expect(count()).toBe("2 of 6 work packages");
    expect(msRows()).toBe(0);
    expect(row("a").classList.contains("tw-context")).toBe(true);
    expect(row("a1").classList.contains("tw-context")).toBe(false);
    expect(row("a1").querySelector("mark")!.textContent).toBe("Prüfung");
    expect(row("b2").textContent).toContain("match in description");
    expect(row("a1").textContent).not.toContain("match in description");
    expect(doc.querySelectorAll("button.chev")).toHaveLength(0);
    expect(one("button.tw-done-toggle").disabled).toBe(true);
    expect(loc.hash).toBe("#/p/alpha?q=prufung");
    expect(api.project).toHaveBeenCalledTimes(1);
    type("");
    expect(rows()).toEqual(["a", "b", "c"]);
    expect(msRows()).toBe(1);
    expect(one("button.tw-done-toggle").disabled).toBe(false);
    expect(loc.hash).toBe("#/p/alpha");
  });

  it("In progress combines with the text and survives a reload from the URL", async () => {
    await open();
    dispatch(doc, toggle(), "click");
    expect(rows()).toEqual(["b", "b1"]);
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(count()).toBe("2 of 6 work packages");
    type("über");
    expect(rows()).toEqual(["b", "b1"]);
    expect(count()).toBe("1 of 6 work packages");
    const hash = loc.hash;
    expect(linkFilter(parseHash(hash).params)).toEqual({ q: "über", inprog: true });
    (doc.querySelectorAll("dialog")[0] as any).remove();
    await open(hash);
    expect(input().value).toBe("über");
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(rows()).toEqual(["b", "b1"]);
    expect(loc.hash).toBe(hash);
  });

  it("combines with the Issues filter", async () => {
    await open("#/p/alpha?inprog=1");
    dispatch(doc, one("button.badge.issue"), "click");
    expect(rows()).toEqual(["b", "b1"]);
    expect(count()).toBe("1 of 6 work packages");
    type("gamma");
    expect(rows()).toEqual([]);
  });

  it("says when nothing matches and clears text and In progress", async () => {
    await open("#/p/alpha?q=zzz&inprog=1");
    expect(one("div.wp-tree-box").querySelector("p.empty")!.textContent).toBe("No work packages match these filters.");
    dispatch(doc, one("button.wp-filter-reset"), "click");
    expect(rows()).toEqual(["a", "b", "c"]);
    expect(input().value).toBe("");
    expect(doc.activeElement).toBe(input());
    expect(loc.hash).toBe("#/p/alpha");
  });

  it("Esc clears a filled field and leaves an empty one to the dialog", async () => {
    await open("#/p/alpha?q=beta");
    expect(dispatch(doc, input(), "keydown", { key: "Escape" }).defaultPrevented).toBe(true);
    expect(rows()).toEqual(["a", "b", "c"]);
    expect(dispatch(doc, input(), "keydown", { key: "Escape" }).defaultPrevented).toBe(false);
  });

  it("a filter edit drops the link", async () => {
    await open("#/p/alpha?wp=b1");
    type("über");
    expect(loc.hash).toBe("#/p/alpha?q=%C3%BCber");
  });

  it("a link to a shown row keeps the filter", async () => {
    await open("#/p/alpha?wp=b&q=uber");
    expect(loc.hash).toBe("#/p/alpha?wp=b&q=uber");
    expect(row("b").classList.contains("dep-target")).toBe(true);
  });

  it.each([
    ["#/p/alpha?wp=c&q=uber&inprog=1", "dep-wp-c"],
    ["#/p/alpha?ms=m1&q=prufung", "dep-ms-m1"],
  ])("a link to a hidden row clears the filter (%s)", async (hash, domId) => {
    await open(hash);
    expect(doc.getElementById(domId)!.classList.contains("dep-target")).toBe(true);
    expect(input().value).toBe("");
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(loc.hash).toBe(hash.split("&")[0]);
  });
});
