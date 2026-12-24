// Quieter tree rows: the baseline line only after a date moved, and the hook class that hides Edit and the menu.
import { beforeEach, describe, expect, it } from "vitest";
import { installFakeDom, type FEl } from "./fake-dom";

let dom: any;
let tree: any;
let view: any;

beforeEach(async () => {
  installFakeDom();
  // @ts-expect-error plain browser module without types
  dom = await import("../public/js/dom.js");
  // @ts-expect-error plain browser module without types
  tree = await import("../public/js/wp-tree.js");
  // @ts-expect-error plain browser module without types
  view = await import("../public/js/schedule-view.js");
});

describe("scheduleMeta baseline line", () => {
  const wp = { baseline_start: "2026-01-05", baseline_end: "2026-02-06" };
  const ms = { baseline_end: "2026-02-06" };
  const classes = (nodes: FEl[]) => nodes.map((n) => n.className);

  it.each([
    ["work package", wp],
    ["milestone", ms],
  ])("shows baseline and slip for a moved %s", (_, entity) => {
    for (const slip_days of [3, -2]) {
      const nodes = view.scheduleMeta({ ...entity, slip_days });
      expect(nodes).toHaveLength(2);
      expect(nodes[0].textContent).toContain("2026");
      expect(nodes[1].classList.contains("slip")).toBe(true);
    }
  });

  it.each([
    ["work package", wp],
    ["milestone", ms],
  ])("shows nothing for a %s on its baseline or without a slip value", (_, entity) => {
    for (const slip_days of [0, null, undefined]) expect(view.scheduleMeta({ ...entity, slip_days })).toEqual([]);
  });

  it("keeps the critical mark when no date moved", () => {
    expect(classes(view.scheduleMeta({ ...wp, slip_days: 0, critical: true }))).toEqual(["badge critical"]);
  });
});

describe("quiet row actions", () => {
  const actions = (primary: any = null) =>
    tree.rowActions({ edit: { label: "Edit", onClick: () => {} }, primary, menuLabel: "More", items: [{ label: "Delete", onClick: () => {} }] });

  it("leaves row actions outside the tree unmarked", () => {
    expect(actions().classList.contains("tw-quiet")).toBe(false);
  });

  it("marks the actions of a work package row, not the other things below it", () => {
    const box = actions();
    const other = dom.h("div.meta.dep-line", "x");
    tree.wpRow({ depth: 1, fold: { leaf: true }, title: "A", below: [null, other, box] });
    expect(box.classList.contains("tw-quiet")).toBe(true);
    expect(other.classList.contains("tw-quiet")).toBe(false);
  });

  it("marks the actions of a milestone row and names the primary button, which stays visible", () => {
    const box = actions({ label: "Record decision", onClick: () => {} });
    tree.slimMilestoneRow(
      { id: "m", title: "G", gate: true, due_date: "2026-03-01" },
      { today: "2026-01-01", titleOf: () => "", requiresText: "-", unlocksText: "-", actions: box },
    );
    expect(box.classList.contains("tw-quiet")).toBe(true);
    expect(box.querySelectorAll(".row-primary").map((b: FEl) => b.textContent)).toEqual(["Record decision"]);
  });

  it("accepts a reader's row without actions", () => {
    expect(() => tree.wpRow({ depth: 1, fold: { leaf: true }, title: "A", below: [null] })).not.toThrow();
  });
});
