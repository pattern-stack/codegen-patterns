/**
 * The values of custom fields (FIELDS-2): every statement on an entity's two tables is here. The generated
 * `<entity>.custom-fields.ts` says which tables they are ({@link CustomFieldTables}); the generated repository's `create`,
 * `update` and `findForWrite` go through {@link CustomFieldStore}, and its shapes read {@link customFieldsExpression}.
 *
 * What a tenant's field means is looked up in the RECORD's tenant, never the caller's, and every statement names it.
 */
import { and, asc, eq, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import { constraintViolationOf, driverErrorOf } from '../db-constraint-errors';
import { BadRequestError, ConflictError } from '../errors';
import type { DrizzleClient, DrizzleTx } from '../types/drizzle';
import { InvalidInputError, type ValidationIssueInput } from '../validation-error';
import { clearsField, CUSTOM_FIELD_VALUES, type CustomFieldValueRow, isStorable, MAX_CHOICES, MAX_MATCHES, MAX_OPTION_KEY, referenceValue } from './custom-field-values';
import { type RowFilter, type RowValue, WRITES_FIELDS } from './base-repository';
import { compareRange } from './column-filter';
import { isRange, type RangeWord, readRangeWords } from './filter-ranges';
import { inTransactionAgain } from './inheritance';
import { rowsNamed, type ScopeConfig, scopeFilter } from './scope-filters';
import { column, hasColumn } from './table-columns';

/** What a create or an update takes under `fields`, by key. */
export type CustomFieldInputs = Readonly<Record<string, unknown>>;

/** What an answer holds under `fields`: the keys that have a value. A number is text, as a decimal column is. */
export type CustomFields = Record<string, string | boolean | string[] | undefined>;

/** A row as a write that takes custom fields answers it. */
export type WithCustomFields<TRow> = TRow & { fields: CustomFields };

/** A table, and its own name for the tenant column (`null` when it has none). */
interface TenantTable {
  readonly table: PgTable;
  readonly tenant: string | null;
}

/** One entity's custom fields, as its generated file says them. A column is named by its property. */
export interface CustomFieldTables {
  /** The entity, as a definition's `entity_type` names it. */
  readonly entity: string;
  /** The record's own table. */
  readonly record: TenantTable;
  readonly values: PgTable;
  readonly choices: PgTable;
  /** The record's id on both of them. */
  readonly recordId: string;
  readonly definitions: TenantTable;
  /** With the entity's name, which a caller adds an option by. */
  readonly options: TenantTable & { readonly entity: string };
  /** Each entity a field may point at, with its value column and the scope its own reads have (the relations manifest's). */
  readonly references: Readonly<Record<string, TenantTable & { readonly prop: string; readonly scope: ScopeConfig }>>;
}

/** The most custom fields one request may name: each key and each option is a parameter of one statement. */
export const MAX_FIELDS_SENT = 200;
/** Each choice is four parameters of its insert, and a statement holds 65,535: every field full of options is more than that. */
const CHOICES_IN_ONE = 10_000;

type Tenant = string | null | undefined;

/** A field of a request that names a row. */
type Pointing = { readonly key: string; readonly fieldId: string; readonly type: string; readonly id: string };

/** One field of a request, ready to be written. */
type FieldWrite =
  | { readonly key: string; readonly fieldId: string; readonly type: string; readonly write: 'clear' }
  | { readonly key: string; readonly fieldId: string; readonly type: string; readonly write: 'value'; readonly prop: string; readonly value: unknown }
  | { readonly key: string; readonly fieldId: string; readonly type: string; readonly write: 'choices'; readonly optionIds: readonly string[] };

/** What was wrong with one key: no such field (`null`), what the field takes, or the options it doesn't have. */
type Wrong = { readonly key: string; readonly takes: string | null } | { readonly key: string; readonly noOptions: readonly string[] };

interface Checked {
  readonly writes: readonly FieldWrite[];
  readonly wrong: readonly Wrong[];
}

/** One field a tenant has defined, as a form needs it. */
export interface CustomFieldDescription {
  /** The definition's own id: what a new option of the field names. */
  readonly id: string;
  readonly key: string;
  readonly label?: string;
  readonly type: string;
  /** An option's `id` tells one that was deleted and made again under its key from the one before it. */
  readonly options?: ReadonlyArray<{ readonly id: string; readonly key: string; readonly label?: string }>;
}

/**
 * The header that carries the version of a tenant's fields of an entity: on each answer of a live feed with custom fields, and on
 * the answer that lists the fields. A page that sees another one asks what the fields are now (FIELDS-2, "Live feeds").
 */
export const FIELDS_VERSION_HEADER = 'fields-version';

/** The version a list of fields was read at. It is no part of the list: an answer's header carries it. */
const LIST_VERSION = Symbol('the version of a list of custom fields');

/** The version of an answer that lists custom fields; `undefined` for any other. */
export const fieldsVersionOf = (result: unknown): string | undefined => (result as { [LIST_VERSION]?: string } | null | undefined)?.[LIST_VERSION];

/** A range a search asks of one field, each end as its column keeps it. */
interface FieldRange {
  readonly fieldId: string;
  readonly prop: string;
  readonly ends: ReadonlyArray<readonly [word: RangeWord, value: unknown]>;
}

/** What a search asks by custom fields: values or ranges to match and a field to sort by, each by its key. */
export interface CustomFieldSearch {
  readonly fields?: CustomFieldInputs | undefined;
  readonly sortBy?: string | undefined;
}

/** The same, as a list takes it. Each is there when it was asked for. */
export interface CustomFieldsFound {
  readonly where?: RowFilter<PgTable>;
  readonly sort?: RowValue;
}

type Defined = ReadonlyMap<string, { fieldId: string; type: string; optionIds: Map<string, string> }>;

/**
 * What could be the keys of options in a value, whose field's type isn't known yet. A list longer than a field takes is
 * refused by its length, so it isn't looked up: each key is a parameter of the statement.
 */
const optionKeysIn = (sent: unknown): string[] => {
  const all: readonly unknown[] = Array.isArray(sent) ? sent : [sent];
  if (all.length > MAX_CHOICES) return [];
  return all.filter((one): one is string => typeof one === 'string' && one !== '' && one.length <= MAX_OPTION_KEY && isStorable(one));
};

/** For a write that can't take them, whatever its types said: dropping them would lose them without a word. */
export function refuseCustomFields(input: object, method: string): void {
  if ((input as { fields?: unknown }).fields !== undefined) throw new BadRequestError(`${method} takes no custom fields: save them with an update.`);
}

/**
 * An update of a definition, with a refusal somebody can act on: its keys hold a field's type while a record has a value
 * or the field has options, and Postgres's own words name only a table.
 */
export async function explainTypeChange<T>(patch: object, update: () => Promise<T>): Promise<T> {
  try {
    return await update();
  } catch (err) {
    const sent = patch as { type?: unknown; entityType?: unknown };
    if ((sent.type === undefined && sent.entityType === undefined) || constraintViolationOf(err)?.code !== 'still_referenced') throw err;
    throw new ConflictError(
      "This field has options, or records have a value in it, so its type and its entity can't change. Make a new field as you want it. A field for tags starts as 'options'.",
      { code: 'still_referenced', cause: err },
    );
  }
}

/** Whether a write names a custom field at all: `fields: {}` asks for nothing, as an empty update does. */
export const sendsFields = (fields: CustomFieldInputs | undefined): fields is CustomFieldInputs =>
  fields !== undefined && Object.keys(fields).length > 0;

export class CustomFieldStore {
  constructor(private readonly of: CustomFieldTables) {}

  // ==========================================================================
  // The record's writes: the row, its values and the answer, in one transaction
  // ==========================================================================

  /**
   * `tenantOf`: the tenant the row will be in, before it is written, so that a refusal has written nothing, also for a
   * caller that catches it and commits.
   */
  create<TInput extends object, TRow extends { id: string }>(
    db: DrizzleClient,
    tx: DrizzleTx | undefined,
    input: TInput & { fields?: CustomFieldInputs },
    write: { tenantOf(row: TInput): Tenant; insert(row: TInput, tx: DrizzleTx | undefined): Promise<TRow> },
  ): Promise<WithCustomFields<TRow>> {
    const { row, fields } = split(input);
    if (!sendsFields(fields)) return write.insert(row, tx).then((made) => ({ ...made, fields: {} }));
    return inTransactionAgain(db, tx, async (on) => {
      const tenant = write.tenantOf(row);
      const writes = await this.check(on, tenant, fields, null);
      const made = await write.insert(row, on);
      await this.save(on, made.id, tenant, writes);
      return { ...made, fields: await this.read(on, made.id, tenant) };
    });
  }

  /** The row is locked before its values are touched: two writers of one record wait for each other on it, in one order. */
  update<TInput extends object, TRow extends { id: string }>(
    db: DrizzleClient,
    tx: DrizzleTx | undefined,
    input: TInput & { fields?: CustomFieldInputs },
    write: {
      tenantOf(row: TRow): Tenant;
      lock(row: TInput, tx: DrizzleTx): Promise<TRow | null>;
      update(row: TInput, tx: DrizzleTx | undefined): Promise<TRow | null>;
    },
  ): Promise<WithCustomFields<TRow> | null> {
    const { row, fields } = split(input);
    if (!sendsFields(fields)) return write.update(row, tx).then((saved) => this.withFields(tx ?? db, saved, write.tenantOf));
    return inTransactionAgain(db, tx, async (on) => {
      const before = await write.lock(row, on);
      if (before === null) return null;
      const tenant = write.tenantOf(before);
      const writes = await this.check(on, tenant, fields, before.id);
      const saved = await write.update({ ...row, [WRITES_FIELDS]: true }, on);
      if (saved === null) return null;
      await this.save(on, saved.id, tenant, writes);
      return this.withFields(on, saved, write.tenantOf);
    });
  }

  /**
   * The row an update is about to change, locked. With its `fields` where they are needed: to be compared with what an update
   * sends, or because it asks for nothing and this is its answer.
   */
  async findForWrite<TInput extends object, TRow extends { id: string }>(
    db: DrizzleClient,
    tx: DrizzleTx | undefined,
    input: TInput & { fields?: CustomFieldInputs },
    { tenantOf, lock }: { tenantOf(row: TRow): Tenant; lock(row: TInput, tx: DrizzleTx | undefined): Promise<TRow | null> },
  ): Promise<TRow | WithCustomFields<TRow> | null> {
    const { row, fields } = split(input);
    const found = await lock(row, tx);
    const needed = sendsFields(fields) || Object.values(row).every((value) => value === undefined);
    return needed ? this.withFields(tx ?? db, found, tenantOf) : found;
  }

  /** The row with its `fields`; `null` stays `null`. */
  async withFields<TRow extends { id: string }>(on: DrizzleClient, row: TRow | null, tenantOf: (row: TRow) => Tenant): Promise<WithCustomFields<TRow> | null> {
    return row === null ? null : { ...row, fields: await this.read(on, row.id, tenantOf(row)) };
  }

  // ==========================================================================
  // Before anything is written
  // ==========================================================================

  /** Every field of the request, ready to write; refuses with all that is wrong, by key. `record` is the one an update changes. */
  private async check(on: DrizzleClient, tenant: Tenant, fields: CustomFieldInputs, record: string | null): Promise<readonly FieldWrite[]> {
    const asked = asMany(Object.entries(fields));
    const { writes, wrong } = await this.checked(on, tenant, asked, await this.lookUp(on, tenant, asked), record);
    if (wrong.length > 0) throw new InvalidInputError(wrong.map((one) => this.issueOf(one)));
    return writes;
  }

  /** What each field sent is to do, and what is wrong with the rest. Reads, and writes nothing. */
  private async checked(on: DrizzleClient, tenant: Tenant, asked: ReadonlyArray<readonly [key: string, sent: unknown]>, defined: Defined, record: string | null): Promise<Checked> {
    const writes: FieldWrite[] = [];
    const wrong: Wrong[] = [];
    const pointing: Pointing[] = [];
    for (const [key, sent] of asked) {
      const field = defined.get(key);
      if (field === undefined) {
        wrong.push({ key, takes: null });
        continue;
      }
      const { fieldId, type, optionIds } = field;
      if (clearsField(sent)) {
        writes.push({ key, fieldId, type, write: 'clear' });
        continue;
      }
      const row = this.valueRow(type);
      const read = row.read(sent);
      if (!read.ok) {
        wrong.push({ key, takes: read.takes });
      } else if (row.names === null) {
        writes.push({ key, fieldId, type, write: 'value', prop: row.prop!, value: read.value });
        if (Object.hasOwn(this.of.references, type)) pointing.push({ key, fieldId, type, id: read.value as string });
      } else {
        const names = [read.value as string | string[]].flat();
        const ids = names.map((name) => optionIds.get(name));
        const noOptions = names.filter((name) => !optionIds.has(name));
        if (noOptions.length > 0) wrong.push({ key, noOptions });
        else if (row.names === 'option') writes.push({ key, fieldId, type, write: 'value', prop: row.prop!, value: ids[0] });
        else writes.push({ key, fieldId, type, write: 'choices', optionIds: ids as string[] });
      }
    }
    for (const key of await this.pointingAtNothing(on, tenant, pointing, record)) {
      wrong.push({ key, takes: referenceValue(defined.get(key)!.type, '').takes });
    }
    const failed = new Set(wrong.map(({ key }) => key));
    return { writes: writes.filter(({ key }) => !failed.has(key)), wrong };
  }

  private issueOf(one: Wrong): ValidationIssueInput {
    const path = ['fields', one.key];
    if ('noOptions' in one) {
      const [first, ...more] = one.noOptions.map((name) => `'${name.length > 80 ? `${name.slice(0, 80)}…` : name}'`);
      const named = more.length === 0 ? first : `${first} and ${more.length} more`;
      // The caller sent them, and is told how to have them: an agent can offer to add the one that is missing.
      return { path, code: 'invalid_value', message: `This field has no option ${named}. Use the keys it has, or add it first, as a ${this.of.options.entity} of this field.` };
    }
    return one.takes === null
      ? { path, code: 'unrecognized_keys', message: 'There is no such custom field.' }
      : { path, code: 'invalid_value', message: `This field takes ${one.takes}.` };
  }

  private valueRow(type: string): CustomFieldValueRow {
    if (Object.hasOwn(this.of.references, type)) return referenceValue(type, this.of.references[type]!.prop);
    if (Object.hasOwn(CUSTOM_FIELD_VALUES, type)) return CUSTOM_FIELD_VALUES[type as keyof typeof CUSTOM_FIELD_VALUES];
    // The definitions' CHECK holds the type to this list, so only files of different runs get here.
    throw new Error(`Custom fields of ${this.of.entity}: a field has the type '${type}', which this app's code doesn't know. Run \`codegen entity new --all\`.`);
  }

  /** The live fields of the tenant with these keys, each with the options that were named, in one statement. */
  private async lookUp(
    on: DrizzleClient,
    tenant: Tenant,
    asked: ReadonlyArray<readonly [key: string, sent: unknown]>,
  ): Promise<Defined> {
    const { definitions, options } = this.of;
    const d = (name: string) => column(definitions.table, name, this.name);
    const o = (name: string) => column(options.table, name, this.name);
    const named = [...new Set(asked.flatMap(([, sent]) => optionKeysIn(sent)))];
    const rows = await on
      .select({ key: d('key'), fieldId: d('id'), type: d('type'), option: o('key'), optionId: o('id') })
      .from(definitions.table)
      .leftJoin(options.table, and(eq(o('fieldId'), d('id')), named.length === 0 ? sql`false` : inArray(o('key'), named), this.inTenant(options, tenant)))
      .where(and(this.live(tenant), inArray(d('key'), asked.map(([key]) => key).filter(isStorable))));
    const found = new Map<string, { fieldId: string; type: string; optionIds: Map<string, string> }>();
    for (const row of rows as { key: string; fieldId: string; type: string; option: string | null; optionId: string | null }[]) {
      const field = found.get(row.key) ?? { fieldId: row.fieldId, type: row.type, optionIds: new Map<string, string>() };
      if (row.option !== null) field.optionIds.set(row.option, row.optionId!);
      found.set(row.key, field);
    }
    return found;
  }

  /**
   * The keys whose id names no row of the record's tenant that the caller can read. Somebody else's private row, a deleted
   * one and one that never was are told alike, or an answer would say that a hidden row exists.
   *
   * A value the record has already passes: a form sends the whole record back, and its row may be deleted since. The key on
   * the table would refuse an unknown id too, and end the transaction; and two fields may share its column, so it couldn't
   * say which of them was wrong.
   */
  private async pointingAtNothing(on: DrizzleClient, tenant: Tenant, pointing: readonly Pointing[], record: string | null): Promise<string[]> {
    const missing: Pointing[] = [];
    for (const type of new Set(pointing.map((p) => p.type))) {
      const target = this.of.references[type]!;
      const of = pointing.filter((p) => p.type === type);
      const id = column(target.table, 'id', this.name);
      const there = await rowsNamed(on, target.table, id, of.map((p) => p.id), and(this.inTenant(target, tenant), this.readable(target)));
      missing.push(...of.filter((p) => !there(p.id)));
    }
    if (missing.length === 0 || record === null) return missing.map((p) => p.key);
    const { values, recordId } = this.of;
    const v = (name: string) => column(values, name, this.name);
    const kept = await on
      .select({ fieldId: v('fieldId') })
      .from(values)
      .where(
        and(
          eq(v(recordId), record),
          this.of.record.tenant === null ? undefined : eq(v(this.of.record.tenant), tenant),
          or(...missing.map((p) => and(eq(v('fieldId'), p.fieldId), eq(v(this.of.references[p.type]!.prop), p.id)))),
        ),
      );
    const asBefore = new Set((kept as { fieldId: string }[]).map((row) => row.fieldId));
    return missing.filter((p) => !asBefore.has(p.fieldId)).map((p) => p.key);
  }

  /** What a read of the target asks beside its tenant: that is the record's here, not the caller's (`withAllTenants()`). */
  private readable(target: { readonly table: PgTable; readonly scope: ScopeConfig }): SQL | undefined {
    return scopeFilter(target.table, { ...target.scope, tenantScoped: false, tenantColumn: undefined }, this.name);
  }

  // ==========================================================================
  // A search
  // ==========================================================================

  /**
   * What a list takes to match and to sort by custom fields. The keys are looked up once, in the caller's tenant, and what is
   * wrong with any of them is told at once, in a write's words: another tenant's key, option or row is told like one that never
   * was, and so is a row the caller can't read. A filter that found nothing for it would tell those two apart, by finding the
   * record that names the hidden one. The tenant is asked for only when a field is: a page that asks for none has no key to
   * look up, so it needs none.
   */
  async search(on: DrizzleClient, tenantOf: () => Tenant, { fields = {}, sortBy }: CustomFieldSearch): Promise<CustomFieldsFound> {
    // As a column's filter: `undefined` alone means there is none.
    const filters = Object.entries(fields).filter(([, sent]) => sent !== undefined);
    refuseManyMatches(filters.map(([, sent]) => sent));
    if (filters.length === 0 && sortBy === undefined) return {};
    const tenant = tenantOf();
    const defined = await this.lookUp(on, tenant, sortBy === undefined ? filters : [...filters, [sortBy, null]]);
    const asked = filters.filter(([, sent]) => !isRange(sent)).map(([key, sent]) => {
      const field = defined.get(key);
      return [key, field === undefined ? sent : this.valueRow(field.type).fromQuery(sent)] as const;
    });
    const { writes, wrong } = await this.checked(on, tenant, asked, defined, null);
    const issues = [...wrong, ...writes.filter((w) => w.write === 'clear').map(({ key }) => ({ key, takes: 'a value to match' }))].map((one) => this.issueOf(one));
    const ranges: FieldRange[] = [];
    for (const [key, sent] of filters) {
      if (!isRange(sent)) continue;
      const read = this.range(key, sent, defined.get(key));
      if ('issues' in read) issues.push(...read.issues);
      else ranges.push(read);
    }
    const sorted = sortBy === undefined ? undefined : defined.get(sortBy);
    if (sortBy !== undefined) {
      if (sorted === undefined) issues.push({ path: ['sort_by'], code: 'unrecognized_keys', message: 'There is no such custom field.' });
      else if (this.valueRow(sorted.type).prop === null) issues.push({ path: ['sort_by'], code: 'invalid_value', message: 'This field holds several options, so it gives no order.' });
    }
    if (issues.length > 0) throw new InvalidInputError(issues);
    const where = (table: PgTable) => and(...writes.flatMap((w) => this.matches(table, tenant, w)), ...ranges.map((r) => this.within(table, tenant, r)));
    return {
      ...(writes.length + ranges.length === 0 ? {} : { where }),
      ...(sorted === undefined ? {} : { sort: (table) => this.sortValue(table, tenant, sorted) }),
    };
  }

  /** A range of one field, ready to be asked, or all that is wrong with it. */
  private range(key: string, sent: Readonly<Record<string, unknown>>, field: ReturnType<Defined['get']>): FieldRange | { readonly issues: readonly ValidationIssueInput[] } {
    if (field === undefined) return { issues: [this.issueOf({ key, takes: null })] };
    const row = this.valueRow(field.type);
    const refusal = (message: string): ValidationIssueInput => ({ path: ['fields', key], code: 'invalid_value', message });
    if (row.range === null) return { issues: [refusal('This field has no order, so it takes no range: give it a value to match.')] };
    const { ends, wrong } = readRangeWords(sent);
    const read = ends.map(([word, end]) => [word, row.read(end)] as const);
    // Both ends may be wrong in one way, which is told once.
    const takes = new Set(read.flatMap(([, one]) => (one.ok ? [] : [row.range?.takes ?? one.takes])));
    const issues = [...wrong.map(refusal), ...[...takes].map((what) => this.issueOf({ key, takes: what }))];
    if (issues.length > 0) return { issues };
    return { fieldId: field.fieldId, prop: row.prop!, ends: read.flatMap(([word, one]) => (one.ok ? [[word, one.value] as const] : [])) };
  }

  /** The rows of `table` whose value is in the range: one condition, with both ends in it. */
  private within(table: PgTable, tenant: Tenant, { fieldId, prop, ends }: FieldRange): SQL {
    const { values } = this.of;
    const value = aliased('cf_v', values, this.name)(prop);
    const bounds = ends.map(([word, end]) => compareRange(word, value, sql`${sql.param(end, column(values, prop, this.name))}`));
    return sql`exists (select 1 from ${values} cf_v where ${this.ofRow(table, values, tenant, fieldId)} and ${sql.join(bounds, sql` and `)})`;
  }

  /** The rows of `table` that have this value: one condition for each option of several. */
  private matches(table: PgTable, tenant: Tenant, field: FieldWrite): SQL[] {
    const { values, choices } = this.of;
    if (field.write === 'clear') return [];
    if (field.write === 'choices') {
      return field.optionIds.map((id) => sql`exists (select 1 from ${choices} cf_v where ${this.ofRow(table, choices, tenant, field.fieldId)} and ${aliased('cf_v', choices, this.name)('optionId')} = ${id})`);
    }
    const value = aliased('cf_v', values, this.name)(field.prop);
    const sent = sql`${sql.param(field.value, column(values, field.prop, this.name))}`;
    return [sql`exists (select 1 from ${values} cf_v where ${this.ofRow(table, values, tenant, field.fieldId)} and ${this.valueRow(field.type).equals(value, sent)})`];
  }

  /** The value a row of `table` has in this field, by which it is sorted: an option by its place among the others, as an answer lists them. */
  private sortValue(table: PgTable, tenant: Tenant, { fieldId, type }: { readonly fieldId: string; readonly type: string }): SQL {
    const { values, options } = this.of;
    const { prop, names } = this.valueRow(type);
    const value = aliased('cf_v', values, this.name)(prop!);
    const mine = this.ofRow(table, values, tenant, fieldId);
    if (names === null) return sql`(select ${value} from ${values} cf_v where ${mine})`;
    // The options in their order, read once for the statement: a look-up for each row took twice as long.
    const o = aliased('cf_o', options.table, this.name);
    const theirs = options.tenant === null ? sql`` : sql` and ${o(options.tenant)} = ${tenant}`;
    const inOrder = sql`(select array_agg(${o('id')} order by ${o('position')}, ${o('key')}) from ${options.table} cf_o where ${o('fieldId')} = ${fieldId}${theirs})`;
    return sql`array_position(${inOrder}, (select ${value} from ${values} cf_v where ${mine}))`;
  }

  /** `cf_v`'s rows for one field of a row of `table`, in the caller's tenant whatever that row's is. */
  private ofRow(table: PgTable, held: PgTable, tenant: Tenant, fieldId: string): SQL {
    const v = aliased('cf_v', held, this.name);
    const { recordId, record } = this.of;
    const mine = record.tenant === null ? sql`` : sql` and ${v(record.tenant)} = ${tenant}`;
    return sql`${v(recordId)} = ${column(table, 'id', this.name)}${mine} and ${v('fieldId')} = ${fieldId}`;
  }

  // ==========================================================================
  // The two tables
  // ==========================================================================

  private async save(on: DrizzleTx, id: string, tenant: Tenant, writes: readonly FieldWrite[]): Promise<void> {
    const { values, choices, recordId, record } = this.of;
    const mine = (table: PgTable) => and(eq(column(table, recordId, this.name), id), record.tenant === null ? undefined : eq(column(table, record.tenant, this.name), tenant));
    const row = { [recordId]: id, ...(record.tenant === null ? {} : { [record.tenant]: tenant }) };
    const field = (table: PgTable) => column(table, 'fieldId', this.name);

    const kept = writes.filter((w) => w.write === 'value');
    const chosen = writes.filter((w) => w.write === 'choices');
    const cleared = writes.filter((w) => w.write === 'clear');
    const clearedIn = (table: PgTable, isChoice: boolean) => cleared.filter((w) => (w.type === 'options') === isChoice).map((w) => eq(field(table), w.fieldId));

    try {
      const emptied = clearedIn(values, false);
      if (emptied.length > 0) await on.delete(values).where(and(mine(values), or(...emptied)));
      if (kept.length > 0) {
        const key = [recordId, 'fieldId', ...(record.tenant === null ? [] : [record.tenant])];
        const props = ['type', ...new Set(kept.map((w) => w.prop))];
        await on
          .insert(values)
          .values(kept.map((w) => ({ ...row, fieldId: w.fieldId, type: w.type, [w.prop]: w.value })))
          .onConflictDoUpdate({
            target: key.map((name) => column(values, name, this.name)),
            set: Object.fromEntries(props.map((name) => [name, sql`excluded.${sql.identifier(column(values, name, this.name).name)}`])),
          });
      }
      const gone = [
        ...clearedIn(choices, true),
        ...chosen.map((w) => and(eq(field(choices), w.fieldId), notInArray(column(choices, 'optionId', this.name), [...w.optionIds]))!),
      ];
      if (gone.length > 0) await on.delete(choices).where(and(mine(choices), or(...gone)));
      const added = chosen.flatMap((w) => w.optionIds.map((optionId) => ({ ...row, fieldId: w.fieldId, optionId })));
      for (let at = 0; at < added.length; at += CHOICES_IN_ONE) {
        await on.insert(choices).values(added.slice(at, at + CHOICES_IN_ONE)).onConflictDoNothing();
      }
    } catch (err) {
      // Everything was looked up a moment ago, on this connection. What a key or a rule of the two tables refuses now, somebody
      // changed meanwhile: the field's type, its option, or the row it points at.
      if (driverErrorOf(err, ['23503', '23514']) === null) throw err;
      throw new ConflictError('A custom field changed while this was being saved. Send it again.', { code: 'custom_field_changed', cause: err });
    }
  }

  /** The `fields` of one record, as an answer holds them. */
  private async read(on: DrizzleClient, id: string, tenant: Tenant): Promise<CustomFields> {
    const fields = customFieldsExpression(this.of, { id: sql`${id}::uuid`, tenant: sql`${tenant ?? null}::uuid` });
    const rows = await on.select({ fields: sql<CustomFields>`(${fields})` }).from(sql`(select 1) one`);
    return rows[0]!.fields;
  }

  /**
   * A digest of what {@link describe} reads: it changes with everything that changes what a row shows or what a form offers, and
   * with nothing else. There is one also when a tenant has no field: a `fetch` may drop a header without a value.
   */
  async version(on: DrizzleClient, tenant: Tenant): Promise<string> {
    const { d, o, label, from } = this.defined(tenant);
    const { definitions, options } = this.of;
    const what = sql`jsonb_build_array(${d('id')}, ${d('key')}, ${label(definitions)}, ${d('type')}, ${o('id')}, ${o('key')}, ${label(options)}, ${o('position')})`;
    // By `execute`, which no replica answers: the version is never older than the values read after it.
    const { rows } = await on.execute<{ version: string }>(sql`select md5(coalesce(jsonb_agg(${what} order by ${d('id')}, ${o('id')}), '[]')::text) as version from ${from}`);
    return rows[0]!.version;
  }

  /** The live fields of a tenant, by key, each with its options by `position`. {@link fieldsVersionOf} says their version. */
  async describe(on: DrizzleClient, tenant: Tenant): Promise<CustomFieldDescription[]> {
    // Before the list: a version older than its list has a page ask again, a newer one would have it keep what has changed.
    const version = await this.version(on, tenant);
    const { d, o, label, from } = this.defined(tenant);
    const { definitions, options } = this.of;
    // From where the version was read, so that it is never older than it.
    const { rows } = await on.execute<{ id: string; key: string; label: string | null; type: string; option_id: string | null; option: string | null; option_label: string | null }>(
      sql`select ${d('id')} as id, ${d('key')} as key, ${label(definitions)} as label, ${d('type')} as type, ${o('id')} as option_id, ${o('key')} as option, ${label(options)} as option_label from ${from} order by ${d('key')}, ${o('position')}, ${o('key')}`,
    );
    const labelled = (text: string | null) => (text === null ? {} : { label: text });
    const found = new Map<string, { id: string; key: string; label?: string; type: string; options?: { id: string; key: string; label?: string }[] }>();
    for (const row of rows) {
      const hasOptions = Object.hasOwn(CUSTOM_FIELD_VALUES, row.type) && this.valueRow(row.type).names !== null;
      const field = found.get(row.key) ?? { id: row.id, key: row.key, ...labelled(row.label), type: row.type, ...(hasOptions ? { options: [] } : {}) };
      if (row.option !== null) field.options?.push({ id: row.option_id!, key: row.option, ...labelled(row.option_label) });
      found.set(row.key, field);
    }
    return Object.defineProperty([...found.values()], LIST_VERSION, { value: version });
  }

  /** The live fields of a tenant joined to their options, as a statement reads them. */
  private defined(tenant: Tenant) {
    const { definitions, options } = this.of;
    const d = (name: string) => column(definitions.table, name, this.name);
    const o = (name: string) => column(options.table, name, this.name);
    const label = (of: TenantTable) => (hasColumn(of.table, 'label') ? sql`${column(of.table, 'label', this.name)}` : sql`null`);
    const joined = and(eq(o('fieldId'), d('id')), this.inTenant(options, tenant));
    return { d, o, label, from: sql`${definitions.table} left join ${options.table} on ${joined} where ${this.live(tenant)}` };
  }

  /** The definitions of this entity a tenant has now. */
  private live(tenant: Tenant): SQL | undefined {
    const { definitions, entity } = this.of;
    const d = (name: string) => column(definitions.table, name, this.name);
    return and(eq(d('entityType'), entity), isNull(d('deletedAt')), this.inTenant(definitions, tenant));
  }

  /** `of`'s rows of that tenant. A table with no tenant column is everybody's. */
  private inTenant(of: TenantTable, tenant: Tenant): SQL | undefined {
    if (of.tenant === null) return undefined;
    if (tenant === null || tenant === undefined) {
      throw new Error(`Custom fields of ${this.of.entity}: no tenant to look them up in.`);
    }
    return eq(column(of.table, of.tenant, this.name), tenant);
  }

  private get name(): string {
    return `custom fields of ${this.of.entity}`;
  }
}

/** The request without its `fields`, and those. One that is `undefined` is left out, as a column's is. */
function split<TInput extends object>(input: TInput & { fields?: CustomFieldInputs }): { row: TInput; fields: CustomFieldInputs | undefined } {
  const { fields, ...row } = input;
  return { row: row as unknown as TInput, fields: fields && Object.fromEntries(Object.entries(fields).filter(([, sent]) => sent !== undefined)) };
}

/** The fields of one request, refused when they are more than one statement should look up. */
function asMany<T>(asked: readonly T[]): readonly T[] {
  if (asked.length <= MAX_FIELDS_SENT) return asked;
  throw new InvalidInputError([{ path: ['fields'], code: 'too_big', message: `At most ${MAX_FIELDS_SENT} custom fields in one request; this has ${asked.length}.` }]);
}

/** How many values a filter matches: each option of a list is one, and each end of a range. */
const valuesIn = (sent: unknown): number => {
  if (Array.isArray(sent)) return sent.length;
  return isRange(sent) ? Object.values(sent).filter((end) => end !== undefined).length : 1;
};

/** An empty list or range is one too: it is refused, by its key. */
function refuseManyMatches(sent: readonly unknown[]): void {
  const matches = sent.reduce<number>((n, one) => n + Math.max(valuesIn(one), 1), 0);
  if (matches <= MAX_MATCHES) return;
  const each = sent.some(isRange) ? 'each option in a list and each end of a range is one' : 'each option in a list is one';
  const message = `A search matches at most ${MAX_MATCHES} values of custom fields, and ${each}; this has ${matches}.`;
  throw new InvalidInputError([{ path: ['fields'], code: 'too_big', message }]);
}

/** A column of `table` where a statement calls it `alias`. */
const aliased = (alias: string, table: PgTable, owner: string) => (name: string) => sql`${sql.identifier(alias)}.${sql.identifier(column(table, name, owner).name)}`;

/** How each type's value is written in the object, from the values table's own column. */
const AS_JSON: Readonly<Partial<Record<string, (value: SQL) => SQL>>> = {
  // As text, or JSON's reader would round it.
  number: (value) => sql`to_jsonb(${value}::text)`,
  // In UTC whatever the session's zone, with milliseconds, as a `Date` prints itself.
  moment: (value) => sql`to_jsonb(to_char(${value} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`,
};

/**
 * The `fields` of a record, as one expression over its id and its tenant: columns of the row a relational read hands its
 * `extras` ({@link customFieldsOf}), or the two values. Every name inside is qualified with an alias of ours, so none is
 * taken for the statement's own.
 *
 * A retired field is left out by the join, and is back when its definition is.
 */
function customFieldsExpression(of: CustomFieldTables, record: { readonly id: SQL; readonly tenant: SQL }): SQL<CustomFields> {
  const owner = `custom fields of ${of.entity}`;
  const at = (alias: string, table: PgTable) => aliased(alias, table, owner);
  const v = at('cf_v', of.values);
  const c = at('cf_c', of.choices);
  const d = at('cf_d', of.definitions.table);
  const o = at('cf_o', of.options.table);
  const mine = (row: (name: string) => SQL) =>
    sql`${row(of.recordId)} = ${record.id}${of.record.tenant === null ? sql`` : sql` and ${row(of.record.tenant)} = ${record.tenant}`}`;
  const sameTenant = (end: TenantTable, other: (name: string) => SQL, row: (name: string) => SQL) =>
    end.tenant === null || of.record.tenant === null ? sql`` : sql` and ${other(end.tenant)} = ${row(of.record.tenant)}`;
  const field = (row: (name: string) => SQL) => sql`join ${of.definitions.table} cf_d on ${d('id')} = ${row('fieldId')}${sameTenant(of.definitions, d, row)} and ${d('deletedAt')} is null`;
  const typed = [
    ...Object.entries(CUSTOM_FIELD_VALUES).flatMap(([type, { prop, names }]) => (prop === null || names !== null ? [] : [{ type, prop }])),
    ...Object.entries(of.references).map(([type, { prop }]) => ({ type, prop })),
  ];
  const cases = typed.map(({ type, prop }) => sql`when ${sql.raw(`'${type}'`)} then ${(AS_JSON[type] ?? ((value: SQL) => sql`to_jsonb(${value})`))(v(prop))}`);
  return sql<CustomFields>`select coalesce(jsonb_object_agg(cf.key, cf.value), '{}'::jsonb) from (
    select ${d('key')} as key, case ${v('type')} ${sql.join(cases, sql` `)} when 'option' then to_jsonb(${o('key')}) end as value
    from ${of.values} cf_v ${field(v)}
    left join ${of.options.table} cf_o on ${o('id')} = ${v('optionValue')}${sameTenant(of.options, o, v)}
    where ${mine(v)}
    union all
    select ${d('key')}, jsonb_agg(${o('key')} order by ${o('position')}, ${o('key')})
    from ${of.choices} cf_c ${field(c)}
    join ${of.options.table} cf_o on ${o('id')} = ${c('optionId')}${sameTenant(of.options, o, c)}
    where ${mine(c)} group by ${d('key')}
  ) cf`;
}

/** Where {@link customFieldsOf} has what reads the fields' version. A symbol: Drizzle takes every named key for a column. */
export const FIELDS_VERSION = Symbol('what reads the version of custom fields');

/**
 * What a shape reads beside the columns: Drizzle's own `extras`, at the root and inside a `with` alike. Never for the core
 * query builder, which leaves the table's name off a column it selects from one table: `id` would then be another table's.
 */
export const customFieldsOf = (of: CustomFieldTables) => ({
  fields: (record: PgTable): SQL<CustomFields> => {
    const { tenant } = of.record;
    const col = (name: string) => sql`${column(record, name, `custom fields of ${of.entity}`)}`;
    return customFieldsExpression(of, { id: col('id'), tenant: tenant === null ? sql`null` : col(tenant) });
  },
  [FIELDS_VERSION]: (on: DrizzleClient, tenant: Tenant): Promise<string> => new CustomFieldStore(of).version(on, tenant),
});

/** What asks a read for the custom fields: its `extras`. */
export type ReadsCustomFields = ReturnType<typeof customFieldsOf>;

/** What a read's result has beside its columns, by whether it asked. */
export type FieldsRead<X> = [X] extends [ReadsCustomFields] ? { fields: CustomFields } : unknown;
