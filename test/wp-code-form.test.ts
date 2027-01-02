// The work package code: the form field, the duplicate line, the format rule and the codes in the pick lists.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, FEl, installFakeDom, type FDoc } from "./fake-dom";
// @ts-expect-error vite ?raw import
import serverSource from "../src/data/workpackages.ts?raw";

const api = vi.hoisted(() => ({ persons: vi.fn(), createWp: vi.fn(), updateWp: vi.fn() }));
vi.mock("../public/js/api.js", async (orig) => ({ ...(await orig<object>()), api }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("../public/js/dom.js", async (orig) => ({ ...(await orig<object>()), toast }));
vi.mock("../public/js/access.js", async (orig) => ({ ...(await orig<object>()), can: () => true, getMe: () => null }));
// @ts-expect-error untyped JS module
import { wpForm, wpOptions, wpStatusOptions, milestoneForm, branchForm, tokenCostForm, logProgressForm, WP_CODE_RE } from "../public/js/forms.js";
// @ts-expect-error untyped JS module
import { setLocale, t } from "../public/js/i18n.js";

let doc: FDoc;
const proto = FEl.prototype as any;
const saved = ["showModal", "remove", "querySelectorAll", "querySelector"].map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)] as const);

beforeEach(() => {
  doc = installFakeDom();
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
    if (!sel.includes(",")) return one.call(this, sel);
    const parts = sel.split(",");
    return all.call(this, "").find((x: FEl) => parts.some((p) => x.matches(p))) ?? null;
  };
  Object.defineProperty(proto, "options", { configurable: true, get() { return this.querySelectorAll("option"); } });
  Object.defineProperty(proto, "selectedOptions", { configurable: true, get: () => [] });
  vi.stubGlobal("window", { dispatchEvent: () => {} });
  const toastBox = doc.createElement("div");
  toastBox.id = "toast";
  doc.body.append(toastBox);
  api.persons.mockReset().mockResolvedValue([]);
  api.createWp.mockReset().mockResolvedValue({ id: "new" });
  api.updateWp.mockReset().mockResolvedValue({ id: "w" });
});
afterEach(() => {
  setLocale("en");
  vi.unstubAllGlobals();
  for (const [k, d] of saved) d ? Object.defineProperty(proto, k, d) : delete proto[k];
  delete proto.options;
  delete proto.selectedOptions;
});

const wp = (id: string, code: string | null, title: string, extra: Record<string, unknown> = {}) => ({
  id,
  code,
  title,
  status: "todo",
  version: 1,
  children: [] as unknown[],
  ...extra,
});
const tree = [
  wp("m", "WP1", "Main", { children: [wp("r", "T07", "Write the report"), wp("s", "T07", "Second")] }),
  wp("n", null, "No code"),
];

const control = (name: string) => doc.body.querySelector(`[name=${name}]`)!;
const openForm = async (existing: unknown, items: unknown[] = tree) => {
  void wpForm("p1", existing, items);
  await vi.waitFor(() => expect(doc.body.querySelector("form")).not.toBeNull());
};
const submit = () => dispatch(doc, doc.body.querySelector("form")!, "submit");
const sent = async (fn: typeof api.createWp) => {
  submit();
  await vi.waitFor(() => expect(fn).toHaveBeenCalled());
  return fn.mock.calls[0][fn === api.updateWp ? 1 : 0] as Record<string, unknown>;
};
const type = (value: string) => {
  control("code").value = value;
  dispatch(doc, control("code"), "input");
};
const live = () => doc.body.querySelector("[role=status]")!;
const labels = (root: FEl) => root.querySelectorAll("option").map((o) => o.textContent);

describe("work package form: code field", () => {
  it("stands before the title, optional, at most 12 characters, with the hint", async () => {
    await openForm(null);
    const names = doc.body.querySelectorAll("input").map((i) => i.getAttribute("name"));
    expect(names.indexOf("code")).toBeLessThan(names.indexOf("title"));
    expect(control("code").getAttribute("maxlength")).toBe("12");
    expect((control("code") as any).required).toBeFalsy();
    expect(control("code").closest("div.field")!.textContent).toContain(t("fCodeHint"));
  });

  it("creates with a trimmed code", async () => {
    await openForm(null);
    type("  WP3.2 ");
    control("title").value = "New";
    expect((await sent(api.createWp)).code).toBe("WP3.2");
  });

  it("creates without a code as null", async () => {
    await openForm(null);
    control("title").value = "New";
    expect((await sent(api.createWp)).code).toBeNull();
  });

  it("shows the stored code and sends an edited one", async () => {
    await openForm(wp("w", "T01", "W"));
    expect(control("code").value).toBe("T01");
    type("T02");
    expect((await sent(api.updateWp)).code).toBe("T02");
  });

  it("removes the code when the field is cleared", async () => {
    await openForm(wp("w", "T01", "W"));
    type("  ");
    expect((await sent(api.updateWp)).code).toBeNull();
  });

  it("shows the rule instead of sending a malformed code, in the user's language", async () => {
    setLocale("de");
    await openForm(null);
    control("title").value = "New";
    for (const bad of ["-a", "a b", "Ü1", "a_b", "1234567890123"]) {
      type(bad);
      submit();
      await vi.waitFor(() => expect(doc.body.querySelector("[role=alert]")!.textContent).toContain(t("wpCodeRule")));
      expect(api.createWp).not.toHaveBeenCalled();
    }
    type("T07");
    await sent(api.createWp);
  });

  it.each([
    ["new", null],
    ["existing", wp("w", "T01", "W")],
  ])("starts in the title (%s item)", async (_, existing) => {
    await openForm(existing);
    expect(doc.activeElement).toBe(control("title"));
  });

  it("other dialogs start in their first field", () => {
    void logProgressForm("p1", tree);
    expect(doc.activeElement).toBe(doc.body.querySelector("form")!.querySelector("input,textarea,select"));
  });

  it("scrolls a save error into view", async () => {
    const seen: unknown[] = [];
    proto.scrollIntoView = function (this: FEl, opts: unknown) {
      seen.push([this.getAttribute("role"), this.hidden, opts]);
    };
    await openForm(null);
    control("title").value = "New";
    type("a b");
    submit();
    await vi.waitFor(() => expect(seen).toEqual([["alert", false, { block: "nearest" }]]));
  });

  it("uses the server's pattern", () => {
    expect(serverSource).toContain(`const CODE_RE = ${WP_CODE_RE};`);
  });
});

describe("work package form: code used twice", () => {
  it("names the first other item and disappears again", async () => {
    await openForm(null);
    expect(live().textContent).toBe("");
    expect(control("code").getAttribute("aria-describedby")!.split(" ")).toContain(live().id);
    type(" T07 ");
    expect(live().textContent).toBe(t("wpCodeUsed", { item: "T07 Write the report" }));
    type("t07");
    expect(live().textContent).toBe("");
    type("WP1");
    expect(live().textContent).toBe(t("wpCodeUsed", { item: "WP1 Main" }));
    type("");
    expect(live().textContent).toBe("");
  });

  it("does not count the item itself, and does not block saving", async () => {
    await openForm(tree[0].children[0]);
    expect(live().textContent).toBe(t("wpCodeUsed", { item: "T07 Second" }));
    type("WP9");
    expect(live().textContent).toBe("");
    type("WP1");
    expect((await sent(api.updateWp)).code).toBe("WP1");
  });
});

describe("codes in the pick lists", () => {
  const all = ["WP1 Main", "— T07 Write the report", "— T07 Second", "No code"];

  it("puts the code before the title, without one only the title", () => {
    expect(wpOptions(tree).map((o: string[]) => o[1])).toEqual(all);
  });

  it("parent, depends on and blocked by name each code once", async () => {
    await openForm(null);
    expect(labels(control("parent_id"))).toEqual([t("fNoParent"), ...all]);
    const dependsOn = doc.body.querySelectorAll("fieldset").find((f) => f.id.startsWith("f-depends_on-"))!;
    expect(dependsOn.querySelectorAll("label").map((l) => l.textContent)).toEqual(all);
    expect(labels(doc.body.querySelectorAll("select").find((s) => s.getAttribute("aria-label") === t("blockedKindWp"))!)).toEqual(all);
  });

  it("milestone owner and links", () => {
    void milestoneForm("p1", null, tree);
    expect(labels(control("workpackage_id"))).toEqual([t("none"), "WP1 Main", "No code"]);
    for (const name of ["requires", "unlocks"]) {
      const box = doc.body.querySelectorAll("fieldset").find((f) => f.id.startsWith(`f-${name}-`))!;
      expect(box.querySelectorAll("label").map((l) => l.textContent)).toEqual(all);
    }
  });

  it.each([
    ["branch", () => branchForm("p1", null, tree)],
    ["token cost", () => tokenCostForm("p1", tree)],
    ["log progress", () => logProgressForm("p1", tree)],
  ])("%s", (_, open) => {
    void open();
    expect(labels(control("workpackage_id"))).toEqual([t("fNoParent"), ...all]);
  });

  it("the open items that keep an item out of review are named with codes", () => {
    const item = wp("x", "WP2", "X", { children: [wp("y", "T1", "Deep"), wp("z", null, "Plain")] });
    const review = wpStatusOptions(item, ["review"])[0];
    expect(review[2].title).toBe(t("errCode.OPEN_SUBWPS", { list: "T1 Deep, Plain" }));
  });
});
