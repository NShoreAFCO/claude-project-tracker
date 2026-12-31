// Who did it, for event lists: the person first, the client they used second.
import { t } from "./i18n.js";

/**
 * "Jane Doe · via Claude Code" for an MCP client, "Jane Doe" for the dashboard. The session hook, the webhook and the
 * system keep their technical name, also behind a person. Without a person it is the technical name alone.
 */
export function whoDid(e) {
  const actor = e.actor || "";
  if (!e.person_name) return actor;
  if (!actor || actor.startsWith("user:")) return e.person_name;
  const mcp = actor.startsWith("mcp:") ? actor.slice(4) : null;
  // mcp:client is what the server stores for a client that gives no name
  const client = mcp === null ? actor : mcp === "client" ? "MCP" : mcp;
  return t("whoVia", { person: e.person_name, client });
}
