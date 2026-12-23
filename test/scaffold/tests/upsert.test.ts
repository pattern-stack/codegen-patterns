/**
 * UPSERT-1 (#687, #871, #703): an upsert writes each row its own values, in its own tenant, against real Postgres.
 *
 *   - a custom-field value table has the unique its upsert conflicts on, in a tenant when it is tenant-scoped;
 *   - `upsertMany` gives each row its own values, keeps `created_at`, and leaves alone what a row doesn't name;
 *   - it reaches a row only where `update()` would: this tenant, this user, an owner in scope, the same kind;
 *   - a batch lands whole or not at all, and a refusal leaves the caller's transaction usable.
 *
 * Every repository is the GENERATED one. Rows are read back with raw SQL, bypassing every repository.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const OTHER_USER = '44444444-4444-4444-8444-444444444444';
const LEAD = '55555555-5555-4555-8555-555555555555';

let getTestDb: any;
let truncateAll: any;
let closeDb: any;
let sql: any;
let withRequester: any;
let withAllTenants: any;
let systemActor: any;
let errors: any;
let constraintViolationOf: any;
let gen: Record<string, any>;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ getTestDb, truncateAll, closeDb } = await import('./setup'));
  ({ sql } = await import('drizzle-orm'));
  ({ withRequester, withAllTenants, systemActor } = await import('@shared/base-classes/tenant-context'));
  errors = await import('@shared/base-classes/inheritance');
  ({ constraintViolationOf } = await import('../../../runtime/db-constraint-errors'));
  gen = {
    ...(await import('@gen/modules/attribute-definitions/attribute-definition.repository')),
    ...(await import('@gen/modules/attribute-values/attribute-value.repository')),
    ...(await import('@gen/modules/tenant-attribute-values/tenant-attribute-value.repository')),
    ...(await import('@gen/modules/preferences/preference.repository')),
    ...(await import('@gen/modules/label-templates/label-template.repository')),
    ...(await import('@gen/modules/checklists/checklist.repository')),
    ...(await import('@gen/modules/checklist-tags/checklist-tag.repository')),
    ...(await import('@gen/modules/day-notes/day-note.repository')),
    ...(await import('@gen/modules/flyers/flyer.repository')),
    ...(await import('@gen/modules/gadgets/gadget.repository')),
    ...(await import('@gen/modules/coins/coin.repository')),
  };
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

const db = () => getTestDb();
const as = <T>(tenantId: string | null, userId: string, fn: () => Promise<T>): Promise<T> =>
  withRequester({ userId, organizationId: null, tenantId }, fn);
const rows = async (statement: string): Promise<any[]> => (await db().execute(sql.raw(statement))).rows;
/** Every row's `created_at` and `updated_at` set to a day long gone, so a write that moves one shows. */
const age = (table: string) => rows(`UPDATE ${table} SET created_at = '2020-01-01', updated_at = '2020-01-01'`);
const YEARS = 'extract(year from created_at)::int AS created, extract(year from updated_at)::int AS updated';
const NOW = new Date().getUTCFullYear();

d('a custom field', () => {
  const definition = async (key: string) => new gen.AttributeDefinitionRepository(db()).create({ entityType: 'lead', key });
  const valueOf = (field: { id: string }, value: number, userId = USER) => ({ entityType: 'lead', entityId: LEAD, fieldDefinitionId: field.id, value, userId });
  const uniqueOf = async (table: string) =>
    (
      await rows(
        `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = '${table}' AND indexdef LIKE 'CREATE UNIQUE%' AND indexname NOT LIKE '%_pkey'`,
      )
    ).map((r) => `${r.indexname}: ${r.indexdef.replace(/^.* USING btree /, '')}`);

  test('E-1: saved twice, it is one row with the second value', async () => {
    const budget = await definition('budget');
    const values = new gen.AttributeValueRepository(db());
    await values.upsertCurrentValues([valueOf(budget, 1)]);
    await values.upsertCurrentValues([valueOf(budget, 2, OTHER_USER)]);
    expect(await rows('SELECT value, user_id FROM attribute_values')).toEqual([{ value: 2, user_id: OTHER_USER }]);
  });

  test('E-2: the value table has the unique its upsert conflicts on, the tenant first on the scoped one', async () => {
    expect(await uniqueOf('attribute_values')).toEqual([
      'uq_attribute_values_current_value: (entity_type, entity_id, field_definition_id)',
    ]);
    expect(await uniqueOf('tenant_attribute_values')).toEqual([
      'uq_tenant_attribute_values_current_value: (tenant_id, entity_type, entity_id, field_definition_id) NULLS NOT DISTINCT',
    ]);
  });

  test('E-3: each tenant, and no tenant, has its own value for one field of one owner', async () => {
    const budget = await definition('budget');
    const stored = new gen.TenantAttributeValueRepository(db());
    const save = (tenant: string | null, value: number) => as(tenant, USER, () => stored.upsertCurrentValues([valueOf(budget, value)]));
    await save(TENANT_A, 1);
    await save(TENANT_B, 2);
    await save(null, 3);
    const values = () => rows('SELECT tenant_id, value FROM tenant_attribute_values ORDER BY tenant_id NULLS LAST');
    expect((await values()).map((r) => r.value)).toEqual([1, 2, 3]);
    await save(TENANT_A, 10);
    await save(null, 30);
    expect((await values()).map((r) => r.value)).toEqual([10, 2, 30]);
    expect((await as(TENANT_B, USER, () => stored.listByEntityId(LEAD))).map((r: any) => r.value)).toEqual([2]);
  });
});

const labels = () => new gen.LabelTemplateRepository(db());
const preferences = () => new gen.PreferenceRepository(db());
const preference = (key: string, over: Record<string, unknown> = {}) => ({ scope: 'ui', key, ...over });
const upsertPreferences = (tenant: string | null, batch: object[], conflictTarget = ['scope', 'key'], tx?: unknown) =>
  as(tenant, USER, () => preferences().upsertMany(batch, conflictTarget, tx));

d('upsertMany writes each row its own values (#687, #871)', () => {
  const template = (code: string, over: Record<string, unknown> = {}) => ({ kind: 'memo', code, ...over });

  test('U-1: two rows that exist and a new one between them each have their own; created_at stays, updated_at moves', async () => {
    await labels().create(template('a', { value: 'old a', note: 'n' }));
    await labels().create(template('c', { value: 'old c', note: 'n' }));
    await age('label_templates');
    await labels().upsertMany([template('a', { value: 'A' }), template('b', { value: 'B' }), template('c', { value: 'C' })], ['code']);
    expect(await rows(`SELECT code, value, note, ${YEARS} FROM label_templates ORDER BY code`)).toEqual([
      { code: 'a', value: 'A', note: 'n', created: 2020, updated: NOW },
      { code: 'b', value: 'B', note: null, created: NOW, updated: NOW },
      { code: 'c', value: 'C', note: 'n', created: 2020, updated: NOW },
    ]);
  });

  test('U-1: the same on a tenant-scoped table (#703)', async () => {
    await upsertPreferences(TENANT_A, [preference('a', { value: 'old a' }), preference('c', { value: 'old c' })]);
    await age('preferences');
    await upsertPreferences(TENANT_A, [preference('a', { value: 'A' }), preference('b', { value: 'B' }), preference('c', { value: 'C' })]);
    expect(await rows(`SELECT tenant_id, key, value, ${YEARS} FROM preferences ORDER BY key`)).toEqual([
      { tenant_id: TENANT_A, key: 'a', value: 'A', created: 2020, updated: NOW },
      { tenant_id: TENANT_A, key: 'b', value: 'B', created: NOW, updated: NOW },
      { tenant_id: TENANT_A, key: 'c', value: 'C', created: 2020, updated: NOW },
    ]);
  });

  test('U-2: a column a row does not name keeps its value, an explicit null clears it, and the result is in input order', async () => {
    const seed = ['a', 'b', 'c'].map((key) => preference(key, { value: `old ${key}`, note: `note ${key}` }));
    await upsertPreferences(TENANT_A, seed);
    const written = await upsertPreferences(TENANT_A, [
      preference('c', { value: 'C' }),
      preference('new', { value: 'N' }),
      preference('a', { note: 'A note' }),
      preference('b', { value: undefined, note: null }),
    ]);
    expect(written.map((row: any) => row.key)).toEqual(['c', 'new', 'a', 'b']);
    expect(await rows('SELECT key, value, note FROM preferences ORDER BY key')).toEqual([
      { key: 'a', value: 'old a', note: 'A note' },
      { key: 'b', value: 'old b', note: null },
      { key: 'c', value: 'C', note: 'note c' },
      { key: 'new', value: 'N', note: null },
    ]);
  });
});

d('upsertMany reaches only the caller`s tenant (#703)', () => {
  const values = async () =>
    (await rows('SELECT tenant_id, value FROM preferences ORDER BY tenant_id NULLS LAST, key')).map((r) => [r.tenant_id, r.value]);

  test('U-3: one key in two tenants, and only the caller`s row changes', async () => {
    await upsertPreferences(TENANT_A, [preference('k', { value: 'a' })]);
    await upsertPreferences(TENANT_B, [preference('k', { value: 'b' })]);
    await upsertPreferences(TENANT_B, [preference('k', { value: 'b again' })]);
    expect(await values()).toEqual([[TENANT_A, 'a'], [TENANT_B, 'b again']]);
  });

  for (const [unique, columns] of [['one constraint', ['scope', 'key']], ['an index of its own', ['alias']]] as const) {
    test(`U-4: with no tenant, the second upsert updates the first's row (${unique})`, async () => {
      const row = (value: string) => preference('k', { alias: 'al', value });
      await upsertPreferences(TENANT_A, [row('a')], [...columns]);
      await upsertPreferences(null, [row('first')], [...columns]);
      await upsertPreferences(null, [row('second')], [...columns]);
      expect(await values()).toEqual([[TENANT_A, 'a'], [null, 'second']]);
    });
  }

  test('U-5: inside withAllTenants() one batch updates each tenant`s row and the one with none', async () => {
    const batch = (value: string) =>
      [TENANT_A, null, TENANT_B].map((tenantId) => preference('k', { alias: 'al', tenantId, value: `${value} ${tenantId?.[0] ?? '-'}` }));
    const upsert = (value: string) => as(TENANT_A, USER, () => withAllTenants(() => preferences().upsertMany(batch(value), ['alias'])));
    await upsert('one');
    const written = await upsert('two');
    expect(written.map((row: any) => row.value)).toEqual(['two 1', 'two -', 'two 2']);
    expect(await values()).toEqual([[TENANT_A, 'two 1'], [TENANT_B, 'two 2'], [null, 'two -']]);
  });

  test('U-5: inside withAllTenants() a row with no tenant never changes another tenant`s row, which a global unique finds', async () => {
    const coins = () => new gen.CoinRepository(db());
    const everywhere = (batch: object[]) => as(TENANT_A, USER, () => withAllTenants(() => coins().upsertMany(batch, ['code'])));
    const stored = () => rows('SELECT tenant_id, code, value FROM coins ORDER BY code');
    await as(TENANT_A, USER, () => coins().create({ code: 'k', value: 'theirs' }));
    const theirs = { tenant_id: TENANT_A, code: 'k', value: 'theirs' };

    // Alone, and beside a row that could be written: the batch is one statement, and lands whole or not at all.
    for (const batch of [[], [{ tenantId: null, code: 'j', value: 'new' }]]) {
      const error = await everywhere([...batch, { tenantId: null, code: 'k', value: 'taken' }]).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(errors.OutOfScopeWriteError);
      expect(await stored()).toEqual([theirs]);
    }

    // Its own row it still finds.
    await everywhere([{ tenantId: null, code: 'j', value: 'first' }]);
    await everywhere([{ tenantId: null, code: 'j', value: 'second' }]);
    expect(await stored()).toEqual([{ tenant_id: null, code: 'j', value: 'second' }, theirs]);
  });
});

d('a batch lands whole or not at all', () => {
  /** What `fn` throws, or null. */
  const thrown = (fn: () => Promise<unknown>): Promise<any> => fn().then(() => null, (error) => error);
  const keys = async (table: string, column: string) => (await rows(`SELECT ${column} FROM ${table} ORDER BY 1`)).map((r) => r[column]);

  for (const [columns, twice] of [
    ['the same columns', [preference('k', { value: '1' }), preference('k', { value: '2' })]],
    ['different columns', [preference('k', { value: '1' }), preference('k', { note: '2' })]],
  ] as const) {
    test(`U-6: one key twice, naming ${columns}, is refused by name and writes nothing`, async () => {
      const error = await thrown(() => upsertPreferences(TENANT_A, [preference('before'), ...twice]));
      expect(error).toBeInstanceOf(errors.RepeatedKeyError);
      expect(error.message).toContain('scope, key');
      expect(await keys('preferences', 'key')).toEqual([]);
    });

    test(`U-6: … and a caller's transaction that catches it goes on and commits (${columns})`, async () => {
      await db().transaction(async (tx: any) => {
        expect(await thrown(() => upsertPreferences(TENANT_A, [...twice], ['scope', 'key'], tx))).toBeInstanceOf(errors.RepeatedKeyError);
        await upsertPreferences(TENANT_A, [preference('after')], ['scope', 'key'], tx);
      });
      expect(await keys('preferences', 'key')).toEqual(['after']);
    });
  }

  test('U-6: … and so is one key twice under two kinds, which is no row that was there', async () => {
    const error = await thrown(() => labels().upsertMany([{ kind: 'memo', code: 'a' }, { kind: 'letter', code: 'a' }], ['code']));
    expect(error).toBeInstanceOf(errors.RepeatedKeyError);
    expect(await keys('label_templates', 'code')).toEqual([]);
  });

  test('U-6: a batch of one that Postgres refuses leaves the caller`s transaction usable too', async () => {
    await upsertPreferences(TENANT_A, [preference('a', { alias: 'taken' })]);
    await db().transaction(async (tx: any) => {
      const error = await thrown(() => upsertPreferences(TENANT_A, [preference('b', { alias: 'taken' })], ['scope', 'key'], tx));
      expect(constraintViolationOf(error)).toMatchObject({ code: 'unique_violation' });
      await upsertPreferences(TENANT_A, [preference('after')], ['scope', 'key'], tx);
    });
    expect(await keys('preferences', 'key')).toEqual(['a', 'after']);
  });

  test('U-7: a new row and another user`s: neither is written, and the caller`s transaction goes on and commits', async () => {
    await upsertPreferences(TENANT_A, [preference('theirs', { value: 'first' })]);
    const mine = (key: string) => preference(key, { value: 'hijacked' });
    await db().transaction((tx: any) =>
      as(TENANT_A, OTHER_USER, async () => {
        const error = await thrown(() => preferences().upsertMany([mine('new'), mine('theirs')], ['scope', 'key'], tx));
        expect(error).toBeInstanceOf(errors.OutOfScopeWriteError);
        await preferences().upsertMany([mine('after')], ['scope', 'key'], tx);
      }),
    );
    expect(await rows('SELECT key, value, user_id FROM preferences ORDER BY key')).toEqual([
      { key: 'after', value: 'hijacked', user_id: OTHER_USER },
      { key: 'theirs', value: 'first', user_id: USER },
    ]);
  });

  test('U-7: a part: another user`s checklist is an id that names no row, and another user`s tag is out of scope', async () => {
    const tags = () => new gen.ChecklistTagRepository(db());
    const list = (title: string) => new gen.ChecklistRepository(db()).create({ title });
    const theirs = await as(null, USER, () => list('theirs'));
    const tag = (checklistId: string, note: string) => ({ checklistId, name: 'urgent', code: 'c-1', note });
    await as(null, USER, () => tags().create(tag(theirs.id, 'first')));

    await as(null, OTHER_USER, async () => {
      for (const upsert of [
        () => tags().upsertMany([tag(theirs.id, 'hijacked')], ['checklistId', 'name']),
        () => tags().upsertByNaturalKey(tag(theirs.id, 'hijacked')),
      ]) {
        expect(constraintViolationOf(await thrown(upsert))).toMatchObject({ status: 422, code: 'foreign_key_violation' });
      }
      const mine = await list('mine');
      expect(await thrown(() => tags().upsertMany([tag(mine.id, 'hijacked')], ['code']))).toBeInstanceOf(errors.OutOfScopeWriteError);
    });
    expect(await keys('checklist_tags', 'note')).toEqual(['first']);

    await as(null, USER, () => tags().upsertMany([tag(theirs.id, 'second')], ['checklistId', 'name']));
    expect(await keys('checklist_tags', 'note')).toEqual(['second']);

    // What keeps its user is a row that has one. A part goes under the owner its row names, as `update()` moves it.
    const elsewhere = await as(null, OTHER_USER, () => list('elsewhere'));
    await withRequester(systemActor(null), () => tags().upsertMany([tag(elsewhere.id, 'moved')], ['code']));
    expect(await rows('SELECT checklist_id, note FROM checklist_tags')).toEqual([{ checklist_id: elsewhere.id, note: 'moved' }]);
  });

  test('U-7: a row belongs to the acting user; one that names another user is refused, and nothing is written', async () => {
    await upsertPreferences(TENANT_A, [preference('mine')]);
    const error = await thrown(() => upsertPreferences(TENANT_A, [preference('new'), preference('other', { userId: OTHER_USER })]));
    expect(error?.name).toBe('CrossUserWriteError');
    expect(await rows('SELECT key, user_id FROM preferences')).toEqual([{ key: 'mine', user_id: USER }]);
  });

  test('U-7: a job may write anyone`s row, and a row it finds stays with the user it has', async () => {
    await upsertPreferences(TENANT_A, [preference('k', { value: 'first' })]);
    await withRequester(systemActor(TENANT_A), () =>
      preferences().upsertMany([preference('k', { userId: OTHER_USER, value: 'second' })], ['scope', 'key']),
    );
    expect(await rows('SELECT value, user_id FROM preferences')).toEqual([{ value: 'second', user_id: USER }]);
  });

  test('U-8: a row never changes its kind: naming another one is refused, and nothing is written', async () => {
    await labels().create({ kind: 'memo', code: 'a', value: 'first' });
    const error = await thrown(() =>
      labels().upsertMany([{ kind: 'letter', code: 'b' }, { kind: 'letter', code: 'a', value: 'changed' }], ['code']),
    );
    expect(error).toBeInstanceOf(errors.KindMismatchError);
    expect(error.expectedKind).toBe('letter');
    expect(await rows('SELECT code, kind, value FROM label_templates')).toEqual([{ code: 'a', kind: 'memo', value: 'first' }]);
  });

  test('U-8: a kind and a date left to their defaults: the refusal finds the day`s note, and names the kind and the guard it hit', async () => {
    const notes = () => new gen.DayNoteRepository(db());
    const day = (user: string, note: object) => as(null, user, () => notes().upsertMany([note], ['day']));
    await day(USER, { kind: 'letter', body: 'first' });
    const mine = await thrown(() => day(USER, { body: 'second' }));
    expect(mine).toBeInstanceOf(errors.KindMismatchError);
    expect(mine.expectedKind).toBe('memo');
    expect(await thrown(() => day(USER, { kind: 'memo', body: 'second' }))).toBeInstanceOf(errors.KindMismatchError);

    await rows('TRUNCATE day_notes');
    await day(USER, { body: 'first' });
    expect(await thrown(() => day(OTHER_USER, { body: 'theirs' }))).toBeInstanceOf(errors.OutOfScopeWriteError);
    await day(USER, { body: 'second' });
    expect(await rows('SELECT kind, body FROM day_notes')).toEqual([{ kind: 'memo', body: 'second' }]);
  });

  test('U-8: a sync refuses a record that comes back as another kind, and the row stays as it was', async () => {
    const sync = (kind: string, name: string) => new gen.GadgetRepository(db()).integrationUpsertOne({ externalId: 'a-1', kind, name }, 'crm');
    await sync('tool', 'first');
    const error = await thrown(() => sync('part', 'changed'));
    expect(error).toBeInstanceOf(errors.KindMismatchError);
    expect(error).toMatchObject({ entity: 'gadget', expectedKind: 'part' });
    expect(await rows('SELECT kind, name FROM gadgets')).toEqual([{ kind: 'tool', name: 'first' }]);
    await sync('tool', 'second');
    expect(await rows('SELECT kind, name FROM gadgets')).toEqual([{ kind: 'tool', name: 'second' }]);
    // The way out the upgrade note gives: the old row lets go of the identity.
    await rows('UPDATE gadgets SET external_id = NULL, provider = NULL');
    await sync('part', 'changed');
    expect(await rows('SELECT kind, name FROM gadgets ORDER BY kind DESC')).toEqual([{ kind: 'part', name: 'changed' }, { kind: 'tool', name: 'second' }]);
  });

  test('U-8: a kind with a table of its own is never written through the base alone, named or left to the default', async () => {
    // An upsert is sent to the child's upsert, a create to its create: an upsert would change a row that exists.
    const refused = (method: string) => ({ name: 'KindRequiresChildError', kind: 'flyer', createPath: `FlyerService.${method}` });
    for (const flyer of [{ kind: 'flyer', code: 'b' }, { code: 'b' }]) {
      expect(await thrown(() => labels().upsertMany([{ kind: 'memo', code: 'a' }, flyer], ['code']))).toMatchObject(refused('upsertByNaturalKey'));
      expect(await thrown(() => labels().upsertByNaturalKey(flyer))).toMatchObject(refused('upsertByNaturalKey'));
      expect(await thrown(() => labels().create(flyer))).toMatchObject(refused('create'));
    }
    expect(await keys('label_templates', 'code')).toEqual([]);
  });

  test('U-8: a child`s upsert that is refused leaves no base row, in a transaction the caller goes on with', async () => {
    const flyers = () => new gen.FlyerRepository(db(), labels());
    await db().transaction(async (tx: any) => {
      expect((await thrown(() => flyers().upsertByNaturalKey({ code: 'a', size: 'A4', colour: 'red' }, tx)))?.message).toContain("no column 'colour'");
      await flyers().upsertByNaturalKey({ code: 'b', size: 'A4' }, tx);
    });
    expect(await rows('SELECT code, b.kind, size FROM label_templates b LEFT JOIN flyers USING (id) ORDER BY code')).toEqual([{ code: 'b', kind: 'flyer', size: 'A4' }]);
  });

  test('U-8: a child`s write that fails after its base`s row was written takes that row back, in a transaction the caller goes on with', async () => {
    const flyers = () => new gen.FlyerRepository(db(), labels());
    // The driver throws on this one before it sends the child's row, so Postgres never ends the transaction.
    const printedAt = new Date('soon');
    const kept = await flyers().create({ code: 'a', size: 'A4', value: 'first' });
    await db().transaction(async (tx: any) => {
      for (const write of [
        () => flyers().upsertByNaturalKey({ code: 'b', printedAt }, tx),
        () => flyers().create({ code: 'c', printedAt }, tx),
        () => flyers().upsertByNaturalKey({ code: 'a', value: 'changed', printedAt }, tx),
        () => flyers().update(kept.id, { value: 'changed', printedAt }, tx),
      ]) {
        expect(await thrown(write)).toBeInstanceOf(Error);
      }
      await flyers().create({ code: 'd', size: 'A5', value: 'last' }, tx);
    });
    expect(await rows('SELECT code, value, size FROM label_templates LEFT JOIN flyers USING (id) ORDER BY code')).toEqual([
      { code: 'a', value: 'first', size: 'A4' },
      { code: 'd', value: 'last', size: 'A5' },
    ]);
  });

  for (const [what, tenant, columns, row, empty] of [
    ['left out', TENANT_A, ['alias'], {}, 'alias'],
    ['null, with no tenant', null, ['alias'], { alias: null }, 'alias'],
    ['the tenant`s, where the unique never makes two of them equal', null, ['scope', 'slot'], { slot: 's' }, 'tenant_id'],
  ] as const) {
    test(`U-10: an empty key value never collides, so it is refused before any statement (${what})`, async () => {
      const error = await thrown(() => upsertPreferences(tenant, [preference('a', row)], [...columns]));
      expect(error?.name).toBe('EmptyKeyError');
      expect(error).toMatchObject({ entity: 'preference', column: empty });
      expect(error.message).toContain('nulls_not_distinct: true');
      expect(await keys('preferences', 'key')).toEqual([]);
    });
  }

  test('U-9: columns that are no declared unique are refused before any statement, naming the ones there are', async () => {
    for (const columns of [['value'], ['tenantId', 'scope', 'key'], ['id'], []]) {
      const error = await thrown(() => upsertPreferences(TENANT_A, [preference('k')], columns));
      expect(error?.message).toContain('Those it can: (alias), (scope, key)');
    }
    expect(await keys('preferences', 'key')).toEqual([]);
  });
});
