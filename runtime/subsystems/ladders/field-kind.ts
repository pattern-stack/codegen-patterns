/**
 * The kind `field` (LADDER-1): one of the subject's own fields against a value.
 *
 * What a field can be asked, and which column holds the value, is its type's row in `FIELD_VALUES`. With a value in the
 * field a comparison is `met` or `refuted`; without one it is `unmet`, except the two operators that ask just that.
 */
import type { PgTable } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { BadRequestError } from '../../errors';
import { rowFor } from '../../keyed-row';
import type { LeafCondition } from './conditions';
import type { ConditionKind, Problem, SubjectShape } from './condition-kinds';
import { FIELD_OPERATORS, type FieldOperator, type Reading, type SubjectFieldType } from './names';

/** The typed columns of a `field` condition: the operator says whether one of them is set, the field's type which. */
interface StoredValue {
  readonly textValue: string | null;
  readonly numberValue: string | null;
  readonly booleanValue: boolean | null;
  /** The day's midnight in UTC, as a generated date column has it. */
  readonly dateValue: Date | null;
  readonly timeValue: Date | null;
}
export interface FieldCondition extends LeafCondition, StoredValue {
  readonly field: string;
  readonly operator: FieldOperator;
}

const fieldInput = z.strictObject({
  field: z.string().min(1),
  operator: z.enum(FIELD_OPERATORS),
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
});
type FieldInput = z.infer<typeof fieldInput>;

/** A column a value can be in: how a value is read into it (`null`: it doesn't fit), and how two compare. */
interface ValueColumn<T> {
  readonly column: keyof StoredValue;
  readonly means: string;
  parse(value: unknown): T | null;
  compare(a: T, b: T): number;
}

const order = <T extends string | number | bigint>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);
const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;
/** A decimal as a whole number of 10^-20ths, so no value is rounded on the way (Postgres keeps every digit). */
const scaled = (text: string): bigint => {
  const [, sign, whole, fraction = ''] = DECIMAL.exec(text) as RegExpExecArray;
  return BigInt(`${sign}${whole}${fraction.padEnd(20, '0').slice(0, 20)}`);
};

const text: ValueColumn<string> = {
  column: 'textValue',
  means: 'text',
  parse: (value) => (typeof value === 'string' && !value.includes('\0') ? value : null), // Postgres has no character 0
  compare: order,
};
const id: ValueColumn<string> = {
  column: 'textValue',
  means: 'an id',
  parse: (value) => {
    const read = z.guid().safeParse(value);
    return read.success ? read.data.toLowerCase() : null; // as Postgres compares them
  },
  compare: order,
};
const number: ValueColumn<string> = {
  column: 'numberValue',
  means: 'a number',
  parse: (value) => (['number', 'string'].includes(typeof value) && DECIMAL.test(String(value)) ? String(value) : null),
  compare: (a, b) => order(scaled(a), scaled(b)),
};
const boolean: ValueColumn<boolean> = {
  column: 'booleanValue',
  means: 'true or false',
  parse: (value) => (typeof value === 'boolean' ? value : null),
  compare: (a, b) => order(Number(a), Number(b)),
};
const dayOf = (at: Date): string => at.toISOString().slice(0, 10);
const date: ValueColumn<Date> = {
  column: 'dateValue',
  means: 'a date, as 2026-01-31',
  parse: (value) => {
    const written = value instanceof Date ? dayOf(value) : value;
    if (typeof written !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(written)) return null;
    const day = new Date(written);
    // 2026-02-31 would be the 3rd of March.
    return !Number.isNaN(day.getTime()) && dayOf(day) === written ? day : null;
  },
  compare: (a, b) => order(a.getTime(), b.getTime()),
};
const time: ValueColumn<Date> = {
  column: 'timeValue',
  means: 'a time with its zone, as 2026-01-31T09:00:00Z',
  parse: (value) => {
    if (value instanceof Date) return value;
    // Without a zone it would be read in the server's own.
    const [, day] = (typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(value)) || [];
    const at = new Date(value as string);
    return day && date.parse(day) && !Number.isNaN(at.getTime()) ? at : null;
  },
  compare: (a, b) => order(a.getTime(), b.getTime()),
};

const SAME = ['eq', 'ne'] as const;
const RANKED = ['lt', 'lte', 'gt', 'gte'] as const;
/** They ask whether there is a value, so they take none and always know. */
const NO_VALUE = ['is_set', 'is_empty'] as const;

interface FieldValue {
  readonly value: ValueColumn<never> | null;
  readonly operators: readonly FieldOperator[];
}
const row = <T>(value: ValueColumn<T> | null, ...operators: readonly FieldOperator[]): FieldValue => ({
  value: value as ValueColumn<never> | null,
  operators: [...operators, ...NO_VALUE],
});

export const FIELD_VALUES: Readonly<Record<SubjectFieldType, FieldValue>> = {
  string: row(text, ...SAME, 'contains'),
  // Whether it is one of the enum's choices the engine can't know: LADDER-2's generated `fieldTypes` will say.
  enum: row(text, ...SAME),
  uuid: row(id, ...SAME),
  integer: row(number, ...SAME, ...RANKED),
  decimal: row(number, ...SAME, ...RANKED),
  boolean: row(boolean, 'eq'),
  date: row(date, ...SAME, ...RANKED),
  datetime: row(time, ...RANKED),
  string_array: row(text, 'contains'),
  json: row(null),
};

const COMPARES: Readonly<Record<(typeof SAME)[number] | (typeof RANKED)[number], (order: number) => boolean>> = {
  eq: (order) => order === 0,
  ne: (order) => order !== 0,
  lt: (order) => order < 0,
  lte: (order) => order <= 0,
  gt: (order) => order > 0,
  gte: (order) => order >= 0,
};

const isSet = (value: unknown): boolean => value !== null && value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0);
const holds = (does: boolean): Reading => (does ? 'met' : 'refuted');

/** What a condition reads, from the value the subject's field has. */
export function readField(type: SubjectFieldType, condition: FieldCondition, actual: unknown): Reading {
  const { operator } = condition;
  if (operator === 'is_set') return holds(isSet(actual));
  if (operator === 'is_empty') return holds(!isSet(actual));
  if (actual === null || actual === undefined) return 'unmet';
  const { value } = rowFor('field type', FIELD_VALUES, type);
  const wanted = value && (value as ValueColumn<unknown>).parse(condition[value.column]);
  if (value === null || wanted === null) throw new Error(outOfDate(condition, `is a ${type} now`));
  if (operator === 'contains') return holds((actual as string | readonly unknown[]).includes(wanted as string));
  const found = (value as ValueColumn<unknown>).parse(typeof actual === 'number' ? String(actual) : actual);
  if (found === null) throw new Error(`'${condition.field}' holds ${String(actual)}, which is not ${value.means}: correct it, and evaluate again`);
  return holds(COMPARES[operator]((value as ValueColumn<unknown>).compare(found, wanted)));
}

/** The app changed under a version in force. Reading it as `unmet` would move people for no reason, so it is an error. */
const outOfDate = ({ id, field }: FieldCondition, how: string): string =>
  `'${field}' ${how}, and condition ${id} of a version in force asks about it: publish a version that does not`;

/** What is wrong with asking that of that field, or `null`. */
function misfit(field: string, operator: FieldOperator, { subjectType, fieldTypes }: SubjectShape): string | null {
  const type = fieldTypes.get(field);
  if (type === undefined) return `'${subjectType}' has no field '${field}' (it has: ${[...fieldTypes.keys()].join(', ')})`;
  const { operators } = rowFor('field type', FIELD_VALUES, type);
  return operators.includes(operator) ? null : `'${operator}' does not fit '${field}', which is a ${type}: use ${operators.join(', ')}`;
}

/** `field`, over the table its conditions are in. */
export const fieldKind = (table: PgTable): ConditionKind<FieldCondition, FieldInput> => ({
  table,
  input: fieldInput,
  toRow: ({ field, operator, value }, subject) => {
    const wrong = misfit(field, operator, subject);
    if (wrong) throw new BadRequestError(wrong);
    const none: StoredValue = { textValue: null, numberValue: null, booleanValue: null, dateValue: null, timeValue: null };
    if ((NO_VALUE as readonly FieldOperator[]).includes(operator)) {
      if (value !== undefined) throw new BadRequestError(`'${operator}' takes no value: leave it out`);
      return { field, operator, ...none };
    }
    const { value: column } = FIELD_VALUES[subject.fieldTypes.get(field) as SubjectFieldType];
    const stored = column && column.parse(value);
    if (!column || stored === null) throw new BadRequestError(`the value for '${field}' must be ${column?.means}, and is ${value === undefined ? 'missing' : JSON.stringify(value)}`);
    return { field, operator, ...none, [column.column]: stored };
  },
  toInput: ({ field, operator, textValue, numberValue, booleanValue, dateValue, timeValue }) => {
    const value = textValue ?? asWritten(numberValue) ?? booleanValue ?? (dateValue && dayOf(dateValue)) ?? timeValue?.toISOString();
    return { field, operator, ...(value === undefined || value === null ? {} : { value }) };
  },
  read: async (rows, subjectIds, { subjectType, fieldTypes, fields }) => {
    const subjects = await fields([...new Set(rows.map(({ field }) => field))]);
    return new Map(
      rows.map((condition) => {
        const type = fieldTypes.get(condition.field);
        if (type === undefined) throw new Error(outOfDate(condition, `is no longer a field of '${subjectType}'`));
        const answer = (subjectId: string) => {
          try {
            return { reading: readField(type, condition, subjects.get(subjectId)?.[condition.field]), source: { type: subjectType, id: subjectId } };
          } catch (error) {
            throw new Error(`${subjectType} ${subjectId}: ${(error as Error).message}`, { cause: error });
          }
        };
        return [condition.id, new Map(subjectIds.map((subjectId) => [subjectId, answer(subjectId)]))];
      }),
    );
  },
  check: async (rows, subject) =>
    rows.flatMap((condition): Problem[] => {
      const wrong = misfit(condition.field, condition.operator, subject) ?? changedType(condition, subject);
      return wrong ? [{ conditionId: condition.id, message: wrong }] : [];
    }),
});

/** A numeric column reads back as text: the number an author wrote, unless a JavaScript number can't hold it. */
function asWritten(stored: string | null): string | number | null {
  return stored !== null && String(Number(stored)) === stored ? Number(stored) : stored;
}

/** The field's type changed since the condition was written. */
function changedType(condition: FieldCondition, { fieldTypes }: SubjectShape): string | null {
  if ((NO_VALUE as readonly FieldOperator[]).includes(condition.operator)) return null;
  const type = fieldTypes.get(condition.field) as SubjectFieldType;
  const { value } = FIELD_VALUES[type];
  return value && value.parse(condition[value.column]) === null ? `'${condition.field}' is a ${type} now: write its value again, as ${value.means}` : null;
}
