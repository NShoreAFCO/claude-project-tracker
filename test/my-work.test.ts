import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, installFakeDom, type FDoc, type FEl } from "./fake-dom";

// @ts-expect-error plain browser module without types
import { t } from "../public/js/i18n.js";
const reschedule = vi.hoisted(() => ({ rescheduleDialog: vi.fn() }));
vi.mock("../public/js/reschedule-dialog.js", () => reschedule);
// @ts-expect-error plain browser module without types
import { SECTIONS, myWorkSections, restoreRowFocus, rowActionsFor, rowFocusPending, openedSection, workSections } from "../public/js/my-work.js";

const forms = vi.hoisted(() => ({ markCompleteDialog: vi.fn(), changed: vi.fn() }));
vi.mock("../public/js/forms.js", () => forms);
const access = vi.hoisted(() => ({ can: vi.fn((_action: string) => true) }));
vi.mock("../public/js/access.js", () => access);

const today = "2026-03-20";

const wp = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  project_id: `project-${id}`,
  project_title: `Project ${id}`,
  code: `WP${id}`,
  title: `Work ${id}`,
  status: "todo",
  end_date: null as string | null,
  version: 1,
  ...over,
});

const review = (id: string, over: Record<string, unknown> = {}) =>
  wp(id, { status: "review", review_check_md: `Check **${id}**`, review_command: `run ${id}`, can_complete: true, verification: "none", ...over });

const gate = (id: string, over: Record<string, unknown> = {}) => ({
  milestone_id: `milestone-${id}`,
  title: `Gate ${id}`,
  project_id: `project-${id}`,
  project_title: `Project ${id}`,
  due_date: null,
  reached: false,
  ...over,
});

const recent = (id: number, over: Record<string, unknown> = {}) => ({
  id: `event-${id}`,
  ts: `2026-01-${String(id).padStart(2, "0")}T12:00:00.000Z`,
  actor: `Actor ${id}`,
  person_name: null,
  project_id: `project-${id}`,
  project_title: `Project ${id}`,
  wp_code: `WP${id}`,
  summary: `Summary ${id}`,
  ...over,
});

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);
const split = (data: Record<string, unknown>) => {
  const s = workSections(data, today);
  return { check: ids(s.check), ask: ids(s.ask), doNext: ids(s.doNext), stale: ids(s.stale), later: ids(s.later) };
};
const none = { check: [], ask: [], doNext: [], stale: [], later: [] };

describe("workSections", () => {
  it("lists reviews first, then the ready list, and takes them out of every other section", () => {
    const r = review("r", { end_date: "2026-01-01" });
    const done = wp("f", { status: "doing", end_date: "2026-03-19" });
    expect(split({ reviews: [r], ready: [done], wps: [done, r] })).toEqual({ ...none, check: ["r", "f"] });
  });

  it("asks again from the check-back date on, also when overdue", () => {
    const rows = [
      wp("today", { status: "waiting", waiting_until: today }),
      wp("old", { status: "waiting", waiting_until: "2026-03-01", end_date: "2026-01-01" }),
      wp("paused", { status: "waiting", waiting_until: "2026-03-21", end_date: "2026-01-01" }),
    ];
    expect(split({ wps: rows })).toEqual({ ...none, ask: ["old", "today"], later: ["paused"] });
  });

  it("needs a new date only when overdue by more than 14 days and not in progress", () => {
    const rows = [
      wp("14", { end_date: "2026-03-06" }),
      wp("15", { end_date: "2026-03-05" }),
      wp("15doing", { status: "doing", end_date: "2026-03-05" }),
      wp("15progress", { end_date: "2026-03-05", progress: 60 }),
    ];
    const s = split({ wps: rows });
    expect(s.stale).toEqual(["15", "15progress"]);
    expect(s.doNext).toEqual(["15doing", "14"]);
  });

  it("orders Do next: overdue oldest first, due within 14 days, then in progress without a date", () => {
    const rows = [
      wp("undated", { status: "doing" }),
      wp("day14", { end_date: "2026-04-03" }),
      wp("today", { end_date: today }),
      wp("late1", { end_date: "2026-03-19" }),
      wp("late9", { end_date: "2026-03-11" }),
      wp("day15", { end_date: "2026-04-04" }),
      wp("undatedTodo"),
    ];
    const s = split({ wps: rows });
    expect(s.doNext).toEqual(["late9", "late1", "today", "day14", "undated"]);
    expect(s.later).toEqual(["day15", "undatedTodo"]);
  });

  it("keeps locked, blocked, waiting and in review items out of Do next", () => {
    const rows = [
      wp("locked", { end_date: today, locked: true }),
      wp("blocked", { status: "blocked", end_date: "2026-03-19" }),
      wp("waiting", { status: "waiting", end_date: today }),
      wp("review", { status: "review", end_date: today }),
    ];
    expect(split({ wps: rows })).toEqual({ ...none, later: ["blocked", "locked", "review", "waiting"] });
  });

  it("holds every open row of mine exactly once, and no done or dropped one", () => {
    const rows = [];
    let n = 0;
    for (const status of ["todo", "doing", "blocked", "waiting", "review", "done", "dropped"])
      for (const end_date of [null, "2026-01-01", "2026-03-19", today, "2026-06-01"])
        for (const waiting_until of [null, today, "2026-05-01"])
          for (const locked of [false, true]) rows.push(wp(String(n++), { status, end_date, waiting_until, locked }));
    const s = split({ reviews: [rows[1]], ready: [rows[2]], wps: rows });
    const all = [...s.check, ...s.ask, ...s.doNext, ...s.stale, ...s.later];
    const open = rows.filter((r) => r.status !== "done" && r.status !== "dropped");
    expect([...all].sort()).toEqual(ids(open).sort());
  });
});

describe("myWorkSections", () => {
  let doc: FDoc;
  beforeEach(() => {
    doc = installFakeDom();
    forms.markCompleteDialog.mockReset();
  });

  const render = (data: Record<string, unknown>) => {
    const root = myWorkSections({ gates: [], wps: [], recent: [], ...data }, { today }) as FEl;
    doc.body.append(root);
    return root;
  };
  const sectionOf = (root: FEl, key: string) =>
    root.querySelectorAll("section.mw-section").find((s) => s.dataset.section === key)!;
  const hrefs = (root: FEl, key: string) =>
    sectionOf(root, key).querySelectorAll("a.mw-link").map((a) => a.getAttribute("href"));

  it("renders the sections in order, an empty one as one muted line without a heading", () => {
    const root = render({});
    const sections = root.querySelectorAll("section.mw-section");
    expect(SECTIONS).toEqual(["check", "decisions", "ask", "doNext", "stale", "later", "recent"]);
    expect(sections.map((s) => s.dataset.section)).toEqual(SECTIONS);
    for (const section of sections) {
      expect(section.querySelector("h3")).toBeNull();
      expect(section.querySelectorAll("button")).toHaveLength(0);
      expect(section.querySelector("p.empty")!.textContent).toBe(t(`mw.empty.${section.dataset.section}`));
    }
  });

  it("marks inherited rows 'via project', also in the ready list", () => {
    const own = wp("o", { end_date: today });
    const inherited = wp("i", { end_date: today, via_project: true });
    const ready = wp("r", { status: "doing" });
    const root = render({ ready: [ready], wps: [own, inherited, { ...ready, via_project: true }] });
    expect(sectionOf(root, "doNext").querySelectorAll("span.mw-via").map((e) => e.textContent)).toEqual([t("mw.viaProject")]);
    expect(sectionOf(root, "check").querySelectorAll("span.mw-via")).toHaveLength(1);
  });

  it("shows why a later row waits", () => {
    const root = render({
      wps: [
        wp("l", { locked: true, end_date: today }),
        wp("w", { status: "waiting", waiting_reason: "parts", waiting_until: "2026-05-01" }),
      ],
    });
    const why = sectionOf(root, "later").querySelectorAll("span.mw-reason").map((e) => e.textContent);
    expect(why[0]).toBe(t("mw.locked"));
    expect(why[1]).toContain("parts");
  });

  it("shows seven rows of Do next and opens the rest in place", () => {
    const rows = Array.from({ length: 9 }, (_, i) => wp(String(i), { end_date: today }));
    const root = render({ wps: rows });
    const section = sectionOf(root, "doNext");
    const items = section.querySelectorAll("li.mw-row");
    const hidden = () => items.filter((li) => li.hidden).length;
    const more = section.querySelector("button.mw-more")!;
    expect(items).toHaveLength(9);
    expect(hidden()).toBe(2);
    expect(more.textContent).toBe(t("mw.showAll", { n: 9 }));
    expect(more.getAttribute("aria-expanded")).toBe("false");
    dispatch(doc, more, "click");
    expect(hidden()).toBe(0);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(sectionOf(render({ wps: rows.slice(0, 7) }), "doNext").querySelector("button.mw-more")).toBeNull();
  });

  it("shows seven rows of Later and waiting and opens the rest in place", () => {
    const rows = Array.from({ length: 8 }, (_, i) => wp(String(i), { status: "blocked" }));
    const section = sectionOf(render({ wps: rows }), "later");
    const hidden = () => section.querySelectorAll("li.mw-row").filter((li) => li.hidden).length;
    const more = section.querySelector("button.mw-more")!;
    expect(hidden()).toBe(1);
    expect(section.querySelector("span.mw-count")!.textContent).toBe("8");
    dispatch(doc, more, "click");
    expect(hidden()).toBe(0);
  });

  it("puts what waits for me and what I work on in separate columns, recent changes below both", () => {
    const root = render({ reviews: [review("a")], wps: [wp("d", { end_date: today })] });
    const keys = (el: FEl) => el.querySelectorAll("section.mw-section").map((s) => s.dataset.section);
    expect(root.querySelectorAll("div.mw-col").map(keys)).toEqual([
      ["check", "decisions", "ask"],
      ["doNext", "stale", "later"],
    ]);
    expect(keys(root.querySelector("div.mw-cols")!)).not.toContain("recent");
  });

  it("uses one column when a side has nothing to show; an error counts as something", () => {
    const single = (data: Record<string, unknown>) => render(data).querySelector("div.mw-cols")!.classList.contains("single");
    const work = [wp("d", { end_date: today })];
    expect(single({ wps: work })).toBe(true);
    expect(single({ reviews: [review("a")] })).toBe(true);
    expect(single({ reviews: [review("a")], wps: work })).toBe(false);
    expect(single({ reviewsError: "down", wps: work })).toBe(false);
  });

  it("folds 'Needs a new date' behind a button with aria-expanded", () => {
    const root = render({ wps: [wp("s", { end_date: "2026-01-01" })] });
    const section = sectionOf(root, "stale");
    const fold = section.querySelector("button.mw-fold")!;
    const list = section.querySelector("ul.mw-list")!;
    expect(fold.textContent).toBe(t("mw.staleTitle", { n: 1 }));
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(list.hidden).toBe(true);
    dispatch(doc, fold, "click");
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(list.hidden).toBe(false);
    expect(section.querySelector("li.mw-row")!.querySelectorAll("button").map((b) => b.textContent)).toEqual([t("mw.newDate")]);
  });

  it("shows note and command of a review, Mark complete only with can_complete", () => {
    const may = review("a");
    const mayNot = review("b", { can_complete: false, review_command: null });
    const root = render({ reviews: [may, mayNot] });
    const [first, second] = sectionOf(root, "check").querySelectorAll("li.mw-row");
    expect(first.querySelector("div.md")).not.toBeNull();
    expect(first.querySelector("code")!.textContent).toBe("run a");
    expect(second.querySelector("code")).toBeNull();
    expect(first.querySelectorAll("button.row-send-back")).toHaveLength(1);
    expect(second.querySelectorAll("button.row-send-back")).toHaveLength(1);
    expect(second.querySelector("button.row-mark-done")).toBeNull();
    expect(first.querySelector("a.mw-link")!.querySelectorAll("button")).toHaveLength(0);
    dispatch(doc, first.querySelector("button.row-mark-done")!, "click");
    expect(forms.markCompleteDialog).toHaveBeenCalledWith("project-a", may);
  });

  it("offers Mark complete, not Send back, on finished work", () => {
    const ready = wp("f", { status: "doing", verification: "sign_off" });
    const section = sectionOf(render({ ready: [ready] }), "check");
    expect(section.querySelector("button.row-send-back")).toBeNull();
    expect(section.querySelectorAll("span.mw-signoff").map((b) => b.textContent)).toEqual([t("mw.signOff")]);
    dispatch(doc, section.querySelector("button.row-mark-done")!, "click");
    expect(forms.markCompleteDialog).toHaveBeenCalledWith("project-f", ready);
  });

  it("shows a failed reviews request in its section and keeps the ready list and the rest", () => {
    const root = render({ reviewsError: "reviews down", ready: [wp("f")], wps: [wp("d", { end_date: today })] });
    const check = sectionOf(root, "check");
    expect(check.querySelector("p.mydash-error")!.textContent).toContain("reviews down");
    expect(check.querySelectorAll("li.mw-row")).toHaveLength(1);
    expect(hrefs(root, "doNext")).toEqual(["#/p/project-d?wp=d"]);
    const empty = sectionOf(render({ reviewsError: "reviews down" }), "check");
    expect(empty.querySelector("p.empty")).toBeNull();
    expect(empty.querySelector("p.mydash-error")).not.toBeNull();
  });

  it("orders reached gates first, then by due date with none last, and links them", () => {
    const root = render({
      gates: [
        gate("none", { project_title: "Alpha" }),
        gate("late", { due_date: "2026-04-12" }),
        gate("early", { due_date: "2026-04-11" }),
        gate("reached", { due_date: "2026-12-01", reached: true }),
      ],
    });
    expect(hrefs(root, "decisions")).toEqual(
      ["reached", "early", "late", "none"].map((id) => `#/p/project-${id}?ms=milestone-${id}`),
    );
  });

  it("names the person and the client behind a recent change, or the client alone", () => {
    const root = render({ recent: [recent(5, { actor: "mcp:Claude Code", person_name: "Jane Doe" }), recent(4)] });
    expect(root.querySelectorAll("span.mw-person").map((s) => s.textContent)).toEqual(["Jane Doe · via Claude Code", "Actor 4"]);
  });

  it("keeps only the 20 newest recent events and links them to their row, else the project", () => {
    const events = Array.from({ length: 25 }, (_, i) => recent(i + 1));
    expect(sectionOf(render({ recent: events }), "recent").querySelectorAll("li.mw-row")).toHaveLength(20);
    const root = render({
      recent: [
        recent(5, { entity: "workpackage", entity_id: "w5" }),
        recent(4, { entity: "workpackage", entity_id: "gone", wp_code: null }),
        recent(3, { entity: "milestone", entity_id: "m3", wp_code: null }),
      ],
    });
    expect(hrefs(root, "recent")).toEqual(["#/p/project-5?wp=w5", "#/p/project-4", "#/p/project-3?ms=m3"]);
  });

  it("keeps markup-like titles as text and does not use innerHTML", () => {
    const root = render({ gates: [gate("safe", { title: "<b>Unsafe</b>" })] });
    const title = root.querySelector("span.mw-title")!;
    expect(title.textContent).toBe("<b>Unsafe</b>");
    expect("innerHTML" in title).toBe(false);
  });
});

describe("New date", () => {
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
  const rows = [
    wp("a", { status: "waiting", waiting_until: today }),
    wp("n", { end_date: today }),
    wp("o", { end_date: "2026-03-19" }),
    wp("s", { end_date: "2026-01-01" }),
    wp("l", { status: "blocked" }),
  ];
  let doc: FDoc;
  const draw = (wps: unknown[] = rows, opened: string | null = null) => {
    const root = myWorkSections({ gates: [], wps, recent: [] }, { today, opened }) as FEl;
    doc.body.replaceChildren(root);
    return root;
  };
  const rowOf = (root: FEl, id: string) => root.querySelectorAll("li.mw-row").find((li) => li.dataset.wp === id)!;
  const newDate = (root: FEl, id: string) => rowOf(root, id).querySelector("button.row-new-date")!;

  beforeEach(() => {
    doc = installFakeDom();
    access.can.mockReset().mockReturnValue(true);
    forms.changed.mockReset();
    reschedule.rescheduleDialog.mockReset().mockResolvedValue({ saved: true });
    restoreRowFocus(doc.body, null); // nothing left over
  });

  it("is on the rows of Ask again, Do next (due and overdue) and Needs a new date, not on the others", () => {
    const root = draw();
    expect(["a", "n", "o", "s"].map((id) => !!newDate(root, id))).toEqual([true, true, true, true]);
    expect(newDate(root, "l")).toBeNull();
    expect(rowActionsFor("later", rows[4])).toEqual([]);
  });

  it("is not offered to someone who may not write; neither are Send back and Mark complete on a review", () => {
    access.can.mockReturnValue(false);
    expect(["ask", "doNext", "stale"].flatMap((section) => rowActionsFor(section, rows[0]))).toEqual([]);
    expect(rowActionsFor("check", review("r"))).toEqual([]);
  });

  it("opens the dialog for the row and redraws only after a save", async () => {
    const root = draw();
    dispatch(doc, newDate(root, "o"), "click");
    await settled();
    expect(reschedule.rescheduleDialog).toHaveBeenCalledWith("project-o", rows[2]);
    expect(forms.changed).toHaveBeenCalledWith("project-o");
    expect(rowFocusPending()).toBe(true);

    restoreRowFocus(root, null);
    forms.changed.mockReset();
    reschedule.rescheduleDialog.mockResolvedValue(null); // cancelled
    dispatch(doc, newDate(root, "o"), "click");
    await settled();
    expect(forms.changed).not.toHaveBeenCalled();
    expect(rowFocusPending()).toBe(false);
  });

  it("focuses the next row of the section when the acted row moved away", () => {
    let root = draw();
    dispatch(doc, newDate(root, "o"), "click"); // first of Do next, then n
    root = draw([rows[0], rows[1], { ...rows[2], end_date: "2026-09-01" }, rows[3], rows[4]]);
    restoreRowFocus(root, null);
    expect(doc.activeElement).toBe(rowOf(root, "n").querySelector("a.mw-link"));
  });

  it("stays on the row that kept its section, follows it when the section is empty, else takes the fallback", () => {
    let root = draw();
    dispatch(doc, newDate(root, "o"), "click");
    root = draw();
    restoreRowFocus(root, null);
    expect(doc.activeElement).toBe(rowOf(root, "o").querySelector("a.mw-link"));

    dispatch(doc, newDate(root, "s"), "click"); // alone in Needs a new date
    root = draw([{ ...rows[3], end_date: "2026-09-01" }]);
    restoreRowFocus(root, null);
    expect(doc.activeElement).toBe(rowOf(root, "s").querySelector("a.mw-link"));

    const heading = doc.createElement("h2");
    dispatch(doc, newDate(draw(), "s"), "click");
    restoreRowFocus(draw([]), heading);
    expect(doc.activeElement).toBe(heading);
  });

  it("keeps the folded section open for the redraw", () => {
    const two = [rows[3], wp("u", { end_date: "2026-01-02" })];
    let root = draw(two);
    dispatch(doc, root.querySelector("button.mw-fold")!, "click");
    dispatch(doc, newDate(root, "s"), "click");
    expect(openedSection()).toBe("stale");
    root = draw([{ ...rows[3], end_date: "2026-09-01" }, two[1]], openedSection());
    expect(root.querySelector("button.mw-fold")!.getAttribute("aria-expanded")).toBe("true");
    restoreRowFocus(root, null);
    expect(doc.activeElement).toBe(rowOf(root, "u").querySelector("a.mw-link"));
  });
});
