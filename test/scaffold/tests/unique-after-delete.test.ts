/**
 * UNIQUE-1, step B: on a `soft_delete` entity a unique covers the live rows alone, against real Postgres.
 *
 *   - a deleted row's name is free again over the generated routes, and `restore` is then refused as a 409 is;
 *   - an `after_delete: taken` value stays taken, and so does a natural key's row, which an upsert updates and leaves deleted;
 *   - a key whose unique is partial has an index of its own, which a parent's delete reads.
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

const TENANT = '11111111-1111-4111-8111-111111111111';

let setup: any;
let sql: any;
let withRequester: any;
let systemActor: any;
let constraintViolationOf: any;
let constraintViolationBody: any;
let BookmarkRepository: any;
let app: any;
let supertest: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  const { Test } = await import('@nestjs/testing');
  supertest = (await import('supertest')).default;
  setup = await import('./setup');
  ({ sql } = await import('drizzle-orm'));
  ({ withRequester, systemActor } = await import('@shared/base-classes/tenant-context'));
  ({ constraintViolationOf, constraintViolationBody } = await import('@shared/db-constraint-errors'));
  ({ BookmarkRepository } = await import('@gen/modules/bookmarks/bookmark.repository'));
  const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
  const { DatabaseModule } = await import('../shared/database/database.module');
  const { BookmarksModule } = await import('@gen/modules/bookmarks/bookmarks.module');

  @Global()
  @Module({
    providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }],
    exports: [OPENAPI_REGISTRY],
  })
  class OpenApiModule {}

  app = (
    await Test.createTestingModule({
      imports: [...(await accessStep()), await signIn(), DatabaseModule, OpenApiModule, BookmarksModule],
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
const repo = () => new BookmarkRepository(setup.getTestDb());
const job = <T>(fn: () => Promise<T>): Promise<T> => withRequester(systemActor(TENANT), fn);
const BOOKMARK = { name: 'Taxes', serial: 'S1', handle: 'h1' };

d('UNIQUE-1: after a soft delete', () => {
  const http = () => as(supertest, app, { tenantId: TENANT });
  const make = async (body: object = BOOKMARK) => (await http().post('/bookmarks').send(body).expect(201)).body.id as string;
  const remove = (id: string) => http().delete(`/bookmarks/${id}`).expect(204);

  test('a deleted row`s name is free again, and a live one`s is not', async () => {
    const first = await make();
    await remove(first);
    await make({ name: 'Taxes', serial: 'S2', handle: 'h2' });
    const taken = (await http().post('/bookmarks').send({ name: 'Taxes', serial: 'S3', handle: 'h3' }).expect(409)).body;
    expect([taken.code, taken.fields]).toEqual(['unique_violation', 'tenantId,name']);
    expect(await rows('SELECT count(*)::int AS n FROM bookmarks')).toEqual([{ n: 2 }]);
  });

  test('`restore` is the 409 both HTTP layers send when the name was taken since', async () => {
    const first = await make();
    await remove(first);
    await make({ name: 'Taxes', serial: 'S2', handle: 'h2' });
    const error = await job(() => repo().restore(first)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(constraintViolationBody(constraintViolationOf(error))).toMatchObject({ statusCode: 409, code: 'unique_violation', fields: 'tenantId,name' });
  });

  test('`after_delete: taken` holds after a delete', async () => {
    await remove(await make());
    const taken = (await http().post('/bookmarks').send({ name: 'Rent', serial: 'S1', handle: 'h2' }).expect(409)).body;
    expect(taken.fields).toBe('tenantId,serial');
  });

  test('a natural key`s row stays deleted: a create is refused, and an upsert updates it', async () => {
    await remove(await make());
    await http().post('/bookmarks').send({ name: 'Rent', serial: 'S2', handle: 'h1' }).expect(409);
    const upserted = await job<any>(() => repo().upsertByNaturalKey({ handle: 'h1', name: 'Rent', serial: 'S1' }));
    expect(upserted.created).toBe(false);
    expect(await rows('SELECT name, deleted_at IS NOT NULL AS deleted FROM bookmarks')).toEqual([{ name: 'Rent', deleted: true }]);
  });

  test('a one-to-one key has an index over every row beside its partial unique, and a parent`s delete reads it', async () => {
    const indexes = Object.fromEntries(
      (await rows(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'bookmark_covers'`)).map((r) => [r.indexname, r.indexdef]),
    );
    expect(indexes.bookmark_covers_tenant_id_bookmark_id_uniq).toContain('WHERE (deleted_at IS NULL)');
    expect(indexes.bookmark_covers_bookmark_id_idx).not.toContain('WHERE');
    // The lookup the database runs for a deleted parent: every child row, deleted ones too.
    const plan = await setup.getTestDb().transaction(async (tx: any) => {
      await tx.execute(sql.raw('SET LOCAL enable_seqscan = off'));
      return (await tx.execute(sql.raw(`EXPLAIN SELECT 1 FROM bookmark_covers WHERE bookmark_id = '${TENANT}' FOR KEY SHARE`))).rows;
    });
    expect(JSON.stringify(plan)).toContain('bookmark_covers_bookmark_id_idx');
  });
});
