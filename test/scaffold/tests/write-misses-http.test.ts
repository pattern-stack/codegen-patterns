/**
 * LAYER-3 — the one rule for a row that isn't there, over HTTP: `GET`, `PATCH` and `DELETE` of a row that is missing,
 * soft-deleted, another tenant's, or a part of a soft-deleted owner all answer the same 404, and no event is recorded.
 * The generated Nest modules as emitted, behind a tenant boundary, in two apps: with the events subsystem an update's miss
 * is found by the locked read before it, and with none by the `UPDATE` itself.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { Global, Module } from '@nestjs/common';
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const NO_SUCH_ID = '00000000-0000-4000-8000-000000000001';

let setup: any;
let sql: any;
let supertest: any;
let request: any;
const apps: Record<'no events' | 'events', any> = { 'no events': undefined, events: undefined };

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  const { Test } = await import('@nestjs/testing');
  supertest = (await import('supertest')).default;
  setup = await import('./setup');
  ({ sql } = await import('drizzle-orm'));
  const { withRequester } = await import('@shared/base-classes/tenant-context');
  const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
  const { KnownErrorsModule } = await import('@shared/nest-error-filter');
  const { AccessModule } = await import('@shared/nest-access.module');
  const { EventsModule } = await import('@shared/subsystems/events/events.module');
  const { DatabaseModule } = await import('../shared/database/database.module');
  const { WorkOrdersModule } = await import('@gen/modules/work-orders/work-orders.module');
  const { WorkOrderLinesModule } = await import('@gen/modules/work-order-lines/work-order-lines.module');

  @Global()
  @Module({
    providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }],
    exports: [OPENAPI_REGISTRY],
  })
  class OpenApiModule {}

  // The barrel's first two, by hand: the events module takes the access step (ACCESS-2b-1).
  const access = AccessModule.forRoot({ source: 'config', grants: { system: {} }, defaultRole: null, tenants: true });
  const modules = [KnownErrorsModule, access, DatabaseModule, OpenApiModule, WorkOrdersModule, WorkOrderLinesModule];
  for (const [name, imports] of [
    ['no events', modules],
    ['events', [...modules, EventsModule.forRoot({ backend: 'drizzle' })]],
  ] as const) {
    const app = (await Test.createTestingModule({ imports: [...imports] }).compile()).createNestApplication();
    app.use((req: any, _res: any, next: () => void) => withRequester({ userId: USER, tenantId: req.headers['x-tenant-id'] }, () => next()));
    await app.init();
    apps[name] = app;
  }
});

beforeEach(async () => {
  if (SHOULD_RUN_SCAFFOLD) await setup.truncateAll();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  for (const app of Object.values(apps)) await app?.close();
  await setup.closeDb();
});

type Verb = 'get' | 'post' | 'patch' | 'delete';
const call = (verb: Verb, path: string, body?: object, tenant = TENANT) => {
  const req = request[verb](path).set('x-tenant-id', tenant);
  return body === undefined ? req : req.send(body);
};
const rows = async (statement: string): Promise<any[]> => (await setup.getTestDb().execute(sql.raw(statement))).rows;
const events = async () => (await rows('SELECT type FROM domain_events')).map((r) => r.type).sort();

const orderOf = async (tenant = TENANT): Promise<string> =>
  (await call('post', '/work_orders', { title: 'Fix the roof' }, tenant).expect(201)).body.id;

/** Each row that isn't there: how it came to be so, and the entity the answer names. */
const MISSES: Record<string, { entity: string; path: string; patch: object; id: () => Promise<string> }> = {
  'a row that never was': { entity: 'WorkOrder', path: '/work_orders', patch: { title: 'x' }, id: async () => NO_SUCH_ID },
  'a soft-deleted row': {
    entity: 'WorkOrder',
    path: '/work_orders',
    patch: { title: 'x' },
    id: async () => {
      const id = await orderOf();
      await call('delete', `/work_orders/${id}`).expect(204);
      return id;
    },
  },
  "another tenant's row": { entity: 'WorkOrder', path: '/work_orders', patch: { title: 'x' }, id: () => orderOf(OTHER_TENANT) },
  'a part of a soft-deleted owner': {
    entity: 'WorkOrderLine',
    path: '/work_order_lines',
    patch: { description: 'x' },
    id: async () => {
      const workOrderId = await orderOf();
      const line = await call('post', '/work_order_lines', { workOrderId, description: 'Paint' }).expect(201);
      await call('delete', `/work_orders/${workOrderId}`).expect(204);
      return line.body.id;
    },
  },
};

for (const app of ['no events', 'events'] as const) {
  d(`a row that isn't there is the same 404 whichever way it is asked for, in an app with ${app}`, () => {
    beforeAll(() => {
      if (SHOULD_RUN_SCAFFOLD) request = supertest(apps[app].getHttpServer());
    });

    for (const [name, miss] of Object.entries(MISSES)) {
      for (const verb of ['get', 'patch', 'delete'] as const) {
        test(`${verb.toUpperCase()} of ${name}: 404, and nothing recorded`, async () => {
          const id = await miss.id();
          const stored = async () => [await rows('SELECT * FROM work_orders'), await rows('SELECT * FROM work_order_lines')];
          const [eventsBefore, storedBefore] = [await events(), await stored()];
          const res = await call(verb, `${miss.path}/${id}`, verb === 'patch' ? miss.patch : undefined);
          // The whole body, byte for byte: what Nest's own not-found sends.
          expect([res.status, res.text]).toEqual([
            404,
            JSON.stringify({ message: `${miss.entity} ${id} not found`, error: 'Not Found', statusCode: 404 }),
          ]);
          expect(await events()).toEqual(eventsBefore);
          expect(await stored()).toEqual(storedBefore);
        });
      }
    }

    test('PATCH that moves a part under a deleted owner: the 422 an id that names no row gets; a missing part: still the 404', async () => {
      const [workOrderId, gone] = [await orderOf(), await orderOf()];
      const line = (await call('post', '/work_order_lines', { workOrderId, description: 'Paint' }).expect(201)).body.id;
      await call('delete', `/work_orders/${gone}`).expect(204);
      const before = await events();
      const move = (part: string, owner: string) => call('patch', `/work_order_lines/${part}`, { workOrderId: owner, description: 'x' });

      const refused = await move(line, gone).expect(422);
      expect(refused.body).toMatchObject({ statusCode: 422, code: 'foreign_key_violation', fields: 'workOrderId' });
      expect(refused.text.replaceAll(gone, '<id>')).toBe((await move(line, NO_SUCH_ID).expect(422)).text.replaceAll(NO_SUCH_ID, '<id>'));
      expect((await move(NO_SUCH_ID, gone).expect(404)).body.message).toBe(`WorkOrderLine ${NO_SUCH_ID} not found`);

      expect(await rows('SELECT work_order_id, description FROM work_order_lines')).toEqual([{ work_order_id: workOrderId, description: 'Paint' }]);
      expect(await events()).toEqual(before);
    });

    test('an update that names no field (HTTP-1): the row as it is, nothing written and nothing recorded; a miss is still the 404', async () => {
      const workOrderId = await orderOf();
      const line = await call('post', '/work_order_lines', { workOrderId, description: 'Paint' }).expect(201);
      const stored = async () => [await rows('SELECT * FROM work_orders'), await rows('SELECT * FROM work_order_lines')];
      const [eventsBefore, storedBefore] = [await events(), await stored()];
      // An order has timestamps and a line has none: `updated_at` moved on the one, and the other was a 500.
      for (const path of [`/work_orders/${workOrderId}`, `/work_order_lines/${line.body.id}`]) {
        const found = await call('get', path).expect(200);
        const same = await call('patch', path, {}).expect(200);
        expect(found.body).toMatchObject(same.body);
        // None of its keys known: no crash, and nothing changes, whichever way it is answered.
        expect((await call('patch', path, { titel: 'x', descripton: 'x' })).status).toBeLessThan(500);
      }
      for (const miss of Object.values(MISSES)) {
        const id = await miss.id();
        await call('patch', `${miss.path}/${id}`, {}).expect(404);
      }
      const mine = async () => (await stored()).map((table, i) => table.filter((r: any) => storedBefore[i]!.some((b: any) => b.id === r.id)));
      expect(await mine()).toEqual(storedBefore);
      expect((await events()).filter((type) => type.endsWith('.updated'))).toEqual(eventsBefore.filter((type) => type.endsWith('.updated')));
    });

    test("an update from code that names another tenant (HTTP-1): not found for a row that isn't there, refused for one that is", async () => {
      // No body can name the column, so it is the service that is asked: what a route of an app's own calls.
      const { WorkOrderService } = await import('@gen/modules/work-orders/work-order.service');
      const { withRequester, CrossTenantWriteError } = await import('@shared/base-classes/tenant-context');
      const { NotFoundError } = await import('@shared/errors');
      const service = apps[app].get(WorkOrderService, { strict: false });
      const move = (id: string) => withRequester({ userId: USER, tenantId: TENANT } as never, () => service.update(id, { title: 'x', tenantId: OTHER_TENANT }));
      await expect(move(NO_SUCH_ID)).rejects.toThrow(NotFoundError);
      await expect(move(await orderOf(OTHER_TENANT))).rejects.toThrow(NotFoundError);
      await expect(move(await orderOf())).rejects.toThrow(CrossTenantWriteError);
    });

    test('…and a row that is there is changed, with its events where there are any', async () => {
      const id = await orderOf();
      await call('patch', `/work_orders/${id}`, { title: 'Fix the door' }).expect(200);
      await call('delete', `/work_orders/${id}`).expect(204);
      expect(await events()).toEqual(
        app === 'events' ? ['work_order.created', 'work_order.deleted', 'work_order.field_changed', 'work_order.updated'] : [],
      );
    });
  });
}
