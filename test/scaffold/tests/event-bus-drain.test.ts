/**
 * The drain loop of DrizzleEventBus against real Postgres (DRAIN-1): it goes on while there is work, reads domain events
 * first, a failed event steps aside, and `stop()` waits for the event in hand.
 *
 * Needs `domain_events` alone, so it opens its own client and no generated code.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { scaffoldDatabaseUrl } from '../harness-env';

let DrizzleEventBus: any;
let domainEvents: any;
let testAccess: typeof import('@shared/access/testing').testAccess;
let db: any;
let pool: any;
let buses: any[] = [];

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

afterEach(async () => {
  for (const bus of buses) await bus.stop();
  buses = [];
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await pool.end();
});

function makeBus(opts: Record<string, unknown> = {}, hook: unknown = null) {
  const bus = new DrizzleEventBus(db, testAccess(), { backend: 'drizzle', ...opts }, hook);
  buses.push(bus);
  return bus;
}

/** `n` events of `type`, the first the oldest, the last `ago` milliseconds old. */
function events(n: number, type: string, { ago = 1_000, audit = false, pool: lane = 'events_change' } = {}) {
  const first = Date.now() - ago - n;
  return Array.from({ length: n }, (_, i) => ({
    id: crypto.randomUUID(),
    type,
    aggregateId: crypto.randomUUID(),
    aggregateType: 'test_aggregate',
    payload: { i },
    occurredAt: new Date(first + i),
    metadata: audit ? { tier: 'audit' } : { pool: lane, direction: 'change' },
  }));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(done: () => boolean | Promise<boolean>, max = 60_000) {
  const end = Date.now() + max;
  while (!(await done())) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(20);
  }
}

/** How many rows there are of each `type status`. */
async function byStatus(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const row of await db.select().from(domainEvents)) {
    const key = `${row.type} ${row.status}`;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

d('the drain goes on while there is work', () => {
  for (const listenNotify of [false, true]) {
    test(`500 due events are done with no wait for a tick between batches, listen_notify ${listenNotify}`, async () => {
      const bus = makeBus({ listenNotify });
      const ticks = countTicks(bus);
      const tickOf: number[] = [];
      bus.subscribe('due', async () => void tickOf.push(ticks()));

      // Without a wake the first tick finds them; with one, the publish's notify does.
      if (!listenNotify) await bus.publishMany(events(500, 'due'));
      await bus.start();
      if (listenNotify) await bus.publishMany(events(500, 'due'));

      await until(() => tickOf.length === 500);
      expect(tickOf[499]! - tickOf[0]!).toBeLessThanOrEqual(1);
    }, 90_000);
  }

  test('one batch takes the domain event before 200 older audit events', async () => {
    const bus = makeBus();
    const seen: string[] = [];
    bus.subscribe('audit', async () => void seen.push('audit'));
    bus.subscribe('work', async () => void seen.push('work'));
    await bus.publishMany(events(200, 'audit', { audit: true, ago: 5_000 }));
    await bus.publishMany(events(1, 'work'));

    await bus.drainOnce();

    expect(seen[0]).toBe('work');
    expect(await byStatus()).toEqual({ 'work processed': 1, 'audit processed': 49, 'audit pending': 151 });
  }, 30_000);

  test('two buses on one outbox handle each of 300 events once', async () => {
    const seen: string[] = [];
    const pair = [makeBus(), makeBus()];
    for (const bus of pair) bus.subscribe('shared', async (e: { id: string }) => void seen.push(e.id));
    await pair[0].publishMany(events(300, 'shared'));

    await Promise.all(pair.map((bus) => bus.start()));
    await until(async () => (await byStatus())['shared pending'] === undefined);
    for (const bus of pair) await bus.stop();

    expect(seen).toHaveLength(300);
    expect(new Set(seen).size).toBe(300);
  }, 90_000);
});

/** Counts the ticks scheduled from here on. */
function countTicks(bus: any): () => number {
  let ticks = 0;
  const schedule = bus.schedulePoll.bind(bus);
  bus.schedulePoll = () => {
    ticks += 1;
    schedule();
  };
  return () => ticks;
}

/** Takes the bus's `error` log lines. */
function errorLines(bus: any): string[] {
  const lines: string[] = [];
  bus.logger = { error: (m: string) => void lines.push(m), warn() {}, log() {}, debug() {} };
  return lines;
}

d('a failed event steps aside', () => {
  test('50 failing events do not stop the good ones behind them', async () => {
    // 45 `poison` rows and, behind them, 5 `cured` ones: all fail, and the 5 work again first.
    const broken = new Set(['poison', 'cured']);
    let tries = 0;
    const bus = makeBus({}, {
      processEvent: async (event: { type: string }) => {
        if (broken.has(event.type)) throw new Error(`refused, try ${(tries += 1)}`);
      },
    });
    errorLines(bus);
    const ticks = countTicks(bus);
    const tickOf: number[] = [];
    bus.subscribe('good', async () => void tickOf.push(ticks()));
    const failedTickOf: number[] = [];
    for (const type of broken) bus.subscribe(type, async () => void failedTickOf.push(ticks()));
    await bus.publishMany(events(45, 'poison', { ago: 60_000 }));
    await bus.publishMany(events(5, 'cured', { ago: 30_000 }));
    await bus.publishMany(events(100, 'good'));

    await bus.start();
    await until(() => tickOf.length === 100, 20_000);
    expect(tickOf[99]).toBe(tickOf[0]);

    const failedRows = async () =>
      (await db.select().from(domainEvents))
        .filter((row: any) => row.type !== 'good')
        .map((row: any) => `${row.status} ${row.error}`)
        .sort();
    const first = await failedRows();
    expect(first).toHaveLength(50);
    expect(first.every((row: string) => row.startsWith('pending Error: refused, try '))).toBe(true);

    // Each is tried again, and a try that fails leaves the row as it is.
    await until(() => tries >= 60, 20_000);
    expect(await failedRows()).toEqual(first);

    // The failed rows are drawn at random, so the ones that work again are reached behind older ones that don't.
    broken.delete('cured');
    await until(() => failedTickOf.length > 0, 30_000);
    expect((await byStatus())['poison pending']).toBe(45);

    // One that works draws five more at once: all of them are done with no wait for a tick between draws.
    failedTickOf.length = 0;
    broken.clear();
    await until(async () => {
      const left = await byStatus();
      return left['poison pending'] === undefined && left['cured pending'] === undefined;
    }, 30_000);
    expect(failedTickOf.at(-1)! - failedTickOf[0]!).toBeLessThanOrEqual(1);
    expect((await db.select().from(domainEvents)).filter((row: any) => row.error !== null)).toEqual([]);
  }, 90_000);

  test('a throw from access.runAs sets the event aside, and the good ones go on', async () => {
    const access = testAccess();
    const failing = {
      ...access,
      runAs: async (requester: { tenantId?: string | null }, fn: () => Promise<unknown>) => {
        if (requester.tenantId === 'gone') throw new Error('no such tenant');
        return access.runAs(requester as never, fn);
      },
    };
    const bus = new DrizzleEventBus(db, failing, { backend: 'drizzle' }, null);
    buses.push(bus);
    errorLines(bus);
    const [gone] = events(1, 'gone', { ago: 60_000 });
    await bus.publishMany([{ ...gone!, metadata: { ...gone!.metadata, tenantId: 'gone' } }, ...events(100, 'good')]);

    await bus.start();
    await until(async () => (await byStatus())['good processed'] === 100, 20_000);

    const [row] = (await db.select().from(domainEvents)).filter((r: any) => r.type === 'gone');
    expect([row.status, row.error]).toEqual(['pending', 'Error: no such tenant']);
  }, 40_000);

  test('where every write is refused, one event is tried each tick, and one line says so', async () => {
    const bus = makeBus();
    const lines = errorLines(bus);
    const ticks = countTicks(bus);
    await bus.publishMany(events(200, 'refused'));
    await pool.query(`
      create function refuse_outbox_update() returns trigger language plpgsql as $$ begin raise exception 'read only'; end $$;
      create trigger refuse_outbox_update before update on domain_events for each row execute function refuse_outbox_update();
    `);
    try {
      await bus.start();
      await until(() => lines.length >= 3, 20_000);
      await bus.stop();
    } finally {
      await pool.query(`
        drop trigger refuse_outbox_update on domain_events;
        drop function refuse_outbox_update();
      `);
    }

    // `ticks` counts the schedules: the last drain's is one past the drains that ran.
    expect(lines.length).toBeLessThanOrEqual(ticks());
    for (const line of lines) expect(line).toContain('The database also refused to write that on the event');
    expect(await byStatus()).toEqual({ 'refused pending': 200 });
  }, 40_000);
});

/** Another process's transaction on the rows of `type`, left open. Returns how to end it. */
async function hold(type: string): Promise<() => Promise<void>> {
  const client = await pool.connect();
  await client.query('begin');
  await client.query(`update domain_events set status = 'processed' where type = $1`, [type]);
  return async () => {
    await client.query('rollback');
    client.release();
  };
}

/** `stop()`, given 5 s. */
const stopsSoon = (bus: any) => Promise.race([bus.stop().then(() => true), sleep(5_000).then(() => false)]);

d('a row another transaction holds', () => {
  test('held before it is read: the good ones behind it are done, and stop() returns', async () => {
    const bus = makeBus();
    errorLines(bus);
    let done = 0;
    bus.subscribe('good', async () => void (done += 1));
    await bus.publishMany([...events(1, 'held', { ago: 60_000 }), ...events(100, 'good')]);
    const release = await hold('held');
    try {
      await bus.start();
      await until(() => done === 100, 15_000);
      expect(await stopsSoon(bus)).toBe(true);
    } finally {
      await release();
    }
    expect(await byStatus()).toEqual({ 'held pending': 1, 'good processed': 100 });
  }, 40_000);

  test('taken after it was read: the good ones behind it are done, and stop() returns', async () => {
    const bus = makeBus();
    errorLines(bus);
    let release: (() => Promise<void>) | undefined;
    let done = 0;
    // The first event's subscriber runs after its batch, the held row included, was read.
    bus.subscribe('first', async () => void (release = await hold('held')));
    bus.subscribe('good', async () => void (done += 1));
    await bus.publishMany([
      ...events(1, 'first', { ago: 60_000 }),
      ...events(1, 'held', { ago: 30_000 }),
      ...events(100, 'good'),
    ]);
    try {
      await bus.start();
      await until(() => done === 100, 15_000);
      expect(await stopsSoon(bus)).toBe(true);
    } finally {
      await release?.();
    }
    expect(await byStatus()).toEqual({ 'first processed': 1, 'held pending': 1, 'good processed': 100 });
  }, 40_000);
});

d('stop()', () => {
  test('waits for the event in hand, and nothing is handled after it returns', async () => {
    const bus = makeBus();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    let finished = 0;
    bus.subscribe('slow', async () => {
      started += 1;
      await held;
      finished += 1;
    });
    await bus.publishMany(events(20, 'slow'));
    await bus.start();
    await until(() => started === 1);

    let stopped = false;
    const stopping = bus.stop().then(() => (stopped = true));
    await sleep(200);
    expect(stopped).toBe(false);

    release();
    await stopping;
    expect(finished).toBe(1);
    await sleep(1_500);
    expect(started).toBe(1);
    expect(await byStatus()).toEqual({ 'slow processed': 1, 'slow pending': 19 });
  }, 30_000);
});

d('what a drain leaves alone', () => {
  test('a process with pools takes no audit event and no other pool, and a future event waits for its time', async () => {
    const bus = makeBus({ pools: ['events_change'], listenNotify: true });
    const handled = new Map<string, number>();
    for (const type of ['due', 'later']) bus.subscribe(type, async () => void handled.set(type, Date.now()));
    const later = { ...events(1, 'later')[0]!, occurredAt: new Date(Date.now() + 3_000) };
    await bus.publishMany([
      later,
      ...events(60, 'audit', { audit: true }),
      ...events(60, 'due'),
      ...events(3, 'inbound', { pool: 'events_inbound' }),
    ]);

    await bus.start();
    await until(() => handled.has('later'), 20_000);
    await bus.stop();

    expect(handled.get('later')!).toBeGreaterThanOrEqual(later.occurredAt.getTime());
    expect(await byStatus()).toEqual({
      'later processed': 1,
      'due processed': 60,
      'audit pending': 60,
      'inbound pending': 3,
    });
  }, 30_000);
});
