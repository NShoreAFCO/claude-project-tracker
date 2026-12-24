/**
 * Paused: a work package that is `waiting` with a check-back date after today (UTC). It is not late until that day;
 * on the day itself the usual rule counts again. Milestones, gates and target dates are never paused.
 * The dashboard has the same rule in `public/js/lateness.js`; one table of cases tests all forms.
 */

/** SQL condition (1 or 0, never NULL) on a workpackage row with this alias. Binds today (YYYY-MM-DD) once. */
export const pausedSql = (alias: string): string =>
  `(${alias}.status = 'waiting' AND ${alias}.waiting_until IS NOT NULL AND ${alias}.waiting_until > ?)`;

/** The same rule for a row in memory. */
export const isPaused = (row: { status: string; waiting_until?: string | null }, today: string): boolean =>
  row.status === "waiting" && !!row.waiting_until && row.waiting_until > today;
