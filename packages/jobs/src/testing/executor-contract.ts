import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { InProcessExecutor } from '../adapters/in-process-executor.ts';
import { systemClock } from '../adapters/system-clock.ts';
import { defineJob } from '../define/define-job.ts';
import { mapStep } from '../define/map-step.ts';
import { createRegistry } from '../define/registry.ts';
import { agentStep } from '../define/agent-step.ts';
import { step, waitFor } from '../define/step.ts';
import { signalRun } from '../engine/signals.ts';
import { startRun } from '../engine/start-run.ts';
import { TERMINAL_RUN, type Run } from '../model/run.ts';
import type { JobStore } from '../ports/job-store.ts';
import type { RunScope } from '../ports/run-scope.ts';
import type { ContractCase } from './contract.ts';
import { scriptedAgent } from './toy-agents.ts';

/** A store several in-process executors share, as several processes would. Every call makes a fresh, empty store. */
export interface ExecutorHarness {
  store: JobStore;
  /** Two tenants the store can hold runs for. */
  tenants: [string, string];
}

/** Polls until `check` holds or `ms` pass; real time, as executors on a shared store run on it. */
async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const ended = (store: JobStore, runId: string) => async () =>
  TERMINAL_RUN.includes((await store.getRun(runId)).status);

/** Fast loops: a poll and an open sweep every 10 ms, claims and leases that lapse in 300 ms. */
const fast = { pollMs: 10, openSweepEvery: 1, claimTtlMs: 300 } as const;

/**
 * What the in-process executor owes a store that more than one process drives (JOBS-3's changes 1, 2 and 4): a
 * restarted process resumes a run it was never handed; a run another process created is found; two executors never
 * run one step's code at once (when the store has `runLeases`); job code runs inside the run's scope.
 */
export function executorContract(make: () => ExecutorHarness): ContractCase[] {
  const cases: ContractCase[] = [];
  const it = (name: string, run: () => Promise<void>) => cases.push({ name, run });

  it('kill and restart: a fresh executor, never handed the run, resumes it and completes it', async () => {
    const { store, tenants } = make();
    let attempts = 0;
    const job = defineJob({
      key: 'contract.restart',
      input: z.object({}),
      output: z.object({ attempt: z.number() }),
      steps: (s) =>
        s.add(
          'work',
          step({
            run: async (ctx) => {
              attempts++;
              // The first attempt hangs until its process dies; the one after the restart finishes.
              if (attempts === 1)
                await new Promise<void>((_, reject) =>
                  ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason)),
                );
              return { attempt: attempts };
            },
          }),
        ),
    });
    const registry = createRegistry([job]);
    const a = new InProcessExecutor({ store, registry, ...fast, owner: 'a' });
    await a.start();
    const { run } = await startRun({ registry, store }, { jobKey: job.key, input: {}, tenantId: tenants[0], trigger: 'eval', requestedBy: null, budget: { maxItems: 100 } });
    await a.submit(run.id);
    await until(async () => attempts === 1, 5_000, 'the first attempt to start');
    await a.kill();
    assert.equal((await store.getRun(run.id)).status, 'running');

    const b = new InProcessExecutor({ store, registry, ...fast, owner: 'b' });
    await b.start();
    try {
      await until(ended(store, run.id), 10_000, 'the restarted executor to finish the run');
    } finally {
      await b.stop();
    }
    assert.equal((await store.getRun(run.id)).status, 'completed');
    assert.equal(attempts, 2);
  });

  it('an agent step killed after its third model call resumes on a fresh executor: 5 model calls in all, 0 repeated', async () => {
    const { store, tenants } = make();
    const counts = { model: 0, tool: 0 };
    let hung = false;
    const Out = z.object({ answer: z.string(), tools: z.array(z.string()) });
    const job = defineJob({
      key: 'contract.agent-resume',
      input: z.object({ topic: z.string() }),
      output: Out,
      steps: (s) =>
        s.add(
          'research',
          agentStep({
            agent: scriptedAgent({
              name: 'researcher',
              models: 5,
              tools: { 2: { name: 'search', args: { q: 'jobs' } }, 4: { name: 'send', args: { to: 'ops' } } },
              counts,
              // The fourth model call never returns: its process dies with three model calls (and one tool call) recorded.
              onModel: async (n, signal) => {
                if (n !== 4 || hung) return;
                hung = true;
                await new Promise<never>((_, reject) =>
                  signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
                );
              },
            }),
            input: ({ input }) => input.topic,
            output: Out,
          }),
        ),
    });
    const registry = createRegistry([job]);
    const a = new InProcessExecutor({ store, registry, ...fast, owner: 'a' });
    await a.start();
    const { run } = await startRun({ registry, store }, { jobKey: job.key, input: { topic: 'jobs' }, tenantId: tenants[0], trigger: 'eval', requestedBy: null, budget: { maxItems: 100 } });
    await a.submit(run.id);
    await until(async () => hung, 5_000, 'the fourth model call to start');
    assert.equal((await store.callsOf(run.id, 'research')).filter((c) => c.kind === 'model' && c.state === 'done').length, 3);
    await a.kill();

    const b = new InProcessExecutor({ store, registry, ...fast, owner: 'b' });
    await b.start();
    try {
      await until(ended(store, run.id), 10_000, 'the restarted executor to finish the run');
    } finally {
      await b.stop();
    }
    assert.equal((await store.getRun(run.id)).status, 'completed');
    assert.deepEqual(counts, { model: 5, tool: 2 });
    const calls = await store.callsOf(run.id, 'research');
    assert.equal(calls.filter((c) => c.kind === 'model').length, 5);
    assert.ok(calls.every((c) => c.state === 'done'));
    assert.equal((await store.getRun(run.id)).spend.calls, 5);
  });

  it('a run killed during a side-effect tool call is not run again: the restart fails it, its outcome unknown', async () => {
    const { store, tenants } = make();
    let sends = 0;
    const job = defineJob({
      key: 'contract.tool-kill',
      input: z.object({}),
      output: z.unknown(),
      steps: (s) =>
        s.add(
          'act',
          agentStep({
            agent: {
              name: 'sender',
              run: async (_input, seams) => {
                const sent = await seams.tool('send', { to: 'ops' }, async () => {
                  sends++;
                  // The send is in flight when its process dies: it may have happened.
                  await new Promise<never>((_, reject) =>
                    seams.signal.addEventListener('abort', () => reject(seams.signal.reason), { once: true }),
                  );
                  return 'sent';
                });
                return { output: sent };
              },
            },
            input: () => null,
            output: z.unknown(),
          }),
        ),
    });
    const registry = createRegistry([job]);
    const a = new InProcessExecutor({ store, registry, ...fast, owner: 'a' });
    await a.start();
    const { run } = await startRun({ registry, store }, { jobKey: job.key, input: {}, tenantId: tenants[0], trigger: 'eval', requestedBy: null, budget: { maxItems: 100 } });
    await a.submit(run.id);
    await until(async () => sends === 1, 5_000, 'the send to start');
    await a.kill();
    const [started] = await store.callsOf(run.id, 'act');
    assert.equal(started?.state, 'started');

    const b = new InProcessExecutor({ store, registry, ...fast, owner: 'b' });
    await b.start();
    try {
      await until(ended(store, run.id), 10_000, 'the restarted executor to end the run');
    } finally {
      await b.stop();
    }
    assert.equal((await store.getRun(run.id)).status, 'failed');
    assert.equal((await store.stepStates(run.id))[0]?.error?.type, 'CallOutcomeUnknownError');
    assert.equal(sends, 1);
  });

  it('a run another process created, and never submitted, is found and completed', async () => {
    const { store, tenants } = make();
    const job = defineJob({
      key: 'contract.found',
      input: z.object({ n: z.number() }),
      output: z.object({ n: z.number() }),
      steps: (s) => s.add('double', step({ run: async ({ input }) => ({ n: input.n * 2 }) })),
    });
    const registry = createRegistry([job]);
    // The "other process": a start with no executor at all (a bridge's start inside its transaction).
    const { run } = await startRun({ registry, store }, { jobKey: job.key, input: { n: 21 }, tenantId: tenants[0], trigger: 'event', requestedBy: null, budget: { maxItems: 100 } });
    const executor = new InProcessExecutor({ store, registry, ...fast });
    await executor.start();
    try {
      await until(ended(store, run.id), 5_000, 'the sweep to find the run');
    } finally {
      await executor.stop();
    }
    assert.equal((await store.getRun(run.id)).status, 'completed');
  });

  it('two executors over one store: a slow plain step runs once, not once per replica', async () => {
    const { store, tenants } = make();
    if (!store.runLeases) return; // A store without leases runs one in-process executor; nothing to hold.
    let runs = 0;
    const job = defineJob({
      key: 'contract.replicas',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      steps: (s) =>
        s.add(
          'slow',
          step({
            run: async () => {
              runs++;
              await new Promise((r) => setTimeout(r, 400));
              return { ok: true };
            },
          }),
        ),
    });
    const registry = createRegistry([job]);
    const a = new InProcessExecutor({ store, registry, ...fast, owner: 'a' });
    const b = new InProcessExecutor({ store, registry, ...fast, owner: 'b' });
    await a.start();
    await b.start();
    try {
      const { run } = await startRun({ registry, store }, { jobKey: job.key, input: {}, tenantId: tenants[0], trigger: 'eval', requestedBy: null, budget: { maxItems: 100 } });
      await a.submit(run.id);
      await until(ended(store, run.id), 5_000, 'the run to finish');
      assert.equal((await store.getRun(run.id)).status, 'completed');
    } finally {
      await a.stop();
      await b.stop();
    }
    assert.equal(runs, 1);
  });

  it("job code runs in its run's scope: a plain step, a map step's batch, admit and a signal's accept", async () => {
    const { store, tenants } = make();
    const scope = new AsyncLocalStorage<string>();
    const around: RunScope = (target, fn) => scope.run(`${target.tenantId}/${target.jobKey}`, fn);
    const seen: Record<string, string | undefined> = {};
    const job = defineJob({
      key: 'contract.scope',
      input: z.object({}),
      output: z.object({ step: z.string().nullable() }),
      admit: async () => {
        seen.admit = scope.getStore();
      },
      steps: (s) =>
        s
          .add(
            'items',
            mapStep({
              items: () => ['a'],
              key: (r) => `k:${r}`,
              run: async (batch) => {
                seen.batch = scope.getStore();
                return batch.map(() => ({ ok: true }));
              },
              batch: { max: 10 },
              limiter: 'contract-calls',
            }),
          )
          .add(
            'approve',
            waitFor({
              signal: 'go',
              value: z.object({}),
              accept: async () => {
                seen.accept = scope.getStore();
              },
            }),
          )
          .add(
            'read',
            step({
              run: async () => {
                seen.step = scope.getStore();
                return { step: seen.step ?? null };
              },
            }),
          ),
    });
    const registry = createRegistry([job]);
    const executor = new InProcessExecutor({ store, registry, ...fast, around });
    await executor.start();
    let run: Run;
    try {
      ({ run } = await startRun({ registry, store, around }, { jobKey: job.key, input: {}, tenantId: tenants[1], trigger: 'eval', requestedBy: null, budget: { maxItems: 100 } }));
      await executor.submit(run.id);
      await until(async () => (await store.getRun(run.id)).status === 'waiting', 5_000, 'the run to wait');
      await signalRun(
        { store, registry, clock: systemClock, events: executor.sink, executor, around },
        { runId: run.id, step: 'approve', signal: 'go', value: {}, by: null },
      );
      await until(ended(store, run.id), 5_000, 'the run to finish');
    } finally {
      await executor.stop();
    }
    const want = `${tenants[1]}/${job.key}`;
    assert.equal((await store.getRun(run.id)).status, 'completed');
    assert.deepEqual(seen, { admit: want, batch: want, accept: want, step: want });
  });

  it('a step that says its process is stopping fails nothing and spends no attempt: a second executor finishes it', async () => {
    const { store, tenants } = make();
    let stopping = true;
    let runs = 0;
    const job = defineJob({
      key: 'contract.stopping',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      steps: (s) =>
        s.add(
          'work',
          step({
            // One attempt: a spent one would fail the run in the next process.
            retry: { initialIntervalMs: 1, backoffCoefficient: 1, maximumAttempts: 1 },
            run: async () => {
              runs++;
              // Bounded, so that an executor that takes the run again fails the test instead of spinning.
              if (stopping && runs < 20) throw Object.assign(new Error('the app is stopping'), { processStopping: true });
              return { ok: true };
            },
          }),
        ),
    });
    const registry = createRegistry([job]);
    const request = { jobKey: job.key, input: {}, tenantId: tenants[0], trigger: 'eval' as const, requestedBy: null, budget: { maxItems: 100 } };
    const a = new InProcessExecutor({ store, registry, ...fast, owner: 'a' });
    await a.start();
    const { run } = await startRun({ registry, store }, request);
    let second: Run;
    try {
      await a.submit(run.id);
      await until(async () => a.processStopping, 5_000, 'the step to say its process is stopping');
      ({ run: second } = await startRun({ registry, store }, request));
      await a.submit(second.id);
      // Many polls and open sweeps: neither run is taken again.
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      await a.stop();
    }
    assert.equal(runs, 1);
    assert.equal((await store.getRun(run.id)).status, 'running');
    assert.equal((await store.getRun(second.id)).status, 'pending');
    assert.equal((await store.stepStates(run.id))[0]?.attempts, 0);

    stopping = false;
    const b = new InProcessExecutor({ store, registry, ...fast, owner: 'b' });
    await b.start();
    try {
      await until(ended(store, run.id), 5_000, 'the second executor to finish the run');
      await until(ended(store, second.id), 5_000, 'the second executor to finish the other run');
    } finally {
      await b.stop();
    }
    assert.equal((await store.getRun(run.id)).status, 'completed');
    assert.equal((await store.getRun(second.id)).status, 'completed');
    assert.equal(runs, 3);
  });

  it("a map step's batch that says its process is stopping leaves its chunk and items for a second executor", async () => {
    const { store, tenants } = make();
    let stopping = true;
    let batches = 0;
    const job = defineJob({
      key: 'contract.stopping-map',
      input: z.object({}),
      output: z.unknown(),
      steps: (s) =>
        s.add(
          'items',
          mapStep({
            items: () => ['a', 'b'],
            key: (r) => `k:${r}`,
            retry: { initialIntervalMs: 1, backoffCoefficient: 1, maximumAttempts: 1 },
            run: async (batch) => {
              batches++;
              if (stopping && batches < 20) throw Object.assign(new Error('the app is stopping'), { processStopping: true });
              return batch.map(() => ({ ok: true }));
            },
            batch: { max: 10 },
            limiter: 'contract-calls',
          }),
        ),
    });
    const registry = createRegistry([job]);
    const a = new InProcessExecutor({ store, registry, ...fast, owner: 'a' });
    await a.start();
    const { run } = await startRun({ registry, store }, { jobKey: job.key, input: {}, tenantId: tenants[0], trigger: 'eval', requestedBy: null, budget: { maxItems: 100 } });
    try {
      await a.submit(run.id);
      await until(async () => a.processStopping, 5_000, 'the batch to say its process is stopping');
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      await a.stop();
    }
    assert.equal(batches, 1);
    const [chunk] = await store.chunks(run.id);
    assert.equal(chunk?.status, 'pending');
    assert.equal(chunk?.attempts, 0);
    assert.equal((await store.stepStates(run.id))[0]?.counts.failed, 0);

    stopping = false;
    const b = new InProcessExecutor({ store, registry, ...fast, owner: 'b' });
    await b.start();
    try {
      await until(ended(store, run.id), 5_000, 'the second executor to finish the run');
    } finally {
      await b.stop();
    }
    assert.equal((await store.getRun(run.id)).status, 'completed');
    assert.equal((await store.stepStates(run.id))[0]?.counts.done, 2);
  });

  it('a batch that says so while a poll is on its way to claim: the chunk that poll takes is given back, not run', async () => {
    const { store, tenants } = make();
    let batches = 0;
    let pollIsClaiming = () => {};
    const claiming = new Promise<void>((resolve) => (pollIsClaiming = resolve));
    const job = defineJob({
      key: 'contract.stopping-mid-poll',
      input: z.object({}),
      output: z.unknown(),
      steps: (s) =>
        s.add(
          'items',
          mapStep({
            items: () => ['a', 'b'],
            key: (r) => `m:${r}`,
            retry: { initialIntervalMs: 1, backoffCoefficient: 1, maximumAttempts: 1 },
            run: async (_batch) => {
              batches++;
              await claiming;
              throw Object.assign(new Error('the app is stopping'), { processStopping: true });
            },
            batch: { max: 10 },
            limiter: 'contract-calls',
          }),
        ),
    });
    const registry = createRegistry([job]);
    let runId = '';
    // The first claim after the batch began reaches the store only once the batch's chunk is back in it.
    const late = new Proxy(store, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        if (key !== 'claimChunks') return value.bind(target);
        return async (...args: Parameters<typeof store.claimChunks>) => {
          if (batches === 1) {
            pollIsClaiming();
            await until(async () => (await store.chunks(runId))[0]?.status === 'pending', 5_000, 'the chunk to be given back');
          }
          return target.claimChunks(...args);
        };
      },
    });
    const a = new InProcessExecutor({ store: late, registry, ...fast, owner: 'a' });
    ({ run: { id: runId } } = await startRun({ registry, store }, { jobKey: job.key, input: {}, tenantId: tenants[0], trigger: 'eval', requestedBy: null, budget: { maxItems: 100 } }));
    await a.start();
    try {
      await a.submit(runId);
      await until(async () => a.processStopping, 5_000, 'the batch to say its process is stopping');
    } finally {
      await a.stop();
    }
    assert.equal(batches, 1);
    const [chunk] = await store.chunks(runId);
    assert.equal(chunk?.status, 'pending');
    assert.equal(chunk?.attempts, 0);
  });

  return cases;
}
