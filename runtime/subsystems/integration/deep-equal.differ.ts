/**
 * DeepEqualDiffer — default `IFieldDiffer<T>` for the integration subsystem (SYNC-5, SYNC-DIFF-1).
 *
 * What is compared is what is written. The sink says it (`IIntegrationSink.compares`): every key of the record is named
 * there, each with a row of {@link COMPARISONS}, the one place that says when two values of a column are the same. No
 * list of names decides what is left out.
 *
 * - A key the record leaves out (`undefined`) is not compared. `null` is a value.
 * - A key the record has and `compares` doesn't name stops the run (`UncomparedFieldError`), so nothing is left out in
 *   silence.
 * - A record with no row here (`existing === null`) is always a change: the answer is a map, empty when every value is.
 */
import { storableText } from '../../failure-reason';
import { rowFor } from '../../keyed-row';
import { UncomparedFieldError } from './integration-errors';
import type {
  Comparison,
  Compares,
  DiffResult,
  FieldDiff,
  IFieldDiffer,
} from './integration-field-diff.protocol';

/** Whether what is here and what the record says are the same value of one column. */
type SameValue = (here: unknown, incoming: unknown) => boolean;

/** One row per comparison a sink names. `null`: the column isn't written from the record, so it is never compared. */
export const COMPARISONS: Readonly<Record<Comparison, SameValue | null>> = {
  value: sameValue,
  text: sameText,
  boolean: sameBoolean,
  moment: sameMoment,
  decimal: sameAmount,
  json: sameJson,
  uuid: sameId,
  parent_id: sameParentId,
  // A sync never moves a row to another owner, so only a row without one can change.
  if_empty: (here, incoming) => (here !== null && here !== undefined) || incoming === null,
  not_compared: null,
};

export class DeepEqualDiffer<T extends object>
  implements IFieldDiffer<T>
{
  diff(existing: T | null, incoming: T, compares: Compares<T>): DiffResult {
    const named = compares as Readonly<Record<string, Comparison>>;
    const record = incoming as Record<string, unknown>;
    const unnamed = Object.keys(record).find((key) => !Object.hasOwn(named, key));
    if (unnamed !== undefined) throw new UncomparedFieldError(unnamed);

    const out: FieldDiff = {};
    for (const [key, after] of Object.entries(record)) {
      const same = rowFor('comparison', COMPARISONS, named[key]!);
      if (same === null || after === undefined) continue;
      if (existing === null) {
        // A new record doesn't say "this field is null now" for each column it leaves empty.
        if (!same(null, after)) out[key] = { from: null, to: after };
        continue;
      }
      const before = (existing as Record<string, unknown>)[key];
      if (!same(before, after)) out[key] = { from: before ?? null, to: after };
    }

    return existing !== null && Object.keys(out).length === 0 ? 'noop' : out;
  }
}

// ─── equality helpers ───────────────────────────────────────────────────────

/** `value`: a `Date` as its ISO text, a number and its text as equal, a text as it is stored, lists in their order. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;

  const na = normalize(a);
  const nb = normalize(b);
  if (na === nb) return true;

  // After normalization: both may still be non-primitive objects.
  if (
    typeof na === 'object' &&
    typeof nb === 'object' &&
    na !== null &&
    nb !== null
  ) {
    return deepEqualObject(na as Record<string, unknown>, nb as Record<string, unknown>);
  }

  // Numeric string ↔ number: when one side is a number and the other is a
  // string that parses to the same finite number.
  const numericEqual = maybeNumericEqual(na, nb) || maybeNumericEqual(nb, na);
  return numericEqual;
}

/** A text as its column stores it: half a character goes in as U+FFFD, so it reads back as that. */
function normalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return storableText(value, value.length);
  return value;
}

function maybeNumericEqual(a: unknown, b: unknown): boolean {
  // a is string-shape, b is number — parse a and compare. Only when the
  // string looks numeric AND the parse round-trips (no silent NaN pass-
  // through on non-numeric strings).
  if (typeof a !== 'string' || typeof b !== 'number') return false;
  if (a.trim() === '') return false;
  const parsed = Number(a);
  if (!Number.isFinite(parsed)) return false;
  return parsed === b;
}

function deepEqualObject(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!(key in b)) return false;
    if (!sameValue(a[key], b[key])) return false;
  }
  return true;
}

/** `text`: the text the column holds, so `'02139'` and `2139` differ. A list, each element so. */
function sameText(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((element, at) => sameText(element, b[at]));
  }
  return asText(a) === asText(b);
}

/** A number is written as its text. Nothing else is turned into one. */
function asText(value: unknown): unknown {
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return normalize(value ?? null);
}

/** What Postgres takes for a boolean, of what providers send. */
const BOOLEANS: ReadonlyMap<unknown, boolean> = new Map<unknown, boolean>([
  ['true', true],
  ['t', true],
  ['1', true],
  [1, true],
  ['false', false],
  ['f', false],
  ['0', false],
  [0, false],
]);

/** `boolean`: the same truth value. */
function sameBoolean(a: unknown, b: unknown): boolean {
  return asBoolean(a) === asBoolean(b);
}

function asBoolean(value: unknown): unknown {
  return BOOLEANS.get(value) ?? value ?? null;
}

/** `moment`: the same instant, to the millisecond. What is no moment is a change, so the write says what is wrong. */
function sameMoment(a: unknown, b: unknown): boolean {
  if ((a ?? null) === null || (b ?? null) === null) return (a ?? null) === (b ?? null);
  return instantOf(a) === instantOf(b);
}

/** A date, a time and an offset, as ISO 8601 writes them; the time and the offset may be left out. */
const ISO_MOMENT = /^(\d{4}-\d\d-\d\d)(?:[Tt ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)(?:([Zz])|([+-]\d\d)(?::?(\d\d))?)?)?$/;

/**
 * Epoch milliseconds, or `NaN`, which equals no instant. A text with no offset is UTC, as a column with no time zone is
 * read.
 */
function instantOf(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string') return Number.NaN;
  const [, day, time = '00:00', , hours, minutes = '00'] = ISO_MOMENT.exec(value) ?? [];
  if (day === undefined) return Date.parse(value);
  return Date.parse(`${day}T${time}${hours === undefined ? 'Z' : `${hours}:${minutes}`}`);
}

/** `decimal`: the same amount, both written out as digits. Never through `Number`, which takes two large ones for one. */
function sameAmount(a: unknown, b: unknown): boolean {
  return asDigits(a) === asDigits(b);
}

const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
/** Past what Postgres `numeric` holds; a longer exponent is left as the text it is. */
const MAX_EXPONENT = 200_000;

/** `1e-7` is `0.0000001`, `.5` is `0.5`, `10.00` is `10`, `-0.00` is `0`. What isn't a number stays as it is. */
function asDigits(value: unknown): unknown {
  if (typeof value !== 'string' && typeof value !== 'number') return value ?? null;
  const text = String(value).trim();
  const [, sign = '', whole = '', fraction = '', power = '0'] = DECIMAL.exec(text) ?? [];
  const digits = whole + fraction;
  const exponent = Number(power);
  if (digits === '' || Math.abs(exponent) > MAX_EXPONENT) return text;
  const point = whole.length + exponent;
  const padded = '0'.repeat(Math.max(0, -point)) + digits + '0'.repeat(Math.max(0, point - digits.length));
  const at = Math.max(0, point);
  const before = padded.slice(0, at).replace(/^0+/, '') || '0';
  const after = padded.slice(at).replace(/0+$/, '');
  const amount = after === '' ? before : `${before}.${after}`;
  return sign === '-' && amount !== '0' ? `-${amount}` : amount;
}

/** `json`: the same content once both went through JSON, as the column keeps it. Keys in any order; `"10"` isn't `10`. */
function sameJson(a: unknown, b: unknown): boolean {
  return sameContent(throughJson(a), throughJson(b));
}

function throughJson(value: unknown): unknown {
  const text = JSON.stringify(value ?? null);
  return text === undefined ? null : JSON.parse(text);
}

function sameContent(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) => Object.hasOwn(b, key) && sameContent((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}

/** `uuid`: the same id. Postgres gives it back in lower case. */
function sameId(a: unknown, b: unknown): boolean {
  return lowerCased(a) === lowerCased(b);
}

/** `parent_id`: the local id of a parent. `''` is no id: the repository writes null for it. */
function sameParentId(a: unknown, b: unknown): boolean {
  return sameId(a === '' ? null : a, b === '' ? null : b);
}

function lowerCased(value: unknown): unknown {
  return typeof value === 'string' ? value.toLowerCase() : (value ?? null);
}
