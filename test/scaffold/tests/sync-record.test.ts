/**
 * SYNC-TX-1: a sync's record on real Postgres, through the GENERATED sink and change emitter (`ticket`, surface `crm`,
 * `emit_changes: true`), the runner, and the Drizzle run log, cursor store and event outbox.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, beforeAll, beforeEach, afterEach, afterAll } from 'bun:test';
import { scaffoldDatabaseUrl } from '../harness-env';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import type { Parts, TicketChange } from './sync-record.harness';

let h: typeof import('./sync-record.harness');
let truncateAll: any;
let closeDb: any;
let sql: any;
let getTestDb: any;
let testAccess: typeof import('@shared/access/testing').testAccess;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ getTestDb, truncateAll, closeDb } = await import('./setup'));
  ({ sql } = await import('drizzle-orm'));
  ({ testAccess } = await import('@shared/access/testing'));
  h = await import('./sync-record.harness');
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
});

afterEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await mend();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

d('a synced record (SYNC-TX-1)', () => {
  test('a plain run writes each row, its log row and its event; an unchanged record only its log row', async () => {
    const id = await h.subscription();
    const first = await h.sync(id, [h.change('t-1', 1), h.change('t-2', 2)]);
    expect(first).toMatchObject({ status: 'success', recordsProcessed: 2, recordsFailed: 0, cursorAfter: { at: 2 } });
    expect((await h.tickets()).map((t) => t.title)).toEqual(['ticket t-1', 'ticket t-2']);
    expect(await h.events()).toEqual(['ticket_created', 'ticket_created']);
    expect((await h.items(first.runId)).map((i) => `${i.external_id} ${i.operation} ${i.status}`)).toEqual([
      't-1 created success',
      't-2 created success',
    ]);

    const again = await h.sync(id, [h.change('t-1', 3), h.change('t-2', 4, { title: 'mended' })]);
    expect((await h.items(again.runId)).map((i) => `${i.external_id} ${i.operation}`)).toEqual(['t-1 noop', 't-2 updated']);
    expect(await h.events()).toEqual(['ticket_created', 'ticket_created', 'ticket_edited']);
  });

  test('a delete that is read again does nothing and sends no event', async () => {
    const id = await h.subscription();
    await h.sync(id, [h.change('t-1', 1)]);
    await h.sync(id, [h.change('t-1', 2, {}, 'deleted')]);
    const [deleted] = await h.tickets();
    expect(deleted.deleted_at).not.toBeNull();

    const again = await h.sync(id, [h.change('t-1', 3, {}, 'deleted')]);
    expect((await h.items(again.runId)).map((i) => i.operation)).toEqual(['noop']);
    expect(await h.events()).toEqual(['ticket_created', 'ticket_deleted']);
    expect((await h.tickets())[0].deleted_at).toEqual(deleted.deleted_at);
  });

  test('a value Postgres refuses: the record is passed over, and its log row says why without the value', async () => {
    const id = await h.subscription();
    const run = await h.sync(id, [h.change('t-1', 1), h.change('t-2', 2, { amount: 'he said "secret" ok' }), h.change('t-3', 3)]);
    expect(run).toMatchObject({ status: 'success', recordsProcessed: 2, recordsFailed: 1, recordsPassedOver: 1 });
    const [, refused] = await h.items(run.runId);
    expect(refused).toMatchObject({ external_id: 't-2', status: 'failed', error: 'invalid input syntax for type numeric: "…" (22P02)' });
  });
});

/**
 * Makes Postgres run `action` before a write to `table` that `when` fits, the first `times` of them. A sequence counts
 * them, so what is rolled back is counted too.
 */
async function fault(table: string, when: string, action: string, times = 1000): Promise<void> {
  await h.rows('CREATE SEQUENCE sync_fault');
  await h.rows(`CREATE FUNCTION sync_fault() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ${when} THEN
        IF nextval('sync_fault') <= ${times} THEN ${action} END IF;
      END IF;
      RETURN NEW;
    END $$`);
  await h.rows(`CREATE TRIGGER sync_fault BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION sync_fault()`);
}

/** How often the fault's write was tried. */
const tries = async () => Number((await h.rows('SELECT last_value FROM sync_fault'))[0].last_value);

async function mend(): Promise<void> {
  await h.rows('DROP FUNCTION IF EXISTS sync_fault CASCADE');
  await h.rows('DROP SEQUENCE IF EXISTS sync_fault');
  await h.rows('ALTER TABLE domain_events DROP CONSTRAINT IF EXISTS refuse_t2');
}

const three = (): TicketChange[] => [h.change('t-1', 1), h.change('t-2', 2), h.change('t-3', 3)];
const ALL_EVENTS = ['ticket_created t-1', 'ticket_created t-2', 'ticket_created t-3'];
const ids = async () => (await h.tickets()).map((t) => t.external_id);

/** The run stopped before `t-2` with nothing of it written; with the fault gone the next one finishes. */
async function stopsThenFinishes(id: string, says: RegExp): Promise<void> {
  const stopped = await h.sync(id, three());
  expect(stopped).toMatchObject({ status: 'failed', recordsFound: 2, recordsProcessed: 1, recordsFailed: 0, cursorAfter: { at: 1 } });
  expect(stopped.error).toStartWith("stopped before record 't-2': ");
  expect(stopped.error).toMatch(says);
  expect(await ids()).toEqual(['t-1']);
  expect(await h.eventsByRecord()).toEqual(['ticket_created t-1']);
  expect((await h.items(stopped.runId)).map((i) => i.external_id)).toEqual(['t-1']);

  await mend();
  const next = await h.sync(id, three());
  expect(next).toMatchObject({ status: 'success', recordsProcessed: 2, recordsFailed: 0, cursorAfter: { at: 3 } });
  expect(await ids()).toEqual(['t-1', 't-2', 't-3']);
  expect(await h.eventsByRecord()).toEqual(ALL_EVENTS);
}

async function finishesAll(id: string): Promise<void> {
  const run = await h.sync(id, three());
  expect(run).toMatchObject({ status: 'success', recordsProcessed: 3, recordsFailed: 0, cursorAfter: { at: 3 } });
  expect(await ids()).toEqual(['t-1', 't-2', 't-3']);
  expect(await h.eventsByRecord()).toEqual(ALL_EVENTS);
}

const T2_EVENT = `NEW.payload->>'externalId' = 't-2'`;
const T2_ROW = `NEW.external_id = 't-2'`;
const raise = (code: string, message = 'refused') => `RAISE EXCEPTION '${message}' USING ERRCODE = '${code}';`;
/** The server ends the session that writes, as a restart or a failover does. */
const CUT = 'PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(1);';

d('a write that fails (SYNC-TX-1)', () => {
  test('the publish refused once: tried again, all there', async () => {
    await fault('domain_events', T2_EVENT, raise('P0001'), 1);
    await finishesAll(await h.subscription());
    expect(await tries()).toBe(2);
  });

  test('the publish always refused by a trigger (P0001): the run stops, and that row is not there', async () => {
    await fault('domain_events', T2_EVENT, raise('P0001'));
    await stopsThenFinishes(await h.subscription(), /refused \(P0001\)$/);
  });

  test('the publish always refused by a check (23514): the same', async () => {
    await h.rows(`ALTER TABLE domain_events ADD CONSTRAINT refuse_t2 CHECK ((payload->>'externalId') IS DISTINCT FROM 't-2') NOT VALID`);
    await stopsThenFinishes(await h.subscription(), /violates check constraint "refuse_t2" \(23514\)$/);
  });

  test('the connection cut once during a write: success, nothing missing', async () => {
    await fault('tickets', T2_ROW, CUT, 1);
    await finishesAll(await h.subscription());
    expect(await tries()).toBe(2);
  });

  for (const [what, action, says] of [
    ['the connection cut', CUT, /./],
    ['a deadlock', raise('40P01', 'deadlock detected'), /40P01|try the whole transaction again/],
    ['a serialization failure', raise('40001', 'could not serialize'), /40001|try the whole transaction again/],
    ['a timeout', raise('57014', 'canceling statement due to statement timeout'), /\(57014\)$/],
    ['an unknown column', 'PERFORM no_such_column FROM tickets;', /no_such_column.*\(42703\)$/],
  ] as const) {
    test(`${what} twice: stopped before the record after two tries, and the next run finishes`, async () => {
      await fault('tickets', T2_ROW, action, 2);
      const id = await h.subscription();
      const stopped = await h.sync(id, three());
      expect(stopped).toMatchObject({ status: 'failed', recordsFailed: 0, cursorAfter: { at: 1 } });
      expect(stopped.error).toStartWith("stopped before record 't-2': ");
      expect(stopped.error).toMatch(says);
      expect(await tries()).toBe(2);
      expect(await ids()).toEqual(['t-1']);

      await mend();
      expect(await h.sync(id, three())).toMatchObject({ status: 'success', recordsProcessed: 2 });
      expect(await ids()).toEqual(['t-1', 't-2', 't-3']);
      expect(await h.eventsByRecord()).toEqual(ALL_EVENTS);
    });
  }

  // Bun refuses the text column too (22021), so only Node shows it: the driver there writes the row and the payload is
  // what Postgres refuses.
  test('half an emoji in a title, on Node: the three records are written, and the event holds text Postgres takes', async () => {
    const id = await h.subscription();
    const outdir = mkdtempSync(join(import.meta.dir, '.node-child-'));
    try {
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, 'sync-record.child.ts')],
        outdir,
        target: 'node',
        // Real packages are Node's to resolve, from the folders above the bundle; the generated code and the runtime are bundled.
        external: ['pg', 'drizzle-orm', 'drizzle-orm/*', '@nestjs/*', 'reflect-metadata'],
      });
      const child = Bun.spawn(['node', built.outputs[0]!.path, 'cut', '-', id, '-'], {
        env: { ...process.env, SCAFFOLD_DATABASE_URL: scaffoldDatabaseUrl() },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      });
      const out = await new Response(child.stdout).text();
      const log = await new Response(child.stderr).text();
      expect([await child.exited, log]).toEqual([0, expect.any(String)]);
      const run = JSON.parse(out.trim().split('\n').at(-1)!);
      expect(run).toMatchObject({ status: 'success', recordsProcessed: 3, recordsFailed: 0, cursorAfter: { at: 3 } });
      const [event] = await h.rows(`SELECT payload::text AS payload FROM domain_events WHERE payload->>'externalId' = 't-2'`);
      expect(event.payload).toContain('hi \ufffd');
      expect((await h.tickets())[1].title).toBe('hi \ufffd');
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a refused value is in neither the record's log row nor the process's log, not even in part", async () => {
    const id = await h.subscription();
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'sync-record.child.ts'), 'refused', '-', id, '-'], {
      env: { ...process.env, LOG_LEVEL: 'debug' },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    });
    const log = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
    expect(await child.exited).toBe(0);
    expect(log).toContain('integration item failed');
    expect(log).toContain('(22P02)');
    expect(log).not.toContain('secret');
    expect(log).not.toContain('he said');
    const logged = await h.rows(`SELECT error FROM integration_run_items WHERE external_id = 't-2'`);
    expect(logged).toEqual([{ error: 'invalid input syntax for type numeric: "…" (22P02)' }]);
  });

  /** The commit lands and its answer is lost: the second try starts at the read and finds nothing to write. */
  function loseOneAnswer(parts: Parts): void {
    const open = parts.recorder.transaction.bind(parts.recorder);
    let lost = false;
    parts.recorder.transaction = async (work: any) => {
      const result = await open(work);
      if (lost) return result;
      lost = true;
      throw Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
    };
  }

  test("a commit's lost answer: one row, one event; the same for a delete", async () => {
    const id = await h.subscription();
    const created = await h.sync(id, [h.change('t-1', 1)], { arm: loseOneAnswer });
    expect(created).toMatchObject({ status: 'success', recordsProcessed: 1 });
    expect((await h.items(created.runId)).map((i) => i.operation)).toEqual(['created', 'noop']);
    expect(await ids()).toEqual(['t-1']);
    expect(await h.eventsByRecord()).toEqual(['ticket_created t-1']);

    const deleted = await h.sync(id, [h.change('t-1', 2, {}, 'deleted')], { arm: loseOneAnswer });
    expect((await h.items(deleted.runId)).map((i) => i.operation)).toEqual(['deleted', 'noop']);
    expect(await h.eventsByRecord()).toEqual(['ticket_created t-1', 'ticket_deleted t-1']);
  });

  test('an emitter that swallows its database error: the run stops, and no row is lost', async () => {
    await fault('domain_events', T2_EVENT, raise('P0001'));
    const id = await h.subscription();
    const swallows = (parts: Parts) => {
      const emit = parts.emitter.emitChange.bind(parts.emitter);
      parts.emitter.emitChange = async (notification: unknown) => emit(notification).catch(() => {});
    };
    const stopped = await h.sync(id, three(), { arm: swallows });
    expect(stopped).toMatchObject({ status: 'failed', recordsProcessed: 1 });
    expect(stopped.error).toMatch(/\(25P02\)$/);
    expect(await ids()).toEqual(['t-1']);

    await mend();
    expect(await h.sync(id, three())).toMatchObject({ status: 'success', recordsProcessed: 2 });
    expect(await h.eventsByRecord()).toEqual(ALL_EVENTS);
  });

  test('the source throws among records that share a time: the next run reads them', async () => {
    const id = await h.subscription();
    const shared = [h.change('t-1', 1), h.change('t-2', 2), h.change('t-3', 2)];
    expect(await h.sync(id, shared, { breakAfter: 2 })).toMatchObject({ status: 'failed', cursorAfter: { at: 1 } });
    expect(await h.sync(id, shared)).toMatchObject({ status: 'success', recordsFound: 2 });
    expect(await ids()).toEqual(['t-1', 't-2', 't-3']);
    expect(await h.eventsByRecord()).toEqual(ALL_EVENTS);
  });

  // The `success` log row alone is refused, so the `failed` one of the same record can still be written.
  const LOG_REFUSED = `NEW.status = 'success' AND NEW.external_id = 't-1'`;

  test('a soft delete is rolled back when its log row fails', async () => {
    const id = await h.subscription();
    await h.sync(id, [h.change('t-1', 1)]);
    await fault('integration_run_items', LOG_REFUSED, raise('P0001'));

    const run = await h.sync(id, [h.change('t-1', 2, {}, 'deleted')]);
    expect(run).toMatchObject({ status: 'failed', recordsFailed: 1 });
    expect((await h.tickets())[0].deleted_at).toBeNull();
    expect(await h.events()).toEqual(['ticket_created']);
  });

  test('what a `reprojectsOnNoop` sink writes is rolled back when the log row fails', async () => {
    const id = await h.subscription();
    await h.sync(id, [h.change('t-1', 1)]);
    await fault('integration_run_items', LOG_REFUSED, raise('P0001'));
    const reprojects = (parts: Parts) => {
      parts.sink.reprojectsOnNoop = true;
      parts.sink.upsertByExternalId = async (_userId: string, record: any, _provider: string, tx: any) => {
        // Without the runner's transaction it writes all the same, so that it is seen.
        await (tx ?? getTestDb()).execute(sql.raw(`UPDATE tickets SET title = 'reprojected' WHERE external_id = '${record.externalId}'`));
        return { id: record.externalId, saved: record };
      };
    };

    const run = await h.sync(id, [h.change('t-1', 2)], { arm: reprojects });
    expect(run).toMatchObject({ status: 'failed', recordsFailed: 1 });
    expect((await h.tickets())[0].title).toBe('ticket t-1');
  });

  test('a pool of one connection: every statement is on the transaction', async () => {
    const small = h.database(1);
    try {
      const id = await h.subscription();
      const options = { db: small.db };
      const first = await h.sync(id, three(), options);
      expect(first).toMatchObject({ status: 'success', recordsProcessed: 3 });
      const second = [h.change('t-1', 4), h.change('t-2', 5, { title: 'mended' }), h.change('t-3', 6, {}, 'deleted')];
      expect(await h.sync(id, second, options)).toMatchObject({ status: 'success', recordsProcessed: 3 });
      expect(await h.events()).toHaveLength(5);
    } finally {
      await small.close();
    }
  }, 20_000);

  test('a pool of one connection, custom fields: the definitions are read on the transaction too', async () => {
    const small = h.database(1);
    try {
      await h.rows(`INSERT INTO attribute_definitions (entity_type, key) VALUES ('dossier', 'stage')`);
      // A custom field is written through the value table's service, which asks: the app's `system` holds it.
      const access = testAccess({ grants: { system: { 'field_value.create': ['tenant'], 'field_value.update': ['tenant'] } } });
      const arm = (parts: Parts) => Object.assign(parts, { access, sink: h.dossierSink(small.db) });
      const run = await h.sync(await h.subscription(), three(), { db: small.db, arm });
      expect(run).toMatchObject({ status: 'success', recordsProcessed: 3 });
      expect((await h.rows('SELECT value FROM field_values ORDER BY value::text')).map((r) => r.value)).toEqual(['ticket t-1', 'ticket t-2', 'ticket t-3']);
    } finally {
      await small.close();
    }
  }, 20_000);

  test('a sink that takes no `tx`, two runs on a pool of two: both finish, and it is warned of once', async () => {
    const two = h.database(2);
    // Another file of this run may have bound a logger that prints nowhere.
    const { getLoggerFactory, setLoggerFactory } = await import('@shared/logger');
    const bound = getLoggerFactory();
    const warned: string[] = [];
    const quiet = () => {};
    setLoggerFactory(() => ({ debug: quiet, log: quiet, error: quiet, warn: (line) => void warned.push(String(line)) }));
    try {
      const noTx = (parts: Parts) => {
        const sink = parts.sink;
        parts.sink = {
          compares: sink.compares,
          findByExternalId: (userId: string, externalId: string) => sink.findByExternalId(userId, externalId),
          // Held a moment, so both runs are in a write at once.
          upsertByExternalId: async (userId: string, record: unknown, provider: string) => {
            await Bun.sleep(200);
            return sink.upsertByExternalId(userId, record, provider);
          },
          softDeleteByExternalId: (userId: string, externalId: string, tx: unknown) => sink.softDeleteByExternalId(userId, externalId, tx),
        };
      };
      const run = h.runnerOf(three(), { db: two.db, arm: noTx });
      const both = await Promise.all([run(await h.subscription()), run(await h.subscription())]);
      expect(both.map((r) => r.status)).toEqual(['success', 'success']);
      expect(await ids()).toEqual(['t-1', 't-2', 't-3']);
      const ofTheSink = warned.filter((line) => line.includes('takes no `tx`'));
      expect(ofTheSink).toHaveLength(1);
      expect(ofTheSink[0]).toContain('upsertByExternalId');
    } finally {
      setLoggerFactory(bound);
      await two.close();
    }
  }, 20_000);
});
