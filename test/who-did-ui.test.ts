// Who did it in the document list, the document history, the conflict view and the trash: person first, client second.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, FEl, installFakeDom, type FDoc } from "./fake-dom";

const api = vi.hoisted(() => ({
  contextList: vi.fn(),
  contextGet: vi.fn(),
  contextRevisions: vi.fn(),
  contextReplace: vi.fn(),
  trash: vi.fn(),
  bundleUrl: () => "#",
}));
vi.mock("../public/js/api.js", async (orig) => ({ ...(await orig<object>()), api }));

let doc: FDoc;
let context: any;
let trash: any;
const at = "2027-01-01T10:00:00Z";
const ctxDoc = (o: object) => ({
  id: "d1", project_id: "p", title: "Doc", source: "claude", bytes: 10, version: 3, pinned: 0, sort: 0, status: "released",
  updated_at: at, updated_by: "mcp:Claude Code", released_at: at, released_by: "user:a@example.com", content_md: "x", ...o,
});
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(async () => {
  doc = installFakeDom();
  (FEl.prototype as any).showModal = function (this: FEl) {
    this.attrs.set("open", "");
  };
  // @ts-expect-error plain browser module without types
  context = await import("../public/js/context.js");
  // @ts-expect-error plain browser module without types
  trash = await import("../public/js/trash.js");
});

describe("documents", () => {
  const list = async (d: object) => {
    api.contextList.mockResolvedValue([ctxDoc(d)]);
    const host = doc.createElement("div");
    const detail = { project: { id: "p", title: "P" }, workpackages: [], branches: [] };
    await context.renderContextPanel(host, { detail, owner: { owner_kind: "project", owner_id: "p" }, onOwner() {} });
    return host.querySelector("li.ctx-item")!.querySelectorAll("div.sub").map((x) => x.textContent);
  };

  it("list: updated and released", async () => {
    const [updated, released] = await list({ updated_by_person_name: "Jane Doe", released_by_person_name: "John Roe" });
    expect(updated).toContain("Jane Doe · via Claude Code");
    expect(released).toContain("John Roe");
    expect(released).not.toContain("a@example.com");
  });

  it("list: rows without a person look as before", async () => {
    const [updated, released] = await list({ updated_by_person_name: null, released_by_person_name: null });
    expect(updated).toContain("mcp:Claude Code");
    expect(released).toContain("user:a@example.com");
  });

  it("history", async () => {
    api.contextGet.mockResolvedValue(ctxDoc({}));
    api.contextRevisions.mockResolvedValue([
      { id: 2, version: 2, changed_at: at, changed_by: "mcp:Claude Code", changed_by_person_name: "Jane Doe", bytes: 5 },
      { id: 1, version: 1, changed_at: at, changed_by: "mcp:Claude Code", changed_by_person_name: null, bytes: 5 },
    ]);
    await context.openHistory("d1");
    const rows = doc.querySelectorAll("li").map((x) => x.textContent);
    expect(rows[0]).toContain(" · Jane Doe · via Claude Code · ");
    expect(rows[1]).toContain(" · mcp:Claude Code · ");
  });

  it("conflict view", async () => {
    api.contextGet.mockResolvedValue(ctxDoc({}));
    const current = ctxDoc({ version: 4, updated_by_person_name: "Jane Doe" });
    api.contextReplace.mockRejectedValue(Object.assign(new Error("version conflict"), { isConflict: true, body: { current } }));
    await context.openEditor("d1");
    const save = doc.querySelectorAll("button").find((b) => b.textContent === "Save")!;
    dispatch(doc, save, "click");
    await flush();
    expect(doc.body.textContent).toContain("Doc · v4 · Jane Doe · via Claude Code");
  });
});

describe("trash", () => {
  it("names the person, or the client alone", async () => {
    const item = { kind: "project", title: "T", project_id: null, deleted_at: at, deleted_by: "mcp:Claude Code", children: 0 };
    api.trash.mockResolvedValue([
      { ...item, id: "a", deleted_by_person_name: "Jane Doe" },
      { ...item, id: "b", deleted_by_person_name: null },
    ]);
    const main = doc.createElement("main");
    doc.body.append(main);
    await trash.renderTrash(main);
    const text = main.querySelectorAll("div.meta").map((x) => x.textContent);
    expect(text).toContain("Jane Doe · via Claude Code");
    expect(text).toContain("mcp:Claude Code");
  });
});
