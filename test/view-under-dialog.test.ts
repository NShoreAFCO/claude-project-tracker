// A save in the open project dialog redraws the view underneath: it must end with current content and its own filters.
// The address is #/p/<id> meanwhile, and closing the dialog restores it without another redraw.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, installFakeDom, type FDoc, type FEl } from "./fake-dom";

const mocks = vi.hoisted(() => ({
  api: {} as Record<string, any>,
  base: "#/",
}));
vi.mock("../public/js/api.js", () => ({ api: mocks.api }));
vi.mock("../public/js/project.js", () => ({
  openProject: vi.fn(),
  tabFromSegment: () => "overview",
  dialogUnderlay: (hasContent: boolean, last: string) => ({ renderGrid: !hasContent, closeTo: last }),
  viewHashFor: (hash: string) => (hash.startsWith("#/p/") ? mocks.base : hash),
}));
vi.mock("../public/js/access.js", () => ({
  loadMe: async () => null,
  getMe: () => null,
  getVersion: () => null,
  can: () => false,
  POLICY: { locales: ["en", "de"] },
}));
vi.mock("../public/js/userbar.js", () => ({ renderUserBar: () => {} }));
vi.mock("../public/js/forms.js", () => ({ changed: vi.fn(), markCompleteDialog: vi.fn(), personForm: vi.fn(), profileForm: vi.fn(), deleteEntity: vi.fn() }));
vi.mock("../public/js/reschedule-dialog.js", () => ({ rescheduleDialog: vi.fn() }));
vi.mock("../public/js/grid.js", () => ({ renderGrid: vi.fn(), applyGridQuery: vi.fn() }));
vi.mock("../public/js/sidebar.js", () => ({
  sidebarModel: () => ({}),
  renderSidebar: () => {},
  createDrawer: () => ({ close: () => {} }),
  goHome: () => {},
}));

const g = globalThis as Record<string, any>;
const wpRow = (title: string, project_id = "a") => ({
  id: title,
  code: "1",
  project_id,
  project_title: project_id,
  title,
  status: "doing",
  end_date: "2099-01-20",
  progress: 0,
  effective_owner: null,
});
const detail = (title: string) => ({
  workpackages: [{ id: title, code: "1", title, status: "doing", progress: 0, start_date: "2099-01-01", end_date: "2099-01-20", children: [] }],
  milestones: [],
});
const inboxEvent = (id: number, summary: string) => ({ id, ts: "2026-01-01T00:00:00Z", actor: "x", entity: "github", action: "unmatched", summary, diff_json: "{}" });

/** A promise the test settles itself. */
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

let doc: FDoc;
let main: FEl;
let listeners: Record<string, (e?: any) => void>;

async function start(hash: string) {
  mocks.base = hash;
  g.location = { hash, hostname: "localhost" };
  // @ts-expect-error plain browser module without types
  await import("../public/js/app.js");
  await settle();
}
const openDialog = () => (g.location.hash = "#/p/a");
const closeDialog = () => (g.location.hash = mocks.base);
const save = async () => {
  listeners["tracker:changed"]();
  await settle();
};
const go = (hash: string) => {
  const oldURL = `http://localhost/${g.location.hash}`;
  mocks.base = hash;
  g.location.hash = hash;
  listeners.hashchange({ oldURL });
};

beforeEach(() => {
  vi.resetModules();
  doc = installFakeDom();
  (doc as any).createElementNS = (_ns: string, tag: string) => doc.createElement(tag);
  const makeEl = doc.createElement.bind(doc);
  (doc as any).createElement = (tag: string) => {
    const el = makeEl(tag) as any;
    el.style = { setProperty: () => {} };
    return el;
  };
  for (const id of ["logo", "favicon", "main", "nav", "nav-toggle", "search", "userbar", "home", "app-title"]) {
    const el = doc.createElement(id === "main" ? "main" : "div");
    el.id = id;
    doc.body.append(el);
  }
  main = doc.getElementById("main")!;
  listeners = {};
  g.window = { addEventListener: (type: string, fn: () => void) => (listeners[type] = fn), removeEventListener: () => {} };
  g.history = { replaceState: (_s: unknown, _t: string, url: string) => (g.location.hash = url) };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: { getItem: () => null, setItem: () => {} } });
  const none = async () => [];
  Object.assign(mocks.api, {
    projects: async () => ["a", "b"].map((id) => ({ id, title: `Project ${id}`, status: "active" })),
    persons: none,
    portfolioSummary: async () => null,
    whoami: async () => ({ person: { id: "p1" } }),
    getDashboardPrefs: async () => ({
      prefs: { version: 1, views: [{ id: "v1", name: "Saved", kind: "my_tasks", project_id: null }], active_projects: [] },
    }),
    openGates: none,
    reviewWps: none,
    readyWps: none,
    myWps: vi.fn(async () => [wpRow("Before")]),
    myRecent: none,
    upcomingWps: vi.fn(async () => [wpRow("Before")]),
    project: vi.fn(async () => detail("Before")),
    inbox: vi.fn(async () => [inboxEvent(1, "Before")]),
    inboxCount: async () => ({ open: 1 }),
    inboxRules: none,
  });
});

describe("a save under the open project dialog", () => {
  it("My work shows the new rows and keeps its project filter", async () => {
    await start("#/work");
    const filter = () => main.querySelectorAll("select").find((s) => s.getAttribute("aria-label") === "Project")!;
    filter().value = "b";
    dispatch(doc, filter(), "change");
    await settle();
    openDialog();
    mocks.api.myWps.mockResolvedValue([wpRow("After")]);
    await save();
    closeDialog();
    expect(main.textContent).toContain("After");
    expect(filter().value).toBe("b");
    expect(mocks.api.myWps).toHaveBeenLastCalledWith(expect.objectContaining({ project_id: "b" }));
  });

  it("My work keeps the open saved view", async () => {
    await start("#/work?view=v1");
    openDialog();
    await save();
    closeDialog();
    expect(main.querySelector("div.mw-views")!.querySelector("button.active")?.textContent).toBe("Saved");
    expect(main.querySelectorAll("section.mw-section")).toHaveLength(0);
  });

  it("Deadlines shows the new rows", async () => {
    await start("#/upcoming");
    expect(main.textContent).toContain("Before");
    openDialog();
    mocks.api.upcomingWps.mockResolvedValue([wpRow("After")]);
    await save();
    closeDialog();
    expect(main.textContent).toContain("After");
    expect(main.textContent).not.toContain("Before");
  });

  it("the Gantt keeps its project filter and switches", async () => {
    await start("#/gantt?project=b&sub=1&done=1");
    openDialog();
    mocks.api.project.mockClear().mockResolvedValue(detail("After"));
    await save();
    closeDialog();
    expect(mocks.api.project.mock.calls).toEqual([["b"]]);
    expect(main.querySelector("select")!.value).toBe("b");
    expect(main.querySelectorAll("input").slice(0, 2).map((i) => i.checked)).toEqual([true, true]);
  });

  it("the inbox stays on the dismissed tab", async () => {
    await start("#/inbox?state=dismissed");
    openDialog();
    mocks.api.inbox.mockClear().mockResolvedValue([inboxEvent(2, "After")]);
    await save();
    closeDialog();
    expect(mocks.api.inbox).toHaveBeenLastCalledWith(expect.objectContaining({ state: "dismissed" }));
    expect(main.textContent).toContain("After");
  });
});

describe("a project opened before the view has loaded", () => {
  it.each([
    ["#/work", "myWps"],
    ["#/upcoming", "upcomingWps"],
  ])("%s still finishes", async (hash, call) => {
    const answer = deferred<unknown[]>();
    mocks.api[call].mockReturnValue(answer.promise);
    await start(hash);
    openDialog();
    answer.resolve([wpRow("Late")]);
    await settle();
    closeDialog();
    expect(main.textContent).toContain("Late");
  });
});

describe("an answer for a view that was left", () => {
  it.each([
    ["#/work", "myWps", () => [wpRow("Old view")]],
    ["#/upcoming", "upcomingWps", () => [wpRow("Old view")]],
    ["#/gantt", "project", () => detail("Old view")],
    ["#/inbox", "inbox", () => [inboxEvent(1, "Old view")]],
  ])("%s does not draw over the new one", async (hash, call, data) => {
    const answer = deferred<unknown>();
    mocks.api[call].mockReturnValue(answer.promise);
    await start(hash);
    mocks.api.search = async () => [{ kind: "project", id: "a", project_id: "a", title: "Hit", snippet: "" }];
    go("#/search?q=ab");
    await settle();
    answer.resolve(data());
    await settle();
    expect(main.textContent).toContain("Hit");
    expect(main.textContent).not.toContain("Old view");
  });
});
