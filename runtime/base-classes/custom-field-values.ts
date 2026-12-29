/**
 * What a value of a custom field is, for each type a field may have (FIELDS-2): what it takes, how it is kept, and what a
 * caller is told of one that isn't. Nothing here reads or writes: `custom-fields.ts` holds the statements.
 *
 * The types are the definition's `type` column (`CUSTOM_FIELD_TYPES`, `src/schema/custom-fields.ts`); a test holds the two
 * lists to each other. A type that isn't in the table is an entity the field points at.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

import { DECIMAL, digitsIn, exactDecimal, LONG_NUMBER, MAX_DIGITS, MOMENT_END, requestDay, requestMoment } from '../http/request';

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
  /** The exact match of the value column with what was sent. */
  readonly equals: (value: SQL, sent: SQL) => SQL;
  /**
   * `null` for a type with no order, which takes no range. `takes` is what an end should have been, where that says more
   * than {@link read} does.
   */
  readonly range: { readonly takes?: string } | null;
}

export const MAX_TEXT = 10_000;
export const MAX_CHOICES = 100;
/**
 * How many values one search matches, each option of a list being one. Each is a condition of its own on the page and on its
 * count, and what Postgres takes to plan them grows with their square: 20 are planned in a moment, 100 in seconds.
 */
export const MAX_MATCHES = 20;
/** An option's key is no longer than this (its column's `max_length`), so a longer text names none. */
export const MAX_OPTION_KEY = 255;
const is = <T>(value: T): ReadValue<T> => ({ ok: true, value });
const takes = (what: string): ReadValue<never> => ({ ok: false, takes: what });

const asSent = (sent: unknown): unknown => sent;
const equal = (value: SQL, sent: SQL): SQL => sql`${value} = ${sent}`;
const TRUTH: ReadonlyMap<unknown, boolean> = new Map([['true', true], ['false', false]]);

/**
 * Postgres keeps no zero byte, and half of a surrogate pair is no character: at a text's end it is an error of the driver's,
 * elsewhere it comes back as another one.
 */
export const isStorable = (text: string): boolean => !/[\0\p{Surrogate}]/u.test(text);

function readNumber(sent: unknown): ReadValue {
  if (typeof sent === 'number') {
    const text = exactDecimal(sent);
    return text === null ? takes(LONG_NUMBER) : is(text);
  }
  if (typeof sent !== 'string' || !DECIMAL.test(sent)) return takes('a number, as 1200.5 or "1200.50"');
  return digitsIn(sent) <= MAX_DIGITS ? is(sent) : takes(`a number of at most ${MAX_DIGITS} digits`);
}

function readText(sent: unknown): ReadValue {
  if (typeof sent !== 'string') return takes('text');
  if (!isStorable(sent)) return takes('text with no zero byte and no half of a surrogate pair');
  return sent.length <= MAX_TEXT ? is(sent) : takes(`text of at most ${MAX_TEXT} characters`);
}

/** A day and a moment are what every other request takes for them (DATE-1, `http/request.ts`). */
function readDate(sent: unknown): ReadValue {
  return requestDay.safeParse(sent).success ? is(sent) : takes('a day, as 2027-03-12');
}

function readMoment(sent: unknown): ReadValue {
  const read = requestMoment.safeParse(sent);
  return read.success ? is(read.data) : takes('a moment with its offset, as 2027-03-12T09:30:00Z, in a year from 100 to 9999');
}

const isKey = (sent: unknown): sent is string => typeof sent === 'string' && sent !== '';

function readKeys(sent: unknown): ReadValue {
  if (!Array.isArray(sent) || !sent.every(isKey)) return takes('a list of option keys');
  if (new Set(sent).size !== sent.length) return takes('each option once');
  return sent.length <= MAX_CHOICES ? is(sent) : takes(`at most ${MAX_CHOICES} options`);
}

export const CUSTOM_FIELD_VALUES = {
  text: {
    prop: 'textValue',
    names: null,
    read: readText,
    fromQuery: asSent,
    // The index holds a text's start, or a long one wouldn't fit in it.
    equals: (value, sent) => sql`left(${value}, 100) = left(${sent}, 100) and ${value} = ${sent}`,
    range: null,
  },
  number: { prop: 'numberValue', names: null, read: readNumber, fromQuery: asSent, equals: equal, range: {} },
  boolean: {
    prop: 'booleanValue',
    names: null,
    read: (sent) => (typeof sent === 'boolean' ? is(sent) : takes('true or false')),
    fromQuery: (sent) => TRUTH.get(sent) ?? sent,
    equals: equal,
    range: null,
  },
  date: { prop: 'dateValue', names: null, read: readDate, fromQuery: asSent, equals: equal, range: {} },
  moment: {
    prop: 'momentValue',
    names: null,
    read: readMoment,
    fromQuery: asSent,
    equals: equal,
    range: { takes: MOMENT_END },
  },
  option: { prop: 'optionValue', names: 'option', read: (sent) => (isKey(sent) ? is(sent) : takes("an option's key")), fromQuery: asSent, equals: equal, range: null },
  options: { prop: null, names: 'options', read: readKeys, fromQuery: (sent) => (isKey(sent) ? [sent] : sent), equals: equal, range: null },
} as const satisfies Record<string, CustomFieldValueRow>;

export type CustomFieldValueType = keyof typeof CUSTOM_FIELD_VALUES;

const GUID = z.guid();

/**
 * A field that points at a row of the entity `type`; `prop` is that entity's value column. An id that is no id and one that
 * names no row of the tenant get the same words.
 */
export const referenceValue = (type: string, prop: string): CustomFieldValueRow & { readonly takes: string } => {
  const what = `the id of a ${type}`;
  return { prop, names: null, takes: what, read: (sent) => (GUID.safeParse(sent).success ? is(sent) : takes(what)), fromQuery: asSent, equals: equal, range: null };
};

/** Whether what was sent empties the field, whatever its type: an empty value is no row. */
export const clearsField = (sent: unknown): boolean => sent === null || sent === '' || (Array.isArray(sent) && sent.length === 0);
