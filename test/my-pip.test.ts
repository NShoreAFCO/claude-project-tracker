// "Work for me" pip in the tree: the rule, and how a row shows it.
import { beforeEach, describe, expect, it } from "vitest";
import { installFakeDom } from "./fake-dom";

let pipFor: any;
let tree: any;

beforeEach(async () => {
  installFakeDom();
  // @ts-expect-error plain browser module without types
  ({ pipFor } = await import("../public/js/my-pip.js"));
  // @ts-expect-error plain browser module without types
  tree = await import("../public/js/wp-tree.js");
});

const ME = "p-me";
const other = { person_id: "p-other", name: "Other" };
const mine = { person_id: ME, name: "Me" };
const none = new Set<string>();
const wp = (extra: any = {}) => ({ status: "todo", effective_owner: other, reviewer: null, children: [], ...extra });

describe("pipFor", () => {
  it("marks my open leaf, with an own or inherited owner", () => {
    for (const status of ["todo", "doing", "blocked", "waiting", "review"]) expect(pipFor(wp({ status, effective_owner: mine }), ME, none)).toBe("own");
  });

  it("ignores finished, dropped, other and free-text owners", () => {
    for (const status of ["done", "dropped"]) expect(pipFor(wp({ status, effective_owner: mine }), ME, none)).toBeNull();
    expect(pipFor(wp(), ME, none)).toBeNull();
    expect(pipFor(wp({ effective_owner: { text: ME } }), ME, none)).toBeNull();
    expect(pipFor(wp({ effective_owner: null }), ME, none)).toBeNull();
  });

  it("marks a review the server names as mine, and no other", () => {
    const ids = new Set(["r"]);
    expect(pipFor(wp({ id: "r", status: "review" }), ME, ids)).toBe("own");
    expect(pipFor(wp({ id: "x", status: "review", reviewer: mine }), ME, ids)).toBeNull();
    expect(pipFor(wp({ id: "r", status: "doing" }), ME, ids)).toBeNull();
    expect(pipFor(wp({ id: "r", status: "review", reviewer: mine }), ME, new Set())).toBeNull();
    expect(pipFor(wp({ id: "r", status: "review", reviewer: mine }), ME, undefined)).toBeNull();
  });

  it("treats a work package whose sub-work packages are all dropped as one without any", () => {
    const gone = wp({ status: "dropped", effective_owner: mine });
    expect(pipFor(wp({ status: "doing", effective_owner: mine, children: [gone] }), ME, none)).toBe("own");
    expect(pipFor(wp({ effective_owner: mine, children: [gone, wp()] }), ME, none)).toBeNull();
  });

  it("marks every ancestor of my work over 4 levels; own wins over below", () => {
    const leaf = wp({ effective_owner: mine });
    const l3 = wp({ children: [leaf] });
    const l2 = wp({ children: [wp(), l3] });
    const l1 = wp({ children: [l2] });
    expect([l1, l2, l3, leaf].map((w) => pipFor(w, ME, none))).toEqual(["below", "below", "below", "own"]);
    expect(pipFor(wp({ id: "r", status: "review", children: [leaf] }), ME, new Set(["r"]))).toBe("own");
  });

  it("does not count a parent for its own owner", () => {
    expect(pipFor(wp({ effective_owner: mine, children: [wp()] }), ME, none)).toBeNull();
  });

  it("shows nothing without a person", () => {
    const w = wp({ effective_owner: { text: "x" }, children: [wp({ status: "review" })] });
    expect(pipFor(w, null, none)).toBeNull();
    expect(pipFor(wp({ effective_owner: mine }), null, none)).toBeNull();
  });

  it("walks a subtree once for all its ancestors", () => {
    let reads = 0;
    const leaf = { status: "todo", children: [], get effective_owner() { reads++; return other; } };
    const l2 = wp({ children: [leaf] });
    const l1 = wp({ children: [l2] });
    for (const w of [l1, l2]) pipFor(w, ME, none);
    expect(reads).toBe(1);
  });

  it("answers anew when the reviews change", () => {
    const top = wp({ children: [wp({ id: "r", status: "review" })] });
    expect(pipFor(top, ME, none)).toBeNull();
    expect(pipFor(top, ME, new Set(["r"]))).toBe("below");
  });

  it("answers per person for the same nodes", () => {
    const top = wp({ children: [wp({ effective_owner: mine })] });
    expect(pipFor(top, ME, none)).toBe("below");
    expect(pipFor(top, "p-third", none)).toBeNull();
    expect(pipFor(top, ME, none)).toBe("below");
  });
});

describe("wpRow pip", () => {
  const row = (pip: any, fold: any = { leaf: true }) => tree.wpRow({ depth: 1, fold, code: "T1", title: "A", pip });
  const pips = (el: any) => el.querySelectorAll(".tw-pip");

  it("leaves a row without a pip as before", () => {
    for (const pip of [undefined, null]) {
      const el = row(pip);
      expect(pips(el)).toHaveLength(0);
      expect(el.querySelector(".tw-code").textContent).toBe("T1");
    }
  });

  it("puts a named pip into the code cell, before the code", () => {
    const el = row("own");
    const cell = el.querySelector(".tw-code");
    expect(cell.classList.contains("wp-code")).toBe(true);
    expect(pips(cell)).toHaveLength(1);
    expect(pips(cell)[0].classList.contains("own")).toBe(true);
    expect(cell.textContent).toBe("Your workT1");
  });

  it("shows the hollow pip only while the row is folded", () => {
    const folded = row("below", { leaf: false, open: false, label: "x", onToggle: () => {} });
    expect(pips(folded)[0].classList.contains("below")).toBe(true);
    expect(folded.querySelector(".tw-code").textContent).toBe("Your work belowT1");
    expect(pips(row("below", { leaf: false, open: true, label: "x", onToggle: () => {} }))).toHaveLength(0);
    // finished sub-work packages hidden: no chevron, still folded
    expect(pips(row("below", { leaf: true, open: false }))).toHaveLength(1);
  });

  it("keeps an own pip on an unfolded row", () => {
    expect(pips(row("own", { leaf: false, open: true, label: "x", onToggle: () => {} }))).toHaveLength(1);
  });
});
