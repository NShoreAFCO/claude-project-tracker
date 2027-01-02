// Who did it, for event lists, documents and the trash: the person first, the client they used second.
// actorText in src/data/actor.ts is the same rule for the text agents read; a test feeds both the same cases.
import { t } from "./i18n.js";

/**
 * "Jane Doe · via Claude Code" for an MCP client, "Jane Doe" for the dashboard. The session hook, the webhook and the
 * system keep their technical name, also behind a person. Without a person it is the technical name alone.
 * Rows that are not events give the two values themselves: { actor: d.updated_by, person_name: d.updated_by_person_name }.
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
