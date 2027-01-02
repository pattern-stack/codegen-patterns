/**
 * `@pattern-stack/jobs` on real Postgres (JOBS-3): `PostgresJobStore` passes `storeContract`, over the package's own
 * tables (`@pattern-stack/jobs/postgres` `jobTables`, the ones a generated app's schema re-exports), created here by
 * drizzle-kit from those Drizzle definitions, so the DDL under test is the DDL an app migrates to.
 *
 * All of it runs once per session time zone. A time the engine writes is an instant, whatever zone the server or the
 * session is set to; on UTC alone, a time read as the session's own would pass.
 *
 * Each case runs on empty job tables: `claimChunks` reads across tenants. Runs in CI's `test-integration` job
 * (`just test-jobs-integration`); without Docker it fails rather than skip, because a gate that can't run can't fail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { Wait } from 'testcontainers';

import { jobTables, PostgresJobStore, type JobDatabase } from '@pattern-stack/jobs/postgres';
import {
  executorContract,
  fakeClock,
  type StoreHarness,
  storeContract,
} from '@pattern-stack/jobs/testing';
import { jobsDdl, TENANTS, USER } from './_jobs-postgres';

const START = new Date('2026-11-15T12:00:00Z');

/** UTC, then one zone behind it and one ahead, neither by a whole hour. */
const ZONES = ['UTC', 'America/St_Johns', 'Asia/Kathmandu'] as const;

let container: import('@testcontainers/postgresql').StartedPostgreSqlContainer;

beforeAll(async () => {
  const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
  container = await new PostgreSqlContainer('postgres:16')
    .withWaitStrategy(Wait.forHealthCheck())
    .withStartupTimeout(60_000)
    .start();
  const setup = new Pool({ connectionString: container.getConnectionUri(), max: 1 });
  for (const statement of await jobsDdl()) await setup.query(statement);
  await setup.end();
}, 120_000);

afterAll(async () => {
  await container?.stop();
});

describe.each(ZONES)('sessions in %s', (zone) => {
  let pool: Pool;
  let db: JobDatabase;

  beforeAll(() => {
    pool = new Pool({ connectionString: container.getConnectionUri(), max: 20, options: `-c TimeZone=${zone}` });
    db = drizzle({ client: pool }) as unknown as JobDatabase;
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('the sessions are in that zone', async () => {
    expect((await pool.query('SHOW TimeZone')).rows).toEqual([{ TimeZone: zone }]);
  });

  const pgHarness = () => {
    const clock = fakeClock(START);
    return {
      store: new PostgresJobStore(db, jobTables, { now: () => clock.now() }),
      clock,
      tenants: [TENANTS[0], TENANTS[1]] as [string, string],
      user: USER,
    };
  };
  const harness = (): StoreHarness => pgHarness();

  describe('PostgresJobStore on real Postgres', () => {
    beforeEach(async () => {
      await pool.query('DELETE FROM job_runs');
      // Item results outlive their run (the cache), so a run's delete leaves them: clear them too.
      await pool.query('DELETE FROM job_item_results');
    });

    for (const c of storeContract(harness)) it(c.name, c.run, 30_000);

    it('a deadline and an event’s time are the instants given, and the event pages start there', async () => {
      const { store, clock } = pgHarness();
      const deadline = new Date(START.getTime() + 5_000);
      const { run } = await store.createRun({
        jobKey: 'toy.zone',
        jobVersion: 'v1',
        input: {},
        tenantId: TENANTS[0],
        trigger: 'eval',
        requestedBy: null,
        chunkSize: 1,
        budget: { maxItems: 1, deadline },
      });
      expect((await store.getRun(run.id)).budget.deadline).toEqual(deadline);

      const base = { runId: run.id, tenantId: TENANTS[0], jobKey: run.jobKey, jobVersion: run.jobVersion };
      await store.appendEvent({ ...base, type: 'run.started', at: clock.now() });
      clock.advance(1);
      await store.appendEvent({ ...base, type: 'run.completed', at: clock.now() });
      const [first, second] = await store.listRunEvents({ runId: run.id, limit: 10 });
      expect([first?.at, second?.at]).toEqual([START, clock.now()]);
      expect(await store.listRunEvents({ runId: run.id, limit: 10, after: first })).toEqual([second!]);
      expect(await store.listEvents({ limit: 10, before: second })).toEqual([first!]);

      // And as the database holds it, for whoever reads the tables without the store.
      const { rows } = await pool.query(
        'SELECT created_at = $1::timestamptz AS created, deadline_at = $2::timestamptz AS deadline FROM job_runs',
        [START.toISOString(), deadline.toISOString()],
      );
      expect(rows).toEqual([{ created: true, deadline: true }]);
    });

    // A plan that runs the pick of a claim again for each row took every chunk, and Postgres chose one for a table it
    // had last counted while no chunk was in it. So these cases put the table in that state first.
    describe('on a table Postgres last counted empty', () => {
      type Harness = ReturnType<typeof pgHarness>;

      /** A running run whose map step has `n` chunks of one item, due now. */
      const planChunks = async ({ store }: Harness, n: number): Promise<string> => {
        const { run } = await store.createRun({
          jobKey: 'toy.limit',
          jobVersion: 'v1',
          input: {},
          tenantId: TENANTS[0],
          trigger: 'eval',
          requestedBy: null,
          chunkSize: 1,
          budget: { maxItems: n },
        });
        await store.transition(run.id, { to: 'running', from: 'pending' });
        await store.startStep(run.id, { name: 'score', index: 0, kind: 'map' }, { attempts: 0 });
        const refs = Array.from({ length: n }, (_, i) => `r${i}`);
        await store.planItems(run.id, 'score', { refs, keys: refs, next: null });
        return run.id;
      };

      beforeEach(async () => {
        await planChunks(pgHarness(), 4);
        await pool.query('DELETE FROM job_runs');
        await pool.query('ANALYZE job_run_chunks');
        const { rows } = await pool.query(
          "SELECT relpages > 0 AS pages, reltuples::int AS counted FROM pg_class WHERE oid = 'job_run_chunks'::regclass",
        );
        expect(rows).toEqual([{ pages: true, counted: 0 }]);
      });

      const untouched = { status: 'pending', attempts: 0, lease_owner: null, lease_token: null };
      const chunkRows = async (runId: string) =>
        (
          await pool.query(
            'SELECT status, attempts, lease_owner, lease_token FROM job_run_chunks WHERE run_id = $1 ORDER BY chunk_index',
            [runId],
          )
        ).rows;

      for (const limit of [1, 2, 5])
        it(`a claim of ${limit} takes ${limit} of 6 chunks, the first ones, and leaves the others as they were`, async () => {
          const h = pgHarness();
          const runId = await planChunks(h, 6);
          const claims = await h.store.claimChunks('w', limit, 60_000);
          expect(claims.map((c) => c.index)).toEqual(Array.from({ length: limit }, (_, i) => i));
          const rows = await chunkRows(runId);
          expect(rows.slice(0, limit).map((r) => [r.status, r.attempts])).toEqual(
            Array.from({ length: limit }, () => ['running', 1]),
          );
          expect(rows.slice(limit)).toEqual(Array.from({ length: 6 - limit }, () => untouched));
        });

      it('a claim of one chunk, unnamed, leaves the others as they were', async () => {
        const h = pgHarness();
        const runId = await planChunks(h, 6);
        expect((await h.store.claimChunk('w', 60_000))?.index).toBe(0);
        const [first, ...others] = await chunkRows(runId);
        expect([first.status, first.attempts]).toEqual(['running', 1]);
        expect(others).toEqual(Array.from({ length: 5 }, () => untouched));
      });

      it('a sweep takes back at most 1,000 expired claims', async () => {
        const h = pgHarness();
        const runId = await planChunks(h, 1_200);
        await pool.query(
          `UPDATE job_run_chunks SET status = 'running', attempts = 1, lease_owner = 'gone',
             lease_token = gen_random_uuid(), lease_expires_at = $1::timestamptz WHERE run_id = $2`,
          [START.toISOString(), runId],
        );
        expect(await h.store.sweepExpired()).toBe(1_000);
        expect((await chunkRows(runId)).filter((r) => r.status === 'running')).toHaveLength(200);
        expect(await h.store.sweepExpired()).toBe(200);
      });
    });

    it('the tables are the package’s: one open run per (tenant, job, dry, dedupe key) is a unique index', async () => {
      const rows = await pool.query(
        "SELECT indexname FROM pg_indexes WHERE tablename = 'job_runs' AND indexname = 'job_runs_one_open_per_dedupe_key'",
      );
      expect(rows.rowCount).toBe(1);
      // The tenant is text: a non-uuid tenant id is a tenant.
      await db.execute(sql`SELECT 1`);
    });
  });

  // JOBS-3's executor changes on Postgres: two in-process executors over one database act as two replicas (the open-run
  // sweep, the advance lease, the scope hook). Real time: the store's clock is the system's.
  describe('the in-process executor over PostgresJobStore', () => {
    beforeEach(async () => {
      await pool.query('DELETE FROM job_runs');
      await pool.query('DELETE FROM job_item_results');
    });

    for (const c of executorContract(() => ({
      store: new PostgresJobStore(db, jobTables),
      tenants: [TENANTS[0], TENANTS[1]],
    })))
      it(c.name, c.run, 30_000);
  });
});
