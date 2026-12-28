/**
 * The names of a search's query string: a filter by a column, `<name>.<word>` for a range of it
 * (`base-classes/filter-ranges.ts`), `fields.<key>` for a custom field and `sort_by=fields.<key>` to sort by one. This file
 * says what those names are, for every way in. No name or key has a dot of its own. Framework-free.
 */
import { isRange } from '../base-classes/filter-ranges';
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
 * How a search reads its query, before the schema that refuses a key it doesn't know: the dots of a range are taken out,
 * as a command takes it. `amount.over` becomes `amount: { over }` for the `columns` named, the search's filters;
 * with `custom`, `fields.<key>` is gathered into `fields: { <key> }` and `fields.<key>.<word>` into a range of the key.
 * Both HTTP layers hand it the query they read.
 *
 * Brackets are refused, in the same words on both: Express makes an object of `fields[stage]=won`, and Hono a key of that name.
 */
export function queryReader(columns: readonly string[], custom = true): (query: unknown) => unknown {
  return (query) => {
    const rest: [string, unknown][] = [];
    const fields: Written[] = [];
    const filters: Written[] = [];
    for (const [name, sent] of Object.entries(query as Readonly<Record<string, unknown>>)) {
      const written = custom ? customFieldIn(name) : null;
      // `amount[]=1`, as some clients write a list, which Express reads as one under `amount`.
      const plain = name.replace(IN_A_LIST, '');
      const column = columns.find((one) => plain === one || plain.startsWith(`${one}.`) || plain.startsWith(`${one}[`));
      if (written !== null) {
        fields.push(customField(written, sent));
      } else if (column !== undefined) {
        // A list is left to the schema, which refuses it in the words it always had.
        if (plain.includes('[') || isRange(listed(sent))) throw bracketed(column);
        filters.push({ key: column, word: plain === column ? null : plain.slice(column.length + 1), sent: plain === name ? listed(sent) : [listed(sent)].flat() });
      } else {
        if (custom && (name === 'fields' || name.startsWith('fields['))) throw nested();
        rest.push([name, sent]);
      }
    }
    const byColumn = oneOrRange(filters, [], 'filter');
    const byField = oneOrRange(fields, ['fields'], 'field');
    // `fromEntries` makes an own key of any name it was handed, `__proto__` too, so the schema sees it and refuses it.
    // Hono hands that one on; Express's parser has dropped it, so under Nest nothing here sees it.
    return Object.fromEntries([...rest, ...byColumn, ...(byField.size === 0 ? [] : [['fields', Object.fromEntries(byField)] as const])]);
  };
}

/** One name of a query: the filter or field it is for, the word of its range (`null` for a value), and what it holds. */
interface Written {
  readonly key: string;
  readonly word: string | null;
  readonly sent: unknown;
}

function customField(written: string, sent: unknown): Written {
  const name = written.replace(IN_A_LIST, '');
  const value = listed(sent);
  if (name.includes('[') || !(isText(value) || (Array.isArray(value) && value.every(isText)))) throw nested();
  const dot = name.indexOf('.');
  // `fields.tags[]` says that it is a list, also with one of them.
  return { key: dot === -1 ? name : name.slice(0, dot), word: dot === -1 ? null : name.slice(dot + 1), sent: name === written ? value : [value].flat() };
}

/**
 * Each key with its value, or with the ends of its range. One asked both ways is refused: neither is to be dropped. A name
 * written in more than one way (`tags` and `tags[]`) adds up.
 */
function oneOrRange(written: readonly Written[], under: readonly string[], noun: 'filter' | 'field'): Map<string, unknown> {
  const exact = new Map<string, unknown>();
  const ranges = new Map<string, Map<string, unknown>>();
  for (const { key, word, sent } of written) {
    let into = exact;
    const name = word ?? key;
    if (word !== null) {
      into = ranges.get(key) ?? new Map();
      ranges.set(key, into);
    }
    const before = into.get(name);
    into.set(name, before === undefined ? sent : [before, sent].flat());
  }
  const both = [...ranges.keys()].filter((key) => exact.has(key));
  if (both.length > 0) {
    const message = `Give this ${noun} a value to match or a range, not both.`;
    throw new InvalidInputError(both.map((key) => ({ path: [...under, key], code: 'invalid_value', message })));
  }
  for (const [key, ends] of ranges) exact.set(key, Object.fromEntries(ends));
  return exact;
}

const bracketed = (column: string) =>
  new InvalidInputError([{ path: [column], code: 'invalid_value', message: `Write this filter with no brackets: ${column}=<value>, or, where it takes a range, ${column}.over=<value>.` }]);

const nested = () =>
  new InvalidInputError([{ path: ['fields'], code: 'unrecognized_keys', message: 'Write a filter by a custom field as fields.<key>=<value>, with no brackets around the key.' }]);
