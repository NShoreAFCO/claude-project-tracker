import type { ProjectRow, WorkpackageRow } from "../types";
import { barCategory, effectiveCategories, isHuman } from "./categories";
import { parseJsonArray } from "./util";

const round1 = (n: number): number => Math.round(n * 10) / 10;

/**
 * The weighted tree walk. A work package without non-dropped children takes `leaf`; a parent takes the weighted
 * mean of its children (`leaf` of itself if their weights sum to 0). A null value is left out, weight included,
 * and a parent with only null children is null.
 */
function rollUp<L extends number | null>(wps: WorkpackageRow[], leaf: (w: WorkpackageRow) => L): Map<string, number | L> {
  const byId = new Map(wps.map((w) => [w.id, w]));
  const children = new Map<string, WorkpackageRow[]>();
  for (const w of wps) {
    if (w.parent_id && byId.has(w.parent_id)) {
      const list = children.get(w.parent_id) ?? [];
      list.push(w);
      children.set(w.parent_id, list);
    }
  }

  const result = new Map<string, number | L>();
  const visiting = new Set<string>();

  const visit = (w: WorkpackageRow): number | L => {
    const cached = result.get(w.id);
    if (cached !== undefined) return cached;
    if (visiting.has(w.id)) return leaf(w); // cycle guard: treat as leaf
    visiting.add(w.id);
    const kids = (children.get(w.id) ?? []).filter((c) => c.status !== "dropped");
    let value: number | L;
    if (!kids.length) {
      value = leaf(w);
    } else {
      const values = kids.map((c) => ({ value: visit(c), weight: c.weight }));
      // only a null leaf value can make every child null
      value = values.every((v) => v.value === null) ? (null as L) : (weightedMean(values) ?? leaf(w));
    }
    visiting.delete(w.id);
    if (value !== null) value = round1(value);
    result.set(w.id, value);
    return value;
  };

  for (const w of wps) visit(w);
  return result;
}

/** Weighted mean of the non-null values; null when their weights sum to 0. */
function weightedMean(items: Array<{ value: number | null; weight: number }>): number | null {
  let sum = 0;
  let weight = 0;
  for (const i of items) {
    if (i.value === null) continue;
    sum += i.value * i.weight;
    weight += i.weight;
  }
  return weight > 0 ? sum / weight : null;
}

/** Top-level, non-dropped work packages: what a project percentage averages. */
function topLevel(wps: WorkpackageRow[]): WorkpackageRow[] {
  const ids = new Set(wps.map((w) => w.id));
  return wps.filter((w) => (!w.parent_id || !ids.has(w.parent_id)) && w.status !== "dropped");
}

/**
 * Effective progress (0..100) per work package. Leaves use their own progress ('done' counts as 100);
 * parents use the weighted mean of their non-dropped children (own progress if all children are dropped).
 */
export function computeWpProgress(wps: WorkpackageRow[]): Map<string, number> {
  return rollUp<number>(wps, (w) => (w.status === "done" ? 100 : w.progress));
}

/** Project progress: manual value, or weighted mean of top-level, non-dropped work packages. */
export function computeProjectProgress(project: Pick<ProjectRow, "progress_mode" | "progress_manual">, wps: WorkpackageRow[]): number {
  if (project.progress_mode === "manual") return round1(project.progress_manual ?? 0);
  const eff = computeWpProgress(wps);
  const mean = weightedMean(topLevel(wps).map((w) => ({ value: eff.get(w.id) ?? 0, weight: w.weight })));
  return mean === null ? 0 : round1(mean);
}

/**
 * Where progress should be on `today` (YYYY-MM-DD): the same weighting with each leaf at 100 when its end date is
 * before today, else 0. Leaves without an end date are left out. Null when nothing is dated or progress is manual.
 */
export function progressPlan(
  wps: WorkpackageRow[],
  today: string,
  mode: ProjectRow["progress_mode"] = "derived",
): number | null {
  if (mode === "manual") return null;
  const plan = rollUp<number | null>(wps, (w) => (w.end_date ? (w.end_date < today ? 100 : 0) : null));
  const mean = weightedMean(topLevel(wps).map((w) => ({ value: plan.get(w.id) ?? null, weight: w.weight })));
  return mean === null ? null : round1(mean);
}

export type WpNode<T extends WorkpackageRow> = T & {
  effective_progress: number;
  effective_category: string | null;
  is_human: boolean;
  locked: boolean;
  bar_category: string | null;
  depends_ids: string[];
  children: WpNode<T>[];
};

export type WpCounts = { open: number; in_progress: number; in_review: number; waiting_blocked: number; done: number };

/**
 * Leaf WPs (no children) by state (spec F3 card counts): open = todo, in_progress = doing, in_review = review,
 * waiting_blocked = waiting + blocked, done; dropped is not counted.
 */
export function leafCounts(wps: WorkpackageRow[]): WpCounts {
  const parents = new Set(wps.filter((w) => w.parent_id && w.parent_id !== w.id).map((w) => w.parent_id));
  const out = { open: 0, in_progress: 0, in_review: 0, waiting_blocked: 0, done: 0 };
  for (const w of wps) {
    if (parents.has(w.id)) continue;
    if (w.status === "done") out.done++;
    else if (w.status === "doing") out.in_progress++;
    else if (w.status === "review") out.in_review++;
    else if (w.status === "waiting" || w.status === "blocked") out.waiting_blocked++;
    else if (w.status === "todo") out.open++;
  }
  return out;
}

/** Nested tree (top-level first), children sorted by sort, then title. `locked` = WPs unlocked by a not-yet-reached milestone. */
export function buildWpTree<T extends WorkpackageRow>(wps: T[], opts: { locked?: Set<string> } = {}): WpNode<T>[] {
  const eff = computeWpProgress(wps);
  const cats = effectiveCategories(wps);
  const kidsOf = new Map<string, T[]>();
  for (const w of wps) if (w.parent_id) kidsOf.set(w.parent_id, [...(kidsOf.get(w.parent_id) ?? []), w]);
  const nodes = new Map<string, WpNode<T>>(
    wps.map((w) => [
      w.id,
      {
        ...w,
        effective_progress: eff.get(w.id) ?? 0,
        effective_category: cats.get(w.id) ?? null,
        is_human: isHuman(w, cats.get(w.id) ?? null),
        locked: opts.locked?.has(w.id) ?? false,
        bar_category: barCategory(w, kidsOf.get(w.id) ?? [], cats),
        depends_ids: parseJsonArray(w.depends_on),
        children: [],
      },
    ]),
  );
  const roots: WpNode<T>[] = [];
  for (const n of nodes.values()) {
    const parent = n.parent_id ? nodes.get(n.parent_id) : undefined;
    if (parent && parent !== n) parent.children.push(n);
    else roots.push(n);
  }
  const order = (a: WpNode<T>, b: WpNode<T>) => a.sort - b.sort || a.title.localeCompare(b.title);
  const sortRec = (list: WpNode<T>[], seen = new Set<string>()) => {
    list.sort(order);
    for (const n of list) {
      if (seen.has(n.id)) {
        n.children = [];
        continue;
      }
      seen.add(n.id);
      sortRec(n.children, seen);
    }
  };
  sortRec(roots);
  return roots;
}

export type ProgressBasis = {
  mode: "derived" | "manual";
  done: number;
  total: number;
  weighted_percent: number;
  reason: string | null;
};

export function progressBasis(
  project: Pick<ProjectRow, "progress_mode" | "progress_manual" | "progress_manual_reason">,
  wps: WorkpackageRow[],
): ProgressBasis {
  const parentIds = new Set(wps.map((wp) => wp.parent_id).filter((id): id is string => id !== null));

  const leaves = wps.filter((wp) => !parentIds.has(wp.id) && wp.status !== "dropped");

  return {
    mode: project.progress_mode,
    done: leaves.filter((wp) => wp.status === "done").length,
    total: leaves.length,
    weighted_percent: computeProjectProgress({ progress_mode: "derived", progress_manual: null }, wps),
    reason: project.progress_manual_reason ?? null,
  };
}
