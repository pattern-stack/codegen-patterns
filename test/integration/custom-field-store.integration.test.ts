/**
 * The store of custom field values (FIELDS-2, `runtime/base-classes/custom-fields.ts`) on real Postgres, over the tables
 * the generator prints for `test/fixtures/entities/customer.yaml` (the baseline's), created by drizzle-kit from them.
 *
 * What the store promises whoever calls it: every type there and back, each refusal with nothing written, two tenants
 * apart, two writers of one record, a definition that changes while a value is saved, and a search. The generated service's
 * page runs here too, over the baseline's repository. The ways in are the scaffold's.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { Wait } from 'testcontainers';

import { BaseRepository, type BehaviorConfig } from '../../runtime/base-classes/base-repository';
import { type CustomFieldInputs, type CustomFieldSearch, CustomFieldStore, type CustomFieldTables, explainTypeChange, fieldsVersionOf } from '../../runtime/base-classes/custom-fields';
import { MissingTenantIdError, systemActor, withAllTenants, withRequester } from '../../runtime/base-classes/tenant-context';
import { knownErrorAnswer } from '../../runtime/known-errors';
import type { DrizzleClient, DrizzleTx } from '../../runtime/types/drizzle';
import { relations, SCOPES } from '../baseline/packages/api/src/generated/relations';
import { catalog_entries } from '../baseline/packages/api/src/modules/catalog-entries/catalog-entry.entity';
import { customer_field_choices, customer_field_values } from '../baseline/packages/api/src/modules/customers/customer.custom-fields';
import { type Customer, customers } from '../baseline/packages/api/src/modules/customers/customer.entity';
import { CustomerRepository } from '../baseline/packages/api/src/modules/customers/customer.repository';
import { CustomerService } from '../baseline/packages/api/src/modules/customers/customer.service';
import { field_definitions } from '../baseline/packages/api/src/modules/field-definitions/field-definition.entity';
import { FieldDefinitionRepository } from '../baseline/packages/api/src/modules/field-definitions/field-definition.repository';
import { field_options } from '../baseline/packages/api/src/modules/field-options/field-option.entity';
import { warehouses } from '../baseline/packages/api/src/modules/warehouses/warehouse.entity';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000001';
const WAREHOUSE_A = '50000000-0000-4000-8000-00000000000a';
const WAREHOUSE_B = '50000000-0000-4000-8000-00000000000b';
const NOBODY = '00000000-0000-4000-8000-0000000000ff';

const TABLES: CustomFieldTables = {
  entity: 'customer',
  record: { table: customers, tenant: 'tenantId' },
  values: customer_field_values,
  choices: customer_field_choices,
  recordId: 'customerId',
  definitions: { table: field_definitions, tenant: 'tenantId' },
  options: { table: field_options, tenant: 'tenantId', entity: 'field_option' },
  references: {
    warehouse: { table: warehouses, tenant: 'tenantId', prop: 'warehouseValue', scope: SCOPES.warehouses },
    catalog_entry: { table: catalog_entries, tenant: 'tenantId', prop: 'catalogEntryValue', scope: SCOPES.catalog_entries },
  },
};
const store = new CustomFieldStore(TABLES);

let container: import('@testcontainers/postgresql').StartedPostgreSqlContainer;
let pool: Pool;
let db: DrizzleClient;

beforeAll(async () => {
  const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
  const { generateDrizzleJson, generateMigration } = await import('drizzle-kit/api-postgres');
  const schema = { customers, warehouses, field_definitions, field_options, catalog_entries, customer_field_values, customer_field_choices };
  const [started, ddl] = await Promise.all([
    new PostgreSqlContainer('postgres:16').withWaitStrategy(Wait.forHealthCheck()).withStartupTimeout(60_000).start(),
    generateDrizzleJson({}).then(async (empty) => generateMigration(empty, await generateDrizzleJson(schema))),
  ]);
  container = started;
  pool = new Pool({ connectionString: container.getConnectionUri(), max: 10 });
  db = drizzle({ client: pool }) as unknown as DrizzleClient;
  for (const statement of ddl) await pool.query(statement);
}, 120_000);

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

const FIELDS: Record<string, string> = {
  note: 'text',
  budget: 'number',
  vip: 'boolean',
  start_day: 'date',
  call: 'moment',
  stage: 'option',
  tags: 'options',
  main_warehouse: 'warehouse',
  other_warehouse: 'warehouse',
  entry: 'catalog_entry',
};
const OPTIONS: Record<string, string[]> = { stage: ['won', 'lost'], tags: ['travel', 'food', 'rent'] };

beforeEach(async () => {
  await pool.query('truncate customers, warehouses, catalog_entries, field_definitions, field_options cascade');
  await db.insert(warehouses).values([{ id: WAREHOUSE_A, tenantId: A, name: 'SA' }, { id: WAREHOUSE_B, tenantId: B, name: 'SB' }] as never);
  for (const [tenantId, fields] of [[A, FIELDS], [B, { ...FIELDS, only_b: 'text' }]] as const) {
    for (const [key, type] of Object.entries(fields)) {
      const [field] = await db.insert(field_definitions).values({ tenantId, label: key.toUpperCase(), entityType: 'customer', key, type } as never).returning();
      const options = (OPTIONS[key] ?? []).map((option, i) => ({ tenantId, fieldId: field!.id, type, key: option, label: option.toUpperCase(), position: i }));
      if (options.length > 0) await db.insert(field_options).values(options as never);
    }
  }
});

type Row = Partial<Customer>;
const create = (fields: CustomFieldInputs | undefined, { tenant = A, tx }: { tenant?: string; tx?: DrizzleTx } = {}) =>
  store.create<Row, Customer>(db, tx, { tenantId: tenant, name: 'Apollo', status: 'open', fields } as never, {
    tenantOf: (row) => row.tenantId,
    insert: async (row, on) => (await (on ?? db).insert(customers).values(row as never).returning())[0] as Customer,
  });
const update = (id: string, input: Row & { fields?: CustomFieldInputs }, tx?: DrizzleTx) =>
  store.update<Row, Customer>(db, tx, input, {
    tenantOf: (row) => row.tenantId,
    lock: async (_row, on) => ((await on.select().from(customers).where(eq(customers.id, id)).for('no key update'))[0] as Customer) ?? null,
    update: async (row, on) => {
      if (Object.keys(row).length === 0) return ((await (on ?? db).select().from(customers).where(eq(customers.id, id)))[0] as Customer) ?? null;
      return ((await (on ?? db).update(customers).set(row).where(eq(customers.id, id)).returning())[0] as Customer) ?? null;
    },
  });
const fieldsOf = async (id: string) => (await store.withFields(db, { id, tenantId: A } as Customer, (row) => row.tenantId))!.fields;
const rowCount = async () => {
  const { rows } = await pool.query('select (select count(*)::int from customers) + (select count(*)::int from customer_field_values) + (select count(*)::int from customer_field_choices) as n');
  return rows[0].n as number;
};
/** What is wrong, by path, of a write that must be refused. */
async function refused(write: Promise<unknown>): Promise<Record<string, string>> {
  const err = await write.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof Error)) throw new Error('the write was not refused');
  if (!('issues' in err)) throw err;
  return Object.fromEntries((err as unknown as { issues: { path: string[]; message: string }[] }).issues.map((i) => [i.path.join('.'), i.message]));
}

const ALL = {
  note: 'ring "twice"',
  budget: '12345678901234567890.123456789',
  vip: false,
  start_day: '2028-02-29',
  call: '2027-03-12T09:30:00.120+02:00',
  stage: 'won',
  tags: ['rent', 'travel'],
  main_warehouse: WAREHOUSE_A,
};
const ANSWERED = { ...ALL, call: '2027-03-12T07:30:00.120Z', tags: ['travel', 'rent'] };

describe('there and back', () => {
  test('every type, answered as the spec says', async () => {
    const made = await create(ALL);
    expect(made.fields).toEqual(ANSWERED);
    expect(await fieldsOf(made.id)).toEqual(ANSWERED);
  });

  test('the ends of the years', async () => {
    const { fields } = await create({ start_day: '0001-01-01', call: '9999-12-31T23:59:59.999Z' });
    expect(fields).toEqual({ start_day: '0001-01-01', call: '9999-12-31T23:59:59.999Z' });
  });

  test("a session in another zone and with another date style answers the same", async () => {
    const { id } = await create(ALL);
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local time zone 'America/New_York'`);
      await tx.execute(sql`set local datestyle = 'German'`);
      const row = await store.withFields(tx as unknown as DrizzleClient, { id, tenantId: A } as Customer, (r) => r.tenantId);
      expect(row!.fields).toEqual(ANSWERED);
    });
  });

  test('a record with none answers {}', async () => {
    expect((await create(undefined)).fields).toEqual({});
    expect((await create({})).fields).toEqual({});
  });

  test('an update changes what it names, clears with null, "" and [], and leaves the rest', async () => {
    const { id } = await create(ALL);
    const saved = await update(id, { fields: { budget: 7, tags: ['food', 'rent'], stage: null, note: '', main_warehouse: null } });
    expect(saved!.fields).toEqual({ budget: '7', vip: false, start_day: '2028-02-29', call: ANSWERED.call, tags: ['food', 'rent'] });
    expect((await update(id, { fields: { tags: [], vip: null } }))!.fields).toEqual({ budget: '7', start_day: '2028-02-29', call: ANSWERED.call });
  });

  test('an update of a column alone, and one of nothing, answer with the fields', async () => {
    const { id } = await create({ budget: '5' });
    expect(await update(id, { name: 'Zeus' })).toMatchObject({ name: 'Zeus', fields: { budget: '5' } });
    expect(await update(id, { fields: {} })).toMatchObject({ name: 'Zeus', fields: { budget: '5' } });
  });

  test('a record that is not there is null, whatever is wrong with its fields', async () => {
    expect(await update(NOBODY, { fields: { nope: 1 } })).toBeNull();
  });
});

describe('what is refused', () => {
  test('all of it at once, by key, and nothing is written, also when the caller goes on and commits', async () => {
    const before = await rowCount();
    const wrong = await db.transaction((tx) =>
      refused(
        create(
          { nope: 1, budget: 'x', stage: 'maybe', tags: ['food', 'gone'], main_warehouse: NOBODY, other_warehouse: WAREHOUSE_A, constructor: 'x', note: 'fine' },
          { tx: tx as unknown as DrizzleTx },
        ),
      ),
    );
    expect(wrong).toEqual({
      'fields.nope': 'There is no such custom field.',
      'fields.constructor': 'There is no such custom field.',
      'fields.budget': 'This field takes a number, as 1200.5 or "1200.50".',
      'fields.stage': "This field has no option 'maybe'. Use the keys it has, or add it first, as a field_option of this field.",
      'fields.tags': "This field has no option 'gone'. Use the keys it has, or add it first, as a field_option of this field.",
      'fields.main_warehouse': 'This field takes the id of a warehouse.',
    });
    expect(await rowCount()).toBe(before);
  });

  test('__proto__, as JSON.parse makes it, is a key like any other', async () => {
    expect(await refused(create(JSON.parse('{ "__proto__": "x" }')))).toEqual({ 'fields.__proto__': 'There is no such custom field.' });
  });

  test("another tenant's field, option and row are as if they were not there", async () => {
    await db.insert(field_options).values({
      tenantId: B,
      fieldId: (await db.select().from(field_definitions).where(sql`tenant_id = ${B} and key = 'stage'`))[0]!.id,
      type: 'option',
      key: 'only_b',
      label: 'x',
      position: 9,
    } as never);
    expect(Object.keys(await refused(create({ only_b: 'x', stage: 'only_b', main_warehouse: WAREHOUSE_B })))).toEqual([
      'fields.only_b',
      'fields.stage',
      'fields.main_warehouse',
    ]);
    // And in B they are all right: the field is the record's tenant's, whoever asks.
    expect((await create({ only_b: 'x', stage: 'only_b', main_warehouse: WAREHOUSE_B }, { tenant: B })).fields).toEqual({ only_b: 'x', stage: 'only_b', main_warehouse: WAREHOUSE_B });
  });

  test('an update that is refused leaves the row as it was, also when the caller goes on and commits', async () => {
    const { id } = await create({ note: 'kept' });
    const wrong = await db.transaction((tx) => refused(update(id, { name: 'changed', fields: { note: 'x', budget: 'x' } }, tx as unknown as DrizzleTx)));
    expect(Object.keys(wrong)).toEqual(['fields.budget']);
    expect(await update(id, {})).toMatchObject({ name: 'Apollo', fields: { note: 'kept' } });
  });

  test("an update's values are undone with the caller's transaction", async () => {
    const { id } = await create({ note: 'kept', tags: ['food'] });
    const undone = db.transaction(async (tx) => {
      await update(id, { name: 'changed', fields: { note: null, budget: '1', tags: ['rent'] } }, tx as unknown as DrizzleTx);
      throw new Error('undo');
    });
    expect(await undone.catch((e: Error) => e.message)).toBe('undo');
    expect(await update(id, {})).toMatchObject({ name: 'Apollo', fields: { note: 'kept', tags: ['food'] } });
  });

  test('as many choices as both limits let through are saved', async () => {
    await pool.query("insert into field_definitions (tenant_id, label, entity_type, key, type) select $1, n, 'customer', 'many' || n, 'options' from generate_series(1, 200) n", [A]);
    await pool.query(
      "insert into field_options (tenant_id, field_id, type, key, label, position) select $1, id, type, 'o' || n, n, n from field_definitions, generate_series(1, 100) n where tenant_id = $1 and key like 'many%'",
      [A],
    );
    const hundred = Array.from({ length: 100 }, (_, i) => `o${i + 1}`);
    const every = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`many${i + 1}`, hundred]));
    expect((await create(every)).fields).toEqual(every);
  });

  test('an id in capitals names its row', async () => {
    expect((await create({ main_warehouse: WAREHOUSE_A.toUpperCase() })).fields).toEqual({ main_warehouse: WAREHOUSE_A });
  });

  test("what Postgres can't take: a zero byte, half of a surrogate pair, more keys than a statement holds", async () => {
    const before = await rowCount();
    for (const bad of ['a\0b', 'half \ud83c', '\udf55 half']) {
      const noOption = `This field has no option '${bad}'. Use the keys it has, or add it first, as a field_option of this field.`;
      expect(await refused(create({ note: bad, budget: bad, stage: bad, tags: ['food', bad], [bad]: 'x', nope: bad }))).toEqual({
        'fields.note': 'This field takes text with no zero byte and no half of a surrogate pair.',
        'fields.budget': 'This field takes a number, as 1200.5 or "1200.50".',
        'fields.stage': noOption,
        'fields.tags': noOption,
        [`fields.${bad}`]: 'There is no such custom field.',
        'fields.nope': 'There is no such custom field.',
      });
    }
    const many = Array.from({ length: 70_000 }, (_, i) => `k${i}`);
    expect(await refused(create({ tags: many, note: many }))).toEqual({ 'fields.tags': 'This field takes at most 100 options.', 'fields.note': 'This field takes text.' });
    expect(await rowCount()).toBe(before);
  });

  test('a field sent as undefined is left out, as a column is', async () => {
    const { id, fields } = await create({ note: undefined, budget: '5' });
    expect(fields).toEqual({ budget: '5' });
    expect((await update(id, { fields: { budget: undefined } }))!.fields).toEqual({ budget: '5' });
  });

  test('more fields than one statement should name', async () => {
    const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`k${i}`, 1]));
    expect(Object.keys(await refused(create(many)))).toEqual(['fields']);
  });
});

describe("a field that points at one person's own row", () => {
  const ANN = 'a0000000-0000-4000-8000-000000000001';
  const BOB = 'b0000000-0000-4000-8000-000000000001';
  const as = <T>(userId: string, work: () => Promise<T>, tenantId = A) => withRequester({ userId, tenantId, roles: [], grants: new Map() } as never, work);
  const entryOf = async (userId: string, tenantId = A) =>
    (await db.insert(catalog_entries).values({ tenantId, userId, sku: `${userId}-${Math.random()}`, title: 'mine' } as never).returning())[0]!.id;
  /** What one write is told for an id, with the id taken out. */
  const toldFor = async (write: Promise<unknown>, id: string) => JSON.stringify(await refused(write)).replaceAll(id, '<id>');

  test("Ann may name hers; Bob is told the same about Ann's, a deleted one, another tenant's and none", async () => {
    const anns = await entryOf(ANN);
    const deleted = await entryOf(BOB);
    await db.update(catalog_entries).set({ deletedAt: new Date() }).where(eq(catalog_entries.id, deleted));
    const abroad = await entryOf(BOB, B);
    expect((await as(ANN, () => create({ entry: anns }))).fields).toEqual({ entry: anns });
    const { id } = await as(BOB, () => create({ note: 'x' }));
    const before = await rowCount();
    for (const way of [(entry: string) => create({ entry }), (entry: string) => update(id, { fields: { entry } })]) {
      const none = await toldFor(as(BOB, () => way(NOBODY)), NOBODY);
      expect(none).toContain('fields.entry');
      for (const hidden of [anns, deleted, abroad]) expect(await toldFor(as(BOB, () => way(hidden)), hidden)).toBe(none);
    }
    expect(await rowCount()).toBe(before);
    // Ann's own deleted one is as gone for her.
    await db.update(catalog_entries).set({ deletedAt: new Date() }).where(eq(catalog_entries.id, anns));
    expect(Object.keys(await refused(as(ANN, () => create({ entry: anns }))))).toEqual(['fields.entry']);
  });

  test('a value the record has already passes, in capitals too; a second hidden row does not, nor the same one in another field or record', async () => {
    const [anns, second] = [await entryOf(ANN), await entryOf(ANN)];
    await db.insert(field_definitions).values({ tenantId: A, label: 'x', entityType: 'customer', key: 'entry_2', type: 'catalog_entry' } as never);
    const { id } = await as(ANN, () => create({ entry: anns, note: 'x' }));
    expect((await as(BOB, () => update(id, { fields: { entry: anns, note: 'y' } })))!.fields).toEqual({ entry: anns, note: 'y' });
    expect((await as(BOB, () => update(id, { fields: { entry: anns.toUpperCase() } })))!.fields).toEqual({ entry: anns, note: 'y' });
    expect(Object.keys(await refused(as(BOB, () => update(id, { fields: { entry: second } }))))).toEqual(['fields.entry']);
    expect(Object.keys(await refused(as(BOB, () => update(id, { fields: { entry: anns, entry_2: anns } }))))).toEqual(['fields.entry_2']);
    const other = await as(BOB, () => create({ note: 'mine' }));
    expect(Object.keys(await refused(as(BOB, () => update(other.id, { fields: { entry: anns } }))))).toEqual(['fields.entry']);
    // Bob may take it off, and then it is gone for him.
    await as(BOB, () => update(id, { fields: { entry: null } }));
    expect(Object.keys(await refused(as(BOB, () => update(id, { fields: { entry: anns } }))))).toEqual(['fields.entry']);
  });

  test("the app itself may name anybody's, of the record's tenant only, also with all tenants open", async () => {
    const [anns, abroad] = [await entryOf(ANN), await entryOf(ANN, B)];
    expect((await withRequester(systemActor(A), () => create({ entry: anns }))).fields).toEqual({ entry: anns });
    await withRequester(systemActor(A), () =>
      withAllTenants(async () => {
        expect((await create({ entry: anns })).fields).toEqual({ entry: anns });
        expect(Object.keys(await refused(create({ entry: abroad })))).toEqual(['fields.entry']);
      }),
    );
  });

  test('Ann can delete hers for good while a record of Bob names it, and the value goes with it', async () => {
    const anns = await entryOf(ANN);
    const { id } = await as(ANN, () => create({ entry: anns, note: 'x' }));
    await db.delete(catalog_entries).where(eq(catalog_entries.id, anns));
    expect(await fieldsOf(id)).toEqual({ note: 'x' });
  });
});

describe('a definition that changes', () => {
  test('a save that Postgres ends, and ends again, because the row it points at is being deleted is told to go again', async () => {
    // What a deadlock ends with. A real one needs the delete to stand between two statements of the save.
    await pool.query("create function ended() returns trigger language plpgsql as $$ begin raise exception 'deadlock detected' using errcode = '40P01'; end $$");
    await pool.query('create trigger ended before insert on customer_field_values execute function ended()');
    try {
      const err = await create({ main_warehouse: WAREHOUSE_A }).catch((e: unknown) => e);
      expect(err).toMatchObject({ name: 'GivenUpError', tries: 2 });
      expect(knownErrorAnswer(err)).toMatchObject({ status: 409, key: 'try_again' });
    } finally {
      await pool.query('drop function ended cascade');
    }
  });

  test('a retired field is unknown and out of answers; restored, its value is back', async () => {
    const { id } = await create({ budget: '5', note: 'x' });
    await db.update(field_definitions).set({ deletedAt: new Date() }).where(eq(field_definitions.key, 'budget'));
    expect(await fieldsOf(id)).toEqual({ note: 'x' });
    expect(Object.keys(await refused(update(id, { fields: { budget: '6' } })))).toEqual(['fields.budget']);
    await db.update(field_definitions).set({ deletedAt: null }).where(eq(field_definitions.key, 'budget'));
    expect(await fieldsOf(id)).toEqual({ budget: '5', note: 'x' });
  });

  const change = (key: string, patch: Record<string, unknown>) =>
    explainTypeChange(patch, () => db.update(field_definitions).set(patch).where(and(eq(field_definitions.key, key), eq(field_definitions.tenantId, A))));

  test('a type that is held, by a value or by an option alone, is refused in words somebody can act on', async () => {
    await create({ budget: '5' });
    for (const [key, type] of [['budget', 'text'], ['stage', 'options']] as const) {
      const err = await change(key, { type }).then(() => null, (e) => e);
      expect(err).toMatchObject({ status: 409, code: 'still_referenced' });
      expect(err.message).toContain("A field for tags starts as 'options'");
      expect(err.message).not.toMatch(/customer_field|_fk/);
    }
    // One that nothing holds changes, and any other refusal is told as it was.
    await change('note', { type: 'number' });
    const taken = await change('note', { key: 'budget' }).then(() => null, (e) => e);
    expect(taken).toBeInstanceOf(Error);
    expect(taken.message).not.toContain('starts as');
  });

  /** Runs `meanwhile` on another connection after the fields were looked up and before they are written. */
  const saving = (fields: CustomFieldInputs, meanwhile: () => Promise<unknown>) =>
    store.create<Row, Customer>(db, undefined, { tenantId: A, name: 'x', status: 'open', fields } as never, {
      tenantOf: (row) => row.tenantId,
      insert: async (row, on) => {
        await meanwhile();
        return (await on!.insert(customers).values(row as never).returning())[0] as Customer;
      },
    });

  test.each([
    ['its type', { budget: '5' }, `update field_definitions set type = 'text' where key = 'budget'`],
    ['its option deleted', { stage: 'won' }, `delete from field_options where key = 'won'`],
    ['a choice deleted', { tags: ['food'] }, `delete from field_options where key = 'food'`],
    ['its row deleted', { main_warehouse: WAREHOUSE_A }, 'delete from warehouses'],
  ])('%s, while a value is saved: a 409 that names nothing of ours, and nothing saved', async (_what, fields, statement) => {
    const before = (await pool.query('select count(*)::int n from customers')).rows[0].n;
    const err = await saving(fields, () => pool.query(statement)).then(() => null, (e) => e);
    expect(err).toMatchObject({ status: 409, code: 'custom_field_changed' });
    expect(err.message).not.toMatch(/customer_field|_fk|budget|won/);
    expect((await pool.query('select count(*)::int n from customers')).rows[0].n).toBe(before);
  });
});

test('two writers of one record, their keys in opposite orders, all succeed', async () => {
  const { id } = await create({ budget: '0', note: 'x', vip: true });
  const forward = { budget: '1', note: 'a', vip: false, tags: ['food', 'rent'] };
  const backward = { tags: ['rent', 'travel'], vip: true, note: 'b', budget: '2' };
  const writes = Array.from({ length: 40 }, (_, i) => update(id, { fields: i % 2 === 0 ? forward : backward }));
  const results = await Promise.allSettled(writes);
  expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
  expect([['food', 'rent'], ['travel', 'rent']]).toContainEqual((await fieldsOf(id)).tags as string[]);
});

test("a tenant's list of fields: its own live ones, each with its options in order", async () => {
  await db.update(field_definitions).set({ deletedAt: new Date() }).where(eq(field_definitions.key, 'vip'));
  const listed = await store.describe(db, A);
  expect(listed.map((f) => f.key)).toEqual(['budget', 'call', 'entry', 'main_warehouse', 'note', 'other_warehouse', 'stage', 'start_day', 'tags']);
  expect(listed.find((f) => f.key === 'tags')).toEqual({
    id: expect.any(String),
    key: 'tags',
    label: 'TAGS',
    type: 'options',
    options: ['travel', 'food', 'rent'].map((key) => ({ id: expect.any(String), key, label: key.toUpperCase() })),
  });
  // The list says its version, which is no part of it.
  expect(fieldsVersionOf(listed)).toBe(await store.version(db, A));
  expect(JSON.parse(JSON.stringify(listed))).toEqual(listed);
  expect(listed.find((f) => f.key === 'budget')).toEqual({ id: expect.any(String), key: 'budget', label: 'BUDGET', type: 'number' });
});

describe("the version of a tenant's fields", () => {
  const stage = () => and(eq(field_definitions.key, 'stage'), eq(field_definitions.tenantId, A));
  const won = () => and(eq(field_options.key, 'won'), eq(field_options.tenantId, A));
  const fieldId = async (key: string, tenant = A) => (await db.select().from(field_definitions).where(and(eq(field_definitions.key, key), eq(field_definitions.tenantId, tenant))))[0]!.id;
  const option = async (key: string, tenant = A) => db.insert(field_options).values({ tenantId: tenant, fieldId: await fieldId('stage', tenant), type: 'option', key, label: key, position: 9 } as never);
  const field = (key: string, tenant = A) => db.insert(field_definitions).values({ tenantId: tenant, label: key, entityType: 'customer', key, type: 'text' } as never);

  /** Each is one change, after the ones before it. */
  const CHANGES: Record<string, () => Promise<unknown>> = {
    'a new field': () => field('fresh'),
    "a field's key": () => db.update(field_definitions).set({ key: 'phase' }).where(stage()),
    "a field's label": () => db.update(field_definitions).set({ label: 'Phase' }).where(eq(field_definitions.key, 'phase')),
    "a field's type": () => db.update(field_definitions).set({ type: 'number' }).where(eq(field_definitions.key, 'fresh')),
    'a retired field': () => db.update(field_definitions).set({ deletedAt: new Date() }).where(eq(field_definitions.key, 'note')),
    'a new option': async () => db.insert(field_options).values({ tenantId: A, fieldId: await fieldId('phase'), type: 'option', key: 'open', label: 'Open', position: 9 } as never),
    "an option's key": () => db.update(field_options).set({ key: 'gained' }).where(won()),
    "an option's label": () => db.update(field_options).set({ label: 'Gained' }).where(eq(field_options.key, 'gained')),
    "an option's position": () => db.update(field_options).set({ position: 20 }).where(eq(field_options.key, 'gained')),
    'an option deleted and made again under its key': async () => {
      const [before] = await db.delete(field_options).where(and(eq(field_options.key, 'open'), eq(field_options.tenantId, A))).returning();
      // The id beside the old one, so that it keeps its place in the order of ids: only the id itself is another.
      const id = before!.id.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
      await db.insert(field_options).values({ ...before, id } as never);
    },
  };

  test('changes with each change of what a row shows or a form offers, and the list says the new one', async () => {
    const seen = [await store.version(db, A)];
    for (const [what, change] of Object.entries(CHANGES)) {
      await change();
      const version = await store.version(db, A);
      expect([what, seen.includes(version)]).toEqual([what, false]);
      expect(fieldsVersionOf(await store.describe(db, A))).toBe(version);
      seen.push(version);
    }
    // A restored field is the fields as they were before it was retired.
    const retired = await store.version(db, A);
    await db.update(field_definitions).set({ deletedAt: null }).where(eq(field_definitions.key, 'note'));
    expect(await store.version(db, A)).not.toBe(retired);
  });

  test("stays for a saved value, another tenant's fields, and a column no form reads", async () => {
    const before = await store.version(db, A);
    await create({ budget: '5', tags: ['food'] });
    await field('theirs', B);
    await db.update(field_definitions).set({ label: 'Theirs' }).where(and(eq(field_definitions.key, 'stage'), eq(field_definitions.tenantId, B)));
    const [theirStage] = await db.select().from(field_definitions).where(and(eq(field_definitions.key, 'stage'), eq(field_definitions.tenantId, B)));
    await db.insert(field_options).values({ tenantId: B, fieldId: theirStage!.id, type: 'option', key: 'more', label: 'More', position: 9 } as never);
    await db.update(field_definitions).set({ updatedAt: new Date(Date.now() + 60_000) } as never).where(eq(field_definitions.tenantId, A));
    expect(await store.version(db, A)).toBe(before);
  });

  test('is there for a tenant with no field', async () => {
    const none = await store.version(db, NOBODY);
    expect(none).toMatch(/^[0-9a-f]{32}$/);
    const listed = await store.describe(db, NOBODY);
    expect([listed, fieldsVersionOf(listed)]).toEqual([[], none]);
  });
});

const ANN = 'a0000000-0000-4000-8000-000000000001';
const BOB = 'b0000000-0000-4000-8000-000000000001';
/** A record named `name`. */
const named = async (name: string, fields: CustomFieldInputs, tenant = A) => {
  const { id } = await create(fields, { tenant });
  await db.update(customers).set({ name }).where(eq(customers.id, id));
  return id;
};

describe('what a search finds', () => {
  /** The names of the tenant's records that match, sorted by `sortBy` or else by name. */
  const found = async (asked: CustomFieldSearch, { tenant = A, order = 'asc' }: { tenant?: string; order?: 'asc' | 'desc' } = {}) => {
    const { where, sort } = await store.search(db, () => tenant, asked);
    const by = sort === undefined ? customers.name : sql`${(order === 'asc' ? asc : desc)(sort(customers))} nulls last`;
    const rows = await db.select({ name: customers.name }).from(customers).where(and(eq(customers.tenantId, tenant), where?.(customers))).orderBy(by, customers.name);
    return rows.map((row) => row.name).join(' ');
  };

  const LONG = 'x'.repeat(100);
  test.each<[string, CustomFieldInputs, CustomFieldInputs, readonly unknown[]]>([
    ['a text, whole and with its capitals', { note: 'ring' }, { note: 'Ring' }, ['ring']],
    ['a text by all of it, not the 100 characters its index holds', { note: `${LONG}one` }, { note: `${LONG}two` }, [`${LONG}one`]],
    ['a number, however it is written', { budget: '1200.50' }, { budget: '1200.51' }, ['1200.5', '1200.500', 1200.5]],
    ['a yes, which a query string writes as text', { vip: true }, { vip: false }, [true, 'true']],
    ['a no', { vip: false }, { vip: true }, [false, 'false']],
    ['a day', { start_day: '2028-02-29' }, { start_day: '2028-03-01' }, ['2028-02-29']],
    ['a moment, in any zone', { call: '2027-03-12T09:30:00Z' }, { call: '2027-03-12T09:30:00+02:00' }, ['2027-03-12T09:30:00Z', '2027-03-12T11:30:00+02:00']],
    ['an option', { stage: 'won' }, { stage: 'lost' }, ['won']],
    ['one of several options, alone or in a list', { tags: ['food', 'rent'] }, { tags: ['travel'] }, ['food', ['food'], ['rent']]],
  ])('%s', async (_what, mine, other, asked) => {
    await named('mine', mine);
    await named('other', other);
    await named('none', {});
    for (const value of asked) expect([value, await found({ fields: { [Object.keys(mine)[0]!]: value } })]).toEqual([value, 'mine']);
  });

  test('a row by its id, in capitals too, and by the field that names it', async () => {
    await named('main', { main_warehouse: WAREHOUSE_A });
    await named('other', { other_warehouse: WAREHOUSE_A });
    expect(await found({ fields: { main_warehouse: WAREHOUSE_A } })).toBe('main');
    expect(await found({ fields: { main_warehouse: WAREHOUSE_A.toUpperCase() } })).toBe('main');
    expect(await found({ fields: { other_warehouse: WAREHOUSE_A } })).toBe('other');
  });

  test('all of what is asked: every option of a list, and every field', async () => {
    await named('both', { tags: ['food', 'rent'], vip: true });
    await named('food', { tags: ['food'], vip: true });
    await named('all', { tags: ['food', 'rent', 'travel'], vip: false });
    expect(await found({ fields: { tags: ['food', 'rent'] } })).toBe('all both');
    expect(await found({ fields: { tags: ['food', 'rent'], vip: 'true' } })).toBe('both');
    expect(await found({ fields: { tags: 'food', vip: true } })).toBe('both food');
  });

  test('nothing asked is no filter, and no look-up', async () => {
    expect(await store.search(db, () => A, {})).toEqual({});
    expect(await store.search(db, () => A, { fields: {} })).toEqual({});
    expect(await store.search(db, () => A, { fields: { budget: undefined } })).toEqual({});
  });

  test('sorted by a value, both ways, and the records without it last in both', async () => {
    for (const [name, budget] of [['nine', '9'], ['ten', '10'], ['minus', '-1']] as const) await named(name, { budget });
    await named('none', {});
    expect(await found({ sortBy: 'budget' })).toBe('minus nine ten none');
    expect(await found({ sortBy: 'budget' }, { order: 'desc' })).toBe('ten nine minus none');
    expect(await found({ fields: { budget: 9 }, sortBy: 'budget' })).toBe('nine');
  });

  test('an option sorts by its place among the others, not by its key', async () => {
    await named('lost', { stage: 'lost' });
    await named('won', { stage: 'won' });
    await named('none', { tags: ['food'] });
    expect(await found({ sortBy: 'stage' })).toBe('won lost none');
    expect(await found({ sortBy: 'stage' }, { order: 'desc' })).toBe('lost won none');
  });

  test('all that is wrong is told at once, by key, in the words of a write', async () => {
    const fields = JSON.parse(
      `{ "nope": "1", "budget": "x", "vip": "yes", "stage": "maybe", "tags": ["food", "gone"], "note": "", "start_day": null, "main_warehouse": "${NOBODY}", "constructor": "x", "__proto__": "x", "a\\u0000b": "x", "call": "2027-03-12T09:30:00Z" }`,
    );
    const none = 'There is no such custom field.';
    const noOption = (key: string) => `This field has no option '${key}'. Use the keys it has, or add it first, as a field_option of this field.`;
    expect(await refused(store.search(db, () => A, { fields, sortBy: 'nope' }))).toEqual({
      'fields.nope': none,
      'fields.constructor': none,
      'fields.__proto__': none,
      'fields.a\0b': none,
      'fields.budget': 'This field takes a number, as 1200.5 or "1200.50".',
      'fields.vip': 'This field takes true or false.',
      'fields.stage': noOption('maybe'),
      'fields.tags': noOption('gone'),
      'fields.note': 'This field takes a value to match.',
      'fields.start_day': 'This field takes a value to match.',
      'fields.main_warehouse': 'This field takes the id of a warehouse.',
      sort_by: none,
    });
  });

  test('several options give no order, and an empty name is no field', async () => {
    expect(await refused(store.search(db, () => A, { sortBy: 'tags' }))).toEqual({ sort_by: 'This field holds several options, so it gives no order.' });
    for (const sortBy of ['', '__proto__', 'constructor', 'a\0b', 'Budget']) expect(await refused(store.search(db, () => A, { sortBy }))).toEqual({ sort_by: 'There is no such custom field.' });
  });

  test('a retired field is one that is not there', async () => {
    await named('mine', { budget: '5' });
    await db.update(field_definitions).set({ deletedAt: new Date() }).where(eq(field_definitions.key, 'budget'));
    expect(await refused(store.search(db, () => A, { fields: { budget: 5 }, sortBy: 'budget' }))).toEqual({ 'fields.budget': 'There is no such custom field.', sort_by: 'There is no such custom field.' });
  });

  test('at most 20 values, each option of a list being one: planning 100 took seconds', async () => {
    const some = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 1]));
    const told = (n: number) => ({ fields: `A search matches at most 20 values of custom fields, and each option in a list is one; this has ${n}.` });
    expect(await refused(store.search(db, () => A, { fields: some(21) }))).toEqual(told(21));
    expect(await refused(store.search(db, () => A, { fields: { ...some(18), tags: ['food', 'rent', 'travel'] } }))).toEqual(told(21));
    // 20 are looked up, and a sort is none of them.
    expect(Object.keys(await refused(store.search(db, () => A, { fields: { ...some(18), tags: ['food', 'rent'] }, sortBy: 'budget' })))).toHaveLength(18);
  });

  test("another tenant's field, option and row are told exactly like ones that never were", async () => {
    const fieldOfB = (await db.select().from(field_definitions).where(sql`tenant_id = ${B} and key = 'stage'`))[0]!.id;
    await db.insert(field_options).values({ tenantId: B, fieldId: fieldOfB, type: 'option', key: 'of_b', label: 'x', position: 9 } as never);
    await named('theirs', { only_b: 'x', stage: 'of_b', main_warehouse: WAREHOUSE_B }, B);
    const told = async (asked: CustomFieldSearch, name: string) => JSON.stringify(await refused(store.search(db, () => A, asked))).replaceAll(name, '<it>');
    for (const [ask, theirs, never] of [
      [(key: string) => ({ fields: { [key]: 'x' } }), 'only_b', 'never'],
      [(key: string) => ({ sortBy: key }), 'only_b', 'never'],
      [(option: string) => ({ fields: { stage: option } }), 'of_b', 'never'],
      [(id: string) => ({ fields: { main_warehouse: id } }), WAREHOUSE_B, NOBODY],
    ] as const) {
      expect(await told(ask(theirs), theirs)).toBe(await told(ask(never), never));
    }
    // In B they are all there, and a key both tenants have finds each its own.
    expect(await found({ fields: { only_b: 'x', stage: 'of_b', main_warehouse: WAREHOUSE_B }, sortBy: 'only_b' }, { tenant: B })).toBe('theirs');
    await named('ours', { note: 'same' });
    await named('b', { note: 'same' }, B);
    expect([await found({ fields: { note: 'same' } }), await found({ fields: { note: 'same' } }, { tenant: B })]).toEqual(['ours', 'b']);
  });

  test('every statement names the tenant of each table it reads, and each condition and the sort the record too', async () => {
    const fields = { note: 'x', stage: 'won', tags: ['food', 'rent'], main_warehouse: WAREHOUSE_A };
    const lookUps: string[] = [];
    const watched = drizzle({ client: pool, logger: { logQuery: (text) => void lookUps.push(text) } }) as unknown as DrizzleClient;
    const { where, sort } = await store.search(watched, () => A, { fields, sortBy: 'stage' });
    expect(lookUps).toHaveLength(2);
    for (const table of ['field_definitions', 'field_options']) expect(lookUps[0]).toMatch(new RegExp(`"${table}"\\."tenant_id" = \\$\\d+`));
    expect(lookUps[1]).toMatch(/"warehouses"\."tenant_id" = \$\d+/);
    const query = db.select({ id: customers.id }).from(customers).where(where!(customers)).orderBy(sort!(customers)).toSQL();
    const parts = query.sql.split(/(?=exists \(select|array_position\()/).slice(1);
    // A text, an option, a row, one for each of two choices, and the sort.
    expect(parts).toHaveLength(6);
    for (const part of parts) {
      expect(part).toMatch(/"?cf_v"?\."customer_id" = "customers"\."id" and "?cf_v"?\."tenant_id" = \$\d+ and "?cf_v"?\."field_id" = \$\d+/);
    }
    // The options' own table, which the sort reads for their order.
    expect(parts.at(-1)).toMatch(/"?cf_o"?\."tenant_id" = \$\d+/);
    // Four fields and a sort, two choices of one field and the options' table: each time the caller's tenant, none another's.
    expect(query.params.filter((param) => param === A)).toHaveLength(7);
  });

  test("a row the caller can't read is told like one that never was: it finds no record, and says of none that it is there", async () => {
    const as = <T>(userId: string, work: () => Promise<T>) => withRequester({ userId, tenantId: A, roles: [], grants: new Map() } as never, work);
    const entryOf = async (userId: string, tenantId = A) => (await db.insert(catalog_entries).values({ tenantId, userId, sku: `s${Math.random()}`, title: 'x' } as never).returning())[0]!.id;
    const [anns, deleted, abroad] = [await entryOf(ANN), await entryOf(BOB), await entryOf(BOB, B)];
    await as(ANN, () => named('names it', { entry: anns }));
    await as(BOB, () => named('names a deleted one', { entry: deleted }));
    await db.update(catalog_entries).set({ deletedAt: new Date() }).where(eq(catalog_entries.id, deleted));
    expect(await as(ANN, () => found({ fields: { entry: anns } }))).toBe('names it');
    for (const id of [NOBODY, anns, deleted, abroad]) {
      expect([id, await refused(as(BOB, () => store.search(db, () => A, { fields: { entry: id } })))]).toEqual([id, { 'fields.entry': 'This field takes the id of a catalog_entry.' }]);
    }
  });
});

describe('a range', () => {
  /** The names of the tenant's records that are in it, by name. */
  const found = async (fields: CustomFieldInputs, tenant = A) => {
    const { where } = await store.search(db, () => tenant, { fields });
    const rows = await db.select({ name: customers.name }).from(customers).where(and(eq(customers.tenantId, tenant), where?.(customers))).orderBy(customers.name);
    return rows.map((row) => row.name).join(' ');
  };

  test.each<[string, string, readonly [unknown, unknown, unknown], (readonly [unknown, unknown, unknown])?]>([
    ['a number', 'budget', ['99.99', '100', '100.01'], [99.99, 100, 100.01]],
    ['a day', 'start_day', ['2027-02-28', '2027-03-01', '2027-03-02']],
    ['a moment, in any zone', 'call', ['2027-03-01T04:59:59.999Z', '2027-03-01T05:00:00Z', '2027-03-01T05:00:00.001Z'], ['2027-03-01T05:59:59.999+01:00', '2027-03-01T00:00:00-05:00', '2027-03-01T05:00:00.001Z']],
  ])('%s: the value itself is in with from and to, out with over and under', async (_what, key, stored, asked = stored) => {
    for (const [i, name] of (['below', 'same', 'above'] as const).entries()) await named(name, { [key]: stored[i] });
    // A record without the field is in no range.
    await named('none', {});
    const [low, mid, high] = asked;
    const got = async (range: object) => found({ [key]: range });
    expect(await got({ from: mid })).toBe('above same');
    expect(await got({ over: mid })).toBe('above');
    expect(await got({ to: mid })).toBe('below same');
    expect(await got({ under: mid })).toBe('below');
    expect(await got({ from: low, to: mid })).toBe('below same');
    expect(await got({ over: low, under: high })).toBe('same');
    expect(await got({ from: mid, to: mid })).toBe('same');
    expect(await got({ from: high, to: low })).toBe('');
    expect(await got({ over: undefined, from: high })).toBe('above');
  });

  test('with a tag, a sort and a second tenant; total is what it leaves', async () => {
    for (const [name, budget, tag] of [['a', '50', 'food'], ['b', '150', 'food'], ['c', '300', 'food'], ['d', '500', 'rent']] as const) await named(name, { budget, tags: [tag] });
    await named('theirs', { budget: '200', tags: ['food'] }, B);
    const service = new CustomerService(new CustomerRepository(drizzle({ client: pool, relations }) as never));
    const asked = { fields: { budget: { over: '100' }, tags: 'food' }, sort_by: 'fields.budget', sort_order: 'desc', page: 1, pageSize: 1 } as const;
    const page = await withRequester({ userId: ANN, tenantId: A, roles: ['member'], grants: new Map([['customer.read', new Set(['tenant'])]]) } as never, () => service.search(asked));
    expect([(page.items as Customer[]).map((row) => row.name), page.total, page.pageCount]).toEqual([['c'], 2, 2]);
    expect(await found({ budget: { over: '100' } }, B)).toBe('theirs');
  });

  test('one condition for the field, with both ends in it', async () => {
    const { where } = await store.search(db, () => A, { fields: { budget: { from: '100', under: '200' } } });
    const query = db.select({ id: customers.id }).from(customers).where(where!(customers)).toSQL();
    expect(query.sql.match(/exists \(/g)).toHaveLength(1);
    expect(query.sql).toMatch(/"?cf_v"?\."tenant_id" = \$\d+ and "?cf_v"?\."field_id" = \$\d+ and "?cf_v"?\."number_value" >= \$\d+ and "?cf_v"?\."number_value" < \$\d+/);
  });

  test('all that is wrong is told at once, each by its key', async () => {
    const day = 'This field takes a moment with its zone, as 2027-03-01T00:00:00-05:00, in a year from 100 to 9999.';
    const noOrder = 'This field has no order, so it takes no range: give it a value to match.';
    const write = async (fields: CustomFieldInputs) => (await refused(store.search(db, () => A, { fields })));
    expect(
      await write({ nope: { over: 1 }, note: { from: 'a' }, vip: { from: true }, stage: { from: 'won' }, tags: { over: 'food' }, main_warehouse: { from: NOBODY }, budget: { over: 'many' }, start_day: { from: '2027-02-30' }, call: { from: '2027-03-01', to: '2027-03-31' } }),
    ).toEqual({
      'fields.nope': 'There is no such custom field.',
      'fields.note': noOrder,
      'fields.vip': noOrder,
      'fields.stage': noOrder,
      'fields.tags': noOrder,
      'fields.main_warehouse': noOrder,
      'fields.budget': 'This field takes a number, as 1200.5 or "1200.50".',
      'fields.start_day': 'This field takes a day, as 2027-03-12.',
      'fields.call': day,
    });
    expect(await write({ call: { to: '2027-03-12T09:30:00' } })).toEqual({ 'fields.call': day });
    for (const end of ['', null]) expect(await write({ budget: { from: end } })).toEqual({ 'fields.budget': 'This field takes a number, as 1200.5 or "1200.50".' });
    expect(await write({ budget: {} })).toEqual({ 'fields.budget': 'This range is empty: it takes from, to, over and under.' });
    expect(await write({ budget: { from: 1, over: 2 } })).toEqual({ 'fields.budget': "A range takes 'from' or 'over', not both." });
    expect(await write({ budget: { to: 1, under: 2 } })).toEqual({ 'fields.budget': "A range takes 'to' or 'under', not both." });
    expect(await write({ budget: { gte: 1 } })).toEqual({ 'fields.budget': "A range has no 'gte': it takes from, to, over and under." });
    // An exact filter and a write say what they said before.
    expect(await write({ call: '2027-03-01' })).toEqual({ 'fields.call': 'This field takes a moment with its offset, as 2027-03-12T09:30:00Z, in a year from 100 to 9999.' });
    expect(await refused(create({ budget: { over: '1' } }))).toEqual({ 'fields.budget': 'This field takes a number, as 1200.5 or "1200.50".' });
  });

  test("another tenant's key is told like one that never was", async () => {
    const told = async (key: string) => JSON.stringify(await refused(store.search(db, () => A, { fields: { [key]: { from: 'a' } } }))).replaceAll(key, '<it>');
    expect(await told('only_b')).toBe(await told('never'));
  });

  test('each end is one of the 20 values', async () => {
    const some = Object.fromEntries(Array.from({ length: 19 }, (_, i) => [`k${i}`, 1]));
    const message = 'A search matches at most 20 values of custom fields, and each option in a list and each end of a range is one; this has 21.';
    expect(await refused(store.search(db, () => A, { fields: { ...some, budget: { from: 1, to: 2 } } }))).toEqual({ fields: message });
    expect(Object.keys(await refused(store.search(db, () => A, { fields: { ...some, budget: { from: 1 } } })))).toHaveLength(19);
  });

  test('a few hundred random ranges find what a plain loop finds', async () => {
    let seed = 20271227;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    // Few values, so that ends often land on one.
    const KINDS = {
      budget: () => String((next(41) - 20) / 4),
      start_day: () => `2027-03-${String(1 + next(28)).padStart(2, '0')}`,
      call: () => `2027-03-01T${String(next(24)).padStart(2, '0')}:00:00Z`,
    };
    const num = (key: string, value: string) => (key === 'budget' ? Number(value) : Date.parse(value));
    const records: { name: string; fields: Record<string, string> }[] = [];
    for (let i = 0; i < 80; i++) {
      const fields = Object.fromEntries(Object.entries(KINDS).filter(() => next(5) > 0).map(([key, make]) => [key, make()]));
      records.push({ name: `r${String(i).padStart(2, '0')}`, fields });
      await named(records[i]!.name, fields);
    }
    const holds = { from: (v: number, e: number) => v >= e, over: (v: number, e: number) => v > e, to: (v: number, e: number) => v <= e, under: (v: number, e: number) => v < e };
    let some = 0;
    for (let i = 0; i < 400; i++) {
      const key = (Object.keys(KINDS) as (keyof typeof KINDS)[])[next(3)]!;
      const [lower, upper] = [[undefined, 'from', 'over'][next(3)], [undefined, 'to', 'under'][next(3)]];
      const ends = [lower, upper ?? (lower === undefined ? 'to' : undefined)].flatMap((word) => (word === undefined ? [] : [[word as keyof typeof holds, KINDS[key]()] as const]));
      const range = Object.fromEntries(ends);
      const looped = records.filter(({ fields }) => fields[key] !== undefined && ends.every(([word, end]) => holds[word](num(key, fields[key]!), num(key, end))));
      some += looped.length > 0 ? 1 : 0;
      expect([key, range, await found({ [key]: range })]).toEqual([key, range, looped.map((r) => r.name).join(' ')]);
    }
    // Not a loop that agrees about nothing.
    expect(some).toBeGreaterThan(300);
  }, 60_000);

  test('a range is found in the index on field, value and record', async () => {
    const [field] = await db.select().from(field_definitions).where(sql`tenant_id = ${A} and key = 'budget'`);
    await pool.query(
      `with made as (insert into customers (tenant_id, name, status) select $1, 'n' || i, 'open' from generate_series(1, 20000) i returning id)
       insert into customer_field_values (customer_id, field_id, tenant_id, entity_type, type, number_value)
       select id, $2, $1, 'customer', 'number', row_number() over () from made`,
      [A, field!.id],
    );
    await pool.query('analyze customers, customer_field_values');
    const { where } = await store.search(db, () => A, { fields: { budget: { over: '100', under: '120' } } });
    const query = db.select({ id: customers.id }).from(customers).where(and(eq(customers.tenantId, A), where!(customers))).toSQL();
    const { rows } = await pool.query(`explain ${query.sql}`, query.params);
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
    console.log(plan);
    expect(plan).toMatch(/Index.*customer_field_values_number_value/);
    expect(plan).toMatch(/Index Cond: .*number_value > .*number_value < /);
  }, 60_000);
});

describe("the generated service's page", () => {
  const statements: string[] = [];
  const service = () =>
    new CustomerService(new CustomerRepository(drizzle({ client: pool, relations, logger: { logQuery: (text) => void statements.push(text) } }) as never));
  const signedIn = <T>(work: () => Promise<T>, tenantId = A) => withRequester({ userId: ANN, tenantId, roles: ['member'], grants: new Map([['customer.read', new Set(['tenant'])]]) } as never, work);
  const names = (page: { items: unknown[] }) => (page.items as Customer[]).map((row) => row.name);

  test("pages don't overlap, also where every value is the same, and total is what the filter leaves", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push(await named(`c${i}`, { budget: i < 5 ? '1' : null, tags: ['food'] }));
    // Those with the value, then those without, and among equals the id decides.
    const inOrder = [ids.slice(0, 5), ids.slice(5)].flatMap((some) => some.sort().reverse());
    await named('other', { tags: ['rent'], budget: '1' });
    await named('theirs', { tags: ['food'], budget: '1' }, B);
    for (const sort_order of ['asc', 'desc'] as const) {
      const pages = await signedIn(() => Promise.all([1, 2, 3, 4].map((page) => service().search({ fields: { tags: 'food' }, sort_by: 'fields.budget', sort_order, page, pageSize: 2 }))));
      expect(pages.map((p) => [p.total, p.pageCount, p.items.length])).toEqual([[7, 4, 2], [7, 4, 2], [7, 4, 2], [7, 4, 1]]);
      expect(pages.flatMap((page) => (page.items as Customer[]).map((row) => row.id))).toEqual(inOrder);
    }
  });

  test('the list sorts by one too, by its key as it is written, and its rows hold their fields', async () => {
    await named('late', { start_day: '2027-05-01' });
    await named('early', { start_day: '2027-01-01' });
    const page = await signedIn(() => service().page({ sort_by: 'fields.start_day', sort_order: 'asc' }));
    expect(names(page)).toEqual(['early', 'late']);
    expect(page.items[0]).toMatchObject({ fields: { start_day: '2027-01-01' } });
    // `startDay` is no key of anybody's, and a custom field is no column.
    expect(await refused(signedIn(() => service().page({ sort_by: 'fields.startDay' })))).toEqual({ sort_by: 'There is no such custom field.' });
    await expect(signedIn(() => service().page({ sort_by: 'start_day' }))).rejects.toMatchObject({ status: 400 });
  });

  test('one statement looks the keys up, one is the page and one its count; without custom fields the first is not there', async () => {
    await named('mine', { tags: ['food', 'rent'], budget: '1' });
    statements.length = 0;
    await signedIn(() => service().search({ fields: { tags: ['food', 'rent'], budget: 1 }, sort_by: 'fields.budget' }));
    expect(statements).toHaveLength(3);
    statements.length = 0;
    await signedIn(() => service().search({ sort_by: 'name' }));
    expect(statements).toHaveLength(2);
  });

  test('with all tenants open a filter and a sort are refused, and a page without them is not', async () => {
    await named('mine', { budget: '1' });
    await named('theirs', { budget: '1' }, B);
    const everywhere = <T>(work: () => Promise<T>) => signedIn(() => withAllTenants(work));
    for (const query of [{ fields: { budget: 1 } }, { sort_by: 'fields.budget' }]) {
      const err = await everywhere(() => service().search(query)).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(MissingTenantIdError);
      expect((err as Error).message).toContain('withTenantScope');
    }
    expect((await everywhere(() => service().page({}))).total).toBe(2);
    for (const fields of [{}, { budget: undefined }]) expect((await everywhere(() => service().search({ fields }))).total).toBe(2);
  });

  test('somebody without the permission is refused before a key is looked up', async () => {
    statements.length = 0;
    const err = await withRequester({ userId: ANN, tenantId: A, roles: [], grants: new Map() } as never, () => service().search({ fields: { never: 1 } })).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ status: 403 });
    expect(statements).toEqual([]);
  });
});

/** A list with an offset picks its page's ids first (`BaseRepository.pageByIds`), so what it skips costs no output. */
describe('a far page of the generated list', () => {
  const statements: { text: string; params: unknown[] }[] = [];
  const logged = () => drizzle({ client: pool, relations, logger: { logQuery: (text, params) => void statements.push({ text, params }) } }) as never;
  const service = () => new CustomerService(new CustomerRepository(logged()));
  const signedIn = <T>(work: () => Promise<T>, tenantId = A) => withRequester({ userId: ANN, tenantId, roles: ['member'], grants: new Map([['customer.read', new Set(['tenant'])]]) } as never, work);
  const ids = (page: { items: unknown[] }) => (page.items as Customer[]).map((row) => row.id);

  /** 17 of the tenant's records, many alike in name and in budget, some with no budget, and some of another tenant's. */
  const records = async () => {
    for (let i = 0; i < 17; i++) await named(`n${i % 3}`, { budget: i % 4 === 0 ? null : String(i % 2), tags: i % 5 === 0 ? ['rent'] : ['food'] });
    for (let i = 0; i < 4; i++) await named('n1', { budget: '1', tags: ['food'] }, B);
  };

  const ASKED: [string, (page: number, pageSize: number) => Promise<{ items: unknown[]; total: number }>][] = [
    ['with no sort asked for', (page, pageSize) => service().page({ page, pageSize })],
    ['sorted by a column with ties', (page, pageSize) => service().page({ page, pageSize, sort_by: 'name', sort_order: 'asc' })],
    ['sorted by a custom field with ties', (page, pageSize) => service().page({ page, pageSize, sort_by: 'fields.budget', sort_order: 'asc' })],
    ['filtered and sorted by custom fields', (page, pageSize) => service().search({ page, pageSize, fields: { tags: 'food' }, sort_by: 'fields.budget', sort_order: 'desc' })],
  ];

  test.each(ASKED)('%s: the pages are the whole list cut in pieces', async (_what, ask) => {
    await records();
    const theirs = new Set((await pool.query('select id from customers where tenant_id = $1', [B])).rows.map((row) => row.id));
    const whole = await signedIn(() => ask(1, 100));
    expect(whole.items.length).toBe(whole.total);
    expect(ids(whole).filter((id) => theirs.has(id))).toEqual([]);
    statements.length = 0;
    const pages = [];
    for (let page = 1; page <= Math.ceil(whole.total / 3); page++) pages.push(await signedIn(() => ask(page, 3)));
    expect(statements.filter(({ text }) => text.includes('page_ids')).length).toBe(pages.length - 1);
    // Rows and their fields alike.
    expect(pages.flatMap((page) => page.items)).toEqual(whole.items);
    const past = await signedIn(() => ask(pages.length + 1, 3));
    expect([past.items, past.total]).toEqual([[], whole.total]);
  });

  test('a deleted row and another tenant\'s are on no page', async () => {
    await pool.query("update field_definitions set deleted_at = now() where tenant_id = $1 and key in ('note', 'vip', 'call')", [A]);
    const live = (await pool.query('select key from field_definitions where tenant_id = $1 and deleted_at is null order by key', [A])).rows.map((row) => row.key);
    const definitions = () => new FieldDefinitionRepository(logged());
    const page = (offset: number) => signedIn(() => definitions().list({ sort: [{ column: 'key', direction: 'asc' }], limit: 3, offset, with: {} }));
    const keys: string[] = [];
    for (let offset = 0; offset < live.length + 3; offset += 3) keys.push(...(await page(offset)).map((row) => row.key));
    expect(keys).toEqual(live);
    expect(statements.at(-1)!.text).toContain('page_ids');
  });

  /** How many rows the database worked the custom fields out for: the most loops of any step that reads their tables. */
  const workedOut = async ({ text, params }: { text: string; params: unknown[] }) => {
    const { rows } = await pool.query(`explain (analyze, format json) ${text}`, params);
    const loops: number[] = [];
    const walk = (node: Record<string, any>) => {
      if (/^(field_definitions|customer_field_)/.test(node['Relation Name'] ?? '')) loops.push(node['Actual Loops']);
      for (const child of node['Plans'] ?? []) walk(child);
    };
    walk(rows[0]['QUERY PLAN'][0].Plan);
    return Math.max(...loops);
  };

  test.each([
    ['sorted by a column', { sort_by: 'name' }],
    ['with no sort asked for', {}],
  ])("a skipped row's fields are not worked out, %s", async (_what, sort) => {
    for (let i = 0; i < 40; i++) await named(`c${i}`, { note: 'n' });
    statements.length = 0;
    await signedIn(() => service().page({ ...sort, page: 7, pageSize: 5 }));
    const list = statements.find(({ text }) => text.includes('page_ids'))!;
    expect(await workedOut(list)).toBe(5);
  });
});

/**
 * A live feed tells a page of a save of custom fields by the row's `updated_at`. The repositories here do what a generated
 * one does for an entity with `custom_fields` and `timestamps`, over `customers` with the two columns added.
 */
describe.each([
  ['timestamp with time zone', true],
  ['timestamp without time zone', false],
])('updated_at of a record whose fields are written, a %s', (type, withTimezone) => {
  const stamped = pgTable('customers', {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone }).notNull().defaultNow(),
  });
  type Stamped = typeof stamped.$inferSelect;
  const tables: CustomFieldTables = { ...TABLES, record: { table: stamped, tenant: 'tenantId' } };

  class Records extends BaseRepository<Stamped, typeof stamped> {
    readonly table = stamped;
    protected override readonly behaviors: BehaviorConfig = { timestamps: true, softDelete: false, userTracking: false, tenantScoped: true, tenantColumn: 'tenantId' };
    private readonly fieldStore = new CustomFieldStore(tables);

    withFields(id: string, input: Partial<Stamped> & { fields?: CustomFieldInputs }) {
      return this.fieldStore.update<Partial<Stamped>, Stamped>(this.db, undefined, input, {
        tenantOf: (row) => row.tenantId,
        lock: (row, on) => super.findForWrite(id, row, on),
        update: (row, on) => super.update(id, row, on),
      });
    }
  }

  const NOW = new Date('2030-05-05T12:00:00.000Z');
  const as = <T>(work: () => Promise<T>) => withRequester(systemActor(A), work);
  const stored = async (id: string) => (await db.select().from(stamped).where(eq(stamped.id, id)))[0]!.updatedAt.toISOString();
  let records: Records;
  let id: string;

  beforeAll(async () => {
    await pool.query(`alter table customers add column created_at ${type} not null default now(), add column updated_at ${type} not null default now()`);
  });
  afterAll(async () => {
    await pool.query('alter table customers drop column created_at, drop column updated_at');
  });
  beforeEach(async () => {
    records = new Records(db);
    setSystemTime(NOW);
    id = (await as(() => records.create({ name: 'Apollo', status: 'open' }))).id;
  });
  afterEach(() => void setSystemTime());

  /** Saves, and holds that the answer says what the row has. */
  const save = async (input: Parameters<Records['withFields']>[1]) => {
    const saved = (await as(() => records.withFields(id, input)))!;
    expect(saved.updatedAt).toBeInstanceOf(Date);
    expect(saved.updatedAt.toISOString()).toBe(await stored(id));
    return saved.updatedAt.toISOString();
  };

  test('with the clock held still, each save of only `fields` is later than the last', async () => {
    expect(await save({ fields: { budget: 1 } })).toBe('2030-05-05T12:00:00.001Z');
    expect(await save({ fields: { budget: 2 } })).toBe('2030-05-05T12:00:00.002Z');
  });

  test('with the clock set back, a save is later than what the row has', async () => {
    setSystemTime(new Date('2030-05-05T11:00:00.000Z'));
    expect(await save({ name: 'Zeus', fields: { budget: 1 } })).toBe('2030-05-05T12:00:00.001Z');
  });

  test('with a clock that has moved on, a save says now', async () => {
    setSystemTime(new Date('2030-05-05T13:00:00.000Z'));
    expect(await save({ fields: { budget: 1 } })).toBe('2030-05-05T13:00:00.000Z');
  });

  test('two saves at once, on a clock held still, get two moments', async () => {
    const both = await Promise.all([1, 2].map((budget) => as(() => records.withFields(id, { fields: { budget } }))));
    expect(both.map((row) => row!.updatedAt.toISOString()).sort()).toEqual(['2030-05-05T12:00:00.001Z', '2030-05-05T12:00:00.002Z']);
  });

  /** The baseline's repository and service, over the table with the two columns: what a generated entity runs. */
  class StampedCustomers extends CustomerRepository {
    override readonly table = stamped as unknown as typeof customers;
    protected override readonly behaviors: BehaviorConfig = { timestamps: true, softDelete: false, userTracking: false, tenantScoped: true, tenantColumn: 'tenantId' };
  }

  test.each([['with', true], ['without', false]])("the generated service's update %s events writes and answers the stored moment, a Date", async (_, withEvents) => {
    const service = new CustomerService(new StampedCustomers(drizzle({ client: pool, relations }) as never));
    const events: { type: string }[] = [];
    if (withEvents) Object.assign(service, { eventBus: { publishMany: async (published: { type: string }[]) => void events.push(...published) } });
    const signedIn = <T>(work: () => Promise<T>) => withRequester({ userId: NOBODY, tenantId: A, roles: ['member'], grants: new Map([['customer.update', new Set(['tenant'])]]) } as never, work);
    for (const [budget, moment] of [[1, '2030-05-05T12:00:00.001Z'], [2, '2030-05-05T12:00:00.002Z']] as const) {
      const saved = (await signedIn(() => service.update(id, { fields: { budget } }))) as unknown as Stamped;
      expect(saved.updatedAt).toBeInstanceOf(Date);
      expect(saved.updatedAt.toISOString()).toBe(moment);
      expect(await stored(id)).toBe(moment);
    }
    expect(events.map((e) => e.type)).toEqual(withEvents ? Array(2).fill(['customer.updated', 'customer.field_changed']).flat() : []);
    // An event holds no system column, so no after-image has `updatedAt`, as a moment or as the expression that wrote it.
    expect(JSON.stringify(events)).not.toContain('updatedAt');
  });

  test('a save that sends no `fields` writes the clock, as before', async () => {
    setSystemTime(new Date('2030-05-05T11:00:00.000Z'));
    for (const input of [{ name: 'Zeus' }, { name: 'Hera', fields: {} }]) {
      expect(await save(input)).toBe('2030-05-05T11:00:00.000Z');
    }
    expect((await as(() => records.update(id, { name: 'Ares' })))!.updatedAt.toISOString()).toBe('2030-05-05T11:00:00.000Z');
  });
});
