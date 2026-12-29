/**
 * DDL-1 — `indexes:`, `checks:`, `min` / `max`, and a unique over an expression or over every tenant, against the database `drizzle-kit push` built from the generated
 * entity files (test/scaffold/entities/invoice-scaffold.yaml).
 *
 * - The definitions are read back from Postgres. That a second push changes nothing is checked too, but it proves
 *   little: push compares an index by its name, method and number of keys, and a CHECK by its name alone.
 * - A descending index serves the `ORDER BY … DESC` a generated read sends.
 * - Each rule refuses the row that breaks it, by SQLSTATE and constraint name, and over HTTP that is a 422.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Global, Module } from '@nestjs/common';
import { scaffoldEnv } from '../harness-env';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { accessStep, as, signIn } from './sign-in';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER = '99999999-9999-4999-8999-999999999999';
/** A valid guid that names no row. */
const NO_SUCH_ID = '00000000-0000-4000-8000-000000000001';

let app: any;
let request: any;
let getTestDb: any;
let truncateAll: any;
let closeDb: any;
let sql: any;
let desc: any;
let invoices: any;
let accounts: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  const { Test } = await import('@nestjs/testing');
  const supertest = (await import('supertest')).default;
  ({ getTestDb, truncateAll, closeDb } = await import('./setup'));
  ({ sql, desc } = await import('drizzle-orm'));
  ({ invoices, accounts } = await import('../schema'));
  const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
  const { DatabaseModule } = await import('../shared/database/database.module');
  const { InvoicesModule } = await import('@gen/modules/invoices/invoices.module');
  const { CommunicationNotesModule } = await import('@gen/modules/communication-notes/communication-notes.module');

  @Global()
  @Module({
    providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }],
    exports: [OPENAPI_REGISTRY],
  })
  class OpenApiModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [...(await accessStep()), await signIn(), DatabaseModule, OpenApiModule, InvoicesModule, CommunicationNotesModule],
  }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  request = as(supertest, app, { userId: USER, tenantId: TENANT_A });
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

const rows = async (stmt: any) => (await getTestDb().execute(stmt)).rows as any[];

async function customer(): Promise<string> {
  const [row] = await getTestDb().insert(accounts).values({ name: 'Acme' }).returning();
  return row.id;
}

/** Run `fn`, return the (unwrapped) driver error it throws, or null. */
async function violation(fn: () => Promise<unknown>): Promise<any | null> {
  try {
    await fn();
    return null;
  } catch (err: any) {
    return err?.cause ?? err;
  }
}

const invoice = (customerId: string, over: Record<string, unknown> = {}) => ({
  customerId,
  tenantId: TENANT_A,
  number: 'A-1',
  status: 'open',
  lineCount: 1,
  issuedAt: new Date('2026-01-02T00:00:00Z'),
  ...over,
});

const definitions = async () => ({
  indexes: Object.fromEntries(
    (await rows(sql`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'invoices' AND indexname <> 'invoices_pkey'`)).map((r) => [
      r.indexname,
      r.indexdef.replace(/^CREATE (UNIQUE )?INDEX \S+ ON public\.invoices USING /, (_: string, unique?: string) => (unique ? 'unique ' : '')),
    ]),
  ),
  checks: Object.fromEntries(
    (await rows(sql`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'invoices'::regclass AND contype = 'c'`)).map(
      (r) => [r.conname, r.def],
    ),
  ),
});

const DEFINITIONS = {
  indexes: {
    invoices_tenant_id_idx: 'btree (tenant_id, created_at, id, deleted_at)',
    invoices_tenant_id_customer_id_issued_at_idx: 'btree (tenant_id, customer_id, issued_at DESC)',
    invoices_customer_id_issued_at_idx: 'btree (customer_id, issued_at)',
    invoices_unpaid_due_idx: 'btree (tenant_id, due_at) WHERE ((paid_at IS NULL) AND (deleted_at IS NULL))',
    invoices_contact_email_lower_idx: 'btree (tenant_id, lower(contact_email))',
    invoices_labels_idx: 'gin (labels)',
    invoices_number_prefix_idx: 'btree (number text_pattern_ops)',
    invoices_tenant_id_paid_at_idx: 'btree (tenant_id, paid_at DESC NULLS LAST)',
    invoices_number_lower_uniq: 'unique btree (tenant_id, lower((number)::text)) WHERE (deleted_at IS NULL)',
    invoices_number_lower_uniq_no_tenant: 'unique btree (lower((number)::text)) WHERE ((deleted_at IS NULL) AND (tenant_id IS NULL))',
    invoices_share_slug_uniq: 'unique btree (share_slug) WHERE (deleted_at IS NULL)',
  },
  checks: {
    invoices_line_count_range_check: 'CHECK ((line_count >= 1))',
    invoices_discount_percent_range_check: "CHECK (((discount_percent <> ALL (ARRAY['NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric])) AND (discount_percent >= (0)::numeric) AND (discount_percent <= (100)::numeric)))",
    invoices_paid_has_a_date: "CHECK (((status <> 'paid'::text) OR (paid_at IS NOT NULL)))",
    invoices_status_in: "CHECK ((status = ANY (ARRAY['open'::text, 'paid'::text])))",
    invoices_due_not_before_issued: 'CHECK (((due_at IS NULL) OR (due_at >= issued_at)))',
    invoices_locked_is_archived: 'CHECK (((is_locked IS NOT TRUE) OR (is_archived IS TRUE)))',
  },
};

/** drizzle-kit over the scaffold's schema, on this checkout's database. */
function drizzleKit(...args: string[]): string {
  const r = Bun.spawnSync(['bun', 'run', 'drizzle-kit', ...args], {
    cwd: resolve(import.meta.dir, '..'),
    env: { ...process.env, ...scaffoldEnv() },
  });
  const out = `${r.stdout.toString()}\n${r.stderr.toString()}`;
  if (r.exitCode !== 0) throw new Error(`drizzle-kit ${args.join(' ')} failed:\n${out}`);
  return out;
}

d('the definitions in the database', () => {
  test('are the ones the YAML declares, and a second push leaves them alone', async () => {
    expect(await definitions()).toEqual(DEFINITIONS);
    expect(drizzleKit('push', '--config', 'drizzle.config.ts')).toContain('No changes detected');
    expect(await definitions()).toEqual(DEFINITIONS);
  }, 60_000);

  test('a second migration has nothing to change', () => {
    const out = mkdtempSync(join(tmpdir(), 'ddl1-migrations-'));
    try {
      const generate = () => drizzleKit('generate', '--dialect', 'postgresql', '--schema', './schema.ts', '--out', out);
      expect(generate()).toContain('Your SQL migration');
      expect(generate()).toContain('No schema changes');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);

  test('a descending index serves the descending order a generated read asks for, without a sort', async () => {
    const id = await customer();
    await getTestDb().execute(sql`
      INSERT INTO invoices (customer_id, tenant_id, number, status, line_count, issued_at)
      SELECT ${id}, ${TENANT_A}, 'n-' || i, 'open', 1, '2026-01-01'::timestamptz + (i || ' min')::interval FROM generate_series(1, 5000) i`);
    await getTestDb().execute(sql`ANALYZE invoices`);
    const undo = new Error('undo');
    let plan = '';
    await getTestDb()
      .transaction(async (tx: any) => {
        // The ascending twin would serve this read too, backwards. Without it the descending index has to.
        await tx.execute(sql`DROP INDEX invoices_customer_id_issued_at_idx`);
        const read = sql`SELECT * FROM ${invoices} WHERE ${invoices.tenantId} = ${TENANT_A} AND ${invoices.customerId} = ${id} ORDER BY ${desc(invoices.issuedAt)} LIMIT 10`;
        plan = (await tx.execute(sql`EXPLAIN (COSTS OFF) ${read}`)).rows.map((r: any) => r['QUERY PLAN']).join('\n');
        throw undo;
      })
      .catch((err: unknown) => {
        if (err !== undo) throw err;
      });
    expect(plan).toContain('Index Scan using invoices_tenant_id_customer_id_issued_at_idx');
    expect(plan).not.toContain('Sort');
  });
});

d('a rule refuses the row that breaks it', () => {
  test.each([
    ['invoices_paid_has_a_date', { status: 'paid' }],
    ['invoices_due_not_before_issued', { dueAt: new Date('2026-01-01T00:00:00Z') }],
    // `is_archived` was never set. Over bare flags, `NOT is_locked OR is_archived`, that is NULL, and NULL passes a CHECK.
    ['invoices_locked_is_archived', { isLocked: true }],
    ['invoices_line_count_range_check', { lineCount: 0 }],
    ['invoices_discount_percent_range_check', { discountPercent: '100.00000000000000000001' }],
  ])('%s', async (constraint, over) => {
    const id = await customer();
    const err = await violation(() => getTestDb().insert(invoices).values(invoice(id, over)));
    expect({ code: err?.code, constraint: err?.constraint }).toEqual({ code: '23514', constraint });
  });

  test('and no other: the bounds are inside the range, and a NULL breaks nothing', async () => {
    const id = await customer();
    for (const [i, over] of [
      { discountPercent: '0' },
      { discountPercent: '100' },
      { discountPercent: null, dueAt: null },
      { status: 'paid', paidAt: new Date() },
      { dueAt: new Date('2026-01-02T00:00:00Z') },
      { isLocked: true, isArchived: true },
      { isLocked: null, isArchived: null },
      { tenantId: TENANT_B },
    ].entries()) {
      expect(await violation(() => getTestDb().insert(invoices).values(invoice(id, { number: `A-${i}`, ...over })))).toBeNull();
    }
  });
});

d('a rule over flags that may be NULL', () => {
  test('bare flags let the row in: the condition is NULL, which a CHECK takes for true', async () => {
    const [bare] = await rows(sql`SELECT (NOT locked OR archived) AS holds, (locked IS NOT TRUE OR archived IS TRUE) AS safe FROM (VALUES (true, NULL::boolean)) AS t (locked, archived)`);
    expect(bare).toEqual({ holds: null, safe: false });
  });
});

d('a unique over an expression, and one over every tenant', () => {
  const taken = async (over: Record<string, unknown>) => (await violation(async () => getTestDb().insert(invoices).values(invoice(await customer(), over))))?.constraint;

  test('lower(number): one tenant holds a number once, however it is spelled; two tenants may each hold it', async () => {
    expect(await taken({ number: 'A1' })).toBeUndefined();
    expect(await taken({ number: 'a1' })).toBe('invoices_number_lower_uniq');
    expect(await taken({ number: 'a1', tenantId: TENANT_B })).toBeUndefined();
  });

  test('the rows with no tenant are one tenant', async () => {
    expect(await taken({ number: 'A1', tenantId: null })).toBeUndefined();
    expect(await taken({ number: 'a1', tenantId: null })).toBe('invoices_number_lower_uniq_no_tenant');
  });

  test('share_slug (tenant: false): one value across every tenant, and any number of rows without one', async () => {
    expect(await taken({ number: '1', shareSlug: 's' })).toBeUndefined();
    expect(await taken({ number: '2', shareSlug: 's', tenantId: TENANT_B })).toBe('invoices_share_slug_uniq');
    expect(await taken({ number: '2', shareSlug: null, tenantId: TENANT_B })).toBeUndefined();
    expect(await taken({ number: '3', shareSlug: null, tenantId: TENANT_B })).toBeUndefined();
  });
});

d('over HTTP', () => {
  const body = async (over: Record<string, unknown> = {}) => ({
    customerId: await customer(),
    number: 'A-1',
    status: 'open',
    lineCount: 1,
    issuedAt: '2026-01-02T00:00:00.000Z',
    ...over,
  });

  test('values that break a rule are a 422 naming it, and never repeat the row', async () => {
    const res = await request.post('/invoices').send(await body({ status: 'paid', contactEmail: 'ada@example.com' })).expect(422);
    expect(res.body).toEqual({
      statusCode: 422,
      error: 'Unprocessable Entity',
      code: 'check_violation',
      fields: '',
      constraint: 'invoices_paid_has_a_date',
      message: 'The change would leave a row in invoices that breaks the rule invoices_paid_has_a_date.',
    });
    expect(JSON.stringify(res.body)).not.toContain('ada@example.com');
  });

  test('a taken unique over an expression is a 409 naming the column inside it', async () => {
    await request.post('/invoices').send(await body({ number: 'A1' })).expect(201);
    const res = await request.post('/invoices').send(await body({ number: 'a1' })).expect(409);
    expect(res.body).toMatchObject({ code: 'unique_violation', fields: 'tenantId,number', constraint: 'invoices_number_lower_uniq' });
  });

  test('a PATCH that would leave the row breaking a rule is a 422 too', async () => {
    const created = await request.post('/invoices').send(await body()).expect(201);
    const res = await request.patch(`/invoices/${created.body.id}`).send({ dueAt: '2026-01-01T00:00:00.000Z' }).expect(422);
    expect(res.body.constraint).toBe('invoices_due_not_before_issued');
  });

  test('a value outside its range is a 400 before it reaches the database', async () => {
    for (const over of [{ discountPercent: '100.5' }, { discountPercent: '0x10' }, { lineCount: 0 }, { lineCount: 3_000_000_000 }]) {
      const res = await request.post('/invoices').send(await body(over)).expect(400);
      expect(res.body.issues[0].path).toBe(Object.keys(over)[0]!);
    }
    await request.post('/invoices').send(await body({ discountPercent: '12.50' })).expect(201);
  });

  test("an optional reference that names no row is the foreign key's own 422, though its derived column has no parent to copy from", async () => {
    const res = await request.post('/communication_notes').send({ body: 'x', communicationId: NO_SUCH_ID }).expect(422);
    expect(res.body).toMatchObject({ code: 'foreign_key_violation', fields: 'communicationId' });
    expect(res.body.message).toBe(
      'communicationId does not name a communications row it may point to (constraint communication_notes_communication_992f24cd_fk).',
    );
  });
});
