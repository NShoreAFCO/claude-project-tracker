// Asking for a review or a check-back date: fields per status, the body sent, the disabled option, texts and the panel.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, FEl, installFakeDom, type FDoc } from "./fake-dom";

const PEOPLE = [
  { id: "a", name: "Anna" },
  { id: "b", name: "Bert" },
];
const api = vi.hoisted(() => ({ persons: vi.fn(), createWp: vi.fn(), updateWp: vi.fn() }));
vi.mock("../public/js/api.js", async (orig) => ({ ...(await orig<object>()), api }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("../public/js/dom.js", async (orig) => ({ ...(await orig<object>()), toast }));
vi.mock("../public/js/access.js", async (orig) => ({ ...(await orig<object>()), can: () => true, getMe: () => null }));
// @ts-expect-error untyped JS module
import { wpForm, wpStatusOptions } from "../public/js/forms.js";
// @ts-expect-error untyped JS module
import { panelParts } from "../public/js/task-panel.js";
// @ts-expect-error untyped JS module
import { h, errorText } from "../public/js/dom.js";
// @ts-expect-error untyped JS module
import { setLocale, t, fmtDate } from "../public/js/i18n.js";

const STATUSES = ["todo", "doing", "review", "blocked", "waiting", "done", "dropped"];
const REVIEW_FIELDS = ["review_check_md", "review_command", "reviewer"];
let doc: FDoc;
const proto = FEl.prototype as any;
const saved = ["showModal", "remove", "querySelectorAll", "querySelector"].map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)] as const);

beforeEach(() => {
  doc = installFakeDom();
  // what formDialog needs beyond the fake DOM
  const all = proto.querySelectorAll;
  const one = proto.querySelector;
  proto.showModal = () => {};
  proto.remove = function (this: FEl) {
    const p = this.parentNode;
    p?.childNodes.splice(p.childNodes.indexOf(this), 1);
    this.parentNode = null;
  };
  proto.querySelectorAll = function (this: FEl, sel: string) {
    return sel === "input:checked" ? all.call(this, "input").filter((x: FEl) => x.checked) : all.call(this, sel);
  };
  proto.querySelector = function (this: FEl, sel: string) {
    return sel.includes(",") ? null : one.call(this, sel);
  };
  Object.defineProperty(proto, "options", { configurable: true, get() { return this.querySelectorAll("option"); } });
  Object.defineProperty(proto, "selectedOptions", { configurable: true, get: () => [] });
  vi.stubGlobal("window", { dispatchEvent: () => {} });
  // toastError of dom.js writes into it
  const toastBox = doc.createElement("div");
  toastBox.id = "toast";
  doc.body.append(toastBox);
  api.persons.mockReset().mockResolvedValue(PEOPLE);
  api.createWp.mockReset().mockResolvedValue({ id: "new" });
  api.updateWp.mockReset().mockResolvedValue({ id: "w" });
  toast.mockReset();
});
afterEach(() => {
  setLocale("en");
  vi.unstubAllGlobals();
  for (const [k, d] of saved) d ? Object.defineProperty(proto, k, d) : delete proto[k];
  delete proto.options;
  delete proto.selectedOptions;
});

const control = (name: string) => doc.body.querySelector(`[name=${name}]`) ?? doc.body.querySelectorAll("input").find((i) => i.id.startsWith(`f-${name}-`))!;
const wrapOf = (name: string) => control(name).closest("div.field")!;
const shown = (names: string[]) => names.filter((n) => !wrapOf(n).hidden);
const choose = (status: string) => {
  control("status").value = status;
  dispatch(doc, control("status"), "change");
};
const openForm = async (existing: Record<string, unknown> | null, tree: unknown[] = []) => {
  void wpForm("p1", existing, tree);
  await vi.waitFor(() => expect(doc.body.querySelector("form")).not.toBeNull());
};
const submit = () => dispatch(doc, doc.body.querySelector("form")!, "submit");
const sent = async (fn: typeof api.createWp) => {
  submit();
  await vi.waitFor(() => expect(fn).toHaveBeenCalled());
  return fn.mock.calls[0][fn === api.updateWp ? 1 : 0] as Record<string, unknown>;
};
const wp = (extra: Record<string, unknown> = {}) => ({ id: "w", title: "W", status: "doing", version: 3, children: [], ...extra });
const optionValues = (name: string) => control(name).querySelectorAll("option").map((o) => o.getAttribute("value"));

describe("work package form: fields per status", () => {
  it("shows the check-back date only with waiting and the review fields only with review", async () => {
    await openForm(wp());
    const all = ["waiting_reason", "waiting_until", ...REVIEW_FIELDS];
    expect(shown(all)).toEqual([]);
    choose("waiting");
    expect(shown(all)).toEqual(["waiting_reason", "waiting_until"]);
    choose("review");
    expect(shown(all)).toEqual(REVIEW_FIELDS);
    expect(optionValues("reviewer")).toEqual(["", "a", "b"]);
  });
});

describe("work package form: body sent", () => {
  it("leaves out every review field and the date with another status, also after leaving waiting", async () => {
    await openForm(wp({ status: "waiting", waiting_reason: "vendor", waiting_until: "2099-01-01" }));
    choose("doing");
    const body = await sent(api.updateWp);
    for (const k of ["waiting_until", "waiting_reason", ...REVIEW_FIELDS]) expect(body).not.toHaveProperty(k);
  });

  it("sends the date with waiting, null when emptied", async () => {
    await openForm(wp({ status: "waiting", waiting_until: "2099-01-01" }));
    control("waiting_until").value = "";
    const body = await sent(api.updateWp);
    expect(body.waiting_until).toBeNull();
    expect(body).not.toHaveProperty("review_check_md");
  });

  it("an item moved into review starts with an empty note and command, and an empty reviewer means the owner", async () => {
    await openForm(wp({ review_check_md: "old note", review_command: "old" }));
    choose("review");
    expect(control("review_check_md").value).toBe("");
    expect(control("review_command").value).toBe("");
    submit();
    expect(api.updateWp).not.toHaveBeenCalled();
    expect(doc.body.querySelector("[role=alert]")!.textContent).toBe(t("required", { field: t("fReviewCheck") }));
    control("review_check_md").value = "Check the export";
    const body = await sent(api.updateWp);
    expect(body).toMatchObject({ status: "review", review_check_md: "Check the export", review_command: null, reviewer: null });
    expect(body).not.toHaveProperty("waiting_until");
  });

  it("an item already in review keeps note, command and reviewer", async () => {
    await openForm(wp({ status: "review", review_check_md: "Look", review_command: "npm test", reviewer: { person_id: "b", name: "Bert" } }));
    const body = await sent(api.updateWp);
    expect(body).toMatchObject({ review_check_md: "Look", review_command: "npm test", reviewer: "b" });
  });

  it("keeps the stored reviewer when the person list cannot be read", async () => {
    api.persons.mockRejectedValue(new Error("down"));
    await openForm(wp({ status: "review", review_check_md: "Look", reviewer: { person_id: "b", name: "Bert" } }));
    expect((await sent(api.updateWp)).reviewer).toBe("b");
  });

  // The server names the owner only on entering review, so later the form has to.
  const reviewing = (extra: Record<string, unknown>) => wp({ status: "review", review_check_md: "Look", ...extra });
  const anna = { person_id: "a", name: "Anna" };
  const bert = { person_id: "b", name: "Bert" };

  it("names the effective owner when \"the owner\" is chosen on an item already in review", async () => {
    await openForm(reviewing({ owner: anna, effective_owner: anna, reviewer: bert }));
    control("reviewer").value = "";
    expect((await sent(api.updateWp)).reviewer).toBe("a");
  });

  it("names an inherited owner", async () => {
    await openForm(reviewing({ owner: null, effective_owner: bert }));
    expect((await sent(api.updateWp)).reviewer).toBe("b");
  });

  it("names the owner chosen in the same save", async () => {
    await openForm(reviewing({ owner: anna, effective_owner: anna }));
    control("owner").value = "b";
    expect((await sent(api.updateWp)).reviewer).toBe("b");
  });

  it.each([
    ["an owner that is free text", { owner: { text: "QA" }, effective_owner: { text: "QA" } }],
    ["no owner at all", { owner: null, effective_owner: null }],
  ])("leaves the reviewer empty with %s", async (_name, extra) => {
    await openForm(reviewing(extra));
    expect((await sent(api.updateWp)).reviewer).toBeNull();
  });

  it("leaves the reviewer to the server for an item entering review", async () => {
    await openForm(wp({ owner: anna, effective_owner: anna }));
    choose("review");
    control("review_check_md").value = "Check";
    expect((await sent(api.updateWp)).reviewer).toBeNull();
  });

  it("creates a work package straight into review", async () => {
    await openForm(null);
    control("title").value = "New";
    choose("review");
    control("review_check_md").value = "Check";
    control("reviewer").value = "a";
    expect(await sent(api.createWp)).toMatchObject({ status: "review", review_check_md: "Check", reviewer: "a" });
  });
});

describe("Needs review option", () => {
  const option = (existing: unknown) => wpStatusOptions(existing, STATUSES).find((o: unknown[]) => o[0] === "review");

  it("is off with open sub-work packages, at any depth, and names them", () => {
    const tree = wp({ children: [{ id: "c", title: "Done one", status: "done", children: [{ id: "d", title: "Deep", status: "todo" }] }] });
    expect(option(tree)[2]).toEqual({ disabled: true, title: t("errCode.OPEN_SUBWPS", { list: "Deep" }) });
    expect(option(wp({ children: [{ id: "c", title: "x", status: "dropped" }] }))).toHaveLength(2);
  });

  it("is off from done and dropped, on otherwise", () => {
    for (const status of ["done", "dropped"]) expect(option(wp({ status }))[2]).toEqual({ disabled: true, title: t("errCode.REVIEW_NEEDS_OPEN") });
    for (const status of ["todo", "doing", "blocked", "waiting", "review"]) expect(option(wp({ status }))).toHaveLength(2);
    expect(option(null)).toHaveLength(2);
  });
});

describe("codes in plain words", () => {
  it.each(["en", "de"])("has texts for the refusals and warnings (%s)", (locale) => {
    setLocale(locale);
    for (const key of ["errCode.REVIEW_NOTE_MISSING", "errCode.OPEN_SUBWPS", "warnCode.REVIEWER_MISSING", "warnCode.OWNER_NOT_FOUND", "warnCode.OWNER_AMBIGUOUS"])
      expect(t(key)).not.toBe(key);
  });

  it("shows the server's missing-note refusal without its code", async () => {
    api.updateWp.mockRejectedValue(Object.assign(new Error("REVIEW_NOTE_MISSING: status review needs review_check_md"), { status: 400 }));
    await openForm(wp({ status: "review", review_check_md: "x" }));
    submit();
    await vi.waitFor(() => expect(doc.body.querySelector("[role=alert]")!.textContent).toBe(t("errCode.REVIEW_NOTE_MISSING")));
    expect(errorText(new Error("other"))).toContain("other");
  });

  it("puts the save warnings into the toast and keeps it open", async () => {
    api.updateWp.mockResolvedValue({
      warnings: [
        { code: "REVIEWER_MISSING" },
        { code: "OWNER_NOT_FOUND", fields: ["owner"], value: "Zed" },
        { code: "SCHEDULE_OTHER" },
      ],
    });
    await openForm(wp());
    submit();
    await vi.waitFor(() => expect(toast).toHaveBeenCalled());
    const [text, error, action] = toast.mock.calls[0];
    expect(text).toBe(`${t("saved")} ${t("warnCode.REVIEWER_MISSING")} ${t("warnCode.OWNER_NOT_FOUND", { field: t("fOwner"), value: "Zed" })}`);
    expect(error).toBe(false);
    expect(action.label).toBe(t("close"));
  });

  it("stays the short toast without warnings", async () => {
    await openForm(wp());
    submit();
    await vi.waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0]).toEqual([t("saved")]);
  });
});

describe("task panel sections", () => {
  const md = (s: string) => h("div.md", s);
  const parts = (extra: Record<string, unknown>, reviewActions?: unknown) =>
    panelParts(wp({ description_md: "Desc", ...extra }), { titleId: "t", md, status: null, onClose: () => {}, reviewActions }).body as FEl;
  const heads = (body: FEl) => body.querySelectorAll("h4").map((x) => x.textContent);

  it("review: To check with reviewer, note and the slot, before the description", () => {
    const slot = h("div.slot", "buttons");
    const body = parts({ status: "review", review_check_md: "Check **this**", reviewer: { name: "Anna" } }, slot);
    expect(heads(body)).toEqual(["To check"]);
    expect(body.children.map((c) => c.textContent)).toEqual(["To check", "Reviewer: Anna", "Check **this**", "buttons", "Desc"]);
    expect(body.children[3]).toBe(slot);
    expect(parts({ status: "review", review_check_md: "x" }).textContent).toContain("No reviewer named.");
  });

  it("waiting: reason and date; other statuses show neither section nor slot", () => {
    const date = fmtDate("2099-02-01");
    const texts = (extra: Record<string, unknown>) => parts({ status: "waiting", ...extra }).children.map((c) => c.textContent);
    expect(texts({ waiting_reason: "the vendor", waiting_until: "2099-02-01" })).toEqual(["Waiting", `Waiting on the vendor until ${date}`, "Desc"]);
    expect(texts({ waiting_until: "2099-02-01" })).toEqual(["Waiting", `Waiting until ${date}`, "Desc"]);
    expect(texts({ waiting_reason: "the vendor" })).toEqual(["Waiting", "the vendor", "Desc"]);
    expect(texts({})).toEqual(["Desc"]);
    const other = parts({ status: "doing", review_check_md: "old", waiting_reason: "old" }, h("div.slot", "buttons"));
    expect(other.children.map((c) => c.textContent)).toEqual(["Desc"]);
  });
});
