/**
 * The condition of a search's filter on a column: the value itself, or a range of it (`filter-ranges.ts`). Framework-free.
 */
import { and, eq, sql, type Column, type SQL } from 'drizzle-orm';

import { InvalidInputError } from '../validation-error';
import { isRange, RANGE_WORDS, type Ranged, type RangeWord, readRangeWords } from './filter-ranges';

export const compareRange = (word: RangeWord, value: SQL, sent: SQL): SQL => sql`${value} ${sql.raw(RANGE_WORDS[word].operator)} ${sent}`;

export function columnFilter<C extends Column>(column: C, sent: Ranged<C['_']['data']>): SQL {
  // An exact moment is the range from it to it.
  const asked: unknown = sent instanceof Date ? { from: sent, to: sent } : sent;
  if (!isRange(asked)) return eq(column, asked);
  const { ends, wrong } = readRangeWords(asked);
  // A request's schema has said this already; this is for the app's own call, where a condition left out matches every row.
  if (wrong.length > 0) throw new InvalidInputError(wrong.map((message) => ({ path: [column.name], code: 'invalid_value', message })));
  return and(...ends.map(([word, end]) => bound(column, word, end)))!;
}

/** How an end of moments is compared: where it starts is in, and where it stops is not. */
const BY_MILLISECOND = { lower: '>=', upper: '<' } as const;

/**
 * One end of a column's range, bound as the column's own value, as `eq` does: a number with more places than the column
 * holds is not rounded. A `Date` stands for its whole millisecond: an answer shows no more, and the column may hold
 * microseconds. So an end that takes it in from above, or leaves it out from below, is one millisecond on. The database
 * adds it, so that the last moment of the year 9999 still has a next one.
 */
function bound(column: Column, word: RangeWord, end: unknown): SQL {
  const sent = sql`${sql.param(end, column)}`;
  if (!(end instanceof Date)) return compareRange(word, sql`${column}`, sent);
  const { end: side, includes } = RANGE_WORDS[word];
  const next = (side === 'upper') === includes;
  // The parameter needs a type to be added to: the column's, without a precision that would round it.
  const at = next ? sql`cast(${sent} as ${sql.raw(column.getSQLType().replace(/ ?\(\d+\)/, ''))}) + interval '1 millisecond'` : sent;
  return sql`${column} ${sql.raw(BY_MILLISECOND[side])} ${at}`;
}
