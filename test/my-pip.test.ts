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
const project = { owner: other, decision_maker: other };
const wp = (extra: any = {}) => ({ status: "todo", effective_owner: other, reviewer: null, children: [], ...extra });

describe("pipFor", () => {
  it("marks my open leaf, with an own or inherited owner", () => {
    for (const status of ["todo", "doing", "blocked", "waiting", "review"]) expect(pipFor(wp({ status, effective_owner: mine }), ME, project)).toBe("own");
  });

  it("ignores finished, dropped, other and free-text owners", () => {
    for (const status of ["done", "dropped"]) expect(pipFor(wp({ status, effective_owner: mine }), ME, project)).toBeNull();
    expect(pipFor(wp(), ME, project)).toBeNull();
    expect(pipFor(wp({ effective_owner: { text: ME } }), ME, project)).toBeNull();
    expect(pipFor(wp({ effective_owner: null }), ME, project)).toBeNull();
  });

  it("marks a review where I am the reviewer, and nobody else's", () => {
    expect(pipFor(wp({ status: "review", reviewer: mine }), ME, project)).toBe("own");
    expect(pipFor(wp({ status: "review", reviewer: other }), ME, { owner: mine })).toBeNull();
    expect(pipFor(wp({ status: "doing", reviewer: mine }), ME, project)).toBeNull();
  });

  it("gives a review without a reviewer to the project's owner and decision maker", () => {
    const w = wp({ status: "review" });
    expect(pipFor({ ...w }, ME, { owner: mine, decision_maker: other })).toBe("own");
    expect(pipFor({ ...w }, ME, { owner: other, decision_maker: mine })).toBe("own");
    expect(pipFor({ ...w }, ME, project)).toBeNull();
  });

  it("marks every ancestor of my work over 4 levels; own wins over below", () => {
    const leaf = wp({ effective_owner: mine });
    const l3 = wp({ children: [leaf] });
    const l2 = wp({ children: [wp(), l3] });
    const l1 = wp({ children: [l2] });
    expect([l1, l2, l3, leaf].map((w) => pipFor(w, ME, project))).toEqual(["below", "below", "below", "own"]);
    expect(pipFor(wp({ status: "review", reviewer: mine, children: [leaf] }), ME, project)).toBe("own");
  });

  it("does not count a parent for its own owner", () => {
    expect(pipFor(wp({ effective_owner: mine, children: [wp()] }), ME, project)).toBeNull();
  });

  it("shows nothing without a person", () => {
    const w = wp({ effective_owner: { text: "x" }, children: [wp({ status: "review" })] });
    expect(pipFor(w, null, { owner: { text: "x" } })).toBeNull();
    expect(pipFor(wp({ effective_owner: mine }), null, project)).toBeNull();
  });

  it("walks a subtree once for all its ancestors", () => {
    let reads = 0;
    const leaf = { status: "todo", children: [], get effective_owner() { reads++; return other; } };
    const l2 = wp({ children: [leaf] });
    const l1 = wp({ children: [l2] });
    for (const w of [l1, l2]) pipFor(w, ME, project);
    expect(reads).toBe(1);
  });

  it("answers per person for the same nodes", () => {
    const top = wp({ children: [wp({ effective_owner: mine })] });
    expect(pipFor(top, ME, project)).toBe("below");
    expect(pipFor(top, "p-third", project)).toBeNull();
    expect(pipFor(top, ME, project)).toBe("below");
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
