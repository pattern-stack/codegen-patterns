/**
 * The two starters (JOBS-3, J-1): `JobRunStarter` (framework-free, a pattern-stack app's) and Nest's `JobStarter` (an
 * adapter over `JobsService.startSystemRun`), both the package's one system start (`@pattern-stack/jobs/host`). Each
 * holds the run's tenant (every row of `runTenant`, ACCESS-2b-1), no submit in a
 * process that is no worker (its job code would run with no lease heartbeat), and a failed submit logged, not thrown
 * (the run exists; the sweep resubmits it). Nest's is built by the container `JobsEngineModule.forRoot` makes (review
 * #969: built by hand, the spec could not see that the container never handed it `JOBS_WORKER`).
 */
import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import { BadRequestException, Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createRegistry, defineJob, step, SYSTEM_TENANT, systemClock } from '@pattern-stack/jobs';
import { JOBS_EXECUTOR, JOBS_RUN_SCOPE, JOBS_STORE } from '@pattern-stack/jobs/nest';
import type { RunScope } from '@pattern-stack/jobs/ports';
import { MemoryJobStore } from '@pattern-stack/jobs/testing';
import { z } from 'zod';

import { testAccess } from '../../../../runtime/access/testing';
import { aboutUntenantedRow, enterRequest, NO_TENANT, requireRequester, StartedByNobodyError, systemActor, withNoRequester, withRequester } from '../../../../runtime/base-classes/tenant-context';
import { ACCESS, DRIZZLE } from '../../../../runtime/constants/tokens';
import { saysNonRetryable } from '../../../../runtime/errors';
import { knownErrorAnswer } from '../../../../runtime/known-errors';
import { BridgeOutboxDrainer } from '../../../../runtime/subsystems/bridge/bridge-outbox-drainer';
import { MemoryEventBus } from '../../../../runtime/subsystems/events/event-bus.memory-backend';
import { JobRunStarter, type JobStartOptions } from '../../../../runtime/subsystems/jobs/job-run-starter';
import { JobStarter } from '../../../../runtime/subsystems/jobs/job-starter';
import { JobsEngineModule } from '../../../../runtime/subsystems/jobs/jobs-engine.module';

const job = defineJob({
  key: 'toy.start',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  limits: { maxItems: 1, maxUsd: 1, maxCalls: 1, maxDurationMs: 60_000 },
  steps: (s) => s.add('ok', step({ run: () => ({ ok: true }) })),
});
const unlimited = defineJob({
  key: 'toy.unlimited',
  input: z.object({}),
  output: z.object({}),
  steps: (s) => s.add('ok', step({ run: () => ({}) })),
});

/** What an app gives every module: its database, and its access step. */
function appModule(tenants: boolean) {
  @Global()
  @Module({
    providers: [
      { provide: DRIZZLE, useValue: {} },
      { provide: ACCESS, useValue: testAccess({ tenants }) },
    ],
    exports: [DRIZZLE, ACCESS],
  })
  class FakeAppModule {}
  return FakeAppModule;
}

type Opts = { worker?: boolean; submitFails?: boolean; tenants?: boolean };
type Starter = Pick<JobRunStarter, 'start'>;

function executorWith(opts: Opts) {
  const submitted: string[] = [];
  const executor = {
    async submit(runId: string) {
      if (opts.submitFails) throw new Error('connection reset');
      submitted.push(runId);
    },
    async start() {},
    async stop() {},
  };
  return { executor, submitted };
}

const STARTERS: Record<string, (opts: Opts) => Promise<{ starter: Starter; submitted: string[] }>> = {
  JobRunStarter: async (opts) => {
    const { executor, submitted } = executorWith(opts);
    const starter = new JobRunStarter({
      access: testAccess({ tenants: opts.tenants ?? false }),
      registry: createRegistry([job, unlimited]),
      store: new MemoryJobStore(),
      executor: executor as never,
      tables: {} as never,
      clock: systemClock,
      events: { emit: () => undefined },
      worker: opts.worker,
    });
    return { starter, submitted };
  },
  'JobStarter (from JobsEngineModule.forRoot)': async (opts) => {
    const { executor, submitted } = executorWith(opts);
    const moduleRef = await Test.createTestingModule({
      imports: [appModule(opts.tenants ?? false), JobsEngineModule.forRoot({ definitions: [job, unlimited], worker: opts.worker ?? true })],
    })
      .overrideProvider(JOBS_STORE)
      .useValue(new MemoryJobStore())
      .overrideProvider(JOBS_EXECUTOR)
      .useValue(executor)
      .compile();
    return { starter: moduleRef.get(JobStarter), submitted };
  },
};

const requester = (tenantId: string | null) => ({
  userId: 'u-1',
  organizationId: null,
  tenantId,
  scope: 'user' as const,
});

for (const [name, starterWith] of Object.entries(STARTERS)) {
  describe(`${name} — who started the run`, () => {
    const startedBy = async (as: <T>(fn: () => Promise<T>) => Promise<T>, options: JobStartOptions = {}) => {
      const { starter } = await starterWith({});
      return (await as(() => starter.start('toy.start', {}, { tenantId: 't-1', ...options }))).run.requestedBy;
    };
    const ann: Parameters<typeof startedBy>[0] = (fn) => withRequester({ ...requester('t-1'), userId: 'ann' }, fn);

    it('records who is really there when they act as somebody else', async () => {
      const as = (more: { actedBy?: string; userId?: string }) => (fn: Parameters<typeof ann>[0]) => withRequester({ ...requester('t-1'), userId: 'bob', ...more }, fn);
      expect(await startedBy(as({ actedBy: 'admin' }))).toBe('admin');
      expect(await startedBy(as({ actedBy: 'admin' }), { requestedBy: 'cat' })).toBe('cat');
      // The app's own work inside an admin's request is still that admin's.
      expect(await startedBy((fn) => withRequester({ ...requester('t-1'), userId: 'ann', actedBy: 'admin' }, () => withRequester(systemActor('t-1'), fn)))).toBe('admin');
    });

    it('what the caller passes, else the person signed in, else nobody', async () => {
      expect(await startedBy(ann)).toBe('ann');
      expect(await startedBy(ann, { requestedBy: 'bob' })).toBe('bob');
      expect(await startedBy(ann, { requestedBy: null })).toBeNull();
      expect(await startedBy((fn) => withNoRequester(fn))).toBeNull();
      expect(await startedBy((fn) => withNoRequester(fn), { requestedBy: 'bob' })).toBe('bob');
    });

    it("the app's own work and a key with a role are no person", async () => {
      expect(await startedBy((fn) => withRequester(systemActor('t-1'), fn))).toBeNull();
      expect(await startedBy((fn) => withRequester({ userId: 'system' }, fn))).toBeNull();
      expect(await startedBy((fn) => withRequester({ roles: ['exporter'], tenantId: 't-1' }, fn))).toBeNull();
    });
  });

  describe(`${name} — the run tenant`, () => {
    it("the caller's tenant wins", async () => {
      const { starter } = await starterWith({});
      const { run } = await withRequester(requester('t-ambient'), () => starter.start('toy.start', {}, { tenantId: 't-1' }));
      expect(run.tenantId).toBe('t-1');
    });

    it("omitted, the ambient requester's tenant — a start inside a tenant's request stays in its partition", async () => {
      const { starter } = await starterWith({});
      const { run } = await withRequester(requester('t-ambient'), () => starter.start('toy.start', {}));
      expect(run.tenantId).toBe('t-ambient');
    });

    it('null is a value the caller says: the rows that belong to no tenant, in an app with tenants too', async () => {
      for (const tenants of [false, true]) {
        const { starter } = await starterWith({ tenants });
        const start = () => starter.start('toy.start', {}, { tenantId: null });
        expect((await withRequester(requester('t-ambient'), start)).run.tenantId).toBe(SYSTEM_TENANT);
        expect((await withRequester(requester(null), () => starter.start('toy.start', {}))).run.tenantId).toBe(SYSTEM_TENANT);
      }
    });

    it('somebody named none, in an app with no tenant-scoped entity: SYSTEM_TENANT, there is nothing to say', async () => {
      const { starter } = await starterWith({});
      expect((await withRequester({ userId: 'u' }, () => starter.start('toy.start', {}))).run.tenantId).toBe(SYSTEM_TENANT);
      expect((await withRequester(systemActor(undefined), () => starter.start('toy.start', {}))).run.tenantId).toBe(SYSTEM_TENANT);
      expect((await starter.start('toy.start', {}, { tenantId: NO_TENANT })).run.tenantId).toBe(SYSTEM_TENANT);
    });

    it('somebody named none, in an app that has tenants: refused, naming the job, and no run is made', async () => {
      const { starter, submitted } = await starterWith({ tenants: true });
      const refused = "job 'toy.start' was started with no tenant, and whoever is asking names none here";
      // Somebody who named no workspace, and a job or a handler that has none itself.
      await expect(withRequester({ userId: 'u' }, () => starter.start('toy.start', {}))).rejects.toThrow(refused);
      await expect(withRequester(systemActor(undefined), () => starter.start('toy.start', {}))).rejects.toThrow(refused);
      expect(submitted).toEqual([]);
    });

    // A run does what `system` may do, so a public route that starts one hands a stranger the app's own rights.
    describe('nobody is signed in', () => {
      const NOBODY: Array<[string, <T>(fn: () => Promise<T>) => Promise<T>]> = [
        ['a script, or a public route', (fn) => withNoRequester(fn)],
        ['a request whose boundary set a requester that names nobody', (fn) => withRequester({ roles: [] }, fn)],
        // The tenant came with the request (its host, say), and not from the code that starts the job.
        ['a public route behind a step that sets the tenant', (fn) => withRequester({ tenantId: 't-host' }, fn)],
      ];

      for (const [who, as] of NOBODY) {
        it(`${who}: refused, with or without tenants in the app, and no run is made`, async () => {
          for (const tenants of [true, false]) {
            const { starter, submitted } = await starterWith({ tenants });
            const refused = await as(() => starter.start('toy.start', {})).then(() => null, (err: unknown) => err);
            expect(refused).toBeInstanceOf(StartedByNobodyError);
            const { message } = refused as Error;
            expect(message).toContain("job 'toy.start' was started with nobody signed in");
            expect(message).toContain(tenants ? 'start(…, { tenantId }), or start(…, { tenantId: null }) for rows that belong to none (only an entity with \'tenant_scoped: { nullable: true }\' has any).' : 'start(…, { tenantId: null })');
            expect(submitted).toEqual([]);
          }
        });

        it(`${who}: it goes on when the start names the tenant`, async () => {
          for (const tenants of [true, false]) {
            const { starter } = await starterWith({ tenants });
            expect((await as(() => starter.start('toy.start', {}, { tenantId: 't-1' }))).run.tenantId).toBe('t-1');
            expect((await as(() => starter.start('toy.start', {}, { tenantId: null }))).run.tenantId).toBe(SYSTEM_TENANT);
          }
        });
      }

      it('a key with a role and no person is somebody, by the rule `require` uses: it starts a job in its tenant', async () => {
        for (const tenants of [true, false]) {
          const { starter } = await starterWith({ tenants });
          const asKey = () => starter.start('toy.start', {});
          expect((await withRequester({ roles: ['exporter'], tenantId: 't-1' }, asKey)).run.tenantId).toBe('t-1');
        }
      });

      it("it is the app's mistake: never a visitor's 400, and not worth retrying", async () => {
        const { starter } = await starterWith({ tenants: true });
        for (const [, as] of NOBODY) {
          const err = await as(async () => {
            const thrown = await starter.start('toy.start', {}).then(() => null, (e: unknown) => e);
            expect(knownErrorAnswer(thrown)).toBeNull();
            return thrown;
          });
          expect(saysNonRetryable(err)).toBe(true);
        }
      });
    });

    it("what nobody asked for goes on: a schedule's tick, and the trigger of an event, an anonymous request's too, because the bridge names a tenant", async () => {
      for (const tenants of [true, false]) {
        const { starter } = await starterWith({ tenants });
        const bus = new MemoryEventBus(testAccess(), { backend: 'memory', multiTenant: true });
        await bus.materializeScheduledEvent({ type: 'rates_due', slotKey: 'schedule:rates_due/0', slotStart: new Date(0), pool: 'events_inbound', direction: 'inbound' });
        const written = { id: 'e-1', type: 'rates_due', aggregateId: 'r-1', aggregateType: 'rate', payload: {}, occurredAt: new Date() };
        // What an anonymous request writes, in the tenant its host names; and a row of an entity that has none.
        await withRequester({ tenantId: 't-host' }, () => bus.publish(written));
        await withNoRequester(() => aboutUntenantedRow(() => bus.publish(written)));
        await bus.publish({ ...written, metadata: { tenantId: 't-1' } });
        const started: string[] = [];
        const jobs = {
          has: () => true,
          // Without the event's transaction, so the run is made in the memory store.
          start: async (key: string, input: unknown, options: JobStartOptions) => {
            const made = await starter.start(key, input, options);
            started.push(made.run.tenantId);
            return made;
          },
        };
        const failed: unknown[] = [];
        const ledger = { claimDelivery: async () => 'd-1', markDelivered: async () => {}, markFailed: async (_id: string, error: unknown) => void failed.push(error), markSkipped: async () => {} };
        const drainer = new BridgeOutboxDrainer(jobs, ledger as never, { rates_due: [{ triggerId: 'toy.start#0', jobKey: 'toy.start', map: () => ({}) }] } as never);
        const tx = { transaction: (fn: (tx: object) => unknown) => fn({}) };
        for (const event of bus.publishedEvents) {
          await withNoRequester(() => drainer.processEvent(event, tx as never));
        }
        expect(failed).toEqual([]);
        expect(started).toEqual([tenants ? NO_TENANT : SYSTEM_TENANT, 't-host', SYSTEM_TENANT, 't-1']);
      }
    });

    it("a person who named no workspace is told so", async () => {
      const { starter } = await starterWith({ tenants: true });
      const answer = () => starter.start('toy.start', {}).then(() => 'started', (err: unknown) => knownErrorAnswer(err)?.body ?? 'a crash');
      expect(await enterRequest({ userId: 'u' }, answer)).toMatchObject({ statusCode: 400, code: 'workspace_required' });
    });

    it("a step hands on its own run's word: null stays null, and none stays none", async () => {
      const { starter } = await starterWith({ tenants: true });
      expect((await starter.start('toy.start', {}, { tenantId: SYSTEM_TENANT })).run.tenantId).toBe(SYSTEM_TENANT);
      expect((await starter.start('toy.start', {}, { tenantId: NO_TENANT })).run.tenantId).toBe(NO_TENANT);
    });
  });

  describe(`${name} — submit`, () => {
    it('a worker process submits the run to its executor', async () => {
      const { starter, submitted } = await starterWith({ worker: true });
      const { run } = await starter.start('toy.start', {}, { tenantId: null });
      expect(submitted).toEqual([run.id]);
    });

    it("a process that is no worker does not submit: the worker's sweep takes the run", async () => {
      const { starter, submitted } = await starterWith({ worker: false });
      const { run } = await starter.start('toy.start', {}, { tenantId: null });
      expect(run.status).toBe('pending');
      expect(submitted).toEqual([]);
    });

    it('a failed submit is not thrown: the run was created, and the sweep resubmits it', async () => {
      const { starter } = await starterWith({ worker: true, submitFails: true });
      const { run, created } = await starter.start('toy.start', {}, { tenantId: null });
      expect(created).toBe(true);
      expect(run.id).toBeTruthy();
    });
  });
}

describe("the Nest host's run scope (ACCESS-2b-1)", () => {
  it("is built over the app's ACCESS: a run's code is `system`, in its tenant, with what the role holds", async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [appModule(true), JobsEngineModule.forRoot({ definitions: [job], worker: false })],
    })
      .overrideProvider(JOBS_STORE)
      .useValue(new MemoryJobStore())
      .compile();
    const scope = moduleRef.get<RunScope>(JOBS_RUN_SCOPE);
    const who = await scope({ runId: 'r', tenantId: 't-1', jobKey: 'toy.start' }, async () => requireRequester());
    expect(who).toEqual({ ...systemActor('t-1'), grants: new Map() });
  });

  it('an app that never gave it ACCESS does not boot', async () => {
    @Global()
    @Module({ providers: [{ provide: DRIZZLE, useValue: {} }], exports: [DRIZZLE] })
    class NoAccessModule {}
    const boot = Test.createTestingModule({ imports: [NoAccessModule, JobsEngineModule.forRoot({ definitions: [job], worker: false })] }).compile();
    await expect(boot).rejects.toThrow(/ACCESS/);
  });
});

describe('the budget refusal, per host', () => {
  it("a job with no limits and no budget is Nest's 400 budget_required; the plain starter's is a JobBudgetError", async () => {
    const nest = await STARTERS['JobStarter (from JobsEngineModule.forRoot)']!({});
    await expect(nest.starter.start('toy.unlimited', {}, { tenantId: null })).rejects.toBeInstanceOf(BadRequestException);
    const plain = await STARTERS.JobRunStarter!({});
    await expect(plain.starter.start('toy.unlimited', {}, { tenantId: null })).rejects.toMatchObject({ name: 'JobBudgetError', code: 'budget_required' });
  });
});
