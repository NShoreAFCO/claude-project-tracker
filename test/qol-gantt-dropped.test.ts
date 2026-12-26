import { describe, expect, it } from "vitest";
import { installFakeDom, type FEl } from "./fake-dom";

const doc = installFakeDom();
const g = globalThis as Record<string, any>;
(doc as any).createElementNS = (_ns: string, tag: string) => doc.createElement(tag);
const makeEl = doc.createElement.bind(doc);
(doc as any).createElement = (tag: string) => {
  const el = makeEl(tag) as any;
  el.style = { setProperty: () => {} };
  return el;
};
g.location = { hash: "#/gantt" };
g.history = { replaceState: (_a: unknown, _b: string, url: string) => (g.location.hash = url) };

// @ts-expect-error untyped JS module
const { renderGantt } = (await import("../public/js/gantt.js")) as { renderGantt: (main: FEl, state: any, keep?: boolean) => Promise<void> };
// @ts-expect-error untyped JS module
const { api } = (await import("../public/js/api.js")) as { api: Record<string, any> };

const wp = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id,
  code: id,
  title,
  status: "doing",
  progress: 0,
  start_date: "2099-01-01",
  end_date: "2099-01-20",
  children: [],
  ...extra,
});
const details: Record<string, any> = {
  a: {
    workpackages: [
      wp("1", "Kept", { depends_ids: ["2"] }),
      wp("2", "Gone parent", { status: "dropped", children: [wp("2.1", "Done below", { status: "done" })] }),
      wp("3", "Gone undated", { status: "dropped", start_date: null, end_date: null }),
    ],
    milestones: [
      { id: "m1", title: "Ms", due_date: "2099-02-01", requires: ["2", "2.1"], workpackage_id: "1" },
      { id: "g1", title: "Gate", gate: true, decision_state: "pending", unlocks: ["2.1"] },
    ],
  },
  b: { workpackages: [wp("9", "Plain")], milestones: [] },
};
const state = { projects: [{ id: "a", title: "Alpha", status: "active" }, { id: "b", title: "Beta", status: "active" }] };
api.project = async (id: string) => details[id];

const render = async (hash: string, keep = false) => {
  g.location.hash = hash;
  const main = doc.createElement("main") as FEl;
  await renderGantt(main, state, keep);
  return main;
};
const sleep = () => new Promise((r) => setTimeout(r, 0));
const titles = (main: FEl) => main.querySelectorAll("text.wp-title").map((t) => t.textContent);
const undated = (main: FEl) => main.querySelector("section.undated")?.textContent ?? "";
const droppedLabel = (main: FEl) => main.querySelectorAll("label.check").find((l) => l.textContent.includes("Show dropped"));

describe("gantt dropped items", () => {
  it("are hidden by default, with everything below them and no arrow to them", async () => {
    const main = await render("#/gantt?project=a&sub=1");
    expect(titles(main)).toEqual(["Kept"]);
    expect(undated(main)).not.toContain("Gone undated");
    expect(main.querySelectorAll("path.dep")).toHaveLength(0);
    expect(main.querySelectorAll("g").some((x) => x.classes.has("gate-mark"))).toBe(false);
    expect(droppedLabel(main)!.textContent).toContain("Show dropped (2)");
  });

  it("are shown with dropped=1 in the hash", async () => {
    const main = await render("#/gantt?project=a&sub=1&dropped=1");
    expect(titles(main)).toEqual(["Kept", "Gone parent", "Done below"]);
    expect(undated(main)).toContain("Gone undated");
    expect(main.querySelectorAll("path.dep").length).toBeGreaterThan(0);
    expect(droppedLabel(main)!.querySelector("input")!.checked).toBe(true);
  });

  it("no checkbox when the shown projects have none", async () => {
    expect(droppedLabel(await render("#/gantt?project=b"))).toBeUndefined();
  });

  it("the switch writes the hash, survives a rerender and leaves it again", async () => {
    const main = await render("#/gantt?project=a");
    const toggle = async (on: boolean) => {
      droppedLabel(main)!.querySelector("input")!.listeners.get("change")![0].fn({ target: { checked: on } });
      await sleep();
    };
    await toggle(true);
    expect(g.location.hash).toBe("#/gantt?project=a&dropped=1");
    expect(titles(main)).toContain("Gone parent");
    await toggle(false);
    expect(g.location.hash).toBe("#/gantt?project=a");
    expect(titles(main)).not.toContain("Gone parent");
  });
});
