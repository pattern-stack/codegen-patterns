/**
 * The store of custom field values (FIELDS-2, `runtime/base-classes/custom-fields.ts`) on real Postgres, over the tables
 * the generator prints for `test/fixtures/entities/customer.yaml` (the baseline's), created by drizzle-kit from them.
 *
 * What the store promises whoever calls it: every type there and back, each refusal with nothing written, two tenants
 * apart, two writers of one record, and a definition that changes while a value is saved. The ways in are the scaffold's.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { Wait } from 'testcontainers';

import { type CustomFieldInputs, CustomFieldStore, type CustomFieldTables, explainTypeChange } from '../../runtime/base-classes/custom-fields';
import { systemActor, withAllTenants, withRequester } from '../../runtime/base-classes/tenant-context';
import type { DrizzleClient, DrizzleTx } from '../../runtime/types/drizzle';
import { SCOPES } from '../baseline/packages/api/src/generated/relations';
import { catalog_entries } from '../baseline/packages/api/src/modules/catalog-entries/catalog-entry.entity';
import { customer_field_choices, customer_field_values } from '../baseline/packages/api/src/modules/customers/customer.custom-fields';
import * as customerEnums from '../baseline/packages/api/src/modules/customers/customer.enums';
import { type Customer, customers } from '../baseline/packages/api/src/modules/customers/customer.entity';
import { field_definitions } from '../baseline/packages/api/src/modules/field-definitions/field-definition.entity';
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
  const schema = { ...customerEnums, customers, warehouses, field_definitions, field_options, catalog_entries, customer_field_values, customer_field_choices };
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
  test('a save that Postgres ends because the row it points at is being deleted is told to go again', async () => {
    // What a deadlock ends with. A real one needs the delete to stand between two statements of the save.
    await pool.query("create function ended() returns trigger language plpgsql as $$ begin raise exception 'deadlock detected' using errcode = '40P01'; end $$");
    await pool.query('create trigger ended before insert on customer_field_values execute function ended()');
    try {
      expect(await create({ main_warehouse: WAREHOUSE_A }).catch((e: unknown) => e)).toMatchObject({ status: 409, code: 'custom_field_changed' });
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
    options: [{ key: 'travel', label: 'TRAVEL' }, { key: 'food', label: 'FOOD' }, { key: 'rent', label: 'RENT' }],
  });
  expect(listed.find((f) => f.key === 'budget')).toEqual({ id: expect.any(String), key: 'budget', label: 'BUDGET', type: 'number' });
});
