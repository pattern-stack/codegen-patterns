/**
 * KEY-1: a row can only point at a row in its own tenant, against real Postgres, over generated tables, repositories and
 * routes. Raw SQL where the point is that the database itself refuses; the repositories and HTTP where the point is the answer.
 *
 * `set_null` on a held reference needs what `database.sql` holds (DATABASE-1): `run-integration.ts` applies it after the
 * push, with `codegen project database --apply`.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MissingReferenceError } from '../../../runtime/db-constraint-errors';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { accessStep, as, signIn } from './sign-in';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const NO_SUCH_ID = '00000000-0000-4000-8000-000000000001';

let getTestDb: any;
let truncateAll: any;
let closeDb: any;
let sql: any;
let withRequester: any;
let TenantRequiredError: any;
let repositories: Record<string, any>;
let app: any;
let request: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  const { Global, Module } = await import('@nestjs/common');
  const { Test } = await import('@nestjs/testing');
  const supertest = (await import('supertest')).default;
  ({ getTestDb, truncateAll, closeDb } = await import('./setup'));
  ({ sql } = await import('drizzle-orm'));
  ({ withRequester, TenantRequiredError } = await import('@shared/base-classes/tenant-context'));
  const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
  const { DatabaseModule } = await import('../shared/database/database.module');
  const { NotesModule } = await import('@gen/modules/notes/notes.module');
  const { RemindersModule } = await import('@gen/modules/reminders/reminders.module');
  const { BadgesModule } = await import('@gen/modules/badges/badges.module');
  const { StickersModule } = await import('@gen/modules/stickers/stickers.module');
  const { ClippingsModule } = await import('@gen/modules/clippings/clippings.module');
  repositories = {
    note: (await import('@gen/modules/notes/note.repository')).NoteRepository,
    order: (await import('@gen/modules/orders/order.repository')).OrderRepository,
    reminder: (await import('@gen/modules/reminders/reminder.repository')).ReminderRepository,
    folder: (await import('@gen/modules/folders/folder.repository')).FolderRepository,
    trip: (await import('@gen/modules/trips/trip.repository')).TripRepository,
    asset: (await import('@gen/modules/assets/asset.repository')).AssetRepository,
    badge: (await import('@gen/modules/badges/badge.repository')).BadgeRepository,
    wish: (await import('@gen/modules/wishes/wish.repository')).WishRepository,
  };

  @Global()
  @Module({ providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }], exports: [OPENAPI_REGISTRY] })
  class OpenApiModule {}
  const moduleRef = await Test.createTestingModule({
    imports: [...(await accessStep()), await signIn(), DatabaseModule, OpenApiModule, NotesModule, RemindersModule, BadgesModule, StickersModule, ClippingsModule],
  }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  request = as(supertest, app, { userId: USER, tenantId: A });
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await app?.close();
  await closeDb();
});

const rows = async (statement: string): Promise<any[]> => (await getTestDb().execute<Record<string, unknown>>(sql.raw(statement))).rows;
const inTenant = <T>(tenantId: string | null, fn: () => Promise<T>): Promise<T> =>
  withRequester({ userId: USER, organizationId: null, tenantId }, fn);
const repo = (name: string) => new repositories[name](getTestDb());

/** Insert a row by raw SQL, its id made here. */
async function insert(table: string, values: Record<string, string | null>): Promise<string> {
  const row = { id: randomUUID() as string, ...values };
  const list = Object.values(row).map((v) => (v === null ? 'NULL' : `'${v}'`));
  await rows(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${list.join(', ')})`);
  return row.id;
}

/** The driver error `fn` throws, or null. */
async function refused(fn: () => Promise<unknown>): Promise<any | null> {
  try {
    await fn();
    return null;
  } catch (err: any) {
    return err?.cause ?? err;
  }
}

/** A tenant with a member, a customer and that customer's order. */
async function world(tenant: string) {
  const member = await insert('members', { name: 'm', tenant_id: tenant });
  const customer = await insert('customers', { name: 'c', tenant_id: tenant });
  const order = await insert('orders', { name: 'o', customer_id: customer, tenant_id: tenant });
  return { member, customer, order };
}
type World = Awaited<ReturnType<typeof world>>;
const noteOf = (w: World, over: Record<string, string | null> = {}) => ({ body: 'b', author_id: w.member, customer_id: w.customer, ...over });

d("another tenant's parent is refused, whoever writes", () => {
  test('a raw insert and a raw update, by the reference`s own key', async () => {
    const a = await world(A);
    const b = await world(B);
    const inserted = await refused(() => insert('notes', { ...noteOf(a, { author_id: b.member }), tenant_id: A }));
    expect(inserted).toMatchObject({ code: '23503', constraint: 'notes_author_fk' });
    const note = await insert('notes', { ...noteOf(a), tenant_id: A });
    const updated = await refused(() => rows(`UPDATE notes SET author_id = '${b.member}' WHERE id = '${note}'`));
    expect(updated).toMatchObject({ code: '23503', constraint: 'notes_author_fk' });
  });

  test('the repository, on create and on update', async () => {
    const a = await world(A);
    const b = await world(B);
    const write = { body: 'b', authorId: a.member, customerId: a.customer };
    expect(await refused(() => inTenant(A, () => repo('note').create({ ...write, authorId: b.member })))).toMatchObject({ code: '23503' });
    const note = await inTenant(A, () => repo('note').create(write));
    expect(await refused(() => inTenant(A, () => repo('note').update(note.id, { authorId: b.member })))).toMatchObject({ code: '23503' });
  });

  test('a to-one role is a reference like any other', async () => {
    const [a, b] = [await world(A), await world(B)];
    await insert('phone_calls', { topic: 't', host_member_id: a.member, tenant_id: A });
    expect(await refused(() => insert('phone_calls', { topic: 't', host_member_id: b.member, tenant_id: A }))).toMatchObject({
      code: '23503',
      constraint: 'phone_calls_host_host_member_id_fk',
    });
  });

  test('a family child, on both ends: its base`s tenant is its own', async () => {
    const vehicle = async (tenant: string) => {
      const id = randomUUID();
      await rows(`INSERT INTO assets (id, name, kind, tenant_id) VALUES ('${id}', 'van', 'vehicle', '${tenant}')`);
      await rows(`INSERT INTO vehicles (id, plate, tenant_id) VALUES ('${id}', 'p', '${tenant}')`);
      return id;
    };
    const own = await vehicle(A);
    const theirs = await vehicle(B);
    await inTenant(A, () => repo('trip').create({ name: 't', vehicleId: own }));
    expect(await refused(() => inTenant(A, () => repo('trip').create({ name: 't', vehicleId: theirs })))).toMatchObject({
      code: '23503',
      constraint: 'trips_vehicle_fk',
    });
  });

  test('a membership that holds its workspace without being tenant_scoped (match: onto the tenant)', async () => {
    const a = await world(A);
    const here = await insert('memberships', { workspace_id: A });
    const elsewhere = await insert('memberships', { workspace_id: B });
    await insert('notes', { ...noteOf(a, { reviewer_id: here }), tenant_id: A });
    expect(await refused(() => insert('notes', { ...noteOf(a, { reviewer_id: elsewhere }), tenant_id: A }))).toMatchObject({
      code: '23503',
      constraint: 'notes_reviewer_tenant_id_workspace_id_fk',
    });
  });

  test('cross_tenant: true stores it, and a read leaves it out', async () => {
    const theirs = await inTenant(B, () => repo('folder').create({ name: 'theirs' }));
    const mine = await inTenant(A, () => repo('folder').create({ name: 'mine', originId: theirs.id }));
    expect(mine.originId).toBe(theirs.id);
    const read = await inTenant(A, () => repo('folder').findById(mine.id, { with: { origin: true } }));
    expect(read.originId).toBe(theirs.id);
    expect(read.origin).toBeNull();
  });
});

d('over HTTP: one answer for another tenant`s row and for no row', () => {
  test('422, naming the reference, in the same words', async () => {
    const a = await world(A);
    const b = await world(B);
    const post = async (authorId: string) =>
      (await request.post('/notes').send({ body: 'b', authorId, customerId: a.customer }).expect(422)).body;
    const theirs = await post(b.member);
    const nobodys = await post(NO_SUCH_ID);
    expect(theirs).toEqual({
      statusCode: 422,
      error: 'Unprocessable Entity',
      code: 'foreign_key_violation',
      fields: 'authorId',
      constraint: 'notes_author_fk',
      message: 'authorId does not name a members row it may point to (constraint notes_author_fk).',
    });
    expect(nobodys).toEqual(theirs);
  });

  test('a reference without the column its key is held with: "orderId needs customerId"', async () => {
    const a = await world(A);
    const res = await request.post('/reminders').send({ body: 'b', orderId: a.order }).expect(422);
    expect(res.body).toMatchObject({ code: 'foreign_key_violation', fields: 'orderId' });
    expect(res.body.message).toBe('orderId needs customerId (constraint reminders_order_id_needs_customer_id_match_check).');
    await request.post('/reminders').send({ body: 'b', orderId: a.order, customerId: a.customer }).expect(201);
  });
});

d('a derived column says nothing about another tenant`s row, though the database checks other rules before the key', () => {
  /** The whole answer, with the id the caller sent taken out: what is left must not depend on whose row it is, or whether there is one. */
  const answer = async (sent: Promise<any>, id: string) => {
    const res = await sent;
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    return JSON.parse(JSON.stringify(res.body).replaceAll(id, '<id>'));
  };
  const asset = async (kind: string, tenant: string) =>
    (await rows(`INSERT INTO assets (name, kind, tenant_id) VALUES ('a', '${kind}', '${tenant}') RETURNING id`))[0].id as string;

  test('a unique over it: one badge per kind of asset', async () => {
    const badge = (assetId: string) => request.post('/badges').send({ label: 'l', assetId });
    await badge(await asset('vehicle', A)).expect(201);
    const tool = (await badge(await asset('tool', A)).expect(201)).body.id;
    const [vehicleOfB, toolOfB] = [await asset('vehicle', B), await asset('tool', B)];
    const nobodys = await answer(badge(NO_SUCH_ID), NO_SUCH_ID);
    expect(await answer(badge(vehicleOfB), vehicleOfB)).toEqual(nobodys);
    expect(await answer(badge(toolOfB), toolOfB)).toEqual(nobodys);

    const move = (assetId: string) => request.patch(`/badges/${tool}`).send({ assetId });
    const movedToNobodys = await answer(move(NO_SUCH_ID), NO_SUCH_ID);
    expect(await answer(move(vehicleOfB), vehicleOfB)).toEqual(movedToNobodys);
    expect(await answer(move(toolOfB), toolOfB)).toEqual(movedToNobodys);
  });

  test('a CHECK over it: a tool`s label is long', async () => {
    const sticker = (assetId: string) => request.post('/stickers').send({ label: 'abc', assetId });
    const mine = (await sticker(await asset('vehicle', A)).expect(201)).body.id;
    expect((await sticker(await asset('tool', A)).expect(422)).body.code).toBe('check_violation');
    const [vehicleOfB, toolOfB] = [await asset('vehicle', B), await asset('tool', B)];
    const nobodys = await answer(sticker(NO_SUCH_ID), NO_SUCH_ID);
    expect(nobodys).toMatchObject({ code: 'foreign_key_violation', fields: 'assetId' });
    expect(await answer(sticker(vehicleOfB), vehicleOfB)).toEqual(nobodys);
    expect(await answer(sticker(toolOfB), toolOfB)).toEqual(nobodys);

    const move = (assetId: string) => request.patch(`/stickers/${mine}`).send({ assetId });
    const movedToNobodys = await answer(move(NO_SUCH_ID), NO_SUCH_ID);
    expect(await answer(move(toolOfB), toolOfB)).toEqual(movedToNobodys);
  });

  test('two references that share it: the one that names no row is blamed, whichever key the database checks first', async () => {
    // The quote's key checked first. Postgres checks a table's keys by their triggers' names, compared as text, and a name ends in
    // the trigger's OID: re-adding one key is not enough once the OIDs have a digit more. So both, and then look.
    const names = ['clippings_quote_source_paper_id_paper_id_tenant_id_fk', 'clippings_section_source_paper_id_paper_id_tenant_id_fk'];
    for (const name of names) {
      const [{ def }] = await rows(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = '${name}'`);
      await rows(`ALTER TABLE clippings DROP CONSTRAINT ${name}`);
      await rows(`ALTER TABLE clippings ADD CONSTRAINT ${name} ${def}`);
    }
    const checked = await rows(
      `SELECT c.conname FROM pg_trigger t JOIN pg_constraint c ON c.oid = t.tgconstraint WHERE t.tgrelid = 'clippings'::regclass ORDER BY t.tgname`,
    );
    expect([...new Set(checked.map((r) => r.conname))]).toEqual(names);
    const paper = async (tenant_id: string) => {
      const paper_id = await insert('papers', { name: 'p', tenant_id });
      return {
        sectionId: await insert('paper_sections', { name: 's', paper_id, tenant_id }),
        quoteId: await insert('paper_quotes', { name: 'q', paper_id, tenant_id }),
      };
    };
    const [mine, theirs] = [await paper(A), await paper(B)];
    const clip = (sectionId: string) => request.post('/clippings').send({ text: 't', quoteId: mine.quoteId, sectionId });
    await clip(mine.sectionId).expect(201);
    const nobodys = await answer(clip(NO_SUCH_ID), NO_SUCH_ID);
    expect(nobodys).toMatchObject({ fields: 'sectionId', constraint: 'clippings_section_source_paper_id_paper_id_tenant_id_fk' });
    expect(await answer(clip(theirs.sectionId), theirs.sectionId)).toEqual(nobodys);
  });
});

d('a column beside the reference: a note about a customer names only that customer`s orders', () => {
  test('an order of another customer is refused, on the reference`s key', async () => {
    const a = await world(A);
    const other = await insert('customers', { name: 'other', tenant_id: A });
    await insert('notes', { ...noteOf(a, { order_id: a.order }), tenant_id: A });
    const res = await request.post('/notes').send({ body: 'b', authorId: a.member, customerId: other, orderId: a.order }).expect(422);
    expect(res.body).toMatchObject({ fields: 'orderId', constraint: 'notes_order_customer_id_tenant_id_fk' });
  });

  test('while a note holds the order, the order can`t change customer (409) until the reference is cleared', async () => {
    const a = await world(A);
    const other = await insert('customers', { name: 'other', tenant_id: A });
    const note = await insert('notes', { ...noteOf(a, { order_id: a.order }), tenant_id: A });
    const move = () => inTenant(A, () => repo('order').update(a.order, { customerId: other }));
    expect(await refused(move)).toMatchObject({ code: '23503', constraint: 'notes_order_customer_id_tenant_id_fk' });
    // The way round it: empty the reference, change the target, name it again, with the note's own customer in the same write.
    await inTenant(A, () => repo('note').update(note, { orderId: null }));
    expect((await move()).customerId).toBe(other);
    expect(await refused(() => inTenant(A, () => repo('note').update(note, { orderId: a.order })))).toMatchObject({ code: '23503', constraint: 'notes_order_customer_id_tenant_id_fk' });
    expect((await inTenant(A, () => repo('note').update(note, { orderId: a.order, customerId: other }))).orderId).toBe(a.order);
  });

  test('a kind a row DERIVED: the repository never changes it, and a hand-written UPDATE takes the copies along', async () => {
    const [{ id }] = await rows(`INSERT INTO assets (name, kind, tenant_id) VALUES ('a', 'tool', '${A}') RETURNING id`);
    const badge = await inTenant(A, () => repo('badge').create({ label: 'l', assetId: id }));
    expect(badge.assetKind).toBe('tool');
    await expect(inTenant(A, () => repo('asset').update(id, { kind: 'vehicle' }))).rejects.toMatchObject({ name: 'KindImmutableError' });
    await rows(`UPDATE assets SET kind = 'vehicle' WHERE id = '${id}'`);
    expect(await rows(`SELECT asset_kind FROM badges WHERE id = '${badge.id}'`)).toEqual([{ asset_kind: 'vehicle' }]);
  });

  test('match: [user_id] holds it to its own user too: a colleague`s list and a made-up one are refused alike', async () => {
    const colleague = '44444444-4444-4444-8444-444444444444';
    const [mine, theirs] = [USER, colleague].map((user) => insert('wish_lists', { name: 'l', user_id: user, tenant_id: A }));
    const wish = (listId: string) => inTenant(A, () => repo('wish').create({ name: 'w', listId }));
    expect(await wish(await mine!)).toMatchObject({ userId: USER, tenantId: A });
    for (const list of [await theirs!, NO_SUCH_ID]) {
      // The repository says no first, because a list is one user's own (REF-2), and the key does past it.
      expect(await refused(() => wish(list))).toBeInstanceOf(MissingReferenceError);
      expect(await refused(() => insert('wishes', { name: 'w', list_id: list, user_id: USER, tenant_id: A }))).toMatchObject({
        code: '23503',
        constraint: 'wishes_list_user_id_tenant_id_fk',
      });
    }
  });

  test('one key shared by two references: a line`s quote is of the line`s own paper', async () => {
    const [mine, other] = [await insert('papers', { name: 'mine', tenant_id: A }), await insert('papers', { name: 'other', tenant_id: A })];
    const section = await insert('paper_sections', { name: 's', paper_id: mine, tenant_id: A });
    const quote = await insert('paper_quotes', { name: 'q', paper_id: mine, tenant_id: A });
    const foreign = await insert('paper_quotes', { name: 'q', paper_id: other, tenant_id: A });
    const line = { text: 't', paper_id: mine, section_id: section, tenant_id: A };
    await insert('paper_lines', { ...line, quote_id: quote });
    expect(await refused(() => insert('paper_lines', { ...line, quote_id: foreign }))).toMatchObject({ code: '23503', constraint: 'paper_lines_quote_paper_id_tenant_id_fk' });
  });
});

d('on_delete: set_null empties the reference and nothing else in the row', () => {
  test('a key with the tenant beside it (a self-reference)', async () => {
    const parent = await insert('folders', { name: 'p', tenant_id: A });
    const child = await insert('folders', { name: 'c', parent_id: parent, tenant_id: A });
    await rows(`DELETE FROM folders WHERE id = '${parent}'`);
    expect(await rows(`SELECT parent_id, tenant_id FROM folders WHERE id = '${child}'`)).toEqual([{ parent_id: null, tenant_id: A }]);
  });

  test('another key beside it, and one shared by two references', async () => {
    const a = await world(A);
    await insert('notes', { ...noteOf(a, { order_id: a.order }), tenant_id: A });
    await rows(`DELETE FROM orders WHERE id = '${a.order}'`);
    expect(await rows('SELECT order_id, customer_id, tenant_id FROM notes')).toEqual([{ order_id: null, customer_id: a.customer, tenant_id: A }]);

    const paper = await insert('papers', { name: 'p', tenant_id: A });
    const section = await insert('paper_sections', { name: 's', paper_id: paper, tenant_id: A });
    const quote = await insert('paper_quotes', { name: 'q', paper_id: paper, tenant_id: A });
    await insert('paper_lines', { text: 't', paper_id: paper, section_id: section, quote_id: quote, tenant_id: A });
    await rows(`DELETE FROM paper_sections WHERE id = '${section}'`);
    expect(await rows('SELECT section_id, quote_id, paper_id FROM paper_lines')).toEqual([{ section_id: null, quote_id: quote, paper_id: paper }]);
  });
});

d('two cascades meet: deleting a project deletes its people and its boards, and a card is on both', () => {
  const KEYS = [
    ['project_cards_board_fk', '(board_id, tenant_id) REFERENCES project_boards (id, tenant_id) ON DELETE CASCADE'],
    ['project_cards_assignee_fk', '(assignee_id, tenant_id) REFERENCES project_members (id, tenant_id) ON DELETE SET NULL (assignee_id)'],
    ['project_cards_reporter_fk', '(reporter_id, tenant_id) REFERENCES project_members (id, tenant_id) ON DELETE CASCADE'],
  ] as const;
  // Postgres fires a delete's cascades in the order the keys were created.
  for (const [order, keys] of [['as generated', KEYS], ['the other way round', [...KEYS].reverse()]] as const) {
    test(`with its keys created ${order}, all of it goes`, async () => {
      for (const [name] of keys) await rows(`ALTER TABLE project_cards DROP CONSTRAINT "${name}"`);
      for (const [name, body] of keys) await rows(`ALTER TABLE project_cards ADD CONSTRAINT "${name}" FOREIGN KEY ${body}`);
      const project = await insert('projects', { name: 'p', tenant_id: A });
      const [assignee, reporter] = [0, 1].map(() => insert('project_members', { name: 'm', project_id: project, tenant_id: A }));
      const board = await insert('project_boards', { name: 'b', project_id: project, tenant_id: A });
      await insert('project_cards', { title: 't', board_id: board, assignee_id: await assignee!, reporter_id: await reporter!, tenant_id: A });
      await rows(`DELETE FROM projects WHERE id = '${project}'`);
      for (const table of ['projects', 'project_members', 'project_boards', 'project_cards']) {
        expect(`${table}: ${(await rows(`SELECT count(*)::int AS n FROM ${table}`))[0].n}`).toBe(`${table}: 0`);
      }
    });
  }
});

d('a row with no tenant', () => {
  test('is refused by name where the tenant is required', async () => {
    await expect(inTenant(null, () => repo('folder').create({ name: 'f', tenantId: null }))).rejects.toThrow(TenantRequiredError);
  });

  test('is stored where `tenant_scoped: { nullable: true }`, and can`t use a held reference, not even to a row of nobody', async () => {
    const a = await world(A);
    expect((await inTenant(null, () => repo('reminder').create({ body: 'b' }))).tenantId).toBeNull();
    expect(await refused(() => insert('reminders', { body: 'b', customer_id: a.customer, tenant_id: null }))).toMatchObject({
      code: '23514',
      constraint: 'reminders_customer_id_needs_tenant_id_match_check',
    });
  });
});
