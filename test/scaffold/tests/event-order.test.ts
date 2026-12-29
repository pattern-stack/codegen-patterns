/**
 * Events of one moment keep their order (EVENT-ORDER-1): the drain handles them, and `listEvents` lists them, by the
 * `seq` the database gave them, against real Postgres.
 *
 * Needs `domain_events` alone, so it opens its own client and no generated code.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { sql } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { scaffoldDatabaseUrl } from '../harness-env';

let DrizzleEventBus: any;
let domainEvents: any;
let testAccess: typeof import('@shared/access/testing').testAccess;
let db: any;
let pool: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ DrizzleEventBus } = await import('@shared/subsystems/events/event-bus.drizzle-backend'));
  ({ domainEvents } = await import('@shared/subsystems/events/domain-events.schema'));
  ({ testAccess } = await import('@shared/access/testing'));
  const { Pool } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
  db = drizzle({ client: pool });
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await db.delete(domainEvents);
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await pool.end();
});

const makeBus = () => new DrizzleEventBus(db, testAccess(), { backend: 'drizzle' });

function event(type: string, aggregateId: string, occurredAt: Date) {
  return {
    id: crypto.randomUUID(),
    type,
    aggregateId,
    aggregateType: 'test_aggregate',
    payload: {},
    occurredAt,
    metadata: { pool: 'events_change', direction: 'change' },
  };
}

/**
 * Writes every row again in a shuffled physical order, each with the `seq` it had: the order the rows lie in then says
 * nothing about the order they were published.
 */
async function shuffleRows(): Promise<void> {
  await db.transaction(async (tx: any) => {
    await tx.execute(sql`create temp table shuffled on commit drop as select * from domain_events order by random()`);
    await tx.execute(sql`delete from domain_events`);
    await tx.execute(sql`insert into domain_events overriding system value select * from shuffled`);
  });
}

d('events of one moment keep their order', () => {
  test('the drain handles 200 events of one time over two rows in the order they were published', async () => {
    const bus = makeBus();
    const moment = new Date(Date.now() - 1_000);
    const rows = [crypto.randomUUID(), crypto.randomUUID()];
    // One transaction, one time: created then updated, for one row and the other.
    const published = Array.from({ length: 50 }, () =>
      rows.flatMap((row) => [event('created', row, moment), event('updated', row, moment)]),
    ).flat();
    expect(published.length).toBe(200);
    await db.transaction((tx: any) => bus.publishMany(published, tx));
    await shuffleRows();

    const handled: string[] = [];
    for (const type of ['created', 'updated']) bus.subscribe(type, async (e: { id: string }) => void handled.push(e.id));
    for (let i = 0; i < 4; i += 1) await bus.drainOnce();

    expect(handled).toEqual(published.map((e) => e.id));
  }, 60_000);

  test('a list whose page ends inside one moment gives every event once, newest first', async () => {
    const bus = makeBus();
    const moment = new Date('2026-01-02T00:00:00.000Z');
    const published = [
      event('older', 'a', new Date(moment.getTime() - 1)),
      ...Array.from({ length: 10 }, () => event('same', 'a', moment)),
      event('newer', 'a', new Date(moment.getTime() + 1)),
    ];
    await db.transaction((tx: any) => bus.publishMany(published, tx));
    await shuffleRows();

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await bus.listEvents({ limit: 3, cursor });
      seen.push(...page.items.map((e: { id: string }) => e.id));
      cursor = page.nextCursor ?? undefined;
      expect(seen.length).toBeLessThanOrEqual(published.length);
    } while (cursor);

    expect(seen).toEqual(published.map((e) => e.id).reverse());
  });
});
