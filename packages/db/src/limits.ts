/**
 * How many rows a list gives: a whole number from 1 to `max`. SQLite reads a negative limit as "all of
 * them", and these numbers may come from the address of a public request.
 */
export const rows = (asked: number | undefined, usual: number, max = 200): number =>
  Math.min(Math.max(Math.trunc(asked ?? usual) || usual, 1), max)

/** Where a list starts: never before its first row. */
export const from = (asked: number | undefined): number => Math.max(Math.trunc(asked ?? 0) || 0, 0)
