// The "new date" dialog: preview, buttons, late answers, refusals and the waiting form.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FEl, dispatch, installFakeDom, type FDoc } from "./fake-dom";
// @ts-expect-error plain browser module without types
import { api, ApiError } from "../public/js/api.js";
// @ts-expect-error plain browser module without types
import { rescheduleDialog } from "../public/js/reschedule-dialog.js";

let doc: FDoc;
const tick = () => new Promise((r) => setTimeout(r, 0));
const WP = { id: "w1", code: "W1", title: "Build", end_date: "2030-03-05", version: 3 };
const move = (code: string) => ({ id: code, code, title: code, from: { start: "2030-03-01", end: "2030-03-05" }, to: { start: "2030-03-01", end: "2030-03-10" } });
const plan = (n: number, extra: Record<string, unknown> = {}) => ({
  moves: Array.from({ length: n }, (_, i) => move(`W${i + 1}`)),
  not_moved: [],
  notes: [],
  versions: { rows: {}, moves: [] },
  ...extra,
});

beforeEach(() => {
  vi.restoreAllMocks();
  doc = installFakeDom();
  const proto = FEl.prototype as any;
  proto.showModal = function () {};
  proto.remove = function () {
    this.parentNode?.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
    this.parentNode = null;
  };
  proto.close = function () {
    dispatch(doc, this, "close");
  };
});

const buttons = () => doc.querySelectorAll("button").filter((b) => !b.hidden);
const button = (text: string) => buttons().find((b) => b.textContent === text)!;
const click = async (el: FEl) => {
  dispatch(doc, el, "click");
  await tick();
};
const input = (type: string) => doc.querySelectorAll("input").filter((i) => i.getAttribute("type") === type);
const setDate = async (value: string) => {
  const date = input("date")[0];
  date.value = value;
  dispatch(doc, date, "change");
  await tick();
};
const alertText = () => doc.querySelector("div.conflict")!.textContent;

describe("new date dialog", () => {
  it("shows one Save button without dependents and writes with the preview's versions", async () => {
    const spy = vi.spyOn(api, "rescheduleWp").mockResolvedValue(plan(1));
    const done = rescheduleDialog("p", WP);
    expect((button("Save") as any).disabled).toBe(true);
    await setDate("2030-03-10");
    expect(button("Only this one")).toBeUndefined();
    await click(button("Save"));
    expect(spy).toHaveBeenLastCalledWith("w1", { end_date: "2030-03-10", cascade: true, dry_run: false, versions: { rows: {}, moves: [] } });
    expect(await done).toEqual({ saved: true });
  });

  it("offers both choices with the moves, the reasons and the notes", async () => {
    const spy = vi.spyOn(api, "rescheduleWp").mockResolvedValue(
      plan(3, {
        not_moved: [{ id: "x", code: "W9", title: "Locked one", reason: "locked", from: {} }],
        notes: [{ kind: "gate", id: "g", code: null, title: "Go", date: "2030-03-06", item: { id: "w1", code: "W1", title: "Build", end: "2030-03-10" } }],
      }),
    );
    rescheduleDialog("p", WP);
    await setDate("2030-03-10");
    const text = doc.querySelector("div.resched-preview")!.textContent;
    expect(text).toContain("locked by a gate");
    expect(text).toContain("Gate Go is due");
    expect(button("Move these too (2)")).toBeDefined();
    await click(button("Only this one"));
    expect(spy.mock.calls.at(-1)![1]).toMatchObject({ cascade: false, dry_run: false });
  });

  it("drops an older answer that arrives late", async () => {
    const answers: Array<(v: unknown) => void> = [];
    vi.spyOn(api, "rescheduleWp").mockImplementation(() => new Promise((r) => answers.push(r)));
    rescheduleDialog("p", WP);
    await setDate("2030-03-10");
    await setDate("2030-03-11");
    answers[1](plan(2));
    await tick();
    answers[0](plan(5));
    await tick();
    expect(button("Move these too (1)")).toBeDefined();
  });

  it("reloads the preview on a conflict and says why", async () => {
    const spy = vi.spyOn(api, "rescheduleWp").mockImplementation(async (_id: string, body: any) => {
      if (body.dry_run) return plan(1);
      throw Object.assign(new Error("version conflict"), { isConflict: true, code: null, body: { current: {} } });
    });
    rescheduleDialog("p", WP);
    await setDate("2030-03-10");
    await click(button("Save"));
    await tick();
    expect(spy.mock.calls.filter((c: any[]) => c[1].dry_run)).toHaveLength(2);
    expect(alertText()).toContain("reloaded");
    expect((button("Save") as any).disabled).toBe(false);
  });

  it("reloads the preview when the conflicting row has a code of its own", async () => {
    const row = { id: "w1", code: "10.1", title: "Build", version: 4 };
    const spy = vi.spyOn(api, "rescheduleWp").mockImplementation(async (_id: string, body: any) => {
      if (body.dry_run) return plan(1);
      throw new ApiError(409, { error: "version conflict", current: row });
    });
    rescheduleDialog("p", WP);
    await setDate("2030-03-10");
    await click(button("Save"));
    await tick();
    expect(spy.mock.calls.filter((c: any[]) => c[1].dry_run)).toHaveLength(2);
    expect(alertText()).toContain("reloaded");
  });

  it("shows a strict refusal in the dialog", async () => {
    vi.spyOn(api, "rescheduleWp").mockImplementation(async (_id: string, body: any) => {
      if (body.dry_run) return plan(1);
      throw Object.assign(new Error("schedule_strict"), { isConflict: true, code: "SCHEDULE_STRICT", body: { current: { code: "SCHEDULE_STRICT", issues: [] } } });
    });
    rescheduleDialog("p", WP);
    await setDate("2030-03-10");
    await click(button("Save"));
    expect(alertText()).toContain("enforces its schedule");
  });

  it("saves waiting with a reason and a check-back date", async () => {
    const update = vi.spyOn(api, "updateWp").mockResolvedValue({});
    const done = rescheduleDialog("p", WP);
    await click(button("I’m waiting for someone"));
    await click(button("Save"));
    expect(alertText()).not.toBe("");
    input("text")[0].value = "the supplier";
    input("date")[1].value = "2000-01-01";
    await click(button("Save"));
    expect(alertText()).toContain("today or later");
    expect(update).not.toHaveBeenCalled();
    input("date")[1].value = "2099-01-01";
    await click(button("Save"));
    expect(update).toHaveBeenCalledWith("w1", { project_id: "p", status: "waiting", waiting_reason: "the supplier", waiting_until: "2099-01-01" }, 3);
    expect(await done).toEqual({ saved: true });
  });
});
