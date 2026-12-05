// Deep links into a project: `#/p/<projectId>[/<tab>][?wp=<ref>|?ms=<id>][&q=<text>][&inprog=1]`. Pure, no DOM.
// Generated links always name a row by id (work package codes are not unique); a code typed by hand is accepted too.

/** Route segments (decoded) and query of a hash. */
export function parseHash(hash) {
  const raw = String(hash || "").replace(/^#/, "") || "/";
  const [path, query = ""] = raw.split("?");
  return { parts: path.split("/").filter(Boolean).map(decodeURIComponent), params: new URLSearchParams(query) };
}

/** Hash of a project (Overview). */
export const projectLink = (projectId) => `#/p/${encodeURIComponent(projectId)}`;

/** Hash that opens a project at a work package. */
export const wpHash = (projectId, wpId) => `${projectLink(projectId)}?wp=${encodeURIComponent(wpId)}`;

/** Hash that opens a project at a milestone or gate. */
export const msHash = (projectId, msId) => `${projectLink(projectId)}?ms=${encodeURIComponent(msId)}`;

/** The row a link points at ({kind: "wp"|"ms", id}), or null. For "wp" the id may be a code typed by hand. */
export function linkTarget(params) {
  for (const kind of ["wp", "ms"]) {
    const id = params.get(kind);
    if (id) return { kind, id };
  }
  return null;
}

/** Filter state carried by a project hash. */
export const linkFilter = (params) => ({ q: params.get("q") || "", inprog: params.get("inprog") === "1" });

/**
 * The existing row a target means, as {kind, id}, or null. `workpackages` is the flat list of the project's live work
 * packages. A work package is found by id, else by code (case-insensitive) when exactly one work package has it.
 */
export function resolveTarget(target, workpackages, milestones) {
  const { kind } = target;
  const ref = target.id ?? target.code;
  if (!ref) return null;
  if (kind === "ms") return (milestones || []).some((m) => m.id === ref) ? { kind, id: ref } : null;
  if ((workpackages || []).some((w) => w.id === ref)) return { kind: "wp", id: ref };
  const code = String(ref).toLowerCase();
  const hits = (workpackages || []).filter((w) => w.code && String(w.code).toLowerCase() === code);
  return hits.length === 1 ? { kind: "wp", id: hits[0].id } : null;
}
