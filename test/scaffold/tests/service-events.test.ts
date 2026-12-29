/**
 * LAYER-3 — a generated service's write and its events, on Postgres: they are stored together or not at all, on one
 * connection, and the locks they take deadlock with nothing.
 *
 * One table of writes (`WRITES`): every kind of generated write that records an event. Each runs under the same three
 * tests; the rivals and the edge cases follow. Rows are read back with raw SQL. Among them are a reference held to its tenant
 * and a column derived from a parent (KEY-1): what a refused one leaves, and the lock an update takes against a row that refers to it.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { test, expect, beforeAll, beforeEach, afterAll, afterEach } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { acting } from '../../_acting';

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '33333333-3333-4333-8333-333333333333';
const ROLE = 'c0000000-0000-4000-8000-000000000001';
const TRANSCRIPT = 'b0000000-0000-4000-8000-000000000001';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
/** Two runners and two assets of this tenant, and one of each of another's. */
const RUNNERS = ['d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000002'] as const;
const [VEHICLE, TOOL] = ['e0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000002'] as const;
const [THEIR_RUNNER, THEIR_ASSET] = ['d0000000-0000-4000-8000-000000000009', 'e0000000-0000-4000-8000-000000000009'] as const;
const NOBODYS = '99999999-9999-4999-8999-999999999999';

let setup: any;
let sql: any;
let drizzle: any;
let Pool: any;
let relations: any;
let withRequester: any;
let constraintViolationOf: any;
let DrizzleEventBus: any;
let testAccess: typeof import('@shared/access/testing').testAccess;
let TypedEventBus: any;
let PAIR_WRITE: any;
const G: Record<string, any> = {};

const GENERATED = [
  ['accounts', 'account'],
  ['contacts', 'contact'],
  ['opportunities', 'opportunity'],
  ['opportunity-contacts', 'opportunity-contact'],
  ['communications', 'communication'],
  ['communication-parts', 'communication-part'],
  ['communication-participants', 'communication-participant'],
  ['meetings', 'meeting'],
  ['meeting-transcripts', 'meeting-transcript'],
  ['transcript-communication-parts', 'transcript-communication-part'],
  ['work-orders', 'work-order'],
  ['work-order-lines', 'work-order-line'],
  ['memos', 'memo'],
  ['attachments', 'attachment'],
  ['scans', 'scan'],
  ['errands', 'errand'],
  ['orders', 'order'],
] as const;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  setup = await import('./setup');
  ({ sql } = await import('drizzle-orm'));
  ({ drizzle } = await import('drizzle-orm/node-postgres'));
  ({ Pool } = await import('pg'));
  ({ relations } = await import('@gen/generated/relations'));
  ({ withRequester } = await import('@shared/base-classes/tenant-context'));
  ({ constraintViolationOf } = await import('@shared/db-constraint-errors'));
  ({ DrizzleEventBus } = await import('@shared/subsystems/events/event-bus.drizzle-backend'));
  ({ testAccess } = await import('@shared/access/testing'));
  ({ TypedEventBus } = await import('@shared/subsystems/events/generated/bus'));
  ({ PAIR_WRITE } = await import('@shared/base-classes/inheritance'));
  for (const [folder, stem] of GENERATED) {
    Object.assign(G, await import(`@gen/modules/${folder}/${stem}.repository`), await import(`@gen/modules/${folder}/${stem}.service`));
  }
});

const pools: any[] = [];
beforeEach(async () => {
  if (SHOULD_RUN_SCAFFOLD) await setup.truncateAll();
});
afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.end()));
});
afterAll(async () => {
  if (SHOULD_RUN_SCAFFOLD) await setup.closeDb();
});

const db = () => setup.getTestDb();
const rows = async (statement: string, on: any = db()): Promise<any[]> => (await on.execute(sql.raw(statement))).rows;
const as = <T>(fn: () => Promise<T>): Promise<T> => withRequester({ userId: USER, tenantId: TENANT }, fn);

/** A client on a pool of its own. */
function clientOf(options: Record<string, unknown>) {
  const { scaffoldDatabaseUrl } = require('../harness-env');
  const pool = new Pool({ connectionString: scaffoldDatabaseUrl(), ...options });
  pools.push(pool);
  return drizzle({ client: pool, relations });
}

/** What the writes of this file ask for: a line of a work order is the work order's, a scan its memo's. */
const HOLDS = [
  ...['account', 'contact', 'communication', 'meeting', 'transcript_communication_part', 'errand'].flatMap((e) => [`${e}.create`, `${e}.update`, `${e}.delete`]),
  ...['work_order.update', 'memo.update', 'opportunity.update', 'order.update'],
];

/** The generated services over one client, each recording on `bus` (none: no events). */
function servicesOn(client: any, bus: any = new DrizzleEventBus(client, testAccess())) {
  const communication = new G.CommunicationRepository(client);
  const part = new G.CommunicationPartRepository(client);
  const on = <T>(service: T): T => acting({ holds: HOLDS }, Object.assign(service as object, { eventBus: bus })) as T;
  const contact = on(new G.ContactService(new G.ContactRepository(client)));
  // The scaffold declares no `emits:` (its generated bus ships in the package), so the rows a service prints are put here,
  // over the bundled registry: it has `contact_created`, and two of its other events stand in for `contact_updated` and
  // `contact_deleted`. `emits-one-connection.test.ts` runs a project that does declare them.
  const typed = new TypedEventBus(bus, false);
  if (bus) (contact as any).typedWriteEvents = {
    created: (row: any, options: any, actorId: string | null) =>
      typed.publish('contact_created', row.id, { accountId: row.accountId, contactId: row.id, createdBy: actorId ?? '' }, options),
    updated: (row: any, options: any) => typed.publish('contact_marked_champion', row.id, { contactId: row.id, opportunityId: row.id }, options),
    deleted: (row: any, options: any, actorId: string | null) =>
      typed.publish('contact_merged', row.id, { mergedBy: actorId ?? '', sourceId: row.id, targetId: row.id }, options),
  };
  return {
    account: on(new G.AccountService(new G.AccountRepository(client))),
    contact,
    line: on(new G.WorkOrderLineService(new G.WorkOrderLineRepository(client))),
    scan: on(new G.ScanService(new G.ScanRepository(client, new G.AttachmentRepository(client)))),
    link: on(
      new G.OpportunityContactService(
        new G.OpportunityContactRepository(client),
        new G.OpportunityRepository(client),
        new G.ContactRepository(client),
      ),
    ),
    communication: on(new G.CommunicationService(communication)),
    meeting: on(new G.MeetingService(new G.MeetingRepository(client, communication), new G.MeetingTranscriptRepository(client))),
    errand: on(new G.ErrandService(new G.ErrandRepository(client))),
    order: on(new G.OrderService(new G.OrderRepository(client))),
    transcriptPart: on(new G.TranscriptCommunicationPartService(new G.TranscriptCommunicationPartRepository(client, part))),
  };
}
type Services = ReturnType<typeof servicesOn>;

const message = (over = {}) => ({ kind: 'message', source: 'src', externalId: 'm-1', occurredAt: new Date('2026-01-03T00:00:00Z'), ...over });
const meeting = (over = {}) => ({ source: 'src', externalId: 'ext-1', occurredAt: new Date('2026-01-03T00:00:00Z'), title: 'standup', startsAt: new Date('2026-01-03T09:00:00Z'), ...over });
const person = (over = {}) => ({ firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', ...over });

/** What a write starts from. `quiet` services record nothing, so the seed leaves no event behind. */
interface Seed {
  id: string;
  other?: string;
}
interface Write {
  /** Its tables: what must be unchanged when the write is rolled back. */
  tables: string[];
  seed?: (quiet: Services) => Promise<Seed>;
  run: (s: Services, seed: Seed) => Promise<unknown>;
  /** The types of the events it records, sorted. */
  events: string[];
  /** Two of them at once on one row, each blocked behind a rival until both wait: what the two did. */
  atOnce?: { lock: (seed: Seed) => string; second: (s: Services, seed: Seed) => Promise<unknown>; events: string[]; missed: number };
}

const link = async (q: Services): Promise<Seed> => {
  const account: any = await q.account.create({ name: 'Junction Holdings' });
  const contact: any = await q.contact.create(person());
  const [opportunity] = await rows(`INSERT INTO opportunities (id, account_id, name) VALUES (gen_random_uuid(), '${account.id}', 'Engine') RETURNING id`);
  return { id: opportunity.id, other: contact.id };
};
const linked = async (q: Services): Promise<Seed> => {
  const seed = await link(q);
  await (q.link as any).attach(seed.id, seed.other, { role: 'champion' });
  return seed;
};
const oneContact = async (q: Services): Promise<Seed> => ({ id: ((await q.contact.create(person())) as any).id });
const oneAccount = async (q: Services): Promise<Seed> => ({ id: ((await q.account.create({ name: 'Acme' })) as any).id });
const oneMeeting = async (q: Services): Promise<Seed> => ({ id: ((await q.meeting.create(meeting())) as any).id });
const oneMessage = async (q: Services): Promise<Seed> => ({ id: ((await q.communication.create(message())) as any).id });
const lineAndOrder = async (q: Services): Promise<Seed> => {
  const orders = new G.WorkOrderRepository(db());
  const [from, to] = [await orders.create({ title: 'Roof' }), await orders.create({ title: 'Door' })];
  return { id: ((await q.line.create({ workOrderId: from.id, description: 'Paint' } as any)) as any).id, other: to.id };
};
const scanAndMemo = async (q: Services): Promise<Seed> => {
  const memos = new G.MemoRepository(db());
  const [from, to] = [await memos.create({ body: 'one' }), await memos.create({ body: 'two' })];
  return { id: ((await q.scan.create({ ref: 'r-1', title: 'S', url: 'https://example.test/s.png', memoId: from.id } as any)) as any).id, other: to.id };
};
const runnersAndAssets = async (): Promise<Seed> => {
  await rows(`INSERT INTO members (id, name, tenant_id) VALUES ('${RUNNERS[0]}', 'm', '${TENANT}'), ('${RUNNERS[1]}', 'n', '${TENANT}'), ('${THEIR_RUNNER}', 'o', '${OTHER_TENANT}')`);
  await rows(`INSERT INTO assets (id, name, kind, tenant_id) VALUES ('${VEHICLE}', 'van', 'vehicle', '${TENANT}'), ('${TOOL}', 'saw', 'tool', '${TENANT}'), ('${THEIR_ASSET}', 'jet', 'tool', '${OTHER_TENANT}')`);
  return { id: '' };
};
const errand = (over = {}) => ({ code: 'e-1', runnerId: RUNNERS[0], assetId: VEHICLE, ...over });
const oneErrand = async (q: Services): Promise<Seed> => {
  await runnersAndAssets();
  return { id: ((await q.errand.create(errand())) as any).id };
};
const MOVED = { runnerId: RUNNERS[1], assetId: TOOL };
const lockRow = (table: string) => (seed: Seed) => `SELECT 1 FROM ${table} WHERE id = '${seed.id}' FOR UPDATE`;
const lockLink = (seed: Seed) => `SELECT 1 FROM opportunity_contacts WHERE opportunity_id = '${seed.id}' FOR UPDATE`;

const WRITES: Record<string, Write> = {
  'a plain create, with its typed event': {
    tables: ['contacts'],
    run: (s) => s.contact.create(person()),
    events: ['contact.created', 'contact_created'],
  },
  'a plain update, with its typed event': {
    tables: ['contacts'],
    seed: oneContact,
    run: (s, { id }) => s.contact.update(id, { title: 'Countess' }),
    events: ['contact.field_changed:title', 'contact.updated', 'contact_marked_champion'],
    atOnce: {
      lock: lockRow('contacts'),
      second: (s, { id }) => s.contact.update(id, { phone: '555' }),
      events: [
        'contact.field_changed:phone',
        'contact.field_changed:title',
        'contact.updated',
        'contact.updated',
        'contact_marked_champion',
        'contact_marked_champion',
      ],
      missed: 0,
    },
  },
  'a plain soft delete, with its typed event': {
    tables: ['contacts'],
    seed: oneContact,
    run: (s, { id }) => s.contact.delete(id),
    events: ['contact.deleted', 'contact_merged'],
    atOnce: { lock: lockRow('contacts'), second: (s, { id }) => s.contact.delete(id), events: ['contact.deleted', 'contact_merged'], missed: 1 },
  },
  'a plain hard delete': {
    tables: ['accounts'],
    seed: oneAccount,
    run: (s, { id }) => s.account.delete(id),
    events: ['account.deleted'],
    atOnce: { lock: lockRow('accounts'), second: (s, { id }) => s.account.update(id, { name: 'Late' }), events: ['account.deleted'], missed: 1 },
  },
  "a family child's create": {
    tables: ['communications', 'meetings'],
    run: (s) => s.meeting.create(meeting()),
    events: ['communication.created', 'meeting.created'],
  },
  "a family child's update": {
    tables: ['communications', 'meetings'],
    seed: oneMeeting,
    run: (s, { id }) => s.meeting.update(id, { title: 'retro' }),
    events: ['communication.updated', 'meeting.field_changed:title', 'meeting.updated'],
    atOnce: {
      lock: lockRow('communications'),
      second: (s, { id }) => s.meeting.update(id, { link: 'https://a.example' }),
      events: ['communication.updated', 'communication.updated', 'meeting.field_changed:link', 'meeting.field_changed:title', 'meeting.updated', 'meeting.updated'],
      missed: 0,
    },
  },
  "a family child's delete": {
    tables: ['communications', 'meetings'],
    seed: oneMeeting,
    run: (s, { id }) => s.meeting.delete(id),
    events: ['communication.deleted', 'meeting.deleted'],
    atOnce: {
      lock: lockRow('communications'),
      second: (s, { id }) => s.meeting.delete(id),
      events: ['communication.deleted', 'meeting.deleted'],
      missed: 1,
    },
  },
  "an upsert on the entity's own natural key": {
    tables: ['communications'],
    seed: oneMessage,
    run: (s) => (s.communication as any).upsertByNaturalKey(message({ occurredAt: new Date('2026-02-02T00:00:00Z') })),
    events: ['communication.updated'],
    atOnce: {
      lock: lockRow('communications'),
      second: (s) => (s.communication as any).upsertByNaturalKey(message()),
      events: ['communication.updated', 'communication.updated'],
      missed: 0,
    },
  },
  "an upsert through the base's natural key": {
    tables: ['communications', 'meetings'],
    seed: oneMeeting,
    run: (s) => (s.meeting as any).upsertByNaturalKey(meeting({ title: 'again' })),
    events: ['communication.updated', 'meeting.updated'],
    atOnce: {
      lock: lockRow('communications'),
      second: (s) => (s.meeting as any).upsertByNaturalKey(meeting({ title: 'and again' })),
      events: ['communication.updated', 'communication.updated', 'meeting.updated', 'meeting.updated'],
      missed: 0,
    },
  },
  // A write that names another row reads that row first, under its scope (USER-1, LINK-1): on the write's connection too.
  'an update of a part that names its owner': {
    tables: ['work_order_lines'],
    seed: lineAndOrder,
    run: (s, seed) => (s.line as any).update(seed.id, { workOrderId: seed.other, description: 'Primer' }),
    events: ['work_order_line.field_changed:description', 'work_order_line.field_changed:workOrderId', 'work_order_line.updated'],
  },
  "an update of a family child that is a part, and names its owner": {
    tables: ['attachments', 'scans'],
    seed: scanAndMemo,
    run: (s, seed) => (s.scan as any).update(seed.id, { memoId: seed.other, title: 'Again' }),
    events: [
      'attachment.field_changed:title',
      'attachment.updated',
      'scan.field_changed:memoId',
      'scan.field_changed:title',
      'scan.updated',
    ],
  },
  // A reference held to the tenant, and one whose column beside it the write derives (KEY-1).
  'a create with a held reference and a derived column': {
    tables: ['errands'],
    seed: runnersAndAssets,
    run: (s) => s.errand.create(errand()),
    events: ['errand.created'],
  },
  'an update that moves both': {
    tables: ['errands'],
    seed: oneErrand,
    run: (s, { id }) => (s.errand as any).update(id, MOVED),
    events: ['errand.field_changed:assetId', 'errand.field_changed:assetKind', 'errand.field_changed:runnerId', 'errand.updated'],
  },
  'an upsert that moves both': {
    tables: ['errands'],
    seed: oneErrand,
    run: (s) => (s.errand as any).upsertByNaturalKey(errand(MOVED)),
    events: ['errand.updated'],
  },
  "a junction's attach": {
    tables: ['opportunity_contacts'],
    seed: link,
    run: (s, seed) => (s.link as any).attach(seed.id, seed.other, { role: 'champion' }),
    events: ['opportunity_contact.created'],
  },
  "a junction's setPrimary": {
    tables: ['opportunity_contacts'],
    seed: linked,
    run: (s, seed) => (s.link as any).setPrimary(seed.id, seed.other),
    events: ['opportunity_contact.updated'],
    atOnce: {
      lock: lockLink,
      second: (s, seed) => (s.link as any).setPrimary(seed.id, seed.other),
      events: ['opportunity_contact.updated', 'opportunity_contact.updated'],
      missed: 0,
    },
  },
  "a junction's detach": {
    tables: ['opportunity_contacts'],
    seed: linked,
    run: (s, seed) => (s.link as any).detach(seed.id, seed.other),
    events: ['opportunity_contact.deleted'],
    // Detaching a pair that isn't linked is a no-op, so the second records nothing and throws nothing.
    atOnce: { lock: lockLink, second: (s, seed) => (s.link as any).detach(seed.id, seed.other), events: ['opportunity_contact.deleted'], missed: 0 },
  },
};

const contents = async (tables: string[]) =>
  Promise.all(tables.map(async (t) => (await rows(`SELECT coalesce(json_agg(t ORDER BY t::text), '[]')::text AS all FROM ${t} t`))[0].all));
const recorded = async () =>
  (await rows(`SELECT type || coalesce(':' || (payload ->> 'fieldName'), '') AS what FROM domain_events`)).map((r) => r.what).sort();
const seeded = async (write: Write): Promise<Seed> => (write.seed ? as(() => write.seed!(servicesOn(db(), null))) : { id: '' });
/** Until `n` statements wait for a lock. */
async function waiting(n: number) {
  for (let i = 0; i < 200; i++) {
    const [{ count }] = await rows(`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (count >= n) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`${n} statements never waited for a lock`);
}
/** The driver error's SQLSTATE, or the message of anything else. */
const codeOf = (err: any): string => (err?.cause ?? err)?.code ?? err?.message;

d('a write and its events', () => {
  for (const [name, write] of Object.entries(WRITES)) {
    test(`${name}: both are stored, or neither`, async () => {
      const seed = await seeded(write);
      const before = await contents(write.tables);

      const good = new DrizzleEventBus(db(), testAccess());
      const failing = {
        publishMany: async (events: any, tx: any) => {
          await good.publishMany(events, tx);
          throw new Error('after the insert');
        },
        publish: (event: any, tx: any) => good.publish(event, tx),
      };
      await expect(as(() => write.run(servicesOn(db(), failing), seed))).rejects.toThrow('after the insert');
      expect(await contents(write.tables)).toEqual(before);
      expect(await recorded()).toEqual([]);

      await as(() => write.run(servicesOn(db()), seed));
      expect(await contents(write.tables)).not.toEqual(before);
      expect(await recorded()).toEqual(write.events);
    });

    test(`${name}: on a pool of one connection`, async () => {
      const seed = await seeded(write);
      // A statement that leaves the write's transaction needs a second connection, and gives up asking for it.
      const one = clientOf({ max: 1, connectionTimeoutMillis: 2000 });
      await as(() => write.run(servicesOn(one), seed));
      expect(await recorded()).toEqual(write.events);
    });

    const { atOnce } = write;
    if (!atOnce) continue;
    test(`${name}: two at once on one row, each records its own`, async () => {
      const seed = await seeded(write);
      const s = servicesOn(db());
      let both: Promise<PromiseSettledResult<unknown>[]>;
      await db().transaction(async (tx: any) => {
        await rows(atOnce.lock(seed), tx);
        both = Promise.allSettled([as(() => write.run(s, seed)), waiting(1).then(() => as(() => atOnce.second(s, seed)))]);
        await waiting(2);
      });
      const failed = (await both!).flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
      expect(failed.map(codeOf).map((m) => m.replace(/^\w+ \S+ not found$/, 'not found'))).toEqual(Array(atOnce.missed).fill('not found'));
      expect(await recorded()).toEqual(atOnce.events);
    });
  }
});

d('a held reference and a derived column, through a service with events (KEY-1)', () => {
  /** Each write of an errand, `on` being what differs from the one that is there. */
  const ERRAND_WRITES: Record<string, (s: Services, id: string, on: object) => Promise<unknown>> = {
    create: (s, _id, on) => s.errand.create(errand({ code: 'e-2', ...on })),
    update: (s, id, on) => (s.errand as any).update(id, on),
    'an upsert that finds the row': (s, _id, on) => (s.errand as any).upsertByNaturalKey(errand(on)),
    'an upsert that adds one': (s, _id, on) => (s.errand as any).upsertByNaturalKey(errand({ code: 'e-2', ...on })),
  };

  for (const [name, write] of Object.entries(ERRAND_WRITES)) {
    test(`${name}: the row has its asset's kind, and so has the event`, async () => {
      const { id } = await as(() => oneErrand(servicesOn(db(), null)));
      const { row = undefined, ...written }: any = await as(() => write(servicesOn(db()), id, { assetId: TOOL }));
      const stored = row ?? written;
      expect(await rows(`SELECT asset_kind FROM errands WHERE id = '${stored.id}'`)).toEqual([{ asset_kind: 'tool' }]);
      const snapshots = await rows(`SELECT aggregate_id, payload #>> '{snapshot,assetKind}' AS kind FROM domain_events WHERE type IN ('errand.created', 'errand.updated')`);
      expect(snapshots).toEqual([{ aggregate_id: stored.id, kind: 'tool' }]);
    });

    for (const [field, theirs] of [['runnerId', THEIR_RUNNER], ['assetId', THEIR_ASSET]] as const) {
      test(`${name}: ${field} of another tenant is refused as an id that names nothing is, and leaves neither row nor event`, async () => {
        const { id } = await as(() => oneErrand(servicesOn(db(), null)));
        const before = await contents(['errands']);
        const refusal = async (parent: string) => {
          const violation = constraintViolationOf(await as(() => write(servicesOn(db()), id, { [field]: parent })).then(() => null, (e: unknown) => e));
          return violation && JSON.parse(JSON.stringify(violation).replaceAll(parent, '<id>'));
        };
        const refused = await refusal(theirs);
        expect(refused).toMatchObject({ status: 422, code: 'foreign_key_violation', fields: [field] });
        expect(await refusal(NOBODYS)).toEqual(refused);
        expect(await contents(['errands'])).toEqual(before);
        expect(await recorded()).toEqual([]);
      });
    }
  }
});

d('on a pool of one connection, the reads a write makes beside its own row', () => {
  // `max: 1`: a read off the transaction waits for the connection the transaction holds, and gives up after two seconds.
  const one = () => clientOf({ max: 1, connectionTimeoutMillis: 2000 });
  const NO_ROW = '99999999-9999-4999-8999-999999999999';

  test('a link moved to another end, on the transaction of the caller', async () => {
    const seed = await as(() => linked(servicesOn(db(), null)));
    const other: any = await as(() => servicesOn(db(), null).contact.create(person({ email: 'grace@example.com' })));
    const links = new G.OpportunityContactRepository(one());
    const moved = await as(() => links.transaction((tx: any) => links.updateLink(seed.id, seed.other, { contactId: other.id }, tx)));
    expect((moved as any[]).map((l) => l.contactId)).toEqual([other.id]);
  });

  test("an update of a row that isn't there, naming an owner the caller can't read", async () => {
    const theirs: any = await withRequester({ userId: USER, tenantId: '22222222-2222-4222-8222-222222222222' }, () =>
      new G.WorkOrderRepository(db()).create({ title: 'Theirs' }),
    );
    const patch = { workOrderId: theirs.id, description: 'x' };
    // Lifecycle events: the locked read finds the miss. Only a declared one: nothing is read before the update, so the owner
    // is refused first, and the row is asked for then.
    const lifecycle = servicesOn(one()).line;
    const declared: any = servicesOn(one(), null).line;
    declared.typedWriteEvents = { updated: async () => undefined };
    for (const line of [lifecycle, declared]) {
      await expect(as(() => line.update(NO_ROW, patch))).rejects.toThrow(`WorkOrderLine ${NO_ROW} not found`);
    }
    expect(await recorded()).toEqual([]);
  });
});

d('an event the database refuses', () => {
  test('a create whose typed event is refused answers the error, keeps no row and leaves no `contact.created` behind', async () => {
    // Only the declared event is refused: the lifecycle one was accepted a moment before, in the same transaction.
    await rows(`ALTER TABLE domain_events ADD CONSTRAINT no_contact_created CHECK (type <> 'contact_created')`);
    try {
      expect(await as(() => servicesOn(db()).contact.create(person())).then(() => 'stored', codeOf)).toBe('23514');
      expect(await rows('SELECT 1 FROM contacts')).toEqual([]);
      expect(await recorded()).toEqual([]);
    } finally {
      await rows('ALTER TABLE domain_events DROP CONSTRAINT no_contact_created');
    }
  });
});

d('what an event holds, on Postgres', () => {
  test('a junction event is known by the pair, whichever write', async () => {
    const s = servicesOn(db());
    const seed = await as(() => link(servicesOn(db(), null)));
    await as(() => (s.link as any).attach(seed.id, seed.other, { role: 'champion' }));
    await as(() => (s.link as any).setPrimary(seed.id, seed.other));
    await as(() => (s.link as any).detach(seed.id, seed.other));
    expect((await rows('SELECT DISTINCT aggregate_id FROM domain_events')).map((r) => r.aggregate_id)).toEqual([`${seed.id}:${seed.other}`]);
  });

  test("a row created and updated in one caller's transaction: the update sees the create, and both go with a rollback", async () => {
    const s = servicesOn(db());
    const both = (fail: boolean) =>
      db().transaction(async (tx: any) => {
        const contact: any = await s.contact.create(person({ title: 'Miss' }), tx);
        await s.contact.update(contact.id, { title: 'Countess' }, tx);
        if (fail) throw new Error('no');
      });
    await expect(as(() => both(true))).rejects.toThrow('no');
    expect(await recorded()).toEqual([]);
    expect(await rows('SELECT 1 FROM contacts')).toEqual([]);

    await as(() => both(false));
    const [change] = await rows(`SELECT payload FROM domain_events WHERE type = 'contact.field_changed'`);
    expect(change.payload).toEqual({ fieldName: 'title', oldValue: 'Miss', newValue: 'Countess' });
  });

  test('a write the database refuses is still that refusal, out of the service’s transaction', async () => {
    const s = servicesOn(db());
    await as(() => s.communication.create(message()));
    const twice = await as(() => s.communication.create(message())).catch((e: unknown) => e);
    expect(constraintViolationOf(twice)).toMatchObject({ status: 409, code: 'unique_violation' });
  });
});

d("one caller's transaction around many writes (#802)", () => {
  /**
   * A plain entity, a family child and a link between two rows, each created, changed twice and deleted on `tx`. Every
   * step needs the one before it: an update of a row only this transaction can see, a second update that must report the
   * first one's value, and a write of the deleted row, which is not found. `n` keeps two of these apart.
   */
  async function unitOfWork(s: Services, tx: any, n: number) {
    const account: any = await s.account.create({ name: `Acme ${n}` }, tx);
    const contact: any = await s.contact.create(person({ email: `ada-${n}@example.com`, title: 'Miss' }), tx);
    const met: any = await s.meeting.create(meeting({ externalId: `ext-${n}` }), tx);
    const [opportunity] = await rows(`INSERT INTO opportunities (id, account_id, name) VALUES (gen_random_uuid(), '${account.id}', 'Engine') RETURNING id`, tx);
    await (s.link as any).attach(opportunity.id, contact.id, { role: 'champion' }, tx);

    for (const title of ['Lady', 'Countess']) await s.contact.update(contact.id, { title }, tx);
    for (const title of ['retro', 'review']) await s.meeting.update(met.id, { title }, tx);
    await (s.link as any).setPrimary(opportunity.id, contact.id, tx);

    await (s.link as any).detach(opportunity.id, contact.id, tx);
    await s.meeting.delete(met.id, tx);
    await s.contact.delete(contact.id, tx);
    // Neither refusal is the database's, so the transaction goes on.
    await expect(s.contact.update(contact.id, { title: 'Ghost' }, tx)).rejects.toThrow(`Contact ${contact.id} not found`);
    await expect(s.meeting.update(met.id, { title: 'ghost' }, tx)).rejects.toThrow(`Meeting ${met.id} not found`);
  }

  /** What one unit records, in the order it records it. */
  const EVENTS = [
    'account.created',
    'contact.created',
    'contact_created',
    'meeting.created',
    'communication.created',
    'opportunity_contact.created',
    'contact.updated',
    'contact.field_changed title: Miss → Lady',
    'contact_marked_champion',
    'contact.updated',
    'contact.field_changed title: Lady → Countess',
    'contact_marked_champion',
    'meeting.updated',
    'communication.updated',
    'meeting.field_changed title: standup → retro',
    'meeting.updated',
    'communication.updated',
    'meeting.field_changed title: retro → review',
    'opportunity_contact.updated',
    'opportunity_contact.deleted',
    'meeting.deleted',
    'communication.deleted',
    'contact.deleted',
    'contact_merged',
  ];
  /** The outbox as it was written: one transaction wrote an empty table, so the rows lie in the order they were added. */
  const inOrder = async () =>
    (await rows(`SELECT type, payload FROM domain_events ORDER BY ctid`)).map(({ type, payload: p }) =>
      p.fieldName ? `${type} ${p.fieldName}: ${p.oldValue} → ${p.newValue}` : type,
    );

  test('each write sees the one before it, and the events are in the order of the writes', async () => {
    await as(() => db().transaction((tx: any) => unitOfWork(servicesOn(db()), tx, 1)));
    expect(await inOrder()).toEqual(EVENTS);
    expect(await rows('SELECT 1 FROM communications UNION ALL SELECT 1 FROM meetings UNION ALL SELECT 1 FROM opportunity_contacts')).toEqual([]);
    expect(await rows('SELECT title, deleted_at IS NOT NULL AS deleted FROM contacts')).toEqual([{ title: 'Countess', deleted: true }]);
  });

  test('a rollback takes every row and every event with it', async () => {
    const rolledBack = as(() =>
      db().transaction(async (tx: any) => {
        await unitOfWork(servicesOn(db()), tx, 1);
        throw new Error('changed my mind');
      }),
    );
    await expect(rolledBack).rejects.toThrow('changed my mind');
    for (const table of ['accounts', 'contacts', 'communications', 'meetings', 'opportunities', 'opportunity_contacts', 'domain_events']) {
      expect([table, await rows(`SELECT 1 FROM ${table}`)]).toEqual([table, []]);
    }
  });

  test('twenty at once on a pool of two all finish: no statement asks for a connection beside its transaction’s', async () => {
    // A statement outside its transaction waits for a third connection while two units hold both; it gives up here.
    const two = clientOf({ max: 2, connectionTimeoutMillis: 20_000 });
    const s = servicesOn(two);
    const units = Array.from({ length: 20 }, (_, n) => as(() => two.transaction((tx: any) => unitOfWork(s, tx, n))));
    expect((await Promise.allSettled(units)).flatMap((r) => (r.status === 'rejected' ? [codeOf(r.reason)] : []))).toEqual([]);
    expect(await rows('SELECT count(*)::int AS count FROM domain_events')).toEqual([{ count: 20 * EVENTS.length }]);
  });
});

d('locks', () => {
  /** `write` starts while `rival` holds what it did, waits for it, and `rival` then does its second half. */
  async function against(rival: (tx: any) => Promise<unknown>, write: () => Promise<unknown>, then: (tx: any) => Promise<unknown>) {
    let writing: Promise<string>;
    const rivalCode = await as(() =>
      db().transaction(async (tx: any) => {
        await rival(tx);
        writing = write().then(() => 'done', codeOf);
        await waiting(1);
        await then(tx);
      }),
    ).then(() => 'done', codeOf);
    return { rival: rivalCode, write: await writing! };
  }
  const participantOf = (id: string) => `INSERT INTO communication_participants (id, tenant_id, communication_id, communication_kind, role_id)
    VALUES (gen_random_uuid(), '${TENANT}', '${id}', 'message', '${ROLE}')`;
  const aRole = () => rows(`INSERT INTO communication_participant_roles (id, kind, role) VALUES ('${ROLE}', 'message', 'author')`);

  test('a hard delete, against a transaction that adds a referencing row and then updates this one', async () => {
    const { id } = await as(() => oneAccount(servicesOn(db(), null)));
    expect(
      await against(
        (tx) => rows(`INSERT INTO opportunities (id, account_id, name) VALUES (gen_random_uuid(), '${id}', 'Engine')`, tx),
        () => as(() => servicesOn(db()).account.delete(id)),
        (tx) => rows(`UPDATE accounts SET name = 'Renamed' WHERE id = '${id}'`, tx),
      ),
      // 23503: the row it added is still there, so the delete is refused, as it is without a rival.
    ).toEqual({ rival: 'done', write: '23503' });
  });

  test('an update of a unique column, against the same rival', async () => {
    await aRole();
    const { id } = await as(() => oneMessage(servicesOn(db(), null)));
    expect(
      await against(
        (tx) => rows(participantOf(id), tx),
        () => as(() => servicesOn(db()).communication.update(id, { externalId: 'm-2' })),
        (tx) => rows(`UPDATE communications SET occurred_at = now() WHERE id = '${id}'`, tx),
      ),
    ).toEqual({ rival: 'done', write: 'done' });
  });

  test('an update of any other column lets a referencing row in while it is open', async () => {
    await aRole();
    const { id } = await as(() => oneMessage(servicesOn(db(), null)));
    const other = clientOf({ options: '-c lock_timeout=2000' });
    await as(() =>
      db().transaction(async (tx: any) => {
        await servicesOn(db()).communication.update(id, { occurredAt: new Date() }, tx);
        await rows(participantOf(id), other);
      }),
    );
    expect(await rows('SELECT 1 AS one FROM communication_participants')).toHaveLength(1);
  });

  /**
   * A note names an order by `(order_id, customer_id, tenant_id)`, so those are the order's key columns (KEY-1). An update that
   * names one of them, changed or not, reads its row with the strongest lock when there are events, and a note that refers to the
   * order waits for its commit. With no events only a changed one does: the lock is then the `UPDATE`'s own.
   */
  const [CUSTOMER, OTHER_CUSTOMER, ORDER] = ['f0000000-0000-4000-8000-000000000001', 'f0000000-0000-4000-8000-000000000002', 'f0000000-0000-4000-8000-000000000003'];
  for (const [name, patch, events, expected] of [
    ['moves the order to another customer, with events', { customerId: OTHER_CUSTOMER }, true, { waited: true, note: '23503' }],
    ['names the customer it has, with events', { customerId: CUSTOMER, name: 'x' }, true, { waited: true, note: 'done' }],
    ['names the tenant it has, with events', { tenantId: TENANT, name: 'x' }, true, { waited: true, note: 'done' }],
    ['names no column of the key, with events', { name: 'x' }, true, { waited: false, note: 'done' }],
    ['moves the order to another customer, without events', { customerId: OTHER_CUSTOMER }, false, { waited: true, note: '23503' }],
    ['names the customer it has, without events', { customerId: CUSTOMER, name: 'x' }, false, { waited: false, note: 'done' }],
  ] as const) {
    test(`a new note about an order, while an update of the order is open that ${name}: ${expected.waited ? 'it waits' : 'it goes in'}`, async () => {
      await runnersAndAssets();
      await rows(`INSERT INTO customers (id, name, tenant_id) VALUES ('${CUSTOMER}', 'c', '${TENANT}'), ('${OTHER_CUSTOMER}', 'd', '${TENANT}')`);
      await rows(`INSERT INTO orders (id, name, customer_id, tenant_id) VALUES ('${ORDER}', 'o', '${CUSTOMER}', '${TENANT}')`);
      let note: Promise<string>;
      let ended = false;
      let waited = false;
      await as(() =>
        db().transaction(async (tx: any) => {
          await (servicesOn(db(), events ? undefined : null).order as any).update(ORDER, patch, tx);
          note = rows(
            `INSERT INTO notes (id, body, author_id, customer_id, order_id, tenant_id) VALUES (gen_random_uuid(), 'b', '${RUNNERS[0]}', '${CUSTOMER}', '${ORDER}', '${TENANT}')`,
          ).then(() => 'done', codeOf).finally(() => (ended = true));
          for (let i = 0; i < 200 && !ended && !waited; i++) {
            const [{ count }] = await rows(
              `SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO notes %'`,
            );
            waited = count > 0;
            await new Promise((r) => setTimeout(r, 25));
          }
          // Still inside the update's transaction: a note that only went in after it would look like one that didn't wait.
          if (!waited && !ended) throw new Error('the note neither waited for a lock nor ended while the update was open');
        }),
      );
      expect({ waited, note: await note! }).toEqual(expected);
    });
  }

  for (const [name, write, outcome] of [
    ['update', (id: string) => servicesOn(db()).meeting.update(id, { title: 'mine' }), 'done'],
    ['delete', (id: string) => servicesOn(db()).meeting.delete(id), 'done'],
  ] as const) {
    test(`a family child's ${name}, against an upsert that has written the base and not yet the child`, async () => {
      const { id } = await as(() => oneMeeting(servicesOn(db(), null)));
      expect(
        await against(
          (tx) => new G.CommunicationRepository(db()).upsertByNaturalKey({ kind: 'meeting', ...meetingBase() }, tx, PAIR_WRITE),
          () => as(() => write(id) as Promise<unknown>),
          (tx) => rows(`UPDATE meetings SET title = 'theirs' WHERE id = '${id}'`, tx),
        ),
      ).toEqual({ rival: 'done', write: outcome });
    });
  }
  const meetingBase = () => ({ source: 'src', externalId: 'ext-1', occurredAt: new Date('2026-03-03T00:00:00Z') });

  /** A soft-deletable base's child, and a rival that deletes the base while something waits for the child. */
  async function deletedMeanwhile(write: (id: string) => Promise<unknown>) {
    const quiet = servicesOn(db(), null);
    const m: any = await as(() => quiet.meeting.create(meeting()));
    await rows(`INSERT INTO meeting_transcripts (id, tenant_id, meeting_id) VALUES ('${TRANSCRIPT}', '${TENANT}', '${m.id}')`);
    await rows(`INSERT INTO communication_participant_roles (id, kind, role) VALUES ('${ROLE}', 'meeting', 'host')`);
    const participant: any = await as(() => new G.CommunicationParticipantRepository(db()).create({ communicationId: m.id, roleId: ROLE }));
    const { id }: any = await as(() =>
      quiet.transcriptPart.create({ communicationId: m.id, sequence: 1, transcriptId: TRANSCRIPT, participantId: participant.id, text: 'hello' }),
    );
    const done = await against(
      (tx) => rows(`UPDATE communication_parts SET deleted_at = now() WHERE id = '${id}'`, tx),
      () => as(() => write(id)),
      async () => undefined,
    );
    return { id, ...done };
  }

  test('a child whose base is soft-deleted while its update waits for it is not found', async () => {
    const { id, ...done } = await deletedMeanwhile((part) => servicesOn(db()).transcriptPart.update(part, { text: 'edited' }));
    expect(done).toEqual({ rival: 'done', write: `TranscriptCommunicationPart ${id} not found` });
    expect(await rows(`SELECT text FROM transcript_communication_parts`)).toEqual([{ text: 'hello' }]);
    expect(await recorded()).toEqual([]);
  });

  test('…and its locked read returns no row, though the row was live when it began to wait', async () => {
    let read: unknown = 'nothing yet';
    await deletedMeanwhile(async (part) => {
      const repository = new G.TranscriptCommunicationPartRepository(db(), new G.CommunicationPartRepository(db()));
      read = await db().transaction((tx: any) => repository.findForWrite(part, { text: 'edited' }, tx));
    });
    expect(read).toBeNull();
  });
});

d('listen_notify', () => {
  test('a pg_notify that fails fails the write: nothing is stored, and nobody is told it was', async () => {
    // This connection finds its own `pg_notify` first, and that one raises.
    await rows(`CREATE SCHEMA IF NOT EXISTS broken_notify`);
    await rows(`CREATE OR REPLACE FUNCTION broken_notify.pg_notify(text, text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no notify here'; END $$`);
    try {
      const client = clientOf({ options: '-c search_path=broken_notify,pg_catalog,public' });
      const s = servicesOn(client, new DrizzleEventBus(client, testAccess(), { backend: 'drizzle', listenNotify: true }));
      const err: any = await as(() => s.account.create({ name: 'Acme' })).catch((e: unknown) => e);
      expect((err?.cause ?? err)?.message).toContain('no notify here');
      expect(await rows('SELECT 1 FROM accounts')).toEqual([]);
      expect(await recorded()).toEqual([]);
    } finally {
      await rows('DROP SCHEMA broken_notify CASCADE');
    }
  });
});
