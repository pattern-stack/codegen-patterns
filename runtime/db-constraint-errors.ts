/**
 * A write the database refused because of a constraint the request broke — the caller's mistake, not the server's.
 * Framework-free: nothing here imports Nest, so every HTTP layer (the Nest filter in `nest-error-filter.ts`, a
 * plain/Hono layer; both through `known-errors.ts`) answers with the same body.
 *
 * | Postgres | When | Status | `code` |
 * |---|---|---|---|
 * | 23503 on insert / update | a foreign key names no row (`projectId` = an id that isn't a project) | 422 | `foreign_key_violation` |
 * | 23503 on insert / update, a key of several columns | the reference names no row it may point to (another tenant's, or none) | 422 | `foreign_key_violation` |
 * | 23503 or 23001 | the row is still referenced: a delete, or an update that moves a value a reference holds | 409 | `still_referenced` |
 * | 23505 | a unique constraint already has the value | 409 | `unique_violation` |
 * | 23514 | a row would break a `checks:` entry or a field's `min` / `max` (on a delete, a row whose key it clears) | 422 | `check_violation` |
 * | 23514 on a reference's rule | a reference without the column its key is held with (see `neededColumnViolation`) | 422 | `foreign_key_violation` |
 *
 * The body has the shape of every error body the generated code sends — `{ statusCode, error, code, ...details,
 * message }`, Nest's key order (PW-0's `errorBody`) — with two details: `fields`, the request's property names (the
 * columns camelCased, as the generated DTOs name them; several are comma-separated; for a unique over an expression, the
 * column inside `lower(email)`, and no field at all when any part is another expression), and `constraint`, the
 * constraint's name. No text here repeats a value the database names: the caller knows what it sent. A `check_violation` has no `fields`: Postgres names no column for a CHECK, and its detail is the
 * whole row, which is never repeated to the caller. Nor has a `still_referenced`: Postgres lists the whole key and never
 * says which part moved.
 *
 * A key of several columns (KEY-1) names only its first, which is always the reference itself: the rest (the tenant, a
 * `match:` column) may never have been sent. Another tenant's id and one that names no row get the same answer.
 *
 * A CHECK that is not the caller's to keep is no violation here, so it stays a crash: one with no name (no partition
 * takes the row), or one on a table the runtime itself writes (`RUNTIME_TABLES`).
 *
 * The error arrives wrapped (Drizzle's `DrizzleQueryError` has the driver's error as its `cause`), and a class
 * check would miss a second copy of either package, so it is found by shape: the first error in the `cause` chain
 * whose `code` is one of these.
 */

import { camelCase } from './camel-case';
import { codedErrorBody, type ErrorBodyStatus } from './errors';

export type ConstraintViolationStatus = Extract<ErrorBodyStatus, 409 | 422>;
export type ConstraintViolationCode = 'foreign_key_violation' | 'still_referenced' | 'unique_violation' | 'check_violation';

/**
 * The CHECK that keeps an optional reference from skipping its key: `<table>_<reference>_needs_<column>_match_check`,
 * `<reference> IS NULL OR <column> IS NOT NULL` (the column as eight hex characters when the name wouldn't fit). The
 * generator names it, the YAML refuses the ending for a `checks:` entry, and `constraintViolationOf` reads both back.
 */
export const MATCH_CHECK_SUFFIX = '_match_check';
export const MATCH_CHECK_NEEDS = '_needs_';

/**
 * The runtime's own tables that have a CHECK: the event outbox, the bridge's deliveries, the integration runs and
 * the jobs engine. The caller's values never reach their rules, so breaking one is our bug. A test holds this list to those tables' own definitions.
 */
export const RUNTIME_TABLES: ReadonlySet<string> = new Set([
  'domain_events',
  'job_runs',
  'job_run_steps',
  'job_run_items',
  'job_run_chunks',
  'job_run_events',
  'job_run_calls',
  'bridge_delivery',
  'integration_runs',
  'integration_run_items',
]);

export interface ConstraintViolation {
  readonly status: ConstraintViolationStatus;
  readonly code: ConstraintViolationCode;
  /** The request's property names for the constraint's columns, in the constraint's order. */
  readonly fields: readonly string[];
  /** The constraint's name, when the database gave one. */
  readonly constraint: string | null;
  /** What REST's body says: with the other table's name, and the constraint's. */
  readonly message: string;
  /**
   * The same with neither, for a caller who may not know there is such a table (a tool call, a procedure): the entity on the
   * other side may be hidden from them. The request's own properties are named, and a broken CHECK's rule without its table.
   */
  readonly detail: string;
}

/** The response body — the same keys, in the same order, as every other generated error body. */
export interface ConstraintViolationBody {
  readonly statusCode: ConstraintViolationStatus;
  readonly error: string;
  readonly code: ConstraintViolationCode;
  readonly fields: string;
  readonly constraint: string | null;
  readonly message: string;
}

/** The driver error's keys this reads (node-postgres and postgres.js both carry them). */
export interface PgErrorShape {
  readonly code: string;
  readonly constraint?: string;
  readonly detail?: string;
  readonly table?: string;
  readonly table_name?: string;
  readonly constraint_name?: string;
}

/** 23001 is Postgres 18's code for a `restrict` key that refuses a delete; earlier versions say 23503. */
const CONSTRAINT_CODES = ['23503', '23001', '23505', '23514'];

/**
 * A foreign key refused before the write, because it names no row the caller can read. It carries what Postgres sends
 * for an id that names no row at all, so `constraintViolationOf` answers both the same way and never says that the row
 * exists for someone else. It names no constraint, because the write never reached one.
 */
export class MissingReferenceError extends Error {
  readonly code = '23503';
  readonly detail: string;
  /** Set when the key names a person (PEOPLE-1), for a rule in a sync or a job: {@link personNotMember} finds it. */
  readonly reason?: typeof PERSON_NOT_MEMBER;
  readonly details?: PersonNotMember;

  /**
   * `column` and `referencedTable` by their names in the database, as Postgres prints them. `person` is for whoever reads a
   * log or a sync's failed item: `why` stands in place of Postgres's words. A caller's answer is made from `detail` and
   * has none of it.
   */
  constructor(column: string, value: string, referencedTable: string, person?: { readonly why: string; readonly row: string | null }) {
    const detail = `Key (${column})=(${value}) is not present in table "${referencedTable}".`;
    super(person?.why ?? detail);
    this.name = 'MissingReferenceError';
    this.detail = detail;
    if (person !== undefined) {
      this.reason = PERSON_NOT_MEMBER;
      this.details = { person: value, row: person.row };
    }
  }
}

/**
 * A write named somebody who isn't among the people it may name (PEOPLE-1): `person` is the id that was sent, `row` the id or
 * external id of the row that names them, `null` where the write doesn't know it. Never a name or an email, and never
 * whether they left, are a stranger or are nobody.
 */
export interface PersonNotMember {
  readonly person: string;
  readonly row: string | null;
}

const PERSON_NOT_MEMBER = 'person_not_member';

/** What `err` says of a person a write may not name, found in its `cause` chain; `null` when it is about something else. */
export function personNotMember(err: unknown): PersonNotMember | null {
  const found = inCauses(err, (e) => (e as { reason?: unknown }).reason === PERSON_NOT_MEMBER);
  return found === null ? null : (found as { details: PersonNotMember }).details;
}

/** The driver's error with one of these SQLSTATEs, found in the `cause` chain of `err`; `null` when there is none. */
export function driverErrorOf(err: unknown, codes: readonly string[]): PgErrorShape | null {
  return inCauses(err, (e) => codes.includes((e as { code?: unknown }).code as string)) as PgErrorShape | null;
}

/** The first of `err` and its causes that `is` says yes to. */
function inCauses(err: unknown, is: (e: object) => boolean): object | null {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current !== null && typeof current === 'object'; depth += 1) {
    if (is(current)) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** `an orders`, `a projects`; `a` when the table isn't known. */
const article = (table: string | null): string => (table === null ? 'a' : `${/^[aeiou]/i.test(table) ? 'an' : 'a'} ${table}`);

/** The parts of a key's list, cut at its top-level commas: `tenant_id, COALESCE(a, 'x, y'::text)` has two. */
function keyParts(list: string): string[] {
  const parts = [''];
  let depth = 0;
  let quoted = false;
  for (const ch of list) {
    if (ch === "'") quoted = !quoted;
    else if (!quoted && ch === '(') depth += 1;
    else if (!quoted && ch === ')') depth -= 1;
    if (ch === ',' && depth === 0 && !quoted) parts.push('');
    else parts[parts.length - 1] += ch;
  }
  return parts.map((part) => part.trim());
}

/** A part's column: its own name, or the one column in `fn(col)` / `fn(col::type)`. Any other expression names none. */
function columnOf(part: string): string | null {
  return /^"?(\w+)"?$/.exec(part)?.[1] ?? /^\w+\("?(\w+)"?(?:::[\w ]+(?:\(\d+\))?)?\)$/.exec(part)?.[1] ?? null;
}

/**
 * `Key (tenant_id, lower(name::text))=(t1, apollo) …` → its columns, or null when the detail names no key. All or nothing: with
 * one part that names no column, naming the rest would blame them, and for a unique per tenant the rest is the tenant.
 */
function parseKey(detail: string | undefined): { columns: string[]; first: string | null; parts: number } | null {
  const m = /^Key \((.+?)\)=\(.*\) /.exec(detail ?? '');
  if (!m) return null;
  const columns = keyParts(m[1]!).map(columnOf);
  return { columns: columns.every((column) => column !== null) ? columns : [], first: columns[0] ?? null, parts: columns.length };
}

/** The referenced table a 23503 detail names: `… is not present in table "projects".` / `… from table "tasks".` */
function tableIn(detail: string | undefined): string | null {
  const m = detail ? /table "([^"]+)"/.exec(detail) : null;
  return m ? m[1]! : null;
}

/**
 * A reference sent without a column its key is held with. Postgres doesn't check a foreign key with a NULL in it, so a CHECK
 * refuses the row instead: "orderId needs customerId".
 */
function neededColumnViolation(constraint: string, table: string): ConstraintViolation {
  const [reference, needed] = splitAtLast(constraint.slice(table.length + 1, -MATCH_CHECK_SUFFIX.length), MATCH_CHECK_NEEDS);
  const field = camelCase(reference);
  const what = needed === '' || /^[0-9a-f]{8}$/.test(needed) ? 'the value it is held with' : camelCase(needed);
  return {
    status: 422,
    code: 'foreign_key_violation',
    fields: [field],
    constraint,
    message: `${field} needs ${what} (constraint ${constraint}).`,
    detail: `${field} needs ${what}.`,
  };
}

function splitAtLast(text: string, separator: string): [string, string] {
  const at = text.lastIndexOf(separator);
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + separator.length)];
}

/** The violation `err` reports, or `null` when it is not a constraint the caller's values broke. */
export function constraintViolationOf(err: unknown): ConstraintViolation | null {
  const pg = driverErrorOf(err, CONSTRAINT_CODES);
  if (pg === null) return null;
  const constraint = pg.constraint ?? pg.constraint_name ?? null;
  const key = parseKey(pg.detail);
  const fields = (key?.columns ?? []).map(camelCase);
  const named = fields.length > 0 ? fields.join(', ') : 'a field';
  const suffix = constraint ? ` (constraint ${constraint})` : '';

  if (pg.code === '23514') {
    const table = pg.table ?? pg.table_name ?? null;
    if (constraint === null || table === null || RUNTIME_TABLES.has(table)) return null;
    if (constraint.startsWith(`${table}_`) && constraint.endsWith(MATCH_CHECK_SUFFIX)) return neededColumnViolation(constraint, table);
    return {
      status: 422,
      code: 'check_violation',
      fields: [],
      constraint,
      message: `The change would leave a row in ${table} that breaks the rule ${constraint}.`,
      // The rule's own name is all there is to act on. The table before it goes: the row may be another entity's.
      detail: `The change would leave a record that breaks the rule ${constraint.startsWith(`${table}_`) ? constraint.slice(table.length + 1) : constraint}.`,
    };
  }

  if (pg.code === '23505') {
    return {
      status: 409,
      code: 'unique_violation',
      fields,
      constraint,
      message: key
        ? `${named} ${fields.length > 1 ? 'are' : 'is'} already taken${suffix}.`
        : `A unique value is already taken${suffix}.`,
      detail: fields.length > 0 ? `${named} ${fields.length > 1 ? 'are' : 'is'} already taken.` : 'A value that must be unique is already taken.',
    };
  }

  // 23503: on insert/update the key names no row; on delete the row is still referenced ("is still referenced from table").
  // 23001 says only the second ("is referenced from table").
  const otherTable = tableIn(pg.detail);
  if (pg.code === '23001' || pg.detail?.includes('is still referenced from table')) {
    return {
      status: 409,
      code: 'still_referenced',
      fields: [],
      constraint,
      message:
        `This row is still referenced from ${otherTable ?? 'another table'}${suffix}: ` +
        `delete or reassign those rows first.`,
      detail: 'Other records still refer to this one.',
    };
  }
  if (key !== null && key.parts > 1) {
    // By the number of parts, not of names: one that can't be read (`"Tenant-Id"`) must not turn this into a key of one column.
    const reference = key.first === null ? null : camelCase(key.first);
    return {
      status: 422,
      code: 'foreign_key_violation',
      fields: reference === null ? [] : [reference],
      constraint,
      message: `${reference ?? 'The reference'} does not name ${article(otherTable)} row it may point to${suffix}.`,
      // Not "that exists": a `match:` refuses a row the caller may know well, only not beside this one.
      detail: `${reference ?? 'The reference'} names no record it may point to.`,
    };
  }
  return {
    status: 422,
    code: 'foreign_key_violation',
    fields,
    constraint,
    message: key
      ? `${named} does not name an existing ${otherTable ?? 'row'} row${suffix}.`
      : `A foreign key names no existing row${suffix}.`,
    detail: key ? `${named} ${fields.length > 1 ? 'name' : 'names'} no record that exists.` : 'A key names no record that exists.',
  };
}

export function constraintViolationBody(v: ConstraintViolation): ConstraintViolationBody {
  return codedErrorBody(
    v.status,
    v.code,
    { fields: v.fields.join(','), constraint: v.constraint },
    v.message,
  ) as ConstraintViolationBody;
}
