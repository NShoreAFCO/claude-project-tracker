// Which tree rows hold work for the signed-in person.

// node -> the last answer for its subtree; a reload brings new node objects, so nothing goes stale
const belowCache = new WeakMap();

const isMine = (ref, me) => ref?.person_id === me;

function isOwn(w, me, project) {
  if (w.status === "done" || w.status === "dropped") return false;
  if (!w.children?.length && isMine(w.effective_owner, me)) return true;
  if (w.status !== "review") return false;
  if (w.reviewer?.person_id) return isMine(w.reviewer, me);
  return isMine(project?.owner, me) || isMine(project?.decision_maker, me);
}

function hasBelow(w, me, project) {
  if (!w.children?.length) return false;
  const hit = belowCache.get(w);
  if (hit && hit.me === me && hit.project === project) return hit.value;
  const value = w.children.some((c) => isOwn(c, me, project) || hasBelow(c, me, project));
  belowCache.set(w, { me, project, value });
  return value;
}

/**
 * "own": this item is work for `me` (an open leaf they own, also by inheritance, or a review that waits for them);
 * "below": such work lies somewhere under it; else null. `me` is a person id or null.
 */
export function pipFor(w, me, project) {
  if (!me) return null;
  if (isOwn(w, me, project)) return "own";
  return hasBelow(w, me, project) ? "below" : null;
}
