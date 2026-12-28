/**
 * Custom fields in a query string (FIELDS-2): `fields.<key>` filters by one and `sort_by=fields.<key>` sorts by one. This
 * file says what those names are, for every way in. Framework-free.
 */
import { InvalidInputError } from '../validation-error';

const PREFIX = 'fields.';

/** The custom field a name stands for (`fields.due_date` → `due_date`), exactly as it was written; `null` for any other name. */
export const customFieldIn = (name: string): string | null => (name.startsWith(PREFIX) ? name.slice(PREFIX.length) : null);

/** `fields.tags[]` and `fields.tags[0]`, as some clients write a list. */
const IN_A_LIST = /\[\d*\]$/;

const isText = (value: unknown): value is string => typeof value === 'string';

/** Express reads a list of more than 20 as an object of its places. */
const listed = (value: unknown): unknown =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0 && Object.keys(value).every((key) => /^\d+$/.test(key))
    ? Object.values(value)
    : value;

/**
 * A query with its `fields.<key>` gathered into `fields: { <key>: … }`, which is how a command takes them. Both HTTP layers
 * hand it the query they read, before the schema that refuses a key it doesn't know.
 *
 * `fields[stage]=won` is refused: Express makes an object of it, and Hono a key of that name.
 */
export function queryWithFields(query: unknown): unknown {
  const rest: [string, unknown][] = [];
  const fields = new Map<string, string | string[]>();
  for (const [name, sent] of Object.entries(query as Readonly<Record<string, unknown>>)) {
    const written = customFieldIn(name);
    if (written === null) {
      if (name === 'fields' || name.startsWith('fields[')) throw nested();
      rest.push([name, sent]);
      continue;
    }
    const key = written.replace(IN_A_LIST, '');
    const value = listed(sent);
    if (key.includes('[') || !(isText(value) || (Array.isArray(value) && value.every(isText)))) throw nested();
    const before = fields.get(key);
    fields.set(key, before === undefined && key === written ? value : [before ?? [], value].flat());
  }
  // `fromEntries` makes an own key of any name, `__proto__` too, so the schema sees it and refuses it.
  return Object.fromEntries(fields.size === 0 ? rest : [...rest, ['fields', Object.fromEntries(fields)]]);
}

const nested = () =>
  new InvalidInputError([{ path: ['fields'], code: 'unrecognized_keys', message: 'Write a filter by a custom field as fields.<key>=<value>, with no brackets around the key.' }]);
