// People view project filter (URL round-trip) and the order of the person pickers in a project's forms.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, installFakeDom, type FDoc, type FEl } from "./fake-dom";

const PEOPLE = [
  { id: "a", name: "Anna", company: null, internal: 1, access_role: null },
  { id: "b", name: "Bert", company: "Acme", internal: 0, access_role: null },
  { id: "c", name: "Cleo", company: null, internal: 1, access_role: null },
];
const api = vi.hoisted(() => ({ persons: vi.fn(), projects: vi.fn() }));
vi.mock("../public/js/api.js", async (orig) => ({ ...(await orig<object>()), api }));
const toastError = vi.hoisted(() => vi.fn());
vi.mock("../public/js/dom.js", async (orig) => ({ ...(await orig<object>()), toastError }));
const getMe = vi.hoisted(() => vi.fn((): { id: string } | null => null));
vi.mock("../public/js/access.js", async (orig) => ({ ...(await orig<object>()), can: () => true, getMe }));
// @ts-expect-error untyped JS module
import { renderPeople, peopleHash, peopleProject } from "../public/js/people.js";
// @ts-expect-error untyped JS module
import { personOptions, projectForm, wpForm, markCompleteDialog } from "../public/js/forms.js";

let doc: FDoc;
let urls: string[];

beforeEach(() => {
  doc = installFakeDom();
  urls = [];
  const loc = { hash: "#/people" };
  const g = globalThis as any;
  g.location = loc;
  g.history = {
    replaceState: (_s: unknown, _t: string, url: string) => {
      loc.hash = url;
      urls.push(url);
    },
  };
  // what formDialog needs beyond the fake DOM
  const proto = Object.getPrototypeOf(doc.createElement("div"));
  if (!proto.showModal) {
    proto.showModal = () => {};
    const query = proto.querySelector;
    proto.querySelector = function (sel: string) {
      return sel.includes(",") ? null : query.call(this, sel);
    };
    Object.defineProperty(proto, "options", {
      get() {
        return this.querySelectorAll("option");
      },
    });
    Object.defineProperty(proto, "selectedOptions", { get: () => [] });
  }
  api.persons.mockReset();
  api.persons.mockImplementation(async (filter: { project_id?: string } = {}) => {
    if (filter.project_id === "gone") throw Object.assign(new Error("project gone not found"), { status: 404 });
    if (filter.project_id) return [{ ...PEOPLE[2], project_roles: ["owner", "wp_owner"] }];
    return PEOPLE;
  });
  api.projects.mockResolvedValue([
    { id: "p 2", title: "Zulu" },
    { id: "p1", title: "Alpha" },
  ]);
  toastError.mockReset();
});

const view = async (hash: string) => {
  (globalThis as any).location.hash = hash;
  const main = doc.createElement("main");
  doc.body.append(main);
  await renderPeople(main);
  return main;
};
const select = (main: FEl) => main.querySelector("select.people-project")!;
const names = (main: FEl) => main.querySelectorAll("td.p-name").map((td) => td.querySelector("strong")!.textContent);

describe("People view project filter", () => {
  it("offers All people plus the projects by title, unfiltered by default", async () => {
    const main = await view("#/people");
    expect(select(main).querySelectorAll("option").map((o) => o.getAttribute("value"))).toEqual(["", "p1", "p 2"]);
    expect(names(main)).toEqual(["Anna", "Bert", "Cleo"]);
    expect(main.querySelectorAll("span.chip")).toHaveLength(0);
    expect(main.querySelector("span[role=status]")).toBeNull();
  });

  it("round-trips the filter through the URL", async () => {
    expect(peopleProject(peopleHash("p 2"))).toBe("p 2");
    const main = await view("#/people");
    select(main).value = "p 2";
    dispatch(doc, select(main), "change");
    await vi.waitFor(() => expect(names(main)).toEqual(["Cleo"]));
    expect(urls).toEqual(["#/people?project=p%202"]);
    expect(api.persons).toHaveBeenLastCalledWith({ project_id: "p 2" });
    expect(select(main).value).toBe("p 2");
    expect(main.querySelectorAll("span.chip")).toHaveLength(2);
    expect(main.querySelector("span[role=status]")!.textContent).toBe("1 person");
    // reload with the same URL; a redraw under an open project dialog keeps the filter
    expect(names(await view("#/people?project=p%202"))).toEqual(["Cleo"]);
    expect(names(await view("#/p/p1"))).toEqual(["Cleo"]);
    // the plain People link clears it
    expect(names(await view("#/people"))).toEqual(["Anna", "Bert", "Cleo"]);
  });

  it("a project that is gone falls back to everybody and says so", async () => {
    const main = await view("#/people?project=gone");
    expect(names(main)).toEqual(["Anna", "Bert", "Cleo"]);
    expect(urls).toEqual(["#/people"]);
    expect(toastError).toHaveBeenCalledOnce();
  });
});

const groups = (box: FEl) =>
  box.querySelectorAll("optgroup").map((g) => [g.getAttribute("label"), g.querySelectorAll("option").map((o) => o.getAttribute("value"))]);
const field = (name: string) => doc.body.querySelector(`select[name=${name}]`)!;
const grouped = [
  ["In this project", ["c"]],
  ["Everyone else", ["a", "b"]],
];

describe("person pickers", () => {
  it("personOptions puts the project's people first; without a project the list is plain", async () => {
    const own = await personOptions("p1");
    expect(own.map((o: string[]) => o[0])).toEqual(["c", "a", "b"]);
    expect(own.inProject).toBe(1);
    api.persons.mockClear();
    const all = await personOptions();
    expect(all.map((o: string[]) => o[0])).toEqual(["a", "b", "c"]);
    expect(api.persons).toHaveBeenCalledOnce();
  });

  it("project form: grouped selects, current value kept, none and other outside the groups", async () => {
    void projectForm({ id: "p1", title: "Alpha", status: "active", owner: { person_id: "b" }, version: 1 });
    await vi.waitFor(() => expect(doc.body.querySelector("select[name=owner]")).not.toBeNull());
    for (const name of ["owner", "sponsor", "decision_maker"]) expect(groups(field(name))).toEqual(grouped);
    expect(field("owner").value).toBe("b");
    const own = field("owner").children.map((el) => el.getAttribute("value") ?? el.tagName);
    expect(own).toEqual(["", "OPTGROUP", "OPTGROUP", "__other"]);
  });

  it("a new project gets the plain list", async () => {
    void projectForm(null);
    await vi.waitFor(() => expect(doc.body.querySelector("select[name=owner]")).not.toBeNull());
    expect(doc.body.querySelectorAll("optgroup")).toHaveLength(0);
  });

  it("work package form: owner, verifier and the stakeholder checklist", async () => {
    void wpForm("p1", null, []);
    await vi.waitFor(() => expect(doc.body.querySelector("select[name=owner]")).not.toBeNull());
    expect(groups(field("owner"))).toEqual(grouped);
    expect(groups(field("verified_by"))).toEqual(grouped);
    const list = doc.body.querySelectorAll("fieldset.checklist").find((f) => f.id.startsWith("f-priority_stakeholders-"))!;
    expect(list.children[0].tagName).toBe("LEGEND");
    expect(list.children.slice(1).map((el) => el.querySelector("input")?.getAttribute("value") ?? el.textContent)).toEqual([
      "In this project",
      "c",
      "Everyone else",
      "a",
      "b",
    ]);
  });

  it("project form: owner, sponsor and decision maker survive the grouping", async () => {
    // one from each group, so both ways of leaving the select are covered
    const project = {
      id: "p1",
      title: "Alpha",
      status: "active",
      owner: { person_id: "c" },
      sponsor: { person_id: "a" },
      decision_maker: { person_id: "b" },
      version: 1,
    };
    void projectForm(project);
    await vi.waitFor(() => expect(doc.body.querySelector("select[name=owner]")).not.toBeNull());
    expect(["owner", "sponsor", "decision_maker"].map((name) => field(name).value)).toEqual(["c", "a", "b"]);
  });

  it("work package form: owner and verifier survive the grouping", async () => {
    const wp = { id: "w", title: "W", status: "done", verification: "review", owner: { person_id: "c" }, verified_by: "b", version: 1 };
    void wpForm("p1", wp, []);
    await vi.waitFor(() => expect(doc.body.querySelector("select[name=owner]")).not.toBeNull());
    expect(field("owner").value).toBe("c");
    expect(field("verified_by").value).toBe("b");
  });

  it("mark complete groups the verifier and keeps the preselected one", async () => {
    void markCompleteDialog("p1", { id: "w", title: "W", verification: "sign_off", verified_by: "b", version: 1 });
    await vi.waitFor(() => expect(doc.body.querySelector("select[name=verified_by]")).not.toBeNull());
    expect(groups(field("verified_by"))).toEqual(grouped);
    expect(field("verified_by").value).toBe("b");
  });

  it("mark complete preselects the signed-in person", async () => {
    getMe.mockReturnValueOnce({ id: "a" });
    void markCompleteDialog("p1", { id: "w", title: "W", verification: "sign_off", version: 1 });
    await vi.waitFor(() => expect(doc.body.querySelector("select[name=verified_by]")).not.toBeNull());
    expect(field("verified_by").value).toBe("a");
  });
});
