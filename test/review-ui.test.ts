// Parts of a review: note (sanitised, folded), command with Copy, "Send back" dialog.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, installFakeDom, FEl, type FDoc } from "./fake-dom";

const api = vi.hoisted(() => ({ sendBack: vi.fn() }));
vi.mock("../public/js/api.js", () => ({ api }));

// @ts-expect-error plain browser module without types
import { t } from "../public/js/i18n.js";
// @ts-expect-error plain browser module without types
import { reviewNote, reviewCommand, sendBackDialog } from "../public/js/review-ui.js";

const g = globalThis as any;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
let doc: FDoc;
let events: string[];
const query = FEl.prototype.querySelector;
beforeEach(() => {
  doc = installFakeDom();
  // the form dialog focuses its first field by a selector list, which fake-dom does not parse
  (FEl.prototype as any).querySelector = function (this: FEl, sel: string) {
    return sel.includes(",") ? null : query.call(this, sel);
  };
  const proto = FEl.prototype as any;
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
  const toast = doc.createElement("div");
  toast.id = "toast";
  doc.body.append(toast);
  events = [];
  g.window = { dispatchEvent: (e: any) => void events.push(`${e.type}:${e.detail.project_id}`) };
  api.sendBack.mockReset().mockResolvedValue({});
});

const open = () => doc.body.querySelectorAll("dialog");
const submit = async (dialog: FEl, comment: string) => {
  dialog.querySelector("textarea")!.value = comment;
  dispatch(doc, dialog.querySelector("form")!, "submit");
  await tick();
  await tick();
};

describe("reviewNote", () => {
  it("renders sanitised Markdown, folded, and Show more opens it", () => {
    const note = reviewNote("**bold** <script>x</script>") as FEl;
    const body = note.querySelector("div.md")! as any;
    expect(body.innerHTML).toContain("<strong>bold</strong>");
    expect(body.innerHTML).not.toContain("<script>");
    expect(body.classes.has("folded")).toBe(true);
    const more = note.querySelector("button.review-note-toggle")!;
    expect(more.textContent).toBe(t("review.showMore"));
    dispatch(doc, more, "click");
    expect(body.classes.has("folded")).toBe(false);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(more.textContent).toBe(t("review.showLess"));
  });
});

describe("reviewCommand", () => {
  it("is null without a command", () => {
    expect(reviewCommand(null)).toBeNull();
    expect(reviewCommand("")).toBeNull();
  });

  it("shows the command as text and copies exactly it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = reviewCommand('echo "<b>"  two') as FEl;
    expect(el.querySelector("code")!.textContent).toBe('echo "<b>"  two');
    dispatch(doc, el.querySelector("button.review-copy")!, "click");
    await tick();
    expect(writeText).toHaveBeenCalledWith('echo "<b>"  two');
    vi.unstubAllGlobals();
  });
});

describe("sendBackDialog", () => {
  const wp = { id: "w1", title: "One", version: 3 };

  it("needs a comment, sends it with the version and reports the change", async () => {
    const done = sendBackDialog("p1", wp);
    await submit(open()[0], "   ");
    expect(api.sendBack).not.toHaveBeenCalled();
    expect(open()).toHaveLength(1);
    await submit(open()[0], "second hit is missing");
    expect(api.sendBack).toHaveBeenCalledWith("w1", "second hit is missing", 3);
    expect(events).toEqual(["tracker:changed:p1"]);
    expect(await done).toEqual({});
  });

  it("asks on a version conflict and retries with the server's version on overwrite", async () => {
    api.sendBack
      .mockRejectedValueOnce(Object.assign(new Error("conflict"), { isConflict: true, body: { current: { version: 4, title: "One" } } }))
      .mockResolvedValue({ version: 5 });
    const done = sendBackDialog("p1", wp);
    await submit(open()[0], "again");
    const overwrite = open()[1].querySelectorAll("button").find((b) => b.textContent === t("conflictOverwrite"))!;
    dispatch(doc, overwrite, "click");
    expect(await done).toEqual({ version: 5 });
    expect(api.sendBack).toHaveBeenLastCalledWith("w1", "again", 4);
  });

  it("asks too when the conflicting row has a code of its own", async () => {
    const { ApiError } = (await vi.importActual("../public/js/api.js")) as any;
    api.sendBack.mockRejectedValueOnce(new ApiError(409, { error: "version conflict", current: { code: "WP3", version: 4, title: "One" } }));
    const done = sendBackDialog("p1", wp);
    await submit(open()[0], "again");
    const overwrite = open()[1]?.querySelectorAll("button").find((b) => b.textContent === t("conflictOverwrite"));
    expect(overwrite).toBeDefined();
    dispatch(doc, overwrite!, "click");
    await done;
    expect(api.sendBack).toHaveBeenLastCalledWith("w1", "again", 4);
  });
});
