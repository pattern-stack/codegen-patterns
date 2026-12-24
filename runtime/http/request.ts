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

/** The query of a read that takes nothing. */
export const noQuerySchema = requestSchema({});

/** The query of a find: what to include with the row. */
export const includeQuerySchema = requestSchema({ include: z.string().optional() });
export type IncludeQuery = z.infer<typeof includeQuerySchema>;
