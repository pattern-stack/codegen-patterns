/**
 * UNIQUE-1, step A: a unique on a `user_tracking` entity is per person, against real Postgres.
 *
 *   - two people, each in two tenants, make, list and update "Taxes" over the generated routes; a `user: false` rule is a 409;
 *   - an upsert reaches the row of the person it is for, with the tenant and the person each empty or not;
 *   - a `unique: true` finder gives a person theirs, and throws for a reader who sees two.
 *
 * Every module and repository is the GENERATED one. Rows are read back with raw SQL, bypassing every repository.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { Global, Module } from '@nestjs/common';
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { accessStep, as, signIn } from './sign-in';

const TENANT_1 = '11111111-1111-4111-8111-111111111111';
const TENANT_2 = '22222222-2222-4222-8222-222222222222';
const ANN = '33333333-3333-4333-8333-333333333333';
const BOB = '44444444-4444-4444-8444-444444444444';

let setup: any;
let sql: any;
let withRequester: any;
let withAllTenants: any;
let systemActor: any;
let TaskRepository: any;
let TodoRepository: any;
let app: any;
let supertest: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  const { Test } = await import('@nestjs/testing');
  supertest = (await import('supertest')).default;
  setup = await import('./setup');
  ({ sql } = await import('drizzle-orm'));
  ({ withRequester, withAllTenants, systemActor } = await import('@shared/base-classes/tenant-context'));
  ({ TaskRepository } = await import('@gen/modules/tasks/task.repository'));
  ({ TodoRepository } = await import('@gen/modules/todos/todo.repository'));
  const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
  const { DatabaseModule } = await import('../shared/database/database.module');
  const { TasksModule } = await import('@gen/modules/tasks/tasks.module');

  @Global()
  @Module({
    providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }],
    exports: [OPENAPI_REGISTRY],
  })
  class OpenApiModule {}

  app = (
    await Test.createTestingModule({
      imports: [...(await accessStep()), await signIn(), DatabaseModule, OpenApiModule, TasksModule],
    }).compile()
  ).createNestApplication();
  await app.init();
});

beforeEach(async () => {
  if (SHOULD_RUN_SCAFFOLD) await setup.truncateAll();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await app?.close();
  await setup.closeDb();
});

const rows = async (statement: string): Promise<any[]> => (await setup.getTestDb().execute(sql.raw(statement))).rows;
const who = (userId: string) => (userId === ANN ? 'ann' : userId === BOB ? 'bob' : userId);
const tasks = () => new TaskRepository(setup.getTestDb());
const todos = () => new TodoRepository(setup.getTestDb());

/** As one person in one tenant, or in none. */
const person = <T>(userId: string, tenantId: string | null, fn: () => Promise<T>): Promise<T> =>
  withRequester({ userId, organizationId: null, tenantId }, fn);
/** As the app itself, which acts for nobody. */
const job = <T>(tenantId: string | null, fn: () => Promise<T>): Promise<T> => withRequester(systemActor(tenantId), fn);
/** The error a call throws, or a failed expectation when it throws none. */
const refusal = async (fn: () => Promise<unknown>): Promise<any> => {
  const threw = await fn().then(
    () => null,
    (error: unknown) => error,
  );
  expect(threw).not.toBeNull();
  return threw;
};

d('over HTTP: two people in two tenants', () => {
  const by = (userId: string, tenantId: string) => as(supertest, app, { userId, tenantId });
  const PEOPLE = [
    [ANN, TENANT_1],
    [BOB, TENANT_1],
    [ANN, TENANT_2],
    [BOB, TENANT_2],
  ] as const;

  test('each makes, lists and updates their own "Taxes"', async () => {
    const made: string[] = [];
    for (const [userId, tenantId] of PEOPLE) {
      made.push((await by(userId, tenantId).post('/tasks').send({ name: 'Taxes', slug: 'taxes' }).expect(201)).body.id);
    }
    for (const [i, [userId, tenantId]] of PEOPLE.entries()) {
      await by(userId, tenantId).patch(`/tasks/${made[i]}`).send({ name: 'Taxes', note: `${who(userId)} ${i}` }).expect(200);
      const listed = (await by(userId, tenantId).get('/tasks').expect(200)).body;
      expect(listed.items.map((t: any) => [t.id, t.name, t.note])).toEqual([[made[i], 'Taxes', `${who(userId)} ${i}`]]);
    }
  });

  test('one person can hold "Taxes" once, by POST and by PATCH', async () => {
    const ann = by(ANN, TENANT_1);
    await ann.post('/tasks').send({ name: 'Taxes' }).expect(201);
    const taken = (await ann.post('/tasks').send({ name: 'Taxes' }).expect(409)).body;
    expect([taken.code, taken.fields]).toEqual(['unique_violation', 'tenantId,name,userId']);
    const other = (await ann.post('/tasks').send({ name: 'Rent' }).expect(201)).body;
    await ann.patch(`/tasks/${other.id}`).send({ name: 'Taxes' }).expect(409);
  });

  test('a `user: false` value is one for everybody of the tenant', async () => {
    await by(ANN, TENANT_1).post('/tasks').send({ name: 'Taxes', code: 'K1' }).expect(201);
    const taken = (await by(BOB, TENANT_1).post('/tasks').send({ name: 'Rent', code: 'K1' }).expect(409)).body;
    expect([taken.code, taken.fields]).toEqual(['unique_violation', 'tenantId,code']);
    await by(BOB, TENANT_2).post('/tasks').send({ name: 'Rent', code: 'K1' }).expect(201);
  });
});

/** The two tables: `todo` can hold a row of no tenant and of nobody, so its key is two indexes; `task` neither. */
const TABLES = [
  { table: 'tasks', repo: () => tasks(), tenants: [TENANT_1, TENANT_2] },
  { table: 'todos', repo: () => todos(), tenants: [TENANT_1, TENANT_2] },
  { table: 'todos', repo: () => todos(), tenants: [null, TENANT_1] },
] as const;

for (const { table, repo, tenants } of TABLES) {
  const [here, there] = tenants;
  d(`an upsert of "k" on ${table}, in ${here === null ? 'no tenant' : 'a tenant'}`, () => {
    const upsert = (userId: string, note: string, tenantId: string | null = here): Promise<any> =>
      person(userId, tenantId, () => repo().upsertByNaturalKey({ name: 'k', note }));
    const stored = async () =>
      (await rows(`SELECT tenant_id, user_id, note FROM ${table} ORDER BY tenant_id NULLS FIRST, user_id`)).map((r) => [
        r.tenant_id,
        who(r.user_id),
        r.note,
      ]);

    test('Ann, Bob, Ann again, and Ann in another tenant: a row each, and hers updated', async () => {
      expect((await upsert(ANN, 'ann')).created).toBe(true);
      expect((await upsert(BOB, 'bob')).created).toBe(true);
      expect((await upsert(ANN, 'ann again')).created).toBe(false);
      expect((await upsert(ANN, 'elsewhere', there)).created).toBe(true);
      const expected = [
        [here, 'ann', 'ann again'],
        [here, 'bob', 'bob'],
        [there, 'ann', 'elsewhere'],
      ];
      expect(await stored()).toEqual(expected);
    });

    test('a job that names a person, and a batch naming both, write that person`s row', async () => {
      await upsert(ANN, 'ann');
      await job(here, () => repo().upsertByNaturalKey({ name: 'k', note: 'for bob', userId: BOB }));
      expect(await stored()).toEqual([
        [here, 'ann', 'ann'],
        [here, 'bob', 'for bob'],
      ]);
      await job(here, () =>
        repo().upsertMany(
          [
            { name: 'k', note: 'ann in a batch', userId: ANN },
            { name: 'k', note: 'bob in a batch', userId: BOB },
          ],
          ['name', 'userId'],
        ),
      );
      expect(await stored()).toEqual([
        [here, 'ann', 'ann in a batch'],
        [here, 'bob', 'bob in a batch'],
      ]);
    });

    test('a batch that leaves the person out of the key is refused, naming the keys', async () => {
      const error = await refusal(() => person(ANN, here, () => repo().upsertMany([{ name: 'k' }], ['name'])));
      expect(error.message).toContain('name, userId');
      expect(await stored()).toEqual([]);
    });

    test('a job that names nobody is refused', async () => {
      const error = await refusal(() => job(here, () => repo().upsertByNaturalKey({ name: 'k' })));
      expect(error.name).toBe('MissingUserIdError');
      expect(await stored()).toEqual([]);
    });

    test('eight at once for two people make two rows', async () => {
      await Promise.all(Array.from({ length: 8 }, (_, i) => upsert(i % 2 === 0 ? ANN : BOB, `n${i}`)));
      expect((await stored()).map(([, userId]) => userId)).toEqual(['ann', 'bob']);
    });

    test('Ann twice at once by insert: one is made and one is 23505', async () => {
      const made = await Promise.allSettled([1, 2].map(() => person(ANN, here, () => repo().create({ name: 'k' }))));
      expect(made.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      const failed = made.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect((failed.reason.cause ?? failed.reason).code).toBe('23505');
      expect(await stored()).toHaveLength(1);
    });
  });
}

d('an upsert onto what a person can`t be or no longer sees', () => {
  test('a job that says `userId: null`, where it may be empty, is refused: an empty key matches nothing', async () => {
    const error = await refusal(() => job(TENANT_1, () => todos().upsertByNaturalKey({ name: 'k', userId: null })));
    expect(error.name).toBe('EmptyKeyError');
    expect(await rows('SELECT id FROM todos')).toEqual([]);
  });

  test('two rows of nobody don`t collide', async () => {
    for (const tenantId of [TENANT_1, TENANT_1, null, null]) {
      await rows(`INSERT INTO todos (tenant_id, user_id, name) VALUES (${tenantId === null ? 'NULL' : `'${tenantId}'`}, NULL, 'k')`);
    }
    expect(await rows('SELECT id FROM todos')).toHaveLength(4);
  });

  test('Ann`s soft-deleted row is updated and stays deleted', async () => {
    const save = (note: string) => person(ANN, TENANT_1, () => tasks().upsertByNaturalKey({ name: 'k', note }));
    const first: any = await save('one');
    await person(ANN, TENANT_1, () => tasks().delete(first.row.id));
    const second: any = await save('two');
    expect([second.created, second.row.id]).toEqual([false, first.row.id]);
    expect(await rows('SELECT note, deleted_at IS NOT NULL AS deleted FROM tasks')).toEqual([{ note: 'two', deleted: true }]);
  });
});

d('a `unique: true` finder', () => {
  const find = () => tasks().findByName('Taxes');
  const make = (userId: string, tenantId: string) => person(userId, tenantId, () => tasks().create({ name: 'Taxes' }));
  /** The whole text: it names the finder and says that two rows fit, and never whose they are. */
  const TWO_FIT =
    "TaskRepository.findByName: 'unique: true' says one row at most, and two fit. A reader who sees several people's or " +
    "tenants' rows can meet one of each: run it as one person in one tenant, or add the column that tells them apart " +
    "to 'by:'. If one person sees both, no unique in the database holds them to one: declare it under 'unique_indexes:'.";

  test('gives each person theirs', async () => {
    const [ann, bob]: any[] = [await make(ANN, TENANT_1), await make(BOB, TENANT_1)];
    expect(((await person(ANN, TENANT_1, find)) as any).id).toBe(ann.id);
    expect(((await person(BOB, TENANT_1, find)) as any).id).toBe(bob.id);
    expect(await person(ANN, TENANT_2, find)).toBeNull();
  });

  test('gives a job the one row there is', async () => {
    const ann: any = await make(ANN, TENANT_1);
    expect(((await job(TENANT_1, find)) as any).id).toBe(ann.id);
  });

  test('throws for a job that sees two people`s', async () => {
    await make(ANN, TENANT_1);
    await make(BOB, TENANT_1);
    const error = await refusal(() => job(TENANT_1, find));
    expect([error.name, error.message]).toEqual(['SeveralRowsError', TWO_FIT]);
  });

  test('throws for a person reading two of their tenants', async () => {
    await make(ANN, TENANT_1);
    await make(ANN, TENANT_2);
    const error = await refusal(() => person(ANN, TENANT_1, () => withAllTenants(find)));
    expect([error.name, error.message]).toEqual(['SeveralRowsError', TWO_FIT]);
  });
});
