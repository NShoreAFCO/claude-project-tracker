// Progress bar with plan mark: markup, tooltip, screen reader text; the manual label.
import { beforeEach, describe, expect, it } from "vitest";
import { installFakeDom, type FEl } from "./fake-dom";

// @ts-expect-error plain browser module without types
import { progressBar } from "../public/js/dom.js";
// @ts-expect-error plain browser module without types
import { basisLabel } from "../public/js/progress-view.js";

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
