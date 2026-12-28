/**
 * SYNC-LOCK-1: the runs in hand, which stopping the app ends, on the memory backends. The real processes (SIGTERM, a
 * job's step, a request) are `test/scaffold/tests/sync-stop.test.ts` and the pattern-stack and Hono smokes.
 */
import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import { Global } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { testAccess } from '../../../../runtime/access/testing';
import { errorBody } from '../../../../runtime/errors';
import { DeepEqualDiffer } from '../../../../runtime/subsystems/integration/deep-equal.differ';
import type { Change } from '../../../../runtime/subsystems/integration/integration-change-source.protocol';
import { MemoryCursorStore } from '../../../../runtime/subsystems/integration/integration-cursor-store.memory-backend';
import { AppIsStoppingError } from '../../../../runtime/subsystems/integration/integration-errors';
import { MemoryRunRecorder } from '../../../../runtime/subsystems/integration/integration-run-recorder.memory-backend';
import { IntegrationRunner } from '../../../../runtime/subsystems/integration/integration-runner';
import { IntegrationModule } from '../../../../runtime/subsystems/integration/integration.module';
import { INTEGRATION_RUNS_IN_HAND } from '../../../../runtime/subsystems/integration/integration.tokens';
import { RunsInHand } from '../../../../runtime/subsystems/integration/runs-in-hand';

// `name` is what the differ compares (the sink's `compares`): the external id is the record's identity.
type Row = { externalId: string; name: string };
const change = (externalId: string, at: number): Change<Row> => ({ externalId, operation: 'created', record: { externalId, name: externalId }, cursor: { at }, source: 'poll' });

/** A runner over three records, and what was done with them. `asked` is called where the test stops the app. */
function setUp(
  on: { claimed?: (runs: RunsInHand) => void; write?: (runs: RunsInHand, id: string) => void; give?: (runs: RunsInHand, at: number) => void } = {},
) {
  const runs = new RunsInHand();
  const recorder = new MemoryRunRecorder();
  const start = recorder.startRun.bind(recorder);
  recorder.startRun = async (...args) => {
    const claim = await start(...args);
    on.claimed?.(runs);
    return claim;
  };
  const cursors = new MemoryCursorStore();
  const given: number[] = [];
  const written: string[] = [];
  const runner = new IntegrationRunner<Row>({
    access: testAccess(),
    runs,
    recorder,
    cursors,
    differ: new DeepEqualDiffer<Row>(),
    source: {
      label: 'rows',
      async *listChanges() {
        for (const at of [1, 2, 3]) {
          given.push(at);
          on.give?.(runs, at);
          yield change(`r-${at}`, at);
        }
      },
    },
    sink: {
      compares: { externalId: 'not_compared', name: 'value' },
      findByExternalId: async () => null,
      upsertByExternalId: async (_userId, record) => {
        written.push(record.externalId);
        on.write?.(runs, record.externalId);
        return { id: record.externalId, saved: record };
      },
      softDeleteByExternalId: async () => null,
    },
  });
  const run = () =>
    runner.execute({ subscription: { id: 's-1', domain: 'row' }, userId: 'u', provider: 'p', direction: 'inbound', action: 'poll', tenantId: null });
  /** The error of a run that the stop ends. */
  const stopped = () =>
    run().then(
      (result) => {
        throw new Error(`the run was returned, ${result.status}`);
      },
      (error: unknown) => error as AppIsStoppingError,
    );
  return { runs, recorder, cursors, given, written, run, stopped };
}

describe('the runs in hand (SYNC-LOCK-1)', () => {
  it('asked during a record: the record finishes, the source is asked for no other, and the run is closed', async () => {
    const t = setUp({ write: (runs, id) => id === 'r-2' && runs.ask() });
    const thrown = await t.stopped();
    expect([t.written, t.given]).toEqual([['r-1', 'r-2'], [1, 2]]);
    // The run is closed first, and then thrown, with its id, as the error that says the process is stopping.
    const [run] = t.recorder.getRunsForSubscription('s-1');
    expect(run).toMatchObject({ status: 'failed', error: 'stopped: the app is stopping', recordsFound: 2, recordsProcessed: 2 });
    expect(thrown.processStopping).toBe(true);
    expect(errorBody(thrown)).toMatchObject({ statusCode: 409, code: 'app_is_stopping', runId: run!.id });
    // The cursor a broken source gets: before the last time settled, which a record not yet read may share.
    expect(await t.cursors.get('s-1', null)).toEqual({ at: 1 });
  });

  it('asked while the run waits for its source: the record it then gives is left for the next run', async () => {
    const t = setUp({ give: (runs, at) => at === 2 && runs.ask() });
    await t.stopped();
    expect(t.written).toEqual(['r-1']);
    expect(t.recorder.getRunsForSubscription('s-1')[0]).toMatchObject({ status: 'failed', recordsFound: 1, recordsProcessed: 1 });
  });

  it('asked between the claim and the first question: the source is not asked at all', async () => {
    const t = setUp({ claimed: (runs) => runs.ask() });
    await t.stopped();
    expect([t.given, t.written]).toEqual([[], []]);
    expect(t.recorder.getRunsForSubscription('s-1')[0]).toMatchObject({ status: 'failed', recordsFound: 0 });
  });

  it('stop waits for the run in hand, and from then on a run is refused and none is opened', async () => {
    let stopped: Promise<void> | undefined;
    let over = false;
    const t = setUp({ write: (runs, id) => id === 'r-1' && (stopped = runs.stop().then(() => void (over = true))) });
    // The stop is still waiting when the run's caller hears of it.
    expect(await t.run().then(() => 'returned', () => over)).toBe(false);
    await stopped;
    expect(over).toBe(true);
    const refused = await t.run().then(() => null, (err: unknown) => err);
    expect(refused).toBeInstanceOf(AppIsStoppingError);
    expect(errorBody(refused as AppIsStoppingError)).toMatchObject({ statusCode: 409, code: 'app_is_stopping' });
    expect(t.recorder.getRunsForSubscription('s-1')).toHaveLength(1);
  });

  it("Nest's module asks from `onModuleDestroy`, its first shutdown hook", async () => {
    const moduleRef = await Test.createTestingModule({ imports: [IntegrationModule.forRoot({ backend: 'memory' })] }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    const runs = moduleRef.get<RunsInHand>(INTEGRATION_RUNS_IN_HAND);
    expect(runs.asked).toBe(false);
    await app.close();
    expect(runs.asked).toBe(true);
  });

  // What `SUBSYSTEM_MODULES` puts first for this: the event bus's stop waits for its subscriber, which may be a sync.
  it('a module imported after Nest’s integration module stops with the runs already asked', async () => {
    const seen: boolean[] = [];
    class Bus {
      constructor(private readonly runs: RunsInHand) {}
      onModuleDestroy() {
        seen.push(this.runs.asked);
      }
    }
    class BusModule {}
    Global()(BusModule);
    const bus = { provide: Bus, useFactory: (runs: RunsInHand) => new Bus(runs), inject: [INTEGRATION_RUNS_IN_HAND] };
    const moduleRef = await Test.createTestingModule({
      imports: [IntegrationModule.forRoot({ backend: 'memory' }), { module: BusModule, providers: [bus] }],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    await app.close();
    expect(seen).toEqual([true]);
  });
});
