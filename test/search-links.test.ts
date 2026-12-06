// Search results: work package and milestone hits link to their row; project and context document hits open the dialog.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, installFakeDom, type FDoc, type FEl } from "./fake-dom";

const mocks = vi.hoisted(() => ({ search: vi.fn(), openProject: vi.fn() }));
vi.mock("../public/js/api.js", () => ({
  api: { search: mocks.search, projects: async () => [], persons: async () => [], inboxCount: async () => ({ open: 0 }) },
}));
vi.mock("../public/js/project.js", () => ({
  openProject: mocks.openProject,
  tabFromSegment: () => "overview",
  dialogUnderlay: () => ({ renderGrid: false, closeTo: "#/" }),
  viewHashFor: (hash: string) => hash,
}));
vi.mock("../public/js/access.js", () => ({ loadMe: async () => null, getVersion: () => null, POLICY: { locales: ["en", "de"] } }));
vi.mock("../public/js/userbar.js", () => ({ renderUserBar: () => {} }));
vi.mock("../public/js/portfolio.js", () => ({ renderUpcoming: async () => {}, loadSummary: async () => null }));
vi.mock("../public/js/sidebar.js", () => ({
  sidebarModel: () => ({}),
  renderSidebar: () => {},
  createDrawer: () => ({ close: () => {} }),
  goHome: () => {},
}));

const HITS = [
  { kind: "workpackage", id: "w 1", project_id: "a", title: "Work", snippet: "s" },
  { kind: "milestone", id: "m1", project_id: "a", title: "Mile", snippet: "s" },
  { kind: "project", id: "a", project_id: "a", title: "Proj", snippet: "s" },
  { kind: "context_doc", id: "d1", project_id: "a", title: "Doc", snippet: "s" },
];

describe("search results", () => {
  let doc: FDoc;
  let main: FEl;

  beforeEach(async () => {
    vi.resetModules();
    mocks.openProject.mockReset();
    mocks.search.mockReset().mockResolvedValue(HITS);
    doc = installFakeDom();
    for (const id of ["logo", "favicon", "main", "nav", "nav-toggle", "search", "userbar", "home", "app-title"]) {
      const el = doc.createElement(id === "main" ? "main" : "div");
      el.id = id;
      doc.body.append(el);
    }
    main = doc.getElementById("main")!;
    const g = globalThis as any;
    g.location = { hash: "#/search?q=ab", hostname: "localhost" };
    g.window = { addEventListener: () => {} };
    // @ts-expect-error plain browser module without types
    await import("../public/js/app.js");
    await vi.waitFor(() => expect(main.querySelectorAll("li")).toHaveLength(HITS.length));
  });

  it("links work package and milestone hits to their row, without a click handler", () => {
    const links = main.querySelectorAll("a.linkbtn");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["#/p/a?wp=w%201", "#/p/a?ms=m1"]);
    expect(links.map((a) => a.listenerCount("click"))).toEqual([0, 0]);
  });

  it("labels every kind, milestones included", () => {
    expect(main.querySelectorAll("span.who").map((s) => s.textContent)).toEqual(["Work package", "Milestone", "Project", "Context"]);
  });

  it("keeps project and context document hits as before", () => {
    const [project, contextDoc] = main.querySelectorAll("button.linkbtn");
    dispatch(doc, project, "click");
    dispatch(doc, contextDoc, "click");
    expect(mocks.openProject.mock.calls).toEqual([
      ["a", {}],
      ["a", { tab: "context", openDoc: "d1" }],
    ]);
  });
});
