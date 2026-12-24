// Which tree rows hold work for the signed-in person.

// node -> the last answer for its subtree; a reload brings new node objects, so nothing goes stale
const belowCache = new WeakMap();

const isMine = (ref, me) => ref?.person_id === me;

// a work package whose sub-work packages are all dropped counts as one without any
const isLeaf = (w) => !w.children?.some((c) => c.status !== "dropped");

function isOwn(w, me, reviewIds) {
  if (w.status === "done" || w.status === "dropped") return false;
  if (isLeaf(w) && isMine(w.effective_owner, me)) return true;
  return w.status === "review" && !!reviewIds?.has(w.id);
}

function hasBelow(w, me, reviewIds) {
  if (!w.children?.length) return false;
  const hit = belowCache.get(w);
  if (hit && hit.me === me && hit.reviewIds === reviewIds) return hit.value;
  const value = w.children.some((c) => isOwn(c, me, reviewIds) || hasBelow(c, me, reviewIds));
  belowCache.set(w, { me, reviewIds, value });
  return value;
}

/**
 * "own": this item is work for `me` (an open leaf they own, also by inheritance, or a review that waits for them);
 * "below": such work lies somewhere under it; else null. `me` is a person id or null. `reviewIds` is the set of
 * work packages whose review waits for them, as the server names them.
 */
export function pipFor(w, me, reviewIds) {
  if (!me) return null;
  if (isOwn(w, me, reviewIds)) return "own";
  return hasBelow(w, me, reviewIds) ? "below" : null;
}
