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

/** The query of a read that takes nothing. */
export const noQuerySchema = requestSchema({});

/** The query of a find: what to include with the row. */
export const includeQuerySchema = requestSchema({ include: z.string().optional() });
export type IncludeQuery = z.infer<typeof includeQuerySchema>;
