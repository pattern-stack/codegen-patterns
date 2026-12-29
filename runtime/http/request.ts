/**
 * What a request may hold (HTTP-1, `docs/specs/HTTP-1.md`): the keys its route takes, and no other. A key nothing reads
 * is refused by name, because an answer that ignored it looks like the one that was asked for. Framework-free.
 *
 * The refusal is the schema's, and a command's input is that schema, so a call that isn't HTTP (tRPC, MCP, a CLI) refuses
 * the same key in the same words. They name no route, so they hold wherever the call came from.
 */
import { z } from 'zod';

const quoted = (keys: readonly string[]): string => keys.map((key) => `'${key}'`).join(', ');

/**
 * The words of a refused key. What the request takes is read from the schema that refuses, so it stays right on one made
 * from another (`.omit()`, `.partial()`, `.extend()`). Any other mistake keeps Zod's words.
 */
function refuseUnknownKeys(filters: readonly string[]): z.core.$ZodErrorMap {
  return (issue) => {
    if (issue.code !== 'unrecognized_keys') return undefined;
    const { shape } = (issue.inst as unknown as z.ZodObject)._zod.def;
    const takes = Object.keys(shape);
    return (
      `Unknown ${quoted(issue.keys)}. This request takes ${takes.length > 0 ? takes.join(', ') : 'no keys'}.` +
      (filters.length > 0 ? ` Its filters are on its search: ${filters.join(', ')}.` : '')
    );
  };
}

/** A request's schema: `keys`, and any other key is refused by name. `filters`: what a list's own search filters by. */
export function requestSchema<S extends z.ZodRawShape>(keys: S, filters: readonly string[] = []): z.ZodObject<S, z.core.$strict> {
  return z.strictObject(keys, { error: refuseUnknownKeys(filters) });
}

/** What a body that isn't JSON is answered with. */
export const NOT_JSON = 'Send the body as JSON, with the header content-type: application/json.';

/**
 * Whether a body can be read: nothing was sent, or it says it is `application/json` (a charset is fine). A body without
 * the header (`fetch` sends text as `text/plain`) was read as `{}`, which means that nothing was asked.
 */
export function isJsonBody(contentType: string | undefined, empty: boolean): boolean {
  return empty || (contentType ?? '').split(';')[0]!.trim().toLowerCase() === 'application/json';
}

const DAY = 'expected a day, as 2027-03-12';
const MOMENT = 'expected a moment with its zone, as 2027-03-12T09:30:00Z';
/** What an end of a moments' range should have been: a day alone says no moment, as where it begins depends on the zone. */
export const MOMENT_END = 'a moment with its zone, as 2027-03-01T00:00:00-05:00, in a year from 100 to 9999';
const WALL_CLOCK = 'expected a time with no zone, as 2027-03-12T09:30:00';
/**
 * The years a moment or a wall-clock time may be in. Under 100 the database stores it and Drizzle reads it back in another
 * century (year 1 as 2001), and past 9999 it has no ISO text. A day is text from end to end and keeps its years.
 */
const YEARS =
  'in a year from 100 to 9999 ("0001-01-01" is what some languages send for "not set": leave the field out or send null)';

function inYears(at: Date, ctx: z.RefinementCtx, form: string): Date {
  const year = at.getUTCFullYear();
  if (year >= 100 && year <= 9999) return at;
  ctx.addIssue({ code: 'custom', message: `${form}, ${YEARS}` });
  return z.NEVER;
}

/** Postgres has no year 0. */
const HAS_YEAR = /^(?!0000)/;

/**
 * What a request sends for each time value (DATE-1). `sentAs` is the one form the API document and an MCP tool show:
 * without it a moment would offer two texts and a `Date` nobody can send in JSON. The message is on the union and on
 * its text branch, because when only that branch fails on its form Zod answers with the branch's own words.
 */
export const requestDay = z.iso.date(DAY).regex(HAS_YEAR, DAY).meta({ sentAs: { type: 'string', format: 'date' } });
/** A moment may leave out its seconds, which means `:00`. A `Date` is one moment already, and code sends one. */
export const requestMoment = z
  .union(
    [
      z.iso.datetime({ offset: true, error: MOMENT }),
      z.iso.datetime({ offset: true, precision: -1, error: MOMENT }),
      z.date(),
    ],
    MOMENT,
  )
  .transform((sent, ctx) => inYears(new Date(sent), ctx, MOMENT))
  .meta({ sentAs: { type: 'string', format: 'date-time' } });
/** A time on a wall, read as UTC. A `Z` is taken because our own JSON sends one back; a `Date` isn't, as it has a zone. */
export const requestWallClock = z.iso
  .datetime({ local: true, error: WALL_CLOCK })
  .transform((sent, ctx) => inYears(new Date(sent.endsWith('Z') ? sent : `${sent}Z`), ctx, WALL_CLOCK))
  .meta({ sentAs: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?Z?)?$' } });

/** A decimal as text. An exponent is part of it, since a small JSON number arrives with one. */
export const DECIMAL_TEXT = /^-?\d+(\.\d+)?([eE][+-]?\d{1,3})?$/;
/** The digits a decimal's text may have before its exponent. Far longer ones are more than Postgres reads. */
export const MAX_DIGITS = 100;
const mantissa = (text: string): string => text.split(/[eE]/)[0]!;
const digitsIn = (text: string): number => mantissa(text).replace(/\D/g, '').length;
/** Those that carry something: without the zeros in front, nor a whole number's at the end. */
const significant = (text: string) =>
  mantissa(text).replace(/^[-0.]+/, '').replace(/^(\d+?)0+$/, '$1').replace(/\D/g, '').length;
/** A JSON number is a double: up to here every decimal comes out of one as it went in. */
const EXACT_DIGITS = 15;

/** Why what was sent is no decimal: its form, a JSON number a double may have rounded, too long a text, or too large a number. */
export type NotDecimal = 'form' | 'rounded' | 'long' | 'large';

/** The largest a decimal may be, as a refusal says it. Past a double's range every `Number(…)` of it is `Infinity`. */
export const LARGEST = '1.7e308';

/** What a JSON number that a double may not hold should have been. */
export const LONG_NUMBER = 'a number; one this long or this large goes as text, "1200.50"';

/**
 * What was sent for a decimal, as the text that is saved: text of at most {@link MAX_DIGITS} digits and within a double's
 * range, or a JSON number that a double holds. The one rule of a write, a filter and a custom field. A fraction that a double rounds to fewer
 * digits (`12.3000000000000000001`) can't be told from the shorter one: only text is never rounded.
 */
export function readDecimal(sent: unknown): { readonly text: string } | { readonly not: NotDecimal } {
  if (typeof sent === 'number') {
    if (!Number.isFinite(sent)) return { not: 'form' };
    // Past the safe integers a double skips whole numbers, and prints the one it took with zeros at the end.
    if (Number.isInteger(sent) && !Number.isSafeInteger(sent)) return { not: 'rounded' };
    const text = String(sent);
    return significant(text) <= EXACT_DIGITS ? { text } : { not: 'rounded' };
  }
  if (typeof sent !== 'string' || !DECIMAL_TEXT.test(sent)) return { not: 'form' };
  if (digitsIn(sent) > MAX_DIGITS) return { not: 'long' };
  return Number.isFinite(Number(sent)) ? { text: sent } : { not: 'large' };
}

const NUMBER = 'expected a number, as 12.50';
const NOT_DECIMAL: Readonly<Record<NotDecimal, string>> = {
  form: NUMBER,
  rounded: `expected ${LONG_NUMBER}`,
  long: `expected a number of at most ${MAX_DIGITS} digits`,
  large: `expected a number up to ${LARGEST}`,
};

/**
 * A decimal, as a write and a search's filter are sent it; its text comes out ({@link readDecimal}). A list is neither
 * text nor a number. A tool and the API document are shown text, which nothing rounds.
 */
export const requestDecimal = z
  .union([z.string(), z.number()], NUMBER)
  .transform((sent, ctx) => {
    const read = readDecimal(sent);
    if ('text' in read) return read.text;
    ctx.addIssue({ code: 'custom', message: NOT_DECIMAL[read.not] });
    return z.NEVER;
  })
  .meta({ sentAs: { type: 'string', pattern: DECIMAL_TEXT.source } });

const [INT32_MIN, INT32_MAX] = [-2147483648, 2147483647];
const WHOLE_NUMBER = `expected a whole number from ${INT32_MIN} to ${INT32_MAX}`;

/**
 * A whole number a 32-bit column holds. A JSON number, no text. The words are for its type and the column's limits: a
 * bound that was declared (`.min(0)`) keeps Zod's, which name it.
 */
export const requestInteger = z.int32({
  error: (issue) => {
    if (issue.code === 'too_big') return issue.maximum >= INT32_MAX ? WHOLE_NUMBER : undefined;
    if (issue.code === 'too_small') return issue.minimum <= INT32_MIN ? WHOLE_NUMBER : undefined;
    return WHOLE_NUMBER;
  },
});

/**
 * Refuses a key `__proto__` of what was sent. Zod drops one from a record, and a filter that is dropped answers with rows
 * nobody asked for, so this looks before Zod reads the record.
 */
export function refuseProtoKey(sent: unknown, ctx: z.RefinementCtx, message: string, path: readonly string[] = []): void {
  if (typeof sent !== 'object' || sent === null || !Object.hasOwn(sent, '__proto__')) return;
  ctx.addIssue({ code: 'unrecognized_keys', keys: ['__proto__'], path: [...path, '__proto__'], message, input: { ...sent } });
}

/** `record`, which refuses a key `__proto__` by `message`. */
export function refusingProtoKey<S extends z.ZodType>(record: S, message: string) {
  return z.preprocess((sent, ctx) => {
    refuseProtoKey(sent, ctx, message);
    return sent;
  }, record);
}

/** The query of a read that takes nothing. */
export const noQuerySchema = requestSchema({});

/** The query of a find: what to include with the row. */
export const includeQuerySchema = requestSchema({ include: z.string().optional() });
export type IncludeQuery = z.infer<typeof includeQuerySchema>;
