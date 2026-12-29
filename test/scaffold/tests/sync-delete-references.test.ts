/**
 * SYNC-DELETE-1: a row without `soft_delete` is really deleted when the source deletes its record, on real Postgres,
 * through the GENERATED sink and change emitter of `kennel`, the runner, and the Drizzle run log and event outbox; and
 * what each reference to it, and each structure under it, then does (`kennel-*-scaffold.yaml`).
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import type { Parts } from './sync-record.harness';

let h: typeof import('./sync-record.harness');
let truncateAll: any;
let closeDb: any;
let getTestDb: any;
let KennelSink: any;
let KennelChangeEmitter: any;
let tenants: typeof import('@shared/base-classes/tenant-context');
let testAccess: typeof import('@shared/access/testing').testAccess;
let repositories: Record<string, any>;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ truncateAll, closeDb, getTestDb } = await import('./setup'));
  tenants = await import('@shared/base-classes/tenant-context');
  ({ testAccess } = await import('@shared/access/testing'));
  ({ KennelSink } = await import('@gen/integrations/crm/sinks/kennel.sink'));
  ({ KennelChangeEmitter } = await import('@gen/integrations/crm/sinks/kennel.change-emitter'));
  repositories = {
    kennel: (await import('@gen/modules/kennels/kennel.repository')).KennelRepository,
    booking: (await import('@gen/modules/kennel-bookings/kennel-booking.repository')).KennelBookingRepository,
    smartLight: (await import('@gen/modules/smart-lights/smart-light.repository')).SmartLightRepository,
    orgLead: (await import('@gen/modules/org-leads/org-lead.repository')).OrgLeadRepository,
    memo: (await import('@gen/modules/synced-memos/synced-memo.repository')).SyncedMemoRepository,
    card: (await import('@gen/modules/kennel-cards/kennel-card.repository')).KennelCardRepository,
    supplier: (await import('@gen/modules/suppliers/supplier.repository')).SupplierRepository,
    ticket: (await import('@gen/modules/tickets/ticket.repository')).TicketRepository,
  };
  h = await import('./sync-record.harness');
});

let subscription: string;
let at = 0;

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
  subscription = await h.subscription();
  at = 0;
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

const change = (externalId: string, operation: 'updated' | 'deleted') => {
  at += 1;
  return { externalId, operation, record: { externalId, name: `kennel ${externalId}`, kind: 'plain' }, cursor: { at }, source: 'poll' as const };
};

const kennels = (parts: Parts) =>
  Object.assign(parts, {
    sink: new KennelSink(new repositories.kennel(getTestDb()), h.PROVIDER),
    emitter: new KennelChangeEmitter(parts.publisher),
  });

const sync = (changes: any[], arm: (parts: Parts) => void = kennels) => h.sync(subscription, changes, { arm });

const count = async (table: string) => Number((await h.rows(`SELECT count(*) AS n FROM ${table}`))[0].n);
const events = async () =>
  (await h.rows('SELECT type, aggregate_id, payload FROM domain_events ORDER BY occurred_at')).map((e) => ({
    type: e.type,
    id: e.aggregate_id,
    payload: e.payload,
  }));

/** A kennel the source gave us, and its id. */
async function kennel(externalId = 'k-1'): Promise<string> {
  const [{ id }] = await h.rows(
    `INSERT INTO kennels (external_id, provider, kind, name) VALUES ('${externalId}', '${h.PROVIDER}', 'plain', 'x') RETURNING id`,
  );
  return id;
}
const row = async (statement: string): Promise<string> => (await h.rows(`${statement} RETURNING id`))[0].id;
/** A photo of a kennel: a part of it, and a row in each table of the family of notes. */
async function photo(kennelId: string): Promise<string> {
  const id = await row(`INSERT INTO kennel_notes (kind, caption) VALUES ('photo', 'c')`);
  await h.rows(`INSERT INTO kennel_photos (id, kennel_id) VALUES ('${id}', '${kennelId}')`);
  return id;
}

/** A call of the sync's: the app's own work, in the tenant it names. */
const asSync = <T>(fn: () => Promise<T>, tenantId: string | null = null) => tenants.withRequester(tenants.systemActor(tenantId), fn);
const remove = (repository: string, externalId: string, tenantId: string | null = null) =>
  asSync(() => new repositories[repository](getTestDb()).deleteByExternalId(externalId, h.PROVIDER), tenantId);

d('a row deleted at the source, without soft_delete (SYNC-DELETE-1)', () => {
  test('is gone, with one log row and one event that says what it was; sent again, it is a new row', async () => {
    await sync([change('k-1', 'updated')]);
    const [{ id }] = await h.rows('SELECT id FROM kennels');

    const run = await sync([change('k-1', 'deleted')]);
    expect(await count('kennels')).toBe(0);
    expect((await h.items(run.runId)).map((i) => `${i.operation} ${i.status}`)).toEqual(['deleted success']);
    const [, deleted] = await events();
    expect(deleted).toMatchObject({ type: 'kennel_deleted', id, payload: { externalId: 'k-1', provider: h.PROVIDER } });
    expect(await count(`domain_events WHERE type = 'kennel_deleted'`)).toBe(1);

    const again = await sync([change('k-1', 'deleted')]);
    expect((await h.items(again.runId)).map((i) => i.operation)).toEqual(['noop']);
    expect(await count(`domain_events WHERE type = 'kennel_deleted'`)).toBe(1);

    await sync([change('k-1', 'updated')]);
    const back = await h.rows('SELECT id FROM kennels');
    expect(back.length).toBe(1);
    expect(back[0].id).not.toBe(id);
    expect((await events()).map((e) => e.type)).toEqual(['kennel_created', 'kennel_deleted', 'kennel_created']);
  });

  test('the event fails: the row is still there, and the next run deletes it', async () => {
    await sync([change('k-1', 'updated')]);
    const gone = change('k-1', 'deleted');
    const run = await sync([gone], (parts) => {
      kennels(parts);
      const emit = parts.emitter.emitChange.bind(parts.emitter);
      parts.emitter.emitChange = async (event: unknown) => {
        await emit(event);
        throw new Error('the bus is down');
      };
    });
    expect(run.status).toBe('failed');
    expect([await count('kennels'), await count(`domain_events WHERE type = 'kennel_deleted'`)]).toEqual([1, 0]);

    await sync([gone]);
    expect([await count('kennels'), await count(`domain_events WHERE type = 'kennel_deleted'`)]).toEqual([0, 1]);
  });

  test('a restrict reference keeps the row: the log names the table, and the other records go on', async () => {
    const id = await kennel();
    await kennel('k-2');
    await h.rows(`INSERT INTO kennel_passes (label, kennel_id) VALUES ('p', '${id}')`);

    const run = await sync([change('k-1', 'deleted'), change('k-2', 'deleted')]);
    expect(run).toMatchObject({ recordsProcessed: 1, recordsFailed: 1 });
    const [refused, other] = await h.items(run.runId);
    expect([refused.operation, refused.status, other.operation, other.status]).toEqual(['deleted', 'failed', 'deleted', 'success']);
    expect(refused.error).toMatch(/on table "kennel_passes".*\((23503|23001)\)/);
    expect(await count(`kennels WHERE id = '${id}'`)).toBe(1);
    expect(await count(`domain_events WHERE type = 'kennel_deleted'`)).toBe(1);
  });

  test('a cascade takes its rows, and a set_null empties the reference', async () => {
    const id = await kennel();
    await h.rows(`INSERT INTO kennel_toys (label, kennel_id) VALUES ('t', '${id}')`);
    await h.rows(`INSERT INTO kennel_visits (label, kennel_id) VALUES ('v', '${id}')`);

    expect(await remove('kennel', 'k-1')).toEqual({ id });
    expect(await count('kennel_toys')).toBe(0);
    expect(await h.rows('SELECT kennel_id FROM kennel_visits')).toEqual([{ kennel_id: null }]);
  });

  test('a family child leaves with its base row, both ways', async () => {
    const id = await row(`INSERT INTO kennels (external_id, provider, kind, name) VALUES ('k-1', '${h.PROVIDER}', 'dog', 'x')`);
    await h.rows(`INSERT INTO dog_kennels (id) VALUES ('${id}')`);
    await photo(id);

    expect(await remove('kennel', 'k-1')).toEqual({ id });
    // The child of the deleted base, and the base row of the part that is a child of another family.
    expect([await count('dog_kennels'), await count('kennel_photos'), await count('kennel_notes')]).toEqual([0, 0, 0]);
  });

  test('a part that a third row holds: refused, and every row is still there', async () => {
    const id = await kennel();
    const photoId = await photo(id);
    await h.rows(`INSERT INTO kennel_labels (text, photo_id) VALUES ('l', '${photoId}')`);

    await expect(remove('kennel', 'k-1')).rejects.toThrow();
    expect([await count('kennels'), await count('kennel_photos'), await count('kennel_notes'), await count('kennel_labels')]).toEqual([1, 1, 1, 1]);
  });

  test('a link written as an entity goes with the side that owns it; one that says nothing refuses', async () => {
    const id = await kennel();
    const room = await row(`INSERT INTO rooms (name) VALUES ('r')`);
    await h.rows(`INSERT INTO kennel_rooms (kennel_id, room_id) VALUES ('${id}', '${room}')`);
    await h.rows(`INSERT INTO kennel_shares (kennel_id, room_id) VALUES ('${id}', '${room}')`);

    await expect(remove('kennel', 'k-1')).rejects.toThrow();
    expect([await count('kennels'), await count('kennel_rooms'), await count('kennel_shares')]).toEqual([1, 1, 1]);

    await h.rows('DELETE FROM kennel_shares');
    expect(await remove('kennel', 'k-1')).toEqual({ id });
    expect([await count('kennel_rooms'), await count('rooms')]).toEqual([0, 1]);
  });

  test('a junction link that refuses keeps the row', async () => {
    const light = await row(
      `INSERT INTO smart_lights (external_id, provider, name, household_id) VALUES ('s-1', '${h.PROVIDER}', 'x', '${await household()}')`,
    );
    const lead = await row(`INSERT INTO org_leads (name) VALUES ('o')`);
    await h.rows(`INSERT INTO org_lead_smart_lights (org_lead_id, smart_light_id) VALUES ('${lead}', '${light}')`);

    await expect(remove('smartLight', 's-1')).rejects.toThrow();
    expect(await count('smart_lights')).toBe(1);
  });

  test('a part behind its soft-deleted owner is found and deleted', async () => {
    const owner = await row(`INSERT INTO kennel_owners (name, deleted_at) VALUES ('o', now())`);
    const id = await row(
      `INSERT INTO kennel_bookings (external_id, provider, name, owner_id) VALUES ('b-1', '${h.PROVIDER}', 'x', '${owner}')`,
    );
    expect(await remove('booking', 'b-1')).toEqual({ id });
    expect(await count('kennel_bookings')).toBe(0);
  });

  test('custom-field values leave with the record', async () => {
    const tenant = randomUUID();
    const card = await row(
      `INSERT INTO kennel_cards (tenant_id, external_id, provider, name) VALUES ('${tenant}', 'c-1', '${h.PROVIDER}', 'x')`,
    );
    const field = await row(
      `INSERT INTO field_definitions (tenant_id, label, entity_type, key, type) VALUES ('${tenant}', 'L', 'kennel_card', 'k', 'text')`,
    );
    await h.rows(
      `INSERT INTO kennel_card_field_values (kennel_card_id, field_id, tenant_id, entity_type, type, text_value) VALUES ('${card}', '${field}', '${tenant}', 'kennel_card', 'text', 'v')`,
    );

    await remove('card', 'c-1', tenant);
    expect([await count('kennel_cards'), await count('kennel_card_field_values'), await count('field_definitions')]).toEqual([0, 0, 1]);
  });

  test('only the run’s tenant’s row goes, and none inside withAllTenants()', async () => {
    const [mine, theirs] = [randomUUID(), randomUUID()];
    for (const tenant of [mine, theirs]) {
      await h.rows(`INSERT INTO org_leads (organization_id, external_id, provider, name) VALUES ('${tenant}', 'o-1', '${h.PROVIDER}', 'x')`);
    }
    await expect(asSync(() => tenants.withAllTenants(() => new repositories.orgLead(getTestDb()).deleteByExternalId('o-1', h.PROVIDER)))).rejects.toThrow(
      /deleteByExternalId/,
    );
    expect(await count('org_leads')).toBe(2);

    await remove('orgLead', 'o-1', mine);
    expect(await h.rows('SELECT organization_id FROM org_leads')).toEqual([{ organization_id: theirs }]);
  });

  test('a row all tenants share, deleted by one tenant’s sync, takes the rows of the others: what the warning says', async () => {
    const id = await kennel();
    const [mine, theirs] = [randomUUID(), randomUUID()];
    for (const tenant of [mine, theirs]) await h.rows(`INSERT INTO kennel_leases (tenant_id, label, kennel_id) VALUES ('${tenant}', 'l', '${id}')`);

    expect(await remove('kennel', 'k-1', mine)).toEqual({ id });
    expect(await count('kennel_leases')).toBe(0);
  });

  test('a row of whichever user goes: a run is the app’s own work', async () => {
    await h.rows(`INSERT INTO synced_memos (external_id, provider, user_id, body) VALUES ('m-1', '${h.PROVIDER}', '${randomUUID()}', 'x')`);
    expect(await remove('memo', 'm-1')).not.toBeNull();
    expect(await count('synced_memos')).toBe(0);
  });

  test('another provider’s row with the same external id stays, whatever the delete does', async () => {
    const theirs = 'elsewhere';
    await h.rows(`INSERT INTO kennels (external_id, provider, kind, name) VALUES ('x-1', '${theirs}', 'plain', 'x')`);
    await h.rows(`INSERT INTO suppliers (external_id, provider, name) VALUES ('x-1', '${theirs}', 'x')`);
    await h.rows(`INSERT INTO tickets (external_id, provider, title) VALUES ('x-1', '${theirs}', 'x')`);

    // `hard`, `tombstone`, `soft`.
    for (const repository of ['kennel', 'supplier', 'ticket']) expect(await remove(repository, 'x-1')).toBeNull();
    expect([await count('kennels'), await count('suppliers'), await count('tickets WHERE deleted_at IS NULL')]).toEqual([1, 1, 1]);
    expect(await h.rows('SELECT external_id, provider FROM suppliers')).toEqual([{ external_id: 'x-1', provider: theirs }]);
  });

  test('tombstone takes the external id away, and a delete read again changes nothing', async () => {
    const id = await row(`INSERT INTO suppliers (external_id, provider, name) VALUES ('s-1', '${h.PROVIDER}', 'x')`);
    expect(await remove('supplier', 's-1')).toEqual({ id });
    expect(await h.rows('SELECT external_id, provider FROM suppliers')).toEqual([{ external_id: null, provider: null }]);
    expect(await remove('supplier', 's-1')).toBeNull();
  });
});

async function household(): Promise<string> {
  return row(`INSERT INTO households (name) VALUES ('h')`);
}
