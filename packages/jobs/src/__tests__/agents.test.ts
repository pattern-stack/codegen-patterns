import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { localLimiters } from '../adapters/local-limiter.ts';
import { MemoryJobStore } from '../adapters/memory-store.ts';
import { agentStep } from '../define/agent-step.ts';
import { branch } from '../define/branch.ts';
import { decide } from '../define/decide.ts';
import { defineJob, type JobDefinition } from '../define/define-job.ts';
import { loop } from '../define/loop.ts';
import { JOB_PROFILES } from '../define/profiles.ts';
import { createRegistry } from '../define/registry.ts';
import { step } from '../define/step.ts';
import { advanceRun } from '../engine/advance-run.ts';
import { signalRun } from '../engine/signals.ts';
import { startRun } from '../engine/start-run.ts';
import { JobDefinitionError, RunCollisionError } from '../model/errors.ts';
import { fakeClock } from '../testing/fake-clock.ts';
import { recordingSink } from '../testing/recording-sink.ts';
import { type AgentCounts, fixedDecider, scriptedAgent } from '../testing/toy-agents.ts';

const TENANT = 'tenant-agents';
const Out = z.object({ answer: z.string(), tools: z.array(z.string()) });

/** A run of `job` on a fresh store, advanced by hand: `advance()` runs it until it rests. */
async function harness<I>(job: JobDefinition<I, unknown, unknown>, input: I, budget = { maxItems: 10 }) {
  const store = new MemoryJobStore();
  const clock = fakeClock();
  const events = recordingSink();
  const registry = createRegistry([job]);
  const { run } = await startRun({ registry, store }, {
    jobKey: job.key,
    input,
    tenantId: TENANT,
    trigger: 'eval',
    requestedBy: null,
    budget,
  });
  const deps = {
    store,
    registry,
    clock,
    events,
    signal: new AbortController().signal,
    limiters: localLimiters(),
  };
  return {
    store,
    clock,
    events,
    runId: run.id,
    advance: () => advanceRun(deps, run.id),
    approve: (step: string, call: string, decision: 'approve' | 'deny', note?: string) =>
      signalRun(
        { store, registry, clock, events },
        { runId: run.id, step, signal: 'approval', value: { call, decision, ...(note ? { note } : {}) }, by: 'user-1' },
      ),
    output: async (name: string) => store.stepOutput(run.id, name),
  };
}

const agentJob = (counts: AgentCounts, options: { crashAt?: number; approvals?: boolean; maxModelCalls?: number } = {}) => {
  let crashed = false;
  return defineJob({
    key: 'toy.agent',
    input: z.object({ topic: z.string() }),
    output: Out,
    steps: (s) =>
      s.add(
        'research',
        agentStep({
          agent: scriptedAgent({
            name: 'researcher',
            models: 5,
            tools: { 2: { name: 'search', args: { q: 'x' }, repeatSafe: true }, 4: { name: 'send', args: { to: 'a' } } },
            counts,
            onModel: (n) => {
              // The first attempt dies after its third model call is recorded... as a transient failure the step
              // retries, so the next attempt replays what was recorded.
              if (options.crashAt !== undefined && n === options.crashAt + 1 && !crashed) {
                crashed = true;
                throw new Error('the worker died');
              }
            },
          }),
          input: ({ input }) => input.topic,
          output: Out,
          retry: { initialIntervalMs: 1, backoffCoefficient: 1, maximumAttempts: 3 },
          ...(options.approvals ? { approvals: { send: 'always' as const } } : {}),
          ...(options.maxModelCalls ? { maxModelCalls: options.maxModelCalls } : {}),
        }),
      ),
  });
};

describe('remembered calls (J-3 §1.1)', () => {
  test('a plain step’s ctx.remember runs once: a retry replays the recorded result', async () => {
    let fetches = 0;
    let attempt = 0;
    const job = defineJob({
      key: 'toy.remember',
      input: z.object({}),
      output: z.number(),
      steps: (s) =>
        s.add(
          'work',
          step({
            retry: { initialIntervalMs: 1, backoffCoefficient: 1, maximumAttempts: 3 },
            run: async ({ remember }) => {
              const n = await remember('fetch', async () => {
                fetches++;
                return 41;
              });
              if (++attempt === 1) throw new Error('flaky after the call');
              return n + 1;
            },
          }),
        ),
    });
    const h = await harness(job, {});
    expect(await h.advance()).toBe('completed');
    expect(await h.output('work')).toBe(42);
    expect(fetches).toBe(1);
    expect(h.events.types((t) => t.startsWith('call.'))).toEqual(['call.recorded', 'call.replayed']);
  });

  test('remember is a reserved step name', () => {
    expect(() =>
      defineJob({
        key: 'toy.reserved',
        input: z.object({}),
        output: z.number(),
        // @ts-expect-error remember is the context's own field
        steps: (s) => s.add('remember', step({ run: () => 1 })),
      }),
    ).toThrow(JobDefinitionError);
  });

  test('a side-effect call with a started record and no result fails the step: its outcome is unknown', async () => {
    const job = defineJob({
      key: 'toy.unknown',
      input: z.object({}),
      output: z.number(),
      steps: (s) =>
        s.add('pay', step({ run: async ({ remember }) => remember('charge', async () => 1, { effect: 'side-effect' }) })),
    });
    const h = await harness(job, {});
    await h.store.startStep(h.runId, { name: 'pay', index: 0, kind: 'step' }, { attempts: 0 });
    await h.store.startCall(h.runId, 'pay', {
      callId: 'charge',
      kind: 'remember',
      state: 'started',
      fingerprint: (await import('../define/version.ts')).fingerprintOf('charge'),
    });
    await h.store.transition(h.runId, { to: 'running', from: 'pending' });
    expect(await h.advance()).toBe('failed');
    expect((await h.store.stepStates(h.runId))[0]?.error?.type).toBe('CallOutcomeUnknownError');
  });

  test('a recorded call asked something else fails with ReplayDivergedError, never returns the old answer', async () => {
    let question = 'a';
    let attempt = 0;
    const job = defineJob({
      key: 'toy.diverge',
      input: z.object({}),
      output: z.string(),
      steps: (s) =>
        s.add(
          'ask',
          step({
            retry: { initialIntervalMs: 1, backoffCoefficient: 1, maximumAttempts: 3 },
            run: async ({ remember }) => {
              const answer = await remember('q', async () => `answer to ${question}`, { fingerprint: question });
              if (++attempt === 1) {
                question = 'b';
                throw new Error('retry');
              }
              return answer;
            },
          }),
        ),
    });
    const h = await harness(job, {});
    expect(await h.advance()).toBe('failed');
    expect((await h.store.stepStates(h.runId))[0]?.error?.type).toBe('ReplayDivergedError');
  });
});

describe('agentStep (J-3 §1.2)', () => {
  test('every model and tool call is remembered: a crash after the third model call repeats none', async () => {
    const counts = { model: 0, tool: 0 };
    const h = await harness(agentJob(counts, { crashAt: 3 }), { topic: 'x' });
    expect(await h.advance()).toBe('completed');
    // Five model calls completed: the one that died before its record ran again, and none recorded was repeated.
    expect(counts.model).toBe(5);
    expect(counts.tool).toBe(2);
    const calls = await h.store.callsOf(h.runId, 'research');
    expect(calls.map((c) => c.callId)).toEqual([
      'model#1',
      'model#2',
      'tool#3.search',
      'model#4',
      'model#5',
      'tool#6.send',
      'model#7',
    ]);
    expect(await h.output('research')).toEqual({ answer: 'answer 5', tools: ['search ok', 'send ok'] });
    // Spend counted once per recorded model call.
    const run = await h.store.getRun(h.runId);
    expect(run.spend.calls).toBe(5);
    expect(run.spend.costUsd).toBeCloseTo(0.05);
    expect((await h.store.stepStates(h.runId))[0]?.kind).toBe('agent');
  });

  test('maxModelCalls fails the step, not retried', async () => {
    const counts = { model: 0, tool: 0 };
    const h = await harness(agentJob(counts, { maxModelCalls: 2 }), { topic: 'x' });
    expect(await h.advance()).toBe('failed');
    expect((await h.store.stepStates(h.runId))[0]?.error?.type).toBe('ModelCallLimitError');
    expect(counts.model).toBe(2);
  });

  test('a spent budget pauses the run at a call boundary; a resume replays and carries on', async () => {
    const counts = { model: 0, tool: 0 };
    const h = await harness(agentJob(counts), { topic: 'x' }, { maxItems: 10, maxCalls: 3 } as never);
    expect(await h.advance()).toBe('paused');
    expect(counts.model).toBe(3);
    const { resumeRun } = await import('../engine/start-run.ts');
    await resumeRun({ store: h.store, clock: h.clock, events: h.events }, h.runId, {
      budget: { maxItems: 10, maxCalls: 10 },
    });
    expect(await h.advance()).toBe('completed');
    expect(counts.model).toBe(5);
  });

  test('the version hash covers the agent’s name and its approval tools', () => {
    const counts = { model: 0, tool: 0 };
    const a = agentJob(counts);
    const b = agentJob(counts, { approvals: true });
    expect(a.version).not.toBe(b.version);
    expect(createRegistry([a]).describe('toy.agent').steps[0]?.kind).toBe('agent');
  });
});

describe('the review of 789d605e', () => {
  const retry = { initialIntervalMs: 1, backoffCoefficient: 1, maximumAttempts: 3 };
  const toolJob = (agent: import('../define/calls.ts').AgentRunnable<unknown>, approvals?: Record<string, 'always'>) =>
    defineJob({
      key: 'toy.tools',
      input: z.object({}),
      output: z.unknown(),
      steps: (s) =>
        s.add('act', agentStep({ agent, input: () => null, output: z.unknown(), retry, ...(approvals ? { approvals } : {}) })),
    });

  test('a side-effect tool that throws is released: the step’s retry runs it again', async () => {
    let sends = 0;
    const agent = {
      name: 'sender',
      async run(_input: unknown, seams: import('../define/calls.ts').AgentSeams) {
        const sent = await seams.tool('send', { to: 'a' }, async () => {
          if (++sends === 1) throw Object.assign(new Error('unavailable'), { status: 503 });
          return 'sent';
        });
        return { output: sent };
      },
    };
    const h = await harness(toolJob(agent), {});
    expect(await h.advance()).toBe('completed');
    expect(sends).toBe(2);
    expect(await h.output('act')).toBe('sent');
  });

  test('parallel tool calls park once: a tool beside the parked one is recorded, and runs once', async () => {
    const ran = { send: 0, drop: 0 };
    const agent = {
      name: 'parallel',
      async run(_input: unknown, seams: import('../define/calls.ts').AgentSeams) {
        const [a, b] = await Promise.all([
          seams.tool('send', {}, async () => {
            await new Promise((r) => setTimeout(r, 5));
            ran.send++;
            return 'sent';
          }),
          // Asked a moment later, so send is already running when drop parks the attempt.
          (async () => {
            await new Promise((r) => setTimeout(r, 1));
            return seams.tool('drop', {}, async () => {
              ran.drop++;
              return 'dropped';
            });
          })(),
        ]);
        return { output: [a, b] };
      },
    };
    const h = await harness(toolJob(agent, { drop: 'always' }), {});
    expect(await h.advance()).toBe('waiting');
    const calls = await h.store.callsOf(h.runId, 'act');
    expect(calls.map((c) => [c.callId, c.state])).toEqual([
      ['tool#1.send', 'done'],
      ['tool#2.drop', 'awaiting'],
    ]);
    await h.approve('act', 'tool#2.drop', 'approve');
    expect(await h.advance()).toBe('completed');
    expect(ran).toEqual({ send: 1, drop: 1 });
    expect(await h.output('act')).toEqual(['sent', 'dropped']);
  });

  test('an awaiting call waits for its answer even when the rule no longer asks', async () => {
    let asks = true;
    const job = defineJob({
      key: 'toy.rule',
      input: z.object({}),
      output: z.unknown(),
      steps: (s) =>
        s.add(
          'act',
          agentStep({
            agent: { name: 'r', run: async (_i, seams) => ({ output: await seams.tool('send', {}, async () => 'sent') }) },
            input: () => null,
            output: z.unknown(),
            approvals: { send: () => asks },
          }),
        ),
    });
    const h = await harness(job, {});
    expect(await h.advance()).toBe('waiting');
    asks = false;
    h.clock.advance(1);
    await h.store.unpark(h.runId, 'act');
    expect(await h.advance()).toBe('waiting');
  });

  test('a failed model call’s spend lands on the run (withSpend)', async () => {
    const { withSpend } = await import('../model/spent.ts');
    let tries = 0;
    const agent = {
      name: 'm',
      async run(_input: unknown, seams: import('../define/calls.ts').AgentSeams) {
        const r = await seams.model({ q: 1 }, async () => {
          if (++tries === 1) throw withSpend(new Error('cut off'), { calls: 1, costUsd: 0.25 });
          return { response: 'ok', spend: { costUsd: 0.5 } };
        });
        return { output: r };
      },
    };
    const h = await harness(toolJob(agent), {});
    expect(await h.advance()).toBe('completed');
    const run = await h.store.getRun(h.runId);
    expect(run.spend.costUsd).toBeCloseTo(0.75);
    expect(run.spend.calls).toBe(2);
  });

  test('a call id past 128 characters is refused by name', async () => {
    const job = defineJob({
      key: 'toy.long',
      input: z.object({}),
      output: z.unknown(),
      steps: (s) => s.add('w', step({ run: async ({ remember }) => remember('x'.repeat(129), async () => 1) })),
    });
    const h = await harness(job, {});
    expect(await h.advance()).toBe('failed');
    expect((await h.store.stepStates(h.runId))[0]?.error?.type).toBe('CallIdTooLongError');
  });

  test('a crash between a route step’s start and its skip: the restart skips it, never runs it', async () => {
    const ran = { dim: 0 };
    const job = defineJob({
      key: 'toy.route-crash',
      input: z.object({ k: z.enum(['a', 'b']) }),
      output: z.unknown(),
      steps: (s) =>
        s.add(
          'act',
          branch({
            on: ({ input }) => input.k,
            routes: {
              a: (r) => r.add('x', step({ run: () => 'a' })),
              b: (r) => r.add('dim', step({ run: () => ++ran.dim })),
            },
          }),
        ),
    });
    const h = await harness(job, { k: 'a' });
    await h.store.transition(h.runId, { to: 'running', from: 'pending' });
    // What a crash leaves: the untaken route's row started, never skipped.
    await h.store.startStep(h.runId, { name: 'act.b.dim', index: 1, kind: 'step' }, { attempts: 0 });
    expect(await h.advance()).toBe('completed');
    expect(ran.dim).toBe(0);
    expect((await h.store.stepStates(h.runId)).find((s) => s.name === 'act.b.dim')?.status).toBe('skipped');
  });

  test('a loop body’s limiter or gate is refused by name, not dropped', () => {
    expect(() =>
      loop({ mode: 'in-run', state: z.number(), start: () => 0, body: (b) => b.step({ run: () => 1, limiter: 'llm' }), until: () => true, max: 2 }),
    ).toThrow(/limiter llm/);
  });

  test('a decide step after the branch that reads it is refused', () => {
    expect(() =>
      defineJob({
        key: 'toy.order',
        input: z.object({}),
        output: z.unknown(),
        steps: (s) =>
          s
            .add(
              'act',
              branch({
                on: { decided: 'pick' },
                routes: {
                  movie: (r) => r.add('a', step({ run: () => 1 })),
                  dim: (r) => r.add('b', step({ run: () => 2 })),
                  ask: (r) => r.add('c', step({ run: () => 3 })),
                },
              }),
            )
            .add('pick', lights({ choice: 'movie', confidence: 1 }, { asks: 0 })),
      }),
    ).toThrow(/not a decide step before the branch/);
  });
});

describe('approvals (J-3 §1.3)', () => {
  test('a tool that needs approval parks the step; approve runs it, with no model call repeated', async () => {
    const counts = { model: 0, tool: 0 };
    const h = await harness(agentJob(counts, { approvals: true }), { topic: 'x' });
    expect(await h.advance()).toBe('waiting');
    const [state] = await h.store.stepStates(h.runId);
    expect(state).toMatchObject({ status: 'waiting', wait: { kind: 'signal', name: 'approval' } });
    expect(counts).toEqual({ model: 4, tool: 1 });
    const awaiting = (await h.store.callsOf(h.runId, 'research')).find((c) => c.state === 'awaiting');
    expect(awaiting).toMatchObject({ callId: 'tool#6.send', summary: 'send(to)' });
    // Not an awaiting call, or not this step.
    await expect(h.approve('research', 'tool#3.search', 'approve')).rejects.toMatchObject({ code: 'wait_not_open' });
    const { run } = await h.approve('research', 'tool#6.send', 'approve');
    expect(run.status).toBe('running');
    expect(await h.advance()).toBe('completed');
    expect(counts).toEqual({ model: 5, tool: 2 });
    expect((await h.store.callsOf(h.runId, 'research')).find((c) => c.callId === 'tool#6.send')).toMatchObject({
      state: 'done',
      decidedBy: 'user-1',
    });
  });

  test('deny: the agent gets the tool’s error, denied by the approver with the note, and carries on', async () => {
    const counts = { model: 0, tool: 0 };
    const h = await harness(agentJob(counts, { approvals: true }), { topic: 'x' });
    expect(await h.advance()).toBe('waiting');
    await h.approve('research', 'tool#6.send', 'deny', 'not to them');
    expect(await h.advance()).toBe('completed');
    expect(counts.tool).toBe(1);
    expect(await h.output('research')).toEqual({
      answer: 'answer 5',
      tools: ['search ok', 'send: denied by user-1: not to them'],
    });
  });

  test('no answer within the timeout denies the call, failing closed', async () => {
    const counts = { model: 0, tool: 0 };
    const h = await harness(agentJob(counts, { approvals: true }), { topic: 'x' });
    expect(await h.advance()).toBe('waiting');
    expect(await h.advance()).toBe('waiting');
    h.clock.advance(JOB_PROFILES.task.approvalTimeoutMs + 1);
    expect(await h.advance()).toBe('completed');
    expect(((await h.output('research')) as { tools: string[] }).tools[1]).toBe('send: denied: no approval came in time');
  });
});

const lights = (answer: { choice: 'movie' | 'dim' | 'ask' | null; confidence: number | null }, counts: { asks: number }) =>
  decide({
    decider: fixedDecider(answer, counts, 'lights'),
    instructions: 'How should the lights be?',
    choices: { movie: 'a movie scene', dim: 'dim the living room', ask: 'ask a person' },
    minConfidence: 0.6,
    below: 'ask',
    default: 'ask',
  });

const lightsJob = (answer: Parameters<typeof lights>[0], counts: { asks: number }, flaky = { left: 0 }) =>
  defineJob({
    key: 'toy.lights',
    input: z.object({}),
    output: z.object({ route: z.string(), output: z.unknown() }),
    steps: (s) =>
      s
        .add('pick', lights(answer, counts))
        .add(
          'act',
          branch({
            on: { decided: 'pick' },
            routes: {
              movie: (r) =>
                r
                  .add('scene', step({ run: () => 'scene set' }))
                  .add(
                    'confirm',
                    step({
                      retry: { initialIntervalMs: 1, backoffCoefficient: 1, maximumAttempts: 3 },
                      run: ({ scene }) => {
                        if (flaky.left-- > 0) throw new Error('flaky');
                        return `${scene}, confirmed`;
                      },
                    }),
                  ),
              dim: (r) => r.add('dim', step({ run: () => 'dimmed' })),
              ask: (r) => r.add('ask', step({ run: () => 'asked' })),
            },
          }),
        ),
  });

describe('decide and branch (J-3 §1.4)', () => {
  test('a confident choice takes its route; the other routes’ steps are skipped; one ask, never repeated', async () => {
    const counts = { asks: 0 };
    const h = await harness(lightsJob({ choice: 'movie', confidence: 0.8 }, counts, { left: 1 }), {});
    expect(await h.advance()).toBe('completed');
    expect(counts.asks).toBe(1);
    expect(await h.output('pick')).toEqual({ choice: 'movie', key: 'movie', route: 'chosen', confidence: 0.8 });
    expect(await h.output('act')).toEqual({ route: 'movie', output: 'scene set, confirmed' });
    const states = Object.fromEntries((await h.store.stepStates(h.runId)).map((s) => [s.name, s.status]));
    expect(states).toEqual({
      pick: 'completed',
      'act.movie.scene': 'completed',
      'act.movie.confirm': 'completed',
      'act.dim.dim': 'skipped',
      'act.ask.ask': 'skipped',
      act: 'completed',
    });
    const [decision] = await h.store.callsOf(h.runId, 'pick');
    expect(decision).toMatchObject({ kind: 'decide', state: 'done', result: { decider: 'lights', answers: 'fn' } });
  });

  test('below the threshold takes below; a refusal takes default', async () => {
    const low = await harness(lightsJob({ choice: 'dim', confidence: 0.3 }, { asks: 0 }), {});
    await low.advance();
    expect(await low.output('pick')).toMatchObject({ choice: 'dim', key: 'ask', route: 'below' });
    expect(await low.output('act')).toEqual({ route: 'ask', output: 'asked' });
    const refused = await harness(lightsJob({ choice: null, confidence: null }, { asks: 0 }), {});
    await refused.advance();
    expect(await refused.output('pick')).toMatchObject({ choice: null, key: 'ask', route: 'default' });
  });

  test('a branch reading a decide step must cover its keys (checked at definition)', () => {
    expect(() =>
      defineJob({
        key: 'toy.uncovered',
        input: z.object({}),
        output: z.unknown(),
        steps: (s) =>
          s.add('pick', lights({ choice: 'movie', confidence: 1 }, { asks: 0 })).add(
            'act',
            branch({
              on: { decided: 'pick' },
              routes: { movie: (r) => r.add('a', step({ run: () => 1 })), dim: (r) => r.add('b', step({ run: () => 2 })) },
            }),
          ),
      }),
    ).toThrow(/may take ask/);
  });

  test('a key with no route fails the run (RouteMissingError)', async () => {
    const job = defineJob({
      key: 'toy.missing',
      input: z.object({ k: z.string() }),
      output: z.unknown(),
      steps: (s) =>
        s.add(
          'act',
          branch({
            on: ({ input }) => input.k as 'a' | 'b',
            routes: { a: (r) => r.add('x', step({ run: () => 1 })), b: (r) => r.add('y', step({ run: () => 2 })) },
          }),
        ),
    });
    const h = await harness(job, { k: 'c' });
    expect(await h.advance()).toBe('failed');
    expect((await h.store.getRun(h.runId)).error?.type).toBe('RouteMissingError');
  });
});

describe('loop, in-run (J-3 §1.5.1)', () => {
  const refineJob = (bodyRuns: { n: number }, failOnce = { left: 0 }, max = 5, onMax: 'stop' | 'fail' = 'stop') =>
    defineJob({
      key: 'toy.refine',
      input: z.object({ start: z.number() }),
      output: z.unknown(),
      steps: (s) =>
        s.add(
          'refine',
          loop({
            mode: 'in-run',
            state: z.number(),
            start: ({ input }) => input.start,
            body: (b) =>
              b.step({
                retry: { initialIntervalMs: 1, backoffCoefficient: 1, maximumAttempts: 3 },
                run: async ({ state, remember }) => {
                  bodyRuns.n++;
                  const next = await remember('improve', async () => state + 10);
                  if (next === 30 && failOnce.left-- > 0) throw new Error('flaky');
                  return next;
                },
              }),
            until: (score) => score >= 30,
            max,
            onMax,
          }),
        ),
    });

  test('repeats until the condition holds; a retry replays the finished iterations', async () => {
    const runs = { n: 0 };
    const h = await harness(refineJob(runs, { left: 1 }), { start: 0 });
    expect(await h.advance()).toBe('completed');
    expect(await h.output('refine')).toEqual({ state: 30, iterations: 3, exit: 'until' });
    // Iterations 1 and 2 ran once each; the third twice (its first try failed after its call was recorded).
    expect(runs.n).toBe(4);
    const ids = (await h.store.callsOf(h.runId, 'refine')).map((c) => c.callId);
    expect(ids).toEqual(['refine#1/improve', 'refine#1', 'refine#2/improve', 'refine#2', 'refine#3/improve', 'refine#3']);
  });

  test('max ends the loop, or fails it with onMax fail', async () => {
    const stop = await harness(refineJob({ n: 0 }, undefined, 2), { start: 0 });
    await stop.advance();
    expect(await stop.output('refine')).toEqual({ state: 20, iterations: 2, exit: 'max' });
    const fail = await harness(refineJob({ n: 0 }, undefined, 2, 'fail'), { start: 0 });
    expect(await fail.advance()).toBe('failed');
  });

  test('chain is designed, not built: refused by name', () => {
    expect(() =>
      loop({ mode: 'chain', state: z.number(), start: () => 0, body: (b) => b.step({ run: () => 1 }), until: () => true, max: 2 }),
    ).toThrow(/not built yet/);
  });
});

describe('profiles (J-3 §1.6)', () => {
  test('a profile gives a job its limits and collision; chat-turn rejects a second open turn', async () => {
    const job = defineJob({
      key: 'toy.turn',
      profile: 'chat-turn',
      input: z.object({}),
      output: z.number(),
      steps: (s) => s.add('reply', step({ run: () => 1 })),
    });
    expect(job.limits).toEqual(JOB_PROFILES['chat-turn'].limits);
    expect(job.collision).toBe('reject');
    const store = new MemoryJobStore();
    const registry = createRegistry([job]);
    const req = { jobKey: job.key, input: {}, tenantId: TENANT, trigger: 'eval' as const, requestedBy: null, budget: { maxItems: 1 }, dedupeKey: 'chat-1' };
    await startRun({ registry, store }, req);
    await expect(startRun({ registry, store }, req)).rejects.toBeInstanceOf(RunCollisionError);
  });

  test('the process’s spend ceiling caps every start’s maxUsd, a start naming none included (J-3 §1.7)', async () => {
    const job = defineJob({
      key: 'toy.ceiling',
      input: z.object({}),
      output: z.number(),
      steps: (s) => s.add('one', step({ run: () => 1 })),
    });
    const registry = createRegistry([job], { maxUsdPerRun: 2 });
    const { resolveBudget } = await import('../host/budget.ts');
    const { startSystemRun } = await import('../host/system-start.ts');
    const now = new Date();
    const budget = (asked: { maxItems: number; maxUsd?: number }) =>
      resolveBudget(job, asked, { now, ceiling: false, maxUsdPerRun: registry.maxUsdPerRun as number }).maxUsd;
    expect(budget({ maxItems: 1, maxUsd: 9 })).toBe(2);
    expect(budget({ maxItems: 1 })).toBe(2);
    expect(budget({ maxItems: 1, maxUsd: 0.5 })).toBe(0.5);
    // The system start passes the registry's ceiling to the rule.
    const store = new MemoryJobStore();
    const { run } = await startSystemRun(
      { registry, store, executor: { submit: async () => {} }, clock: fakeClock(), events: recordingSink(), warn: () => {} },
      { jobKey: job.key, input: {}, tenantId: TENANT, trigger: 'eval', requestedBy: null, budget: { maxItems: 1, maxUsd: 9 } },
    );
    expect(run.budget.maxUsd).toBe(2);
    expect(() => createRegistry([job], { maxUsdPerRun: 0 })).toThrow(JobDefinitionError);
  });

  test('a profile is not in the version hash', () => {
    const make = (profile?: 'task' | 'routine') =>
      defineJob({
        key: 'toy.profiled',
        ...(profile ? { profile } : {}),
        input: z.object({}),
        output: z.number(),
        steps: (s) => s.add('one', step({ run: () => 1 })),
      });
    expect(make('task').version).toBe(make('routine').version);
    expect(make().version).toBe(make('task').version);
  });
});
