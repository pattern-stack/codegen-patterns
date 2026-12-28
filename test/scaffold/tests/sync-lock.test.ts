/**
 * SYNC-LOCK-1: one run at a time for a subscription, by a lease on its run row, on real Postgres through the GENERATED
 * sink and change emitter. The lease's times are set here (`RUN_TIMING`); `sync-lock-processes.test.ts` has the pairs
 * of processes and the kills.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { randomUUID } from 'node:crypto';
import { test, expect, beforeAll, beforeEach, afterEach, afterAll } from 'bun:test';
import { sql } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import type { Parts } from './sync-record.harness';

let h: typeof import('./sync-record.harness');
let timing: typeof import('@shared/subsystems/integration/run-lease').RUN_TIMING;
let defaults: typeof timing;
let truncateAll: any;
let closeDb: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ truncateAll, closeDb } = await import('./setup'));
  h = await import('./sync-record.harness');
  timing = (await import('@shared/subsystems/integration/run-lease')).RUN_TIMING;
  defaults = { ...timing };
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
});

afterEach(() => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  Object.assign(timing, defaults);
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const titles = async () => (await h.tickets()).map((t) => `${t.external_id} ${t.title}`);
/** The error of a run that is expected to throw. */
const thrown = (run: Promise<unknown>): Promise<any> => run.then(
  () => { throw new Error('the run did not throw'); },
  (error) => error,
);

const two = () => [h.change('t-1', 1), h.change('t-2', 2)];

/** A sink whose writes declare no `tx`, so the runner calls them before its transaction. */
function withoutTx(parts: Parts): void {
  const sink = parts.sink;
  parts.sink = {
    compares: sink.compares,
    findByExternalId: (u: string, e: string) => sink.findByExternalId(u, e),
    upsertByExternalId: (u: string, r: unknown, p: string) => sink.upsertByExternalId(u, r, p),
    softDeleteByExternalId: (u: string, e: string) => sink.softDeleteByExternalId(u, e),
  } as any;
}

d('one run at a time for a subscription (SYNC-LOCK-1)', () => {
  test('the refusal names the run that holds it, and writes nothing', async () => {
    const id = await h.subscription();
    const held = h.gate();
    const first = h.sync(id, two(), { before: (n) => (n === 1 ? held.at() : Promise.resolve()) });
    await held.reached;
    const [open] = await h.runs(id);
    expect(open.status).toBe('running');
    expect(open.lease_until).not.toBeNull();

    const error = await thrown(h.sync(id, two()));
    expect({ status: error.status, code: error.code, details: error.details.runId }).toEqual({ status: 409, code: 'integration_already_running', details: open.id });
    expect(await h.runs(id)).toHaveLength(1);
    held.open();
    expect(await first).toMatchObject({ status: 'success', recordsProcessed: 2 });
  });

  test('a run that ends between another one starting and claiming: the second begins at the new cursor', async () => {
    const id = await h.subscription();
    const claim = h.gate();
    const second = h.sync(id, two(), {
      arm: (p) => {
        const start = p.recorder.startRun.bind(p.recorder);
        p.recorder.startRun = async (...args: unknown[]) => (await claim.at(), start(...args));
      },
    });
    await claim.reached;
    await h.sync(id, two());
    claim.open();
    expect(await second).toMatchObject({ status: 'no_changes', recordsFound: 0, cursorBefore: { at: 2 } });
    expect(await h.events()).toEqual(['ticket_created', 'ticket_created']);
  });

  test('a run paused in the middle of a record, its lease ended: a second start gets the 409 of a lock in 2 seconds, it does not wait', async () => {
    Object.assign(timing, { leaseSeconds: 1, renewMs: 60_000 });
    const id = await h.subscription();
    const record = h.gate();
    const first = h.sync(id, [h.change('t-1', 1)], {
      arm: (p) => {
        const log = p.recorder.recordItem.bind(p.recorder);
        // Held with its transaction open, and the run's row shared by it.
        p.recorder.recordItem = async (...args: unknown[]) => (await log(...args), record.at());
      },
    });
    await record.reached;
    await sleep(1100);
    const started = Date.now();
    // Not awaited before the record is let go: a second start that waited for it would hold the test with the
    // transaction open.
    const second = h.sync(id, two()).then((r) => r.status, (error) => error.code ?? String(error));
    const answer = await Promise.race([second, sleep(3000).then(() => 'it waited for the record')]);
    const took = Date.now() - started;
    record.open();
    const result = await first.then((r) => r, (error) => error);
    await second;
    expect(answer).toBe('integration_subscription_locked');
    expect(took).toBeGreaterThan(1500);
    expect(result).toMatchObject({ status: 'success', recordsProcessed: 1 });
  });

  for (const sink of ['with tx', 'without tx'] as const) {
    test(`a source that never answers, a sink ${sink}: the next start takes over, and the old run writes nothing when the source answers`, async () => {
      Object.assign(timing, { leaseSeconds: 1, renewMs: 200 });
      const id = await h.subscription();
      const source = h.gate();
      const first = thrown(
        h.sync(id, [h.change('t-1', 1), h.change('t-2', 2, { title: 'old' })], {
          before: (n) => (n === 1 ? source.at() : Promise.resolve()),
          silentSourceMinutes: 1 / 60,
          arm: sink === 'without tx' ? withoutTx : undefined,
        }),
      );
      await source.reached;
      await sleep(2500);

      const next = await h.sync(id, [h.change('t-1', 1), h.change('t-2', 2, { title: 'new' })]);
      expect(next.status).toBe('success');
      source.open();
      expect((await first).code).toBe('integration_run_lost');
      expect(await titles()).toEqual(['t-1 ticket t-1', 't-2 new']);
      expect(await h.eventsByRecord()).toEqual(['ticket_created t-1', 'ticket_created t-2']);
      const [old] = await h.runs(id);
      expect({ status: old.status, error: old.error }).toEqual({ status: 'failed', error: 'its lease ended' });
      expect((await h.items(old.id)).map((i) => i.external_id)).toEqual(['t-1']);
      expect(await h.cursorOf(id)).toEqual({ at: 2 });
    });
  }

  test('a run longer than its lease keeps it', async () => {
    Object.assign(timing, { leaseSeconds: 1, renewMs: 200 });
    const id = await h.subscription();
    const source = h.gate();
    const first = h.sync(id, two(), { before: (n) => (n === 1 ? source.at() : Promise.resolve()) });
    await source.reached;
    await sleep(2500);
    expect((await thrown(h.sync(id, two()))).code).toBe('integration_already_running');
    source.open();
    expect(await first).toMatchObject({ status: 'success', recordsProcessed: 2 });
  });

  test('a run that cannot renew: a second takes over with a newer value, which stays, as does its cursor', async () => {
    Object.assign(timing, { leaseSeconds: 1, renewMs: 200 });
    const id = await h.subscription();
    const source = h.gate();
    const first = thrown(
      h.sync(id, [h.change('t-1', 1), h.change('t-2', 2, { title: 'old' })], {
        before: (n) => (n === 1 ? source.at() : Promise.resolve()),
        arm: (p) => (p.recorder.renewRun = () => Promise.reject(new Error('the database is busy'))),
      }),
    );
    await source.reached;
    await sleep(1200);
    await h.sync(id, [h.change('t-1', 1), h.change('t-2', 2, { title: 'newer' }), h.change('t-3', 3)]);
    source.open();
    expect((await first).code).toBe('integration_run_lost');
    expect(await titles()).toEqual(['t-1 ticket t-1', 't-2 newer', 't-3 ticket t-3']);
    expect(await h.cursorOf(id)).toEqual({ at: 3 });
  });

  test('a source that goes on giving records keeps the lease, however short the silence it may keep', async () => {
    Object.assign(timing, { leaseSeconds: 1, renewMs: 200 });
    const id = await h.subscription();
    const last = h.gate();
    const changes = Array.from({ length: 12 }, (_, i) => h.change(`t-${i}`, i + 1));
    const first = h.sync(id, changes, {
      silentSourceMinutes: 1 / 120,
      before: async (n) => {
        await sleep(200);
        if (n === 11) await last.at();
      },
    });
    const ended = first.then((r) => r.status, (error) => error.code);
    await last.reached;
    // Two seconds in, past the lease and past the silence: only the records have kept it.
    const second = await h.sync(id, two()).then((r) => r.status, (error) => error.code ?? String(error));
    last.open();
    expect(second).toBe('integration_already_running');
    expect(await ended).toBe('success');
  });

  /** Holds the subscription's row from a client of its own, as a transaction left open does. */
  async function held(id: string): Promise<() => Promise<void>> {
    const other = h.database(1);
    const locked = h.gate();
    const holding = other.db.transaction(async (tx: any) => {
      await tx.execute(sql.raw(`SELECT id FROM integration_subscriptions WHERE id = '${id}' FOR UPDATE`));
      await locked.at();
    });
    await locked.reached;
    return async () => {
      locked.open();
      await holding;
      await other.close();
    };
  }
  const openRun = (id: string, lease: string) =>
    h.rows(
      `INSERT INTO integration_runs (subscription_id, direction, action, status, lease_until) VALUES ('${id}', 'inbound', 'poll', 'running', clock_timestamp() + interval '${lease}')`,
    );

  test('a lease is counted from when it is taken, not from when the start began to wait', async () => {
    Object.assign(timing, { leaseSeconds: 3, renewMs: 60_000 });
    const id = await h.subscription();
    const letGo = await held(id);
    const source = h.gate();
    const first = h.sync(id, two(), { before: (n) => (n === 0 ? source.at() : Promise.resolve()) });
    await sleep(1500);
    await letGo();
    await source.reached;
    const [left] = await h.rows(`SELECT extract(epoch FROM lease_until - clock_timestamp())::float AS s FROM integration_runs`);
    source.open();
    await first;
    expect(left.s).toBeGreaterThan(2.3);
  });

  test('a lease that ends while a start waits for its lock is closed by that start', async () => {
    const id = await h.subscription();
    await openRun(id, '700 milliseconds');
    const letGo = await held(id);
    const second = h.sync(id, two()).then((r) => r.status, (error) => error.code ?? String(error));
    await sleep(1200);
    await letGo();
    expect(await second).toBe('success');
  });

  test('a lease further ahead than a lease lasts is closed like one that has ended', async () => {
    const id = await h.subscription();
    await openRun(id, '1 hour');
    expect(await h.sync(id, two())).toMatchObject({ status: 'success' });
    expect((await h.runs(id)).map((r) => [r.status, r.error])).toEqual([['failed', 'its lease ended'], ['success', null]]);
  });

  for (const level of ['repeatable read', 'serializable']) {
    test(`a database whose default is ${level}: of two starts one runs, and a renewal fails no record and no end`, async () => {
      Object.assign(timing, { leaseSeconds: 5, renewMs: 20 });
      const strict = h.database(10, level);
      try {
        for (let round = 0; round < 3; round++) {
          const id = await h.subscription();
          const lost: string[] = [];
          const slow = {
            db: strict.db,
            before: () => sleep(100),
            arm: (p: Parts) => {
              // A record's transaction, and the end's, stay open while the lease is renewed.
              const upsert = p.sink.upsertByExternalId.bind(p.sink);
              p.sink.upsertByExternalId = async (u: string, r: unknown, provider: string, tx: unknown) =>
                upsert(u, r, provider, tx).then(async (saved: unknown) => (await sleep(80), saved));
              const put = p.cursors.put.bind(p.cursors);
              p.cursors.put = async (...args: Parameters<typeof put>) => {
                await put(...args).catch((error) => {
                  lost.push(String(error.cause ?? error));
                  throw error;
                });
                await sleep(80);
              };
            },
          };
          const change = [h.change(`r${round}`, 1)];
          const answers = await Promise.all(
            [0, 1].map(() =>
              h.sync(id, change, slow).then((r) => `${r.status} ${r.error}`, (error) => error.code ?? String(error.cause ?? error)),
            ),
          );
          expect(answers.sort()).toEqual(['integration_already_running', 'success null']);
          expect((await h.runs(id)).map((r) => r.status)).toEqual(['success']);
          expect(lost).toEqual([]);
        }
      } finally {
        await strict.close();
      }
    }, 30_000);
  }

  test('a renewal that finds the run closed ends it before the next record', async () => {
    Object.assign(timing, { leaseSeconds: 30, renewMs: 100 });
    const id = await h.subscription();
    const source = h.gate();
    let written = 0;
    const first = thrown(
      h.sync(id, two(), {
        before: (n) => (n === 1 ? source.at() : Promise.resolve()),
        arm: (p) => {
          const find = p.sink.findByExternalId.bind(p.sink);
          p.sink.findByExternalId = (...args: unknown[]) => (written++, find(...args));
        },
      }),
    );
    await source.reached;
    await h.rows(`UPDATE integration_runs SET status = 'failed' WHERE subscription_id = '${id}'`);
    await sleep(500);
    source.open();
    expect((await first).code).toBe('integration_run_lost');
    expect(written).toBe(1);
  });

  test('a failed record of a run that lost its lease leaves no log row', async () => {
    const id = await h.subscription();
    const source = h.gate();
    const first = thrown(
      h.sync(id, [h.change('t-1', 1), h.change('t-2', 2, { amount: 'not a number' }), h.change('t-3', 3)], {
        before: (n) => (n === 1 ? source.at() : Promise.resolve()),
      }),
    );
    await source.reached;
    await h.rows(`UPDATE integration_runs SET status = 'failed' WHERE subscription_id = '${id}'`);
    source.open();
    expect((await first).code).toBe('integration_run_lost');
    const [run] = await h.runs(id);
    expect((await h.items(run.id)).map((i) => i.external_id)).toEqual(['t-1']);
    expect(await titles()).toEqual(['t-1 ticket t-1']);
  });

  test('a subscription that is not the tenant’s is refused at its start, with no run row', async () => {
    const id = await h.subscription();
    await h.rows(`UPDATE integration_subscriptions SET tenant_id = 'acme' WHERE id = '${id}'`);
    for (const tenantId of [null, 'other']) {
      const error = await thrown(h.sync(id, two(), { tenantId, multiTenant: true }));
      expect({ status: error.status, code: error.code }).toEqual({ status: 404, code: 'integration_subscription_not_found' });
    }
    expect((await thrown(h.sync(randomUUID(), two()))).code).toBe('integration_subscription_not_found');
    expect(await h.rows('SELECT id FROM integration_runs')).toHaveLength(0);
  });

  test('two subscriptions run beside each other, and one subscription each for two tenants', async () => {
    const [a, b, acme, globex] = [await h.subscription(), await h.subscription(), await h.subscription(), await h.subscription()];
    await h.rows(`UPDATE integration_subscriptions SET tenant_id = 'acme' WHERE id = '${acme}'`);
    await h.rows(`UPDATE integration_subscriptions SET tenant_id = 'globex' WHERE id = '${globex}'`);
    for (const [first, second, tenants] of [[a, b, [null, null]], [acme, globex, ['acme', 'globex']]] as const) {
      const one = h.gate();
      const other = h.gate();
      const one_ = h.sync(first, [h.change(`${first}-1`, 1)], { before: () => one.at(), tenantId: tenants[0] });
      const other_ = h.sync(second, [h.change(`${second}-1`, 1)], { before: () => other.at(), tenantId: tenants[1] });
      // Both are in their source at once: neither waits for the other.
      await Promise.all([one.reached, other.reached]);
      one.open();
      other.open();
      expect((await Promise.all([one_, other_])).map((r) => r.status)).toEqual(['success', 'success']);
    }
  });

  for (const first of ['the start', 'the end'] as const) {
    test(`a start takes over while the old run ends, ${first} holding the subscription first: no deadlock`, async () => {
      Object.assign(timing, { leaseSeconds: 30, renewMs: 60_000 });
      const id = await h.subscription();
      const end = h.gate();
      let second: Promise<any> | undefined;
      const saveFailed: string[] = [];
      /** The start that takes over. Once it holds the subscription it lets the old run's end go on. */
      const takeover = () =>
        h.sync(id, [h.change('t-1', 1)], {
          arm: (p) => {
            const read = p.cursors.get.bind(p.cursors);
            p.cursors.get = async (...args) => {
              const cursor = await read(...args);
              end.open();
              await sleep(200);
              return cursor;
            };
          },
        });
      const held = h.sync(id, [h.change('t-1', 1)], {
        arm: (p) => {
          const complete = p.recorder.completeRun.bind(p.recorder);
          p.recorder.completeRun = async (...args: unknown[]) => (await end.at(), complete(...args));
          const put = p.cursors.put.bind(p.cursors);
          p.cursors.put = async (...args) => {
            // What the save itself threw: the runner goes on to close the run without it.
            await put(...args).catch((error) => {
              saveFailed.push(String(error.cause ?? error));
              throw error;
            });
            if (first !== 'the end') return;
            // The end holds the subscription; the takeover waits for it.
            second = h.sync(id, [h.change('t-1', 1)]);
            await sleep(200);
          };
        },
      });
      const old = held.then((result) => result.status, (error) => error.code ?? String(error.cause ?? error));
      await end.reached;
      await h.endLeases();
      if (first === 'the start') second = takeover();
      else end.open();
      expect(await old).toBe(first === 'the start' ? 'integration_run_lost' : 'success');
      expect(['success', 'no_changes']).toContain((await second!).status);
      expect(saveFailed).toEqual([]);
      expect(await h.eventsByRecord()).toEqual(['ticket_created t-1']);
    });
  }

  for (const [subscriptions, pool] of [[10, 10], [1, 1]] as const) {
    test(`${subscriptions} subscriptions at once on a pool of ${pool} all finish`, async () => {
      Object.assign(timing, { leaseSeconds: 30, renewMs: 50 });
      const ids: string[] = [];
      for (let i = 0; i < subscriptions; i++) ids.push(await h.subscription());
      const small = h.database(pool);
      try {
        const results = await Promise.all(
          ids.map((id) => h.sync(id, [h.change(`${id}-1`, 1), h.change(`${id}-2`, 2)], { db: small.db, before: () => sleep(200) })),
        );
        expect(results.map((r) => `${r.status} ${r.recordsProcessed}`)).toEqual(ids.map(() => 'success 2'));
      } finally {
        await small.close();
      }
    }, 30_000);
  }
});
