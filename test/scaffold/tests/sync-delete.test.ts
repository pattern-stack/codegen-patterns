/**
 * SYNC-DELETE-1: a row deleted at the source is marked and comes back, on real Postgres, through the GENERATED sink of
 * `ticket` (`soft_delete`, `emit_changes`), the runner, and the Drizzle run log and event outbox.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

let h: typeof import('./sync-record.harness');
let truncateAll: any;
let closeDb: any;
let getTestDb: any;
let TicketRepository: any;
let TicketSink: any;
let withRequester: any;
let systemActor: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ truncateAll, closeDb, getTestDb } = await import('./setup'));
  ({ TicketRepository } = await import('@gen/modules/tickets/ticket.repository'));
  ({ TicketSink } = await import('@gen/integrations/crm/sinks/ticket.sink'));
  ({ withRequester, systemActor } = await import('@shared/base-classes/tenant-context'));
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

/** One change from the source, in a run of its own: its log row and the events it sent. */
async function read(operation: 'updated' | 'deleted', record: { title?: string } = {}, arm?: (parts: any) => void) {
  at += 1;
  const before = (await h.rows('SELECT id FROM domain_events')).map((r) => r.id);
  const run = await h.sync(subscription, [h.change('t-1', at, record, operation)], arm ? { arm } : {});
  const [item] = await h.rows(
    `SELECT operation, status, changed_fields, error FROM integration_run_items WHERE integration_run_id = '${run.runId}'`,
  );
  const events = (await h.rows('SELECT id, type, payload FROM domain_events')).filter((e) => !before.includes(e.id));
  return { item, events: events.map((e) => ({ type: e.type, payload: e.payload })) };
}

const row = async () =>
  (await h.rows(`SELECT id, title, deleted_at, deleted_at_source FROM tickets WHERE external_id = 't-1'`))[0];

const repository = () => new TicketRepository(getTestDb());
/** A repository of the entity as `integration.sink.delete: <value>` would have it configured. */
const configured = (value: 'tombstone' | 'noop') => {
  const made = repository();
  made.integrationConfig = { ...made.integrationConfig, delete: value };
  return made;
};
const withDelete = (value: 'tombstone' | 'noop') => (parts: any) => {
  parts.sink = new TicketSink(configured(value), h.PROVIDER);
};
/** A person's repository call, as the row's owner: what a route does. */
const asPerson = async <T>(fn: (id: string) => Promise<T>): Promise<T> => {
  const [{ id, user_id: userId }] = await h.rows(`SELECT id, user_id FROM tickets WHERE external_id = 't-1'`);
  return withRequester({ userId, tenantId: null }, () => fn(id));
};
const personDeletes = () => asPerson((id) => repository().delete(id));

const types = (result: { events: { type: string }[] }) => result.events.map((e) => e.type);

d('a row deleted at the source, with soft_delete (SYNC-DELETE-1)', () => {
  test('is marked, and comes back with the same id and one event that names deletedAt, changed or not', async () => {
    for (const title of ['same', 'other']) {
      await truncateAll();
      subscription = await h.subscription();
      at = 0;
      await read('updated', { title: 'same' });
      const { id } = await row();

      const deleted = await read('deleted');
      expect([deleted.item.operation, types(deleted)]).toEqual(['deleted', ['ticket_deleted']]);
      const marked = await row();
      expect(marked.deleted_at_source).toEqual(marked.deleted_at);
      // A mark is a change of the row: whoever reads by `updated_at` sees it.
      expect((await h.rows(`SELECT updated_at = deleted_at AS stamped FROM tickets`))[0].stamped).toBe(true);
      expect(marked.deleted_at).not.toBeNull();

      const back = await read('updated', { title });
      expect([back.item.operation, types(back)]).toEqual(['updated', ['ticket_edited']]);
      expect(Object.keys(back.events[0]!.payload.changedFields)).toContain('deletedAt');
      expect(Object.keys(back.item.changed_fields)).toContain('deletedAt');
      expect(await row()).toEqual({ id, title, deleted_at: null, deleted_at_source: null });

      const again = await read('updated', { title });
      expect([again.item.operation, types(again)]).toEqual(['noop', []]);
    }
  });

  test('a delete read twice is one event', async () => {
    await read('updated');
    await read('deleted');
    const again = await read('deleted');
    expect([again.item.operation, types(again)]).toEqual(['noop', []]);
  });

  test('what a person deleted stays deleted, its columns kept up to date, and no event goes out', async () => {
    await read('updated', { title: 'a' });
    await personDeletes();
    expect((await row()).deleted_at_source).toBeNull();

    for (const [title, operation] of [['a', 'noop'], ['b', 'updated']] as const) {
      const sent = await read('updated', { title });
      expect([sent.item.operation, types(sent)]).toEqual([operation, []]);
      const stored = await row();
      expect([stored.title, stored.deleted_at === null, stored.deleted_at_source]).toEqual([title, false, null]);
    }

    // The source's own delete takes nothing over, so the row does not come back.
    await read('deleted');
    await read('updated', { title: 'c' });
    expect((await row()).deleted_at).not.toBeNull();
  });

  test('a person who deletes between the read and the write: the row stays deleted', async () => {
    await read('updated', { title: 'a' });
    await read('updated', { title: 'b' }, (parts) => {
      const sink = parts.sink;
      const find = sink.findByExternalId.bind(sink);
      sink.findByExternalId = async (userId: string, externalId: string) => {
        const found = await find(userId, externalId);
        await personDeletes();
        return found;
      };
    });
    const stored = await row();
    expect([stored.title, stored.deleted_at === null]).toEqual(['b', false]);
  });

  test('a restore empties both columns, and a delete named again marks the row again', async () => {
    await read('updated');
    await read('deleted');
    await asPerson((id) => repository().restore(id));
    expect(await row()).toMatchObject({ deleted_at: null, deleted_at_source: null });
    const again = await read('deleted');
    expect(types(again)).toEqual(['ticket_deleted']);
  });

  test('a person’s delete of a row the source deleted finds none, so it can still come back', async () => {
    await read('updated');
    await read('deleted');
    expect(await personDeletes()).toBeNull();
    await read('updated');
    expect((await row()).deleted_at).toBeNull();
  });

  test('an undelete of the app’s own that left the source’s mark: a person’s delete then stays', async () => {
    await read('updated');
    await read('deleted');
    await h.rows('UPDATE tickets SET deleted_at = NULL');
    await personDeletes();
    expect((await row()).deleted_at_source).toBeNull();
    await read('updated');
    expect((await row()).deleted_at).not.toBeNull();
  });

  test('with `tombstone`, what a person deleted keeps its identity, so it does not come back as a new row', async () => {
    await read('updated', { title: 'a' });
    const { id } = await row();
    await personDeletes();
    const deleted = await read('deleted', {}, withDelete('tombstone'));
    expect([deleted.item.operation, types(deleted)]).toEqual(['noop', []]);
    const again = await read('updated', { title: 'a' }, withDelete('tombstone'));
    expect([again.item.operation, types(again)]).toEqual(['noop', []]);
    expect(await h.rows('SELECT id, external_id, deleted_at IS NULL AS live FROM tickets')).toEqual([{ id, external_id: 't-1', live: false }]);
  });

  test('with `noop`, the row stays as it is', async () => {
    await read('updated');
    const before = await row();
    const deleted = await read('deleted', {}, withDelete('noop'));
    expect([deleted.item.operation, types(deleted)]).toEqual(['noop', []]);
    expect(await row()).toEqual(before);
  });

  test('a delete without a transaction that Postgres gave up is tried again', async () => {
    await read('updated');
    await giveUpOnce('UPDATE', 'tickets');
    try {
      const deleted = await withRequester(systemActor(null), () => repository().deleteByExternalId('t-1', h.PROVIDER));
      expect(deleted).not.toBeNull();
    } finally {
      await noLongerGiveUp('tickets');
    }
    expect((await row()).deleted_at).not.toBeNull();
  });
});

/** The next statement of this kind on the table fails as a deadlock does (40P01), and the ones after it do not. */
async function giveUpOnce(statement: 'UPDATE' | 'DELETE', table: string): Promise<void> {
  await h.rows('CREATE SEQUENCE given_up_once');
  await h.rows(`CREATE FUNCTION give_up_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF nextval('given_up_once') = 1 THEN RAISE EXCEPTION USING ERRCODE = '40P01', MESSAGE = 'deadlock detected'; END IF;
    RETURN coalesce(NEW, OLD); END $$`);
  await h.rows(`CREATE TRIGGER give_up_once BEFORE ${statement} ON ${table} FOR EACH ROW EXECUTE FUNCTION give_up_once()`);
}

async function noLongerGiveUp(table: string): Promise<void> {
  await h.rows(`DROP TRIGGER give_up_once ON ${table}`);
  await h.rows('DROP FUNCTION give_up_once()');
  await h.rows('DROP SEQUENCE given_up_once');
}
