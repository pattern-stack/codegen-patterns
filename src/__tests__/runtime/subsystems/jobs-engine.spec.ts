/**
 * `createJobsEngine` (J-1): the jobs engine with no framework, as a pattern-stack app's `jobs` system builds it. A job
 * factory's dependencies are the values the composition provides for that factory; `start` checks every one was
 * provided before it starts anything; the limiter check runs at create; `stop` is idempotent.
 */
import { describe, expect, it } from 'bun:test';
import { defineJob, injected, type JobEvent, jobFactory, mapStep, step, SYSTEM_TENANT } from '@pattern-stack/jobs';
import { MemoryJobStore } from '@pattern-stack/jobs/testing';
import { z } from 'zod';

import { Access } from '../../../../runtime/access/index';
import { testAccess } from '../../../../runtime/access/testing';
import { NO_TENANT, requireRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { createJobsEngine } from '../../../../runtime/subsystems/jobs/core';

/** The app's Drizzle client: the store is built over it, and nothing here queries. */
const db = {};
/** The app's access step: what the role `system` holds is all these runs may do. */
const access = testAccess({ grants: { system: { 'invoice.send': ['tenant'] } } });

const plain = defineJob({
  key: 'toy.plain',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  steps: (s) => s.add('ok', step({ run: () => ({ ok: true }) })),
});

interface Greeter {
  hi(name: string): string;
}

const greet = jobFactory({
  deps: { greeter: injected<Greeter>('greeting') },
  create: ({ greeter }) =>
    defineJob({
      key: 'toy.greet',
      input: z.object({ name: z.string() }),
      output: z.object({ said: z.string() }),
      steps: (s) => s.add('hi', step({ run: (ctx) => ({ said: greeter.hi((ctx.input as { name: string }).name) }) })),
    }),
});

/** A memory store that also keeps the event log, so the engine's event-log sink is seen. */
function loggingStore() {
  const events: JobEvent[] = [];
  const store = Object.assign(new MemoryJobStore(), {
    async appendEvent(event: JobEvent) {
      events.push(event);
    },
  });
  return { store, events };
}

/** A run through the engine itself: its starter creates it, its executor (a worker's loop) completes it. */
async function runThrough(engine: ReturnType<typeof createJobsEngine>, key: string, input: unknown) {
  const { run } = await engine.starter.start(key, input, { tenantId: 'tenant-1', budget: { maxItems: 10 } });
  for (let i = 0; i < 500; i++) {
    const now = await engine.store.getRun(run.id);
    if (now.status === 'completed' || now.status === 'failed') return now;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`run ${run.id} did not end`);
}

describe('createJobsEngine', () => {
  it('registers plain jobs and factories; a run goes through its starter, executor and sinks, and a factory reaches its values', async () => {
    const { store, events } = loggingStore();
    const engine = createJobsEngine({ access, db, store, definitions: [plain, greet], worker: true, inProcess: { pollMs: 1 } });
    expect(engine.registry.has('toy.plain')).toBe(true);
    expect(engine.starter.has('toy.greet')).toBe(true);

    engine.provide(greet, { greeter: { hi: (name) => `hi ${name}` } });
    await engine.start();
    const done = await runThrough(engine, 'toy.greet', { name: 'ada' });
    expect(done.status).toBe('completed');
    expect(await store.stepOutput(done.id, 'hi')).toEqual({ said: 'hi ada' });
    expect((await runThrough(engine, 'toy.plain', {})).status).toBe('completed');
    // The engine's own sinks ran: the store's event log saw the run end.
    expect(events.some((e) => e.type === 'run.completed' && e.runId === done.id)).toBe(true);
    await engine.stop();
  });

  it("start stops on a factory whose values were never provided, naming the job and the dependency", async () => {
    const engine = createJobsEngine({ access, db, definitions: [greet], worker: true });
    await expect(engine.start()).rejects.toThrow(/job 'toy\.greet': its dependency 'greeter' \(greeting\)/);
    // Nothing was started, so there is nothing to stop.
    await engine.stop();
  });

  it('refuses values for a factory the app does not list', () => {
    const engine = createJobsEngine({ access, db, definitions: [plain], worker: false });
    expect(() => engine.provide(greet, { greeter: { hi: () => '' } })).toThrow(/does not list/);
  });

  it('a step naming a limiter with no config stops the create', () => {
    const limited = defineJob({
      key: 'toy.limited',
      input: z.object({}),
      output: z.object({}),
      steps: (s) => s.add('go', step({ limiter: 'integration', run: () => ({}) })),
    });
    expect(() => createJobsEngine({ access, db, definitions: [limited], worker: false })).toThrow(/toy\.limited\/go: integration/);
    expect(() =>
      createJobsEngine({ access, db, definitions: [limited], worker: false, limiters: { integration: { inFlight: 1 } } }),
    ).not.toThrow();
  });

  it('a worker starts the executor loop once and stops it once; stopping twice does nothing; a non-worker never starts it', async () => {
    const counted = (worker: boolean) => {
      const engine = createJobsEngine({ access, db, store: loggingStore().store, definitions: [plain], worker });
      const calls = { start: 0, stop: 0 };
      const { start, stop } = engine.executor;
      engine.executor.start = async () => {
        calls.start++;
        return start.call(engine.executor);
      };
      engine.executor.stop = async (o) => {
        calls.stop++;
        return stop.call(engine.executor, o);
      };
      return { engine, calls };
    };
    const worker = counted(true);
    await worker.engine.start();
    await worker.engine.start();
    await worker.engine.stop();
    await worker.engine.stop();
    expect(worker.calls).toEqual({ start: 1, stop: 1 });

    const http = counted(false);
    await http.engine.start();
    await http.engine.stop();
    expect(http.calls).toEqual({ start: 0, stop: 0 });
  });
});

describe("a run's code runs as the app's own actor, in the run's tenant, with what `system` holds (ACCESS-2b-1)", () => {
  /** Who each kind of call into the job's code ran as. */
  function witnessed() {
    const seen: Array<[string, RequesterContext]> = [];
    const witness = (where: string) => void seen.push([where, requireRequester()]);
    const job = defineJob({
      key: 'toy.witness',
      input: z.object({}),
      output: z.object({}),
      admit: async () => witness('admit'),
      steps: (s) =>
        s
          .add('plain', step({ run: () => (witness('a plain step'), { ids: ['a', 'b'] }) }))
          .add(
            'each',
            mapStep({
              items: ({ plain }) => (witness("a map step's source"), (plain as { ids: string[] }).ids),
              key: (id) => id,
              hydrate: async (ids) => (witness('hydrate'), ids),
              run: async (batch) => (witness('a batch'), batch.map(() => 1)),
              result: z.number(),
              batch: { max: 2 },
              limiter: 'batch',
            }),
          )
          .add('ask', step({ run: () => (new Access<string>().require('invoice.send'), {}) })),
    });
    return { job, seen };
  }

  it.each([
    ['a tenant', 'tenant-1', { tenantId: 'tenant-1' }],
    ['null, the rows that belong to none', SYSTEM_TENANT, { tenantId: null }],
    ['none', NO_TENANT, {}],
  ])('%s', async (_what, tenantId, expected) => {
    const { job, seen } = witnessed();
    const engine = createJobsEngine({
      access: testAccess({ tenants: true, grants: { system: { 'invoice.send': ['tenant'] } } }),
      db,
      store: loggingStore().store,
      definitions: [job],
      worker: true,
      limiters: { batch: { inFlight: 2 } },
      inProcess: { pollMs: 1 },
    });
    await engine.start();
    try {
      const { run } = await engine.starter.start('toy.witness', {}, { tenantId, budget: { maxItems: 10 } });
      for (let i = 0; i < 500 && !['completed', 'failed'].includes((await engine.store.getRun(run.id)).status); i++) {
        await new Promise((r) => setTimeout(r, 2));
      }
      expect(await engine.store.getRun(run.id)).toMatchObject({ status: 'completed' });
    } finally {
      await engine.stop();
    }
    expect([...new Set(seen.map(([where]) => where))].sort()).toEqual(['a batch', "a map step's source", 'a plain step', 'admit', 'hydrate']);
    for (const [where, who] of seen) {
      const { grants, tenantId: tenant, ...rest } = who;
      expect([where, rest.kind, rest.roles, rest.scope, [...grants!.keys()]]).toEqual([where, 'system', ['system'], 'superuser', ['invoice.send']]);
      expect([where, 'tenantId' in who ? { tenantId: tenant } : {}]).toEqual([where, expected]);
    }
  });

  it('a step the role may not do fails on its first attempt, saying so', async () => {
    let tries = 0;
    const job = defineJob({
      key: 'toy.refused',
      input: z.object({}),
      output: z.object({}),
      steps: (s) => s.add('delete', step({ run: () => (tries++, new Access<string>().require('invoice.delete'), {}) })),
    });
    const engine = createJobsEngine({ access, db, store: loggingStore().store, definitions: [job], worker: true, inProcess: { pollMs: 1 } });
    await engine.start();
    const done = await runThrough(engine, 'toy.refused', {});
    await engine.stop();
    expect(done).toMatchObject({ status: 'failed', error: { type: 'ForbiddenError' } });
    expect(tries).toBe(1);
  });
});
