// Who did it: the person first, the client second (activity log, inbox, My work).
import { beforeAll, describe, expect, it } from "vitest";
import { installFakeDom, type FEl } from "./fake-dom";
import { actorText } from "../src/data/actor";

type Ev = { actor: string; person_name?: string | null };
let whoDid: (e: Ev) => string;
let eventItem: (e: unknown) => FEl;
let setLocale: (l: string) => void;

beforeAll(async () => {
  installFakeDom();
  // @ts-expect-error plain browser module without types
  ({ whoDid } = (await import("../public/js/actor.js")) as never);
  // @ts-expect-error plain browser module without types
  ({ eventItem } = (await import("../public/js/project.js")) as never);
  // @ts-expect-error plain browser module without types
  ({ setLocale } = (await import("../public/js/i18n.js")) as never);
});

describe("whoDid", () => {
  it.each([
    ["an MCP client", { actor: "mcp:Claude Code", person_name: "Jane Doe" }, "Jane Doe · via Claude Code"],
    ["an MCP client without a name", { actor: "mcp:client", person_name: "Jane Doe" }, "Jane Doe · via MCP"],
    ["the dashboard", { actor: "user:user@example.com", person_name: "Jane Doe" }, "Jane Doe"],
    ["the session hook on behalf of a person", { actor: "hook:claude-code", person_name: "Jane Doe" }, "Jane Doe · via hook:claude-code"],
    ["the session hook", { actor: "hook:claude-code", person_name: null }, "hook:claude-code"],
    ["the webhook", { actor: "webhook:github", person_name: null }, "webhook:github"],
    ["the system", { actor: "system" }, "system"],
    ["an older MCP entry without a person", { actor: "mcp:Claude Code", person_name: null }, "mcp:Claude Code"],
  ])("names %s, in the dashboard and in text for agents", (_what, event: Ev, text) => {
    expect(whoDid(event)).toBe(text);
    // the same rule; only the separator differs
    expect(actorText(event.actor, event.person_name)).toBe(text.replace(" · via ", " via "));
  });

  it("tells two users of the same client apart", () => {
    const by = (person_name: string) => whoDid({ actor: "mcp:Claude Code", person_name });
    expect(by("Jane Doe")).not.toBe(by("John Roe"));
  });

  it("speaks German", () => {
    setLocale("de");
    try {
      expect(whoDid({ actor: "mcp:Claude Code", person_name: "Jane Doe" })).toBe("Jane Doe · über Claude Code");
    } finally {
      setLocale("en");
    }
  });
});

describe("actorText", () => {
  it("keeps a name on one line", () => {
    const breaks = ["\n", "\r\n", "\u2028", "\u2029", "\u0085", "\t", "\u0000", "\u001b", "   ", "\n\n ## "];
    for (const b of breaks) expect(actorText("user:a@example.com", `Jane${b}Doe`)).toMatch(/^Jane (## )?Doe$/);
    expect(actorText("mcp:Claude Code", "  Jane Doe\n")).toBe("Jane Doe via Claude Code");
  });

  it("a name of nothing but breaks counts as none", () => {
    expect(actorText("mcp:Claude Code", "\n \u2028")).toBe("mcp:Claude Code");
  });

  it("stays English", () => {
    setLocale("de");
    try {
      expect(actorText("mcp:Claude Code", "Jane Doe")).toBe("Jane Doe via Claude Code");
    } finally {
      setLocale("en");
    }
  });
});

describe("activity log", () => {
  it("shows the person and the client", () => {
    const li = eventItem({
      id: 1,
      ts: "2026-01-01T00:00:00Z",
      actor: "mcp:Claude Code",
      person_name: "Jane Doe",
      entity: "project",
      action: "update",
      summary: "x",
    });
    expect(li.querySelector("span.who")!.textContent).toBe("Jane Doe · via Claude Code");
  });
});
