/**
 * What a value of a custom field is, for each type a field may have (FIELDS-2): what it takes, how it is kept, and what a
 * caller is told of one that isn't. Nothing here reads or writes: `custom-fields.ts` holds the statements.
 *
 * The types are the definition's `type` column (`CUSTOM_FIELD_TYPES`, `src/schema/custom-fields.ts`); a test holds the two
 * lists to each other. A type that isn't in the table is an entity the field points at.
 */
import { z } from 'zod';

/** A value read: as its column keeps it, or what it should have been. */
export type ReadValue<T = unknown> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly takes: string };

export interface CustomFieldValueRow {
  /** The value column's property on the values table; `null` for `options`, whose choices have a table of their own. */
  readonly prop: string | null;
  /** Whether what is sent names options, by key: the ids are looked up. */
  readonly names: 'option' | 'options' | null;
  /** What was sent, as it is kept. Never asked about a value that clears the field ({@link clearsField}). */
  read(sent: unknown): ReadValue;
  /**
   * What a filter was sent, as {@link read} takes it. A query string has only text, and one choice in it is no list. Anything
   * it doesn't know comes back as it is, for `read` to refuse.
   */
  fromQuery(sent: unknown): unknown;
}

export const MAX_TEXT = 10_000;
export const MAX_DIGITS = 100;
export const MAX_CHOICES = 100;
/**
 * How many values one search matches, each option of a list being one. Each is a condition of its own on the page and on its
 * count, and what Postgres takes to plan them grows with their square: 20 are planned in a moment, 100 in seconds.
 */
export const MAX_MATCHES = 20;
/** An option's key is no longer than this (its column's `max_length`), so a longer text names none. */
export const MAX_OPTION_KEY = 255;
/** A JSON number is a double: up to here every decimal comes out of one as it went in. */
const EXACT_DIGITS = 15;

const is = <T>(value: T): ReadValue<T> => ({ ok: true, value });
const takes = (what: string): ReadValue<never> => ({ ok: false, takes: what });

const asSent = (sent: unknown): unknown => sent;
const TRUTH: ReadonlyMap<unknown, boolean> = new Map([['true', true], ['false', false]]);

/**
 * Postgres keeps no zero byte, and half of a surrogate pair is no character: at a text's end it is an error of the driver's,
 * elsewhere it comes back as another one.
 */
export const isStorable = (text: string): boolean => !/[\0\p{Surrogate}]/u.test(text);

const DECIMAL = /^-?\d+(\.\d+)?$/;
const digitsIn = (text: string) => text.replace(/\D/g, '').length;
/** Those that carry something: without the zeros in front, nor a whole number's at the end. */
const significant = (text: string) => digitsIn(text.replace(/^[-0.]+/, '').replace(/^(\d+?)0+$/, '$1'));

function readNumber(sent: unknown): ReadValue {
  if (typeof sent === 'number') {
    const text = String(sent);
    return DECIMAL.test(text) && significant(text) <= EXACT_DIGITS
      ? is(text)
      : takes(`a number; one this long or this large goes as text, "1200.50"`);
  }
  if (typeof sent !== 'string' || !DECIMAL.test(sent)) return takes('a number, as 1200.5 or "1200.50"');
  return digitsIn(sent) <= MAX_DIGITS ? is(sent) : takes(`a number of at most ${MAX_DIGITS} digits`);
}

function readText(sent: unknown): ReadValue {
  if (typeof sent !== 'string') return takes('text');
  if (!isStorable(sent)) return takes('text with no zero byte and no half of a surrogate pair');
  return sent.length <= MAX_TEXT ? is(sent) : takes(`text of at most ${MAX_TEXT} characters`);
}

const DAY = z.iso.date();
const MOMENT = z.iso.datetime({ offset: true });
/** Postgres has no year 0, and a year of five digits is no `date` of ours. */
const yearFits = (year: number) => year >= 1 && year <= 9999;

function readDate(sent: unknown): ReadValue {
  return typeof sent === 'string' && DAY.safeParse(sent).success && yearFits(Number(sent.slice(0, 4))) ? is(sent) : takes('a day, as 2027-03-12');
}

function readMoment(sent: unknown): ReadValue {
  const at = sent instanceof Date ? sent : typeof sent === 'string' && MOMENT.safeParse(sent).success ? new Date(sent) : null;
  // An invalid `Date` has the year NaN, which fits nothing.
  return at !== null && yearFits(at.getUTCFullYear()) ? is(at) : takes('a moment with its offset, as 2027-03-12T09:30:00Z');
}

const isKey = (sent: unknown): sent is string => typeof sent === 'string' && sent !== '';

function readKeys(sent: unknown): ReadValue {
  if (!Array.isArray(sent) || !sent.every(isKey)) return takes('a list of option keys');
  if (new Set(sent).size !== sent.length) return takes('each option once');
  return sent.length <= MAX_CHOICES ? is(sent) : takes(`at most ${MAX_CHOICES} options`);
}

export const CUSTOM_FIELD_VALUES = {
  text: { prop: 'textValue', names: null, read: readText, fromQuery: asSent },
  number: { prop: 'numberValue', names: null, read: readNumber, fromQuery: asSent },
  boolean: {
    prop: 'booleanValue',
    names: null,
    read: (sent) => (typeof sent === 'boolean' ? is(sent) : takes('true or false')),
    fromQuery: (sent) => TRUTH.get(sent) ?? sent,
  },
  date: { prop: 'dateValue', names: null, read: readDate, fromQuery: asSent },
  moment: { prop: 'momentValue', names: null, read: readMoment, fromQuery: asSent },
  option: { prop: 'optionValue', names: 'option', read: (sent) => (isKey(sent) ? is(sent) : takes("an option's key")), fromQuery: asSent },
  options: { prop: null, names: 'options', read: readKeys, fromQuery: (sent) => (isKey(sent) ? [sent] : sent) },
} as const satisfies Record<string, CustomFieldValueRow>;

export type CustomFieldValueType = keyof typeof CUSTOM_FIELD_VALUES;

const GUID = z.guid();

/**
 * A field that points at a row of the entity `type`; `prop` is that entity's value column. An id that is no id and one that
 * names no row of the tenant get the same words.
 */
export const referenceValue = (type: string, prop: string): CustomFieldValueRow & { readonly takes: string } => {
  const what = `the id of a ${type}`;
  return { prop, names: null, takes: what, read: (sent) => (GUID.safeParse(sent).success ? is(sent) : takes(what)), fromQuery: asSent };
};

/** Whether what was sent empties the field, whatever its type: an empty value is no row. */
export const clearsField = (sent: unknown): boolean => sent === null || sent === '' || (Array.isArray(sent) && sent.length === 0);
