// Deep links into a project: hash grammar and helpers, opening at a row, the note for a missing target, close.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, FEl, installFakeDom, type FDoc } from "./fake-dom";

const api = vi.hoisted(() => ({ project: vi.fn(), persons: vi.fn(async () => []), events: vi.fn(async () => []) }));
vi.mock("../public/js/api.js", async (orig) => ({ ...(await orig<object>()), api }));
vi.mock("../public/js/access.js", async (orig) => ({ ...(await orig<object>()), can: () => true, gate: (el: unknown) => el }));
vi.mock("../public/js/context.js", () => ({ renderContextPanel: vi.fn(), openDocViewer: vi.fn() }));
vi.mock("../public/js/risks.js", () => ({ renderRisks: vi.fn() }));

// @ts-expect-error plain browser module without types
import { parseHash, projectLink, wpHash, msHash, linkTarget, linkFilter, resolveTarget } from "../public/js/links.js";
// @ts-expect-error plain browser module without types
import { openProject, projectHash, viewHashFor } from "../public/js/project.js";

const wp = (id: string, code: string, title: string, children: any[] = [], status = "doing") => ({
  id,
  code,
  title,
  status,
  progress: 20,
  effective_progress: 20,
  children,
});
const detail = () => ({
  project: { id: "alpha", title: "Alpha", status: "active", origin: "manual", tags: [], created_at: "2026-11-01T00:00:00Z" },
  health: null,
  workpackages: [
    wp("a", "WP1", "Done top", [wp("a1", "WP1.1", "Done sub", [], "done")], "done"),
    wp("b", "WP2", "Beta", [wp("b1", "WP2.1", "Beta one", [wp("b11", "WP2.1.1", "Beta deeper", [wp("b111", "WP2.1.1.1", "Deep task")])])]),
    wp("c", "X", "Twin one"),
    wp("d", "x", "Twin two"),
  ],
  milestones: [{ id: "m 1", code: "M1", title: "Pilot", gate: false, requires: [], unlocks: [] }],
  branches: [],
  scores: [],
  context_index: [],
  token_cost: { entries: [], claude_tokens: 0, copilot_prompts: 0 },
  events: [],
  progress: 20,
  baseline: null,
  risk_summary: null,
});

describe("hash grammar", () => {
  it("parses a project hash with and without a target", () => {
    const plain = parseHash("#/p/alpha");
    expect(plain.parts).toEqual(["p", "alpha"]);
    expect(linkTarget(plain.params)).toBeNull();
    expect(linkFilter(plain.params)).toEqual({ q: "", inprog: false });
    const deep = parseHash("#/p/alpha?wp=b11&zzz=1");
    expect(linkTarget(deep.params)).toEqual({ kind: "wp", id: "b11" });
    expect(linkTarget(parseHash("#/p/alpha?ms=m1").params)).toEqual({ kind: "ms", id: "m1" });
    expect(linkTarget(parseHash("#/p/alpha?wp=").params)).toBeNull();
  });

  it("decodes codes and keeps the tab segment", () => {
    const h = parseHash("#/p/a%20b/context?wp=WP%202.1%26x&q=beta&inprog=1");
    expect(h.parts).toEqual(["p", "a b", "context"]);
    expect(linkTarget(h.params)).toEqual({ kind: "wp", id: "WP 2.1&x" });
    expect(linkFilter(h.params)).toEqual({ q: "beta", inprog: true });
  });

  it("the helpers round-trip", () => {
    const pid = "p &?#/ä";
    const rid = "w+=&?# %";
    for (const [hash, kind] of [
      [wpHash(pid, rid), "wp"],
      [msHash(pid, rid), "ms"],
    ]) {
      const parsed = parseHash(hash);
      expect(parsed.parts).toEqual(["p", pid]);
      expect(linkTarget(parsed.params)).toEqual({ kind, id: rid });
    }
    expect(wpHash("alpha", "b11")).toBe("#/p/alpha?wp=b11");
    expect(projectLink("alpha")).toBe("#/p/alpha");
  });

  it("projectHash keeps the query behind the tab segment", () => {
    expect(projectHash("alpha", "overview")).toBe("#/p/alpha");
    expect(projectHash("alpha", "overview", new URLSearchParams())).toBe("#/p/alpha");
    expect(projectHash("alpha", "risks", new URLSearchParams("q=a+b"))).toBe("#/p/alpha/risks?q=a+b");
    expect(viewHashFor("#/p/alpha?wp=b11", "#/work")).toBe("#/work");
  });

  it("resolves an id, a unique code in any case, and nothing for unknown or ambiguous refs", () => {
    const flat = (l: any[]): any[] => l.flatMap((w) => [w, ...flat(w.children)]);
    const all = flat(detail().workpackages);
    const find = (kind: string, id: string) => resolveTarget({ kind, id }, all, detail().milestones);
    expect(find("wp", "b11")).toEqual({ kind: "wp", id: "b11" });
    expect(find("wp", "wp2.1.1")).toEqual({ kind: "wp", id: "b11" });
    expect(resolveTarget({ kind: "wp", code: "WP2.1" }, all, [])).toEqual({ kind: "wp", id: "b1" });
    expect(find("wp", "x")).toBeNull();
    expect(find("wp", "nope")).toBeNull();
    expect(find("ms", "m 1")).toEqual({ kind: "ms", id: "m 1" });
    expect(find("ms", "M1")).toBeNull();
  });
});

describe("opening a project at a row", () => {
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
    loc = { hash: "#/work" };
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

  const open = (hash: string, lastBase = "#/work") => {
    loc.hash = hash;
    const { parts, params } = parseHash(hash);
    const tab = parts[2] === "context" ? "context" : "overview";
    return openProject(parts[1], { tab, target: linkTarget(params), filter: linkFilter(params), lastBase });
  };
  const row = (kind: string, id: string) => doc.getElementById(`dep-${kind}-${id}`);
  const note = () => doc.querySelectorAll("div.callout[role=status]")[0] ?? null;
  const button = (m: any, label: string): FEl => {
    const hit = m.dialog.querySelectorAll("button").find((b: FEl) => b.textContent === label);
    expect(hit, label).toBeDefined();
    return hit!;
  };

  it("unfolds the ancestors of a level-4 task, focuses and marks the row, and keeps the link in the hash", async () => {
    await open("#/p/alpha?wp=b111");
    const target = row("wp", "b111")!;
    expect(target).not.toBeNull();
    expect(target.classList.contains("dep-target")).toBe(true);
    expect(doc.activeElement).toBe(target);
    expect(loc.hash).toBe("#/p/alpha?wp=b111");
    expect(note()).toBeNull();
    vi.advanceTimersByTime(2001);
    expect(target.classList.contains("dep-target")).toBe(false);
  });

  it("a code typed by hand opens the row and the hash then names it by id; the tab segment gives way", async () => {
    const m = await open("#/p/alpha/context?wp=wp1.1");
    expect(row("wp", "a1")!.classList.contains("dep-target")).toBe(true);
    expect(loc.hash).toBe("#/p/alpha?wp=a1");
    expect(button(m, "Overview").getAttribute("aria-selected")).toBe("true");
  });

  it("opens at a milestone row", async () => {
    await open(msHash("alpha", "m 1"));
    expect(row("ms", "m 1")!.classList.contains("dep-target")).toBe(true);
    expect(loc.hash).toBe("#/p/alpha?ms=m+1");
  });

  it("an unknown work package shows a note that can be dismissed", async () => {
    await open("#/p/alpha?wp=nope");
    expect(note()!.textContent).toContain("This work package is not in this project any more");
    expect(doc.querySelectorAll(".dep-target")).toHaveLength(0);
    const dismiss = note()!.querySelector("button")!;
    dismiss.focus();
    dispatch(doc, dismiss, "click");
    expect(note()).toBeNull();
    // the focused button is gone with the note: the focus moves on to the filter field
    expect(doc.activeElement).toBe(doc.querySelectorAll("input.wp-filter-input")[0]);
  });

  it("the note is gone on the next render; a missing milestone has its own text", async () => {
    const m = await open("#/p/alpha?ms=gone");
    expect(note()!.textContent).toContain("This milestone is not in this project any more.");
    dispatch(doc, button(m, "Expand all"), "click");
    expect(note()).toBeNull();
    expect(loc.hash).toBe("#/p/alpha");
  });

  it("folding drops the target", async () => {
    await open("#/p/alpha?wp=b111");
    dispatch(doc, row("wp", "b")!.querySelector("button.chev")!, "click");
    expect(loc.hash).toBe("#/p/alpha");
  });

  it("tab changes drop the target but keep the filter", async () => {
    const m = await open("#/p/alpha?wp=b111&q=deep&inprog=1");
    expect(loc.hash).toBe("#/p/alpha?wp=b111&q=deep&inprog=1");
    dispatch(doc, button(m, "Risks & deviations"), "click");
    expect(loc.hash).toBe("#/p/alpha/risks?q=deep&inprog=1");
  });

  it("close puts the base hash back", async () => {
    const m = await open("#/p/alpha?wp=b111");
    m.close();
    expect(loc.hash).toBe("#/work");
  });

  it("a project that is gone closes the dialog and says so", async () => {
    const { ApiError } = (await vi.importActual("../public/js/api.js")) as any;
    api.project.mockImplementation(async () => {
      throw new ApiError(404, { message: "project alpha not found" });
    });
    await open("#/p/alpha?wp=b111");
    expect(doc.querySelectorAll("dialog")).toHaveLength(0);
    expect(doc.getElementById("toast")!.textContent).toContain("project alpha not found");
    expect(loc.hash).toBe("#/work");
  });
});
