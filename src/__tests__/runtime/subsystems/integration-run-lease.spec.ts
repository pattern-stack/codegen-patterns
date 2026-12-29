/**
 * SYNC-LOCK-1 without a database: the bodies of the refusals, the memory recorder's one open run for a subscription, and
 * the silence a source may keep reaching the runner under Nest. The lease itself is tested on Postgres
 * (`test/scaffold/tests/sync-lock*.test.ts`).
 */
import 'reflect-metadata';
import { describe, it, expect } from 'bun:test';
import { Test } from '@nestjs/testing';
import { errorBody } from '../../../../runtime/errors';
import { knownErrorAnswer } from '../../../../runtime/known-errors';
import { AccessModule } from '../../../../runtime/nest-access.module';
import { ExecuteIntegrationUseCase } from '../../../../runtime/subsystems/integration/execute-integration.use-case';
import { MemoryRunRecorder } from '../../../../runtime/subsystems/integration/integration-run-recorder.memory-backend';
import {
  IntegrationAlreadyRunningError,
  IntegrationSubscriptionLockedError,
  IntegrationRunLostError,
} from '../../../../runtime/subsystems/integration/integration-errors';
import { IntegrationModule } from '../../../../runtime/subsystems/integration/integration.module';
import { INTEGRATION_CHANGE_SOURCE, INTEGRATION_SINK } from '../../../../runtime/subsystems/integration/integration.tokens';
import { DrizzleIntegrationRunRecorder } from '../../../../runtime/subsystems/integration/integration-run-recorder.drizzle-backend';
import { getLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';

const START = { subscriptionId: 'sub-1', direction: 'inbound', action: 'poll' } as const;
const END = { status: 'success', recordsFound: 0, recordsProcessed: 0, cursorAfter: null, durationMs: 1 } as const;
const noCursor = async () => null;

describe('the 409s of a second run and a lost one', () => {
  it('the body names the run and when it started, on both targets', () => {
    const err = new IntegrationAlreadyRunningError('sub-1', { id: 'run-1', startedAt: new Date('2026-01-01T00:00:00Z') });
    const body = {
      statusCode: 409,
      error: 'Conflict',
      code: 'integration_already_running',
      runId: 'run-1',
      startedAt: '2026-01-01T00:00:00.000Z',
      message: "integration subscription 'sub-1' is already being synced: run 'run-1', started 2026-01-01T00:00:00.000Z",
    };
    // What a Hono app answers with and what Nest's filter sends are built from these two.
    expect(errorBody(err)).toEqual(body as never);
    expect(knownErrorAnswer(err)).toMatchObject({ status: 409, body });
  });

  it('a lost run has its own code', () => {
    expect(errorBody(new IntegrationRunLostError('run-1'))).toMatchObject({ statusCode: 409, code: 'integration_run_lost' });
  });

  it('a start that could not get its lock is not "already running": its own class and code, and a warning', async () => {
    const warnings: string[] = [];
    const factory = getLoggerFactory();
    setLoggerFactory(() => ({ debug() {}, log() {}, error() {}, warn: (message) => warnings.push(String(message)) }));
    try {
      const busy = { transaction: async () => Promise.reject(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })) };
      const refused = await new DrizzleIntegrationRunRecorder(busy as never).startRun(START, noCursor).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(IntegrationSubscriptionLockedError);
      expect(refused).not.toBeInstanceOf(IntegrationAlreadyRunningError);
      expect(errorBody(refused as IntegrationSubscriptionLockedError)).toMatchObject({ statusCode: 409, code: 'integration_subscription_locked' });
      expect(warnings).toEqual([(refused as Error).message]);
    } finally {
      setLoggerFactory(factory);
    }
  });
});

describe('MemoryRunRecorder: one open run for a subscription', () => {
  it('refuses a second start until the first has ended, two at once too', async () => {
    const recorder = new MemoryRunRecorder();
    const [first, second] = await Promise.allSettled([recorder.startRun(START, noCursor), recorder.startRun(START, noCursor)]);
    expect([first.status, second.status]).toEqual(['fulfilled', 'rejected']);
    expect((second as PromiseRejectedResult).reason).toBeInstanceOf(IntegrationAlreadyRunningError);
    await recorder.startRun({ ...START, subscriptionId: 'sub-2' }, noCursor);

    const { id } = (first as PromiseFulfilledResult<{ id: string }>).value;
    await recorder.completeRun(id, END);
    await recorder.startRun(START, noCursor);
  });

  it('a closed run takes no log row, is not renewed and is not closed again', async () => {
    const recorder = new MemoryRunRecorder();
    const { id } = await recorder.startRun(START, noCursor);
    expect(await recorder.renewRun(id)).toBe(true);
    await recorder.completeRun(id, END);

    expect(await recorder.renewRun(id)).toBe(false);
    const item = { integrationRunId: id, entityType: 'o', externalId: 'e', operation: 'noop', status: 'success', changedFields: {} } as const;
    await expect(recorder.recordItem(item)).rejects.toBeInstanceOf(IntegrationRunLostError);
    await expect(recorder.completeRun(id, END)).rejects.toBeInstanceOf(IntegrationRunLostError);
  });
});

describe('MemoryRunRecorder: the cursor is saved with the close', () => {
  it('a closed run saves nothing, and a save that fails leaves the run open', async () => {
    const recorder = new MemoryRunRecorder();
    const { id } = await recorder.startRun(START, noCursor);
    await expect(recorder.completeRun(id, END, () => Promise.reject(new Error('gone')))).rejects.toThrow('gone');
    expect(recorder.runs.get(id)!.status).toBe('running');

    await recorder.completeRun(id, END);
    let saves = 0;
    await expect(recorder.completeRun(id, END, async () => void saves++)).rejects.toBeInstanceOf(IntegrationRunLostError);
    expect(saves).toBe(0);
  });
});

describe('`silentSourceMinutes` under Nest', () => {
  it('reaches the use case from IntegrationModule.forRoot, and is 15 when left out', async () => {
    for (const [options, minutes] of [[{ silentSourceMinutes: 45 }, 45], [{}, 15]] as const) {
      const moduleRef = await Test.createTestingModule({
        imports: [
          AccessModule.forRoot({ source: 'config', grants: { system: {} }, defaultRole: null, tenants: false, routed: [] }),
          IntegrationModule.forRoot({ backend: 'memory', ...options }),
        ],
        providers: [
          { provide: INTEGRATION_CHANGE_SOURCE, useValue: {} },
          { provide: INTEGRATION_SINK, useValue: { compares: {}, upsertByExternalId: async () => null, softDeleteByExternalId: async () => null } },
          ExecuteIntegrationUseCase,
        ],
      }).compile();
      expect(moduleRef.get(ExecuteIntegrationUseCase)['silentSourceMinutes' as never]).toBe(minutes as never);
    }
  });
});
