/**
 * SYNC-DIFF-1: a sync compares every column it writes, on real Postgres, through the GENERATED sink of `ticket` (a
 * column of each field type, `type` and `last_modified_at`, an owner, a parent that is not synced and an excluded
 * column), the runner, and the Drizzle run log and event outbox.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { randomUUID } from 'node:crypto';
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

let h: typeof import('./sync-record.harness');
let truncateAll: any;
let closeDb: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ truncateAll, closeDb } = await import('./setup'));
  h = await import('./sync-record.harness');
});

let subscription: string;
let at = 0;
let room: string;
let otherRoom: string;

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
  subscription = await h.subscription();
  at = 0;
  const made = await h.rows(`INSERT INTO rooms (name) VALUES ('hall'), ('attic') RETURNING id`);
  [room, otherRoom] = made.map((r) => r.id) as [string, string];
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

const REFERENCE = '0b8a6f0e-1111-4222-8333-abcdefabcdef';

/** A record with a value in every column a sync writes, but the owner. */
const full = (): Record<string, unknown> => ({
  externalId: 't-1',
  title: 'a',
  amount: '10',
  type: 'bug',
  lastModifiedAt: new Date('2027-01-01T10:00:00.000Z'),
  seats: 1,
  urgent: false,
  reference: REFERENCE,
  dueOn: '2027-03-12',
  extra: { x: '10' },
  tags: ['a'],
  priority: 'low',
  roomId: room,
  about: 'room',
});

/** One record from the source, in a run of its own: what the run said, its log row and the events it sent. */
async function read(record: Record<string, unknown>) {
  at += 1;
  const before = (await h.rows('SELECT id FROM domain_events')).map((r) => r.id);
  const run = await h.sync(subscription, [
    { externalId: record.externalId as string, operation: 'updated', record: record as never, cursor: { at }, source: 'poll' as const },
  ]);
  const [item] = await h.rows(
    `SELECT operation, status, changed_fields, error FROM integration_run_items WHERE integration_run_id = '${run.runId}'`,
  );
  const events = (await h.rows('SELECT id, type, payload FROM domain_events')).filter((e) => !before.includes(e.id));
  return { run, item, events };
}

/** The row's columns as Postgres writes them. */
async function row(externalId = 't-1'): Promise<Record<string, string | null>> {
  const [found] = await h.rows(`
    SELECT title, amount::text, type, about,
           to_char(last_modified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS last_modified_at,
           seats::text, urgent::text, reference::text, due_on::text, extra::text, array_to_string(tags, ',') AS tags,
           priority::text, room_id::text, user_id::text, note
    FROM tickets WHERE external_id = '${externalId}'`);
  return found;
}

const changed = (event: any): string[] => Object.keys(event.payload.changedFields ?? {});

d('a sync compares every column it writes (SYNC-DIFF-1)', () => {
  test('a change in any one column reaches the row, the log and the event', async () => {
    let record = full();
    await read(record);
    const reference = randomUUID();
    const cases: [string, unknown, string, string][] = [
      ['title', 'b', 'title', 'b'],
      ['amount', '11', 'amount', '11'],
      ['type', 'task', 'type', 'task'],
      ['lastModifiedAt', new Date('2027-01-02T10:00:00.000Z'), 'last_modified_at', '2027-01-02T10:00:00'],
      ['seats', 2, 'seats', '2'],
      ['urgent', true, 'urgent', 'true'],
      ['reference', reference, 'reference', reference],
      ['dueOn', '2027-03-13', 'due_on', '2027-03-13'],
      ['extra', { x: 10 }, 'extra', '{"x": 10}'],
      ['tags', ['a', 'b'], 'tags', 'a,b'],
      ['priority', 'high', 'priority', 'high'],
      ['roomId', otherRoom, 'room_id', otherRoom],
      ['about', 'ticket', 'about', 'ticket'],
    ];
    // Every column a sync writes but the owner, which only a row without one can change (below).
    const { defaultTicketCompares } = await import('@gen/integrations/crm/sinks/ticket.sink.generated');
    const written = Object.entries(defaultTicketCompares).filter(([, c]) => c !== 'not_compared' && c !== 'if_empty');
    expect(cases.map(([key]) => key).sort()).toEqual(written.map(([key]) => key).sort());

    for (const [key, value, column, stored] of cases) {
      record = { ...record, [key]: value };
      const { item, events } = await read(record);
      expect([key, item.operation, Object.keys(item.changed_fields)]).toEqual([key, 'updated', [key]]);
      expect([key, events.map((e) => e.type), events.flatMap(changed)]).toEqual([key, ['ticket_edited'], [key]]);
      expect([key, column.length > 0 && (await row())[column]]).toEqual([key, stored]);
    }
  });

  test('an unchanged record stays unchanged, however the source writes it: one created, three noop, one event', async () => {
    const record = full();
    const said = [
      record,
      { ...record, amount: 10, reference: REFERENCE.toUpperCase(), extra: { x: '10', y: undefined } },
      { ...record, amount: '10.00', roomId: (record.roomId as string).toUpperCase(), lastModifiedAt: new Date('2027-01-01T10:00:00.000Z') },
      record,
    ];
    const operations: string[] = [];
    const events: string[] = [];
    for (const next of said) {
      const got = await read(next);
      operations.push(got.item.operation);
      events.push(...got.events.map((e) => e.type));
    }
    expect(operations).toEqual(['created', 'noop', 'noop', 'noop']);
    expect(events).toEqual(['ticket_created']);
  });

  // One row for each field type, with values as providers send them, typed or not.
  test('a value read twice is one created, one noop and one event, for each field type', async () => {
    const sent: Record<string, [string, unknown][]> = {
      string: [['title', 'a'], ['title', 2139], ['title', '02139'], ['title', '']],
      integer: [['seats', 2], ['seats', '2']],
      decimal: [['amount', '10.00'], ['amount', 10.5], ['amount', 1e-7]],
      boolean: ['true', 'false', 't', 'f', 1, 0, '1', '0', true, false].map((v): [string, unknown] => ['urgent', v]),
      uuid: [['reference', REFERENCE.toUpperCase()]],
      date: [['dueOn', '2027-03-12']],
      datetime: [
        '2027-01-01T10:00:00Z',
        '2027-01-01T10:00:00.123456Z',
        '2027-01-01T12:00:00.000+02:00',
        '2027-01-01 10:00:00+00',
        new Date('2027-01-01T10:00:00.000Z'),
      ].map((v): [string, unknown] => ['lastModifiedAt', v]),
      json: [['extra', { b: 1, a: { c: [1, '1'] } }], ['extra', [1, 2]]],
      string_array: [['tags', ['a', 2]], ['tags', []]],
      enum: [['priority', 'low']],
      entity_ref: [['about', 'room'], ['about', 7]],
      parent_id: [['roomId', ''], ['roomId', room.toUpperCase()]],
    };
    let next = 0;
    for (const [type, values] of Object.entries(sent)) {
      for (const [key, value] of values) {
        const record = { externalId: `v-${(next += 1)}`, [key]: value };
        const first = await read(record);
        const second = await read(record);
        expect([type, value, first.item.operation, second.item.operation, first.events.length + second.events.length]).toEqual([
          type,
          value,
          'created',
          'noop',
          1,
        ]);
      }
    }
  });

  test('a number in a text column is its text: 02139 to 2139 is a change', async () => {
    await read({ ...full(), title: '02139' });
    expect((await read({ ...full(), title: 2139 })).item.operation).toBe('updated');
    expect((await row()).title).toBe('2139');
  });

  test('a small amount, sent as 1e-7, is unchanged when it is read again', async () => {
    const record = { ...full(), amount: 1e-7 };
    await read(record);
    for (const amount of [1e-7, '0.0000001', '1E-7']) {
      expect((await read({ ...record, amount })).item.operation).toBe('noop');
    }
  });

  test('two large amounts are two, and -0.00 is 0', async () => {
    await read({ ...full(), amount: '9007199254740993' });
    const changedTo = await read({ ...full(), amount: '9007199254740992' });
    expect(changedTo.item.operation).toBe('updated');
    expect((await row()).amount).toBe('9007199254740992');

    await read({ ...full(), amount: '0' });
    expect((await read({ ...full(), amount: '-0.00' })).item.operation).toBe('noop');
  });

  test('a new record is always created: with a value only in `type`, and with none at all', async () => {
    const only = await read({ externalId: 't-1', type: 'bug' });
    expect(only.item.operation).toBe('created');
    expect(only.events.map((e) => e.type)).toEqual(['ticket_created']);
    expect((await row()).type).toBe('bug');

    const none = await read({ externalId: 't-2' });
    expect(none.item).toMatchObject({ operation: 'created', changed_fields: {} });
    expect(none.events.map((e) => e.type)).toEqual(['ticket_created']);
    expect(await row('t-2')).toBeDefined();
  });

  test('another owner is no change; a row without one gets the record’s', async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    await read({ ...full(), userId: first });
    const other = await read({ ...full(), userId: second });
    expect([other.item.operation, other.events]).toEqual(['noop', []]);
    expect((await row()).user_id).toBe(first);

    await h.rows(`UPDATE tickets SET user_id = NULL`);
    const given = await read({ ...full(), userId: second });
    expect(Object.keys(given.item.changed_fields)).toEqual(['userId']);
    expect((await row()).user_id).toBe(second);
  });

  test('a column in `exclude_fields` is never compared and keeps its value', async () => {
    await read({ ...full(), note: 'from the source' });
    await h.rows(`UPDATE tickets SET note = 'kept'`);

    expect((await read({ ...full(), note: 'another' })).item.operation).toBe('noop');
    const both = await read({ ...full(), note: 'a third', title: 'b' });
    expect(Object.keys(both.item.changed_fields)).toEqual(['title']);
    expect(both.events.flatMap(changed)).toEqual(['title']);
    expect((await row()).note).toBe('kept');
  });

  test('a key the record leaves out is not compared and not cleared; null clears it', async () => {
    await read(full());
    const left = await read({ externalId: 't-1', title: 'a' });
    expect(left.item.operation).toBe('noop');

    const written = await read({ externalId: 't-1', title: 'b' });
    expect(Object.keys(written.item.changed_fields)).toEqual(['title']);
    expect(await row()).toMatchObject({ type: 'bug', seats: '1', room_id: room });

    const cleared = await read({ externalId: 't-1', type: null, roomId: null });
    expect(Object.keys(cleared.item.changed_fields).sort()).toEqual(['roomId', 'type']);
    expect(await row()).toMatchObject({ type: null, room_id: null, seats: '1' });
  });

  test('a key `compares` does not name is written past: the row is there, and a change in it alone is a noop', async () => {
    const wide = (id: string, at: number, more: object) => h.change(id, at, { title: id, ...more } as never);
    expect(await h.sync(subscription, [wide('t-1', 1, { fullName: 'Ada' }), wide('t-2', 2, {})])).toMatchObject({ status: 'success', recordsProcessed: 2 });
    expect(await h.tickets()).toHaveLength(2);
    const again = await h.sync(subscription, [wide('t-1', 3, { fullName: 'Bo' })]);
    expect(again.status).toBe('success');
    expect((await h.items(again.runId)).map((i) => i.operation)).toEqual(['noop']);
  });
});
