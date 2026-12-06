import { describe, expect, it, vi } from "vitest";
import { MCP_LOGIN_IDLE_TTL_S } from "../src/auth/lifetimes";

const seen = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));

vi.mock("@cloudflare/workers-oauth-provider", () => ({
  OAuthProvider: class {
    constructor(options: Record<string, unknown>) {
      seen.options.push(options);
    }
    fetch(): Promise<Response> {
      return Promise.resolve(new Response("ok"));
    }
  },
}));

describe("MCP login lifetime", () => {
  it("ends a login only after 30 days without use", async () => {
    // the test runtime may hold the worker module already, built with the real library
    vi.resetModules();
    const { default: worker } = await import("../src/index");
    const env = { PUBLIC_URL: "https://tracker.test" } as unknown as Parameters<typeof worker.fetch>[1];
    await worker.fetch(new Request("https://tracker.test/mcp"), env, {} as ExecutionContext);
    expect(MCP_LOGIN_IDLE_TTL_S).toBe(30 * 24 * 3600);
    expect(seen.options.at(-1)?.refreshTokenIdleTTL).toBe(MCP_LOGIN_IDLE_TTL_S);
    // the library defaults stay for the access token and the first refresh token lifetime
    expect(seen.options.at(-1)).not.toHaveProperty("refreshTokenTTL");
    expect(seen.options.at(-1)).not.toHaveProperty("accessTokenTTL");
  });
});
