/**
 * The words a filter asks a range in: `from` and `to` include the value, `over` and `under` leave it out. Whatever names one
 * of them reads it here: the query string, the schema, the refusals, the statements and the API document. It imports
 * nothing, so codegen reads it too.
 */

export interface RangeWordRow {
  /** Which end of the range it sets. A range takes one word for each. */
  readonly end: 'lower' | 'upper';
  /** Whether a record with exactly this value is in the range. */
  readonly includes: boolean;
  readonly operator: '>=' | '<=' | '>' | '<';
  /** What it keeps, for a person. */
  readonly says: string;
}

export const RANGE_WORDS = {
  from: { end: 'lower', includes: true, operator: '>=', says: 'this or more' },
  to: { end: 'upper', includes: true, operator: '<=', says: 'this or less' },
  over: { end: 'lower', includes: false, operator: '>', says: 'more than this' },
  under: { end: 'upper', includes: false, operator: '<', says: 'less than this' },
} as const satisfies Record<string, RangeWordRow>;

export type RangeWord = keyof typeof RANGE_WORDS;

/** A value to match, or a range of it. */
export type Ranged<T> = T | Partial<Record<RangeWord, T>>;

const words = Object.keys(RANGE_WORDS) as RangeWord[];
const quoted = (word: string) => `'${word.length > 80 ? `${word.slice(0, 80)}…` : word}'`;

/** `from, to, over and under`. */
export const RANGE_WORD_LIST = `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;

const thoseThat = (includes: boolean) => words.filter((word) => RANGE_WORDS[word].includes === includes).join(' and ');

/** `from and to include the value, over and under leave it out`. */
export const RANGE_ENDS = `${thoseThat(true)} include the value, ${thoseThat(false)} leave it out`;

/** A filter written as an object is a range; a list, a `Date` and anything else is a value. */
export function isRange(sent: unknown): sent is Readonly<Record<string, unknown>> {
  if (typeof sent !== 'object' || sent === null) return false;
  const made: unknown = Object.getPrototypeOf(sent);
  return made === Object.prototype || made === null;
}

/** The ends a range asks for, and what is wrong with the words it asks them in. One that is `undefined` isn't there. */
export function readRangeWords(sent: Readonly<Record<string, unknown>>): {
  readonly ends: ReadonlyArray<readonly [RangeWord, unknown]>;
  readonly wrong: readonly string[];
} {
  const asked = Object.entries(sent).filter(([, value]) => value !== undefined);
  const ends = asked.filter((one): one is [RangeWord, unknown] => Object.hasOwn(RANGE_WORDS, one[0]));
  const wrong: string[] = [];
  if (asked.length === 0) wrong.push(`This range is empty: it takes ${RANGE_WORD_LIST}.`);
  const [first, ...more] = asked.filter(([word]) => !Object.hasOwn(RANGE_WORDS, word)).map(([word]) => quoted(word));
  if (first !== undefined) wrong.push(`A range has no ${more.length === 0 ? first : `${first} and ${more.length} more`}: it takes ${RANGE_WORD_LIST}.`);
  for (const end of ['lower', 'upper'] as const) {
    const same = ends.filter(([word]) => RANGE_WORDS[word].end === end).map(([word]) => quoted(word));
    if (same.length > 1) wrong.push(`A range takes ${same.join(' or ')}, not both.`);
  }
  return { ends, wrong };
}
