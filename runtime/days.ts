/**
 * A day with no time (a `type: date` field) as a caller reads it: `2027-03-12`, never a moment, which a browser west of
 * Greenwich would show as the day before. The column holds a JavaScript `Date` at midnight UTC, so a way in that would
 * send it as a moment writes the day instead. A value already written as a day is left as it is. Framework-free.
 */

/** Per table: its fields that are a day, and its relations that lead to one (`src/derived/api/days.ts`). */
export interface DayMap {
  readonly [table: string]: { readonly days: readonly string[]; readonly relations: Readonly<Record<string, string>> };
}

const day = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(day);
  return value instanceof Date ? value.toISOString().slice(0, 10) : value;
};

/** A row of `table` (or a list of them, or no row) with each day written as one, through every relation it carries. */
export function withDays(map: DayMap, table: string, value: unknown): unknown {
  const at = map[table];
  if (at === undefined || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((row) => withDays(map, table, row));
  const row = value as Readonly<Record<string, unknown>>;
  const written = { ...row };
  for (const field of at.days) if (field in row) written[field] = day(row[field]);
  for (const [key, target] of Object.entries(at.relations)) if (key in row) written[key] = withDays(map, target, row[key]);
  return written;
}

/** A page of them: `withDays` on its `items`. */
export function pageWithDays(map: DayMap, table: string, page: unknown): unknown {
  if (map[table] === undefined || page === null || typeof page !== 'object') return page;
  return { ...page, items: withDays(map, table, (page as { items?: unknown }).items) };
}
