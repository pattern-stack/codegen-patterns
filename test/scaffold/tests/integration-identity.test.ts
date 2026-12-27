/**
 * IDENT-1 (#702, #931, #829): a synced row is matched by its own identity, in its own tenant, against real Postgres.
 *
 *   - a parent named by its external id is looked up in the caller's tenant, on its own table or its family's base;
 *   - a row with no identity (made by hand, or detached by a tombstone) never collides with another one;
 *   - an optional `unique: true` field allows any number of rows without a value, and the rows with no tenant are one
 *     partition;
 *   - a natural key with an optional column counts "no value" as a value (`nulls_not_distinct: true`).
 *
 * Every repository is the GENERATED one. Rows are read back with raw SQL, bypassing every repository.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { Global, Module } from '@nestjs/common';
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const CRM = 'crm';

let getTestDb: any;
let truncateAll: any;
let closeDb: any;
let sql: any;
let withRequester: any;
let SupplierRepository: any;
let PurchaseRepository: any;
let AssetRepository: any;
let VehicleRepository: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ getTestDb, truncateAll, closeDb } = await import('./setup'));
  ({ sql } = await import('drizzle-orm'));
  ({ withRequester } = await import('@shared/base-classes/tenant-context'));
  ({ SupplierRepository } = await import('@gen/modules/suppliers/supplier.repository'));
  ({ PurchaseRepository } = await import('@gen/modules/purchases/purchase.repository'));
  ({ AssetRepository } = await import('@gen/modules/assets/asset.repository'));
  ({ VehicleRepository } = await import('@gen/modules/vehicles/vehicle.repository'));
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
const inTenant = <T>(tenantId: string | null, fn: () => Promise<T>): Promise<T> =>
  withRequester({ userId: USER, organizationId: null, tenantId }, fn);
const rows = async (statement: string): Promise<any[]> => (await db().execute(sql.raw(statement))).rows;
const count = async (table: string, where = 'true') =>
  Number((await rows(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`))[0].n);

const suppliers = () => new SupplierRepository(db());
const purchases = () => new PurchaseRepository(db());
const vehicles = () => new VehicleRepository(db(), new AssetRepository(db()));

const syncSupplier = (tenant: string | null, externalId: string, name: string, email: string | null = `${externalId}@example.com`) =>
  inTenant(tenant, () => suppliers().integrationUpsertOne({ externalId, name, email }, CRM));
const syncPurchase = (tenant: string | null, write: Record<string, unknown>) =>
  inTenant(tenant, () => purchases().integrationUpsertOne({ externalId: 'p-1', name: 'order', ...write }, CRM));

/** The unwrapped driver error `fn` throws, or null. */
async function violation(fn: () => Promise<unknown>): Promise<any | null> {
  try {
    await fn();
    return null;
  } catch (err: any) {
    return err?.cause ?? err;
  }
}

d('a parent named by its external id is found in the caller`s tenant (#702)', () => {
  test('I-1: two tenants each have s-1, and each one`s purchase gets its own supplier', async () => {
    const b = await syncSupplier(TENANT_B, 's-1', 'B supplies');
    const a = await syncSupplier(TENANT_A, 's-1', 'A supplies');
    expect((await syncPurchase(TENANT_A, { supplierExternalId: 's-1' })).supplierId).toBe(a.id);
    expect((await syncPurchase(TENANT_B, { supplierExternalId: 's-1' })).supplierId).toBe(b.id);
  });

  test('I-2: the same for a family child, looked up on its base', async () => {
    const van = (tenant: string) =>
      inTenant(tenant, async () => {
        const row = await vehicles().create({ name: 'van', plate: tenant.slice(0, 4) });
        await rows(`UPDATE assets SET provider = '${CRM}', external_id = 'v-1' WHERE id = '${row.id}'`);
        return row.id as string;
      });
    const b = await van(TENANT_B);
    const a = await van(TENANT_A);
    await syncSupplier(TENANT_A, 's-1', 'A supplies');
    await syncSupplier(TENANT_B, 's-1', 'B supplies');
    const write = { supplierExternalId: 's-1', vehicleExternalId: 'v-1' };
    expect((await syncPurchase(TENANT_A, write)).vehicleId).toBe(a);
    expect((await syncPurchase(TENANT_B, write)).vehicleId).toBe(b);
  });

  test('I-3: a parent only another tenant has is unresolved: a required key throws and writes nothing, an optional one is null', async () => {
    await syncSupplier(TENANT_B, 's-9', 'B only');
    await syncSupplier(TENANT_A, 's-1', 'A supplies');
    await expect(syncPurchase(TENANT_A, { supplierExternalId: 's-9' })).rejects.toThrow(
      "unresolved parent 's-9' (provider 'crm') for 'supplierId' — parent not integrated yet",
    );
    expect(await count('purchases')).toBe(0);

    const purchase = await syncPurchase(TENANT_A, { supplierExternalId: 's-1', backup_supplierExternalId: 's-9' });
    expect(purchase.backupSupplierId).toBeNull();
  });

  test('I-4: a purchase with no tenant finds only a supplier with no tenant', async () => {
    await syncSupplier(TENANT_A, 's-1', 'A supplies');
    await expect(syncPurchase(null, { supplierExternalId: 's-1' })).rejects.toThrow("unresolved parent 's-1'");
    const shared = await syncSupplier(null, 's-1', 'shared');
    expect((await syncPurchase(null, { supplierExternalId: 's-1' })).supplierId).toBe(shared.id);
  });
});

d('a row with no identity never collides with another one (#931, #829)', () => {
  for (const [who, tenant] of [['one tenant', TENANT_A], ['no tenant', null]] as const) {
    test(`I-5: two suppliers removed at the provider are both detached (${who})`, async () => {
      for (const id of ['s-1', 's-2']) {
        await syncSupplier(tenant, id, id);
        expect(await inTenant(tenant, () => suppliers().softDeleteByExternalId(id, CRM))).not.toBeNull();
      }
      expect(await count('suppliers', 'provider IS NULL AND external_id IS NULL')).toBe(2);
    });

    test(`a second sync of one identity still updates one row (${who})`, async () => {
      const first = await syncSupplier(tenant, 's-1', 'v1');
      const second = await syncSupplier(tenant, 's-1', 'v2');
      expect(second.id).toBe(first.id);
      expect(await count('suppliers', `name = 'v2'`)).toBe(1);
      expect(await count('suppliers')).toBe(1);
    });
  }

  test('I-7: a write with no external id is refused before any statement, and the detached row keeps its name', async () => {
    await syncSupplier(TENANT_A, 's-1', 'detached');
    await inTenant(TENANT_A, () => suppliers().softDeleteByExternalId('s-1', CRM));
    for (const externalId of [null, '', undefined]) {
      await expect(
        inTenant(TENANT_A, () => suppliers().integrationUpsertOne({ externalId, name: 'other', email: null }, CRM)),
      ).rejects.toThrow("needs an identity: 'externalId' is empty");
    }
    await expect(
      inTenant(TENANT_A, () => suppliers().integrationUpsertOne({ externalId: 's-2', name: 'other', email: null }, '')),
    ).rejects.toThrow("needs an identity: 'provider' is empty");
    expect(await rows('SELECT name FROM suppliers')).toEqual([{ name: 'detached' }]);
  });
});

d('an optional unique field (`email`, unique: true)', () => {
  for (const [who, tenant] of [['one tenant', TENANT_A], ['no tenant', null]] as const) {
    test(`I-8: two suppliers without an email are allowed; the same email twice is refused (${who})`, async () => {
      // Synced, so each has an identity of its own and the only thing they share is having no email.
      await syncSupplier(tenant, 's-1', 'one', null);
      await syncSupplier(tenant, 's-2', 'two', null);
      expect(await count('suppliers', 'email IS NULL')).toBe(2);

      await syncSupplier(tenant, 's-3', 'three', 'x@example.com');
      const err = await violation(() => syncSupplier(tenant, 's-4', 'four', 'x@example.com'));
      expect(err?.code).toBe('23505');
      expect(err?.constraint).toBe(tenant === null ? 'suppliers_email_uniq' : 'suppliers_tenant_id_email_uniq');
    });
  }
});

d('over HTTP (#829)', () => {
  let app: any;
  let request: any;

  beforeAll(async () => {
    if (!SHOULD_RUN_SCAFFOLD) return;
    const { Test } = await import('@nestjs/testing');
    const supertest = (await import('supertest')).default;
    const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
    const { DbConstraintErrorsModule } = await import('@shared/nest-db-constraint-filter');
    const { DatabaseModule } = await import('../shared/database/database.module');
    const { SuppliersModule } = await import('@gen/modules/suppliers/suppliers.module');

    @Global()
    @Module({
      providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }],
      exports: [OPENAPI_REGISTRY],
    })
    class OpenApiModule {}

    @Module({ imports: [DbConstraintErrorsModule, DatabaseModule, OpenApiModule, SuppliersModule] })
    class SuppliersApp {}

    app = (await Test.createTestingModule({ imports: [SuppliersApp] }).compile()).createNestApplication();
    app.use((_req: any, _res: any, next: () => void) =>
      withRequester({ userId: USER, organizationId: null, tenantId: TENANT_A }, () => next()),
    );
    await app.init();
    request = supertest(app.getHttpServer());
  });

  afterAll(async () => {
    if (!SHOULD_RUN_SCAFFOLD) return;
    await app?.close();
  });

  test('I-6: two suppliers made by hand in one tenant are both 201; the same email twice is a 409', async () => {
    await request.post('/suppliers').send({ name: 'one', email: 'one@example.com' }).expect(201);
    await request.post('/suppliers').send({ name: 'two', email: 'two@example.com' }).expect(201);
    await request.post('/suppliers').send({ name: 'three', email: 'x@example.com' }).expect(201);
    const res = await request.post('/suppliers').send({ name: 'four', email: 'x@example.com' }).expect(409);
    expect(res.body.code).toBe('unique_violation');
  });
});

d('the definitions Postgres holds', () => {
  test('I-10: the identity and the optional field are two indexes each; a key that counts an empty value is one constraint', async () => {
    const indexes = new Map(
      (await rows(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`)).map((r) => [
        r.indexname,
        (r.indexdef as string).replace(/^CREATE UNIQUE INDEX \S+ ON \S+ USING btree /, ''),
      ]),
    );
    expect(indexes.get('uq_suppliers_tenant_provider_external_id')).toBe('(tenant_id, provider, external_id)');
    expect(indexes.get('uq_suppliers_provider_external_id')).toBe('(provider, external_id) WHERE (tenant_id IS NULL)');
    expect(indexes.get('suppliers_tenant_id_email_uniq')).toBe('(tenant_id, email)');
    expect(indexes.get('suppliers_email_uniq')).toBe('(email) WHERE (tenant_id IS NULL)');
    // A NOT NULL tenant column needs no second index: the family base's.
    expect(indexes.get('uq_assets_tenant_provider_external_id')).toBe('(tenant_id, provider, external_id)');
    expect(indexes.has('uq_assets_provider_external_id')).toBe(false);

    const constraints = await rows(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'u' AND conname LIKE '%_aliases_%' ORDER BY conname`,
    );
    expect(constraints).toEqual([
      { conname: 'tag_aliases_tenant_id_source_group_key_value_uniq', def: 'UNIQUE NULLS NOT DISTINCT (tenant_id, source, group_key, value)' },
      { conname: 'unit_aliases_source_group_key_value_uniq', def: 'UNIQUE NULLS NOT DISTINCT (source, group_key, value)' },
    ]);
  });
});

d('a natural key with an optional column (R11)', () => {
  let TagAliasRepository: any;
  let UnitAliasRepository: any;
  beforeAll(async () => {
    if (!SHOULD_RUN_SCAFFOLD) return;
    ({ TagAliasRepository } = await import('@gen/modules/tag-aliases/tag-alias.repository'));
    ({ UnitAliasRepository } = await import('@gen/modules/unit-aliases/unit-alias.repository'));
  });

  const cases: Array<[string, string, (fn: () => Promise<any>) => Promise<any>, () => any]> = [
    ['in one tenant', 'tag_aliases', (fn) => inTenant(TENANT_A, fn), () => new TagAliasRepository(db())],
    ['with no tenant', 'tag_aliases', (fn) => inTenant(null, fn), () => new TagAliasRepository(db())],
    ['on an entity with no tenant column', 'unit_aliases', (fn) => fn(), () => new UnitAliasRepository(db())],
  ];
  for (const [who, table, as, repo] of cases) {
    test(`I-9: two upserts with the optional column empty are one row, and a filled one is another (${who})`, async () => {
      const upsert = (over: Record<string, unknown>) =>
        as(() => repo().upsertByNaturalKey({ source: 'shop', value: 'red', label: 'v1', ...over }));
      const first = await upsert({ groupKey: null });
      const second = await upsert({ label: 'v2' }); // left out is empty too
      expect([first.created, second.created]).toEqual([true, false]);
      expect(second.row.id).toBe(first.row.id);
      expect(second.row.label).toBe('v2');
      expect((await upsert({ groupKey: 'colour' })).created).toBe(true);
      expect(await count(table)).toBe(2);
    });
  }

  test('another tenant`s same key is its own row', async () => {
    const upsert = (tenant: string) =>
      inTenant(tenant, () => new TagAliasRepository(db()).upsertByNaturalKey({ source: 'shop', value: 'red', label: 'x' }));
    await upsert(TENANT_A);
    expect((await upsert(TENANT_B)).created).toBe(true);
  });
});
