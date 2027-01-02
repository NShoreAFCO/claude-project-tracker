/** Who did it, in text for agents: the person first, the client second. The dashboard's whoDid (public/js/actor.js) follows the same rule. */

/** One line: line breaks (also U+2028 and U+2029), control characters and runs of spaces become one space. */
const oneLine = (s: string): string => s.replace(/[\s\p{Cc}]+/gu, " ").trim();

/**
 * "Jane Doe via Claude Code" for an MCP client, "Jane Doe" for the dashboard, "Jane Doe via hook:claude-code" for other
 * technical names. Without a person (none stored, or purged) the client name alone. Always English, always one line.
 */
export function actorText(actor: string, personName: string | null | undefined): string {
  const name = oneLine(personName ?? "");
  if (!name) return actor;
  if (!actor || actor.startsWith("user:")) return name;
  const mcp = actor.startsWith("mcp:") ? actor.slice(4) : null;
  // mcp:client is what the server stores for a client that gives no name
  return `${name} via ${mcp === null ? actor : mcp === "client" ? "MCP" : mcp}`;
}

/**
 * SQL for the name of the person whose id is in `column` (give it with its table or alias); persons in the trash
 * included, null once purged. A scalar subquery works like a LEFT JOIN on the primary key, but adds no second table whose column
 * names clash with those of the query around it.
 */
export const personNameSql = (column: string): string => `(SELECT pn.name FROM person pn WHERE pn.id = ${column})`;

/** The current name of a person, trash included; null for no id or a purged person. */
export async function personNameById(db: D1Database, id: string | null): Promise<string | null> {
  if (!id) return null;
  return (await db.prepare("SELECT name FROM person WHERE id = ?").bind(id).first<{ name: string }>())?.name ?? null;
}
