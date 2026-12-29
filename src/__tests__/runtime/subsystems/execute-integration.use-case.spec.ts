/**
 * Unit tests for ExecuteIntegrationUseCase (SYNC-5).
 *
 * Pure bun:test — no DI container, no Postgres. Constructs the orchestrator
 * by passing ports positionally (NestJS decorator injection is not engaged
 * in unit tests — we bypass it and wire dependencies directly). Covers the
 * acceptance list in issue #130:
 *
 *   - created / updated / deleted happy paths
 *   - noop emission when differ returns 'noop'
 *   - per-item failure does not fail the whole run; counts.failed increments
 *   - cursor advance on successful run
 *
 * Plus: a refused record stops the run with the cursor before it, and an
 * all-failed run leaves the cursor where it was (CURSOR-1); empty iterable
 * → 'no_changes'; source iterator throw still persists last-good cursor; deletion of a
 * missing record records as 'noop'.
 *
 * Loopback suppression moved out of the orchestrator in #226-5 — it now
 * lives in `createLoopbackMiddleware(store)` and is asserted in
 * `loopback.middleware.spec.ts`. The orchestrator no longer special-cases
 * echoes; tests here stop covering that branch.
 */
import 'reflect-metadata';
import { describe, it, expect, beforeEach } from 'bun:test';
import { Test } from '@nestjs/testing';
import { MemoryCursorStore } from '../../../../runtime/subsystems/integration/integration-cursor-store.memory-backend';
import { DeepEqualDiffer } from '../../../../runtime/subsystems/integration/deep-equal.differ';
import { RunsInHand } from '../../../../runtime/subsystems/integration/runs-in-hand';
import { ForbiddenError } from '../../../../runtime/errors';
import { getLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';
import { SinkComparesError, SubscriptionNotFoundError } from '../../../../runtime/subsystems/integration/integration-errors';
import { GivenUpError } from '../../../../runtime/given-up';
import { testAccess } from '../../../../runtime/access/testing';
import { SYSTEM_TENANT } from '@pattern-stack/jobs';
import { NO_TENANT, StartedByNobodyError, systemActor, tryGetRequester, withNoRequester, withRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { ExecuteIntegrationUseCase } from '../../../../runtime/subsystems/integration/execute-integration.use-case';
import { IntegrationRunner } from '../../../../runtime/subsystems/integration/integration-runner';
import { IntegrationModule } from '../../../../runtime/subsystems/integration/integration.module';
import { INTEGRATION_CHANGE_SOURCE, INTEGRATION_RUN_RECORDER, INTEGRATION_SINK } from '../../../../runtime/subsystems/integration/integration.tokens';
import { AccessModule } from '../../../../runtime/nest-access.module';
import type {
  Change,
  IChangeSource,
  IntegrationSubscriptionView,
} from '../../../../runtime/subsystems/integration/integration-change-source.protocol';
import type { IIntegrationChangeEmitter } from '../../../../runtime/subsystems/integration/integration-change-emitter.protocol';
import type { IIntegrationSink } from '../../../../runtime/subsystems/integration/integration-sink.protocol';
import type {
  IIntegrationRunRecorder,
  ReadCursor,
  SaveCursor,
  RecordItemInput,
  CompleteRunInput,
} from '../../../../runtime/subsystems/integration/integration-run-recorder.protocol';

// ─── Canonical shape for tests ──────────────────────────────────────────────

interface CanonicalOpp extends Record<string, unknown> {
  external_id: string;
  amount?: number;
  stageName?: string;
}

// ─── Inline fakes ───────────────────────────────────────────────────────────

class ArrayChangeSource implements IChangeSource<CanonicalOpp> {
  readonly label = 'test-array';
  readonly seenCursors: Array<unknown | null> = [];
  constructor(private readonly changes: Change<CanonicalOpp>[]) {}
  async *listChanges(
    _sub: IntegrationSubscriptionView,
    cursor: unknown | null,
  ): AintegrationIterable<Change<CanonicalOpp>> {
    this.seenCursors.push(cursor);
    for (const c of this.changes) yield c;
  }
}

class ThrowingChangeSource implements IChangeSource<CanonicalOpp> {
  readonly label = 'test-throw';
  constructor(
    private readonly initial: Change<CanonicalOpp>[],
    private readonly err: Error,
  ) {}
  async *listChanges(
    _sub: IntegrationSubscriptionView,
    _cursor: unknown | null,
  ): AintegrationIterable<Change<CanonicalOpp>> {
    for (const c of this.initial) yield c;
    throw this.err;
  }
}

class FakeSink implements IIntegrationSink<CanonicalOpp> {
  readonly compares = { external_id: 'not_compared', amount: 'value', stageName: 'value' } as const;
  readonly rows = new Map<string, CanonicalOpp>();
  /** External ids for which `upsertByExternalId` should throw. */
  failOn = new Set<string>();
  /** Records this run may not write: the sink's write throws an access refusal. */
  refuse = new Set<string>();
  /** Count of `upsertByExternalId` calls — lets tests assert reprojection. */
  upsertCalls = 0;
  /** Capability flag — `true` opts the sink into always-reproject on noop. */
  reprojectsOnNoop?: boolean;

  async findByExternalId(
    _userId: string,
    externalId: string,
  ): Promise<{ record: CanonicalOpp; deleted: null } | null> {
    const record = this.rows.get(externalId);
    return record === undefined ? null : { record, deleted: null };
  }

  async upsertByExternalId(
    _userId: string,
    record: CanonicalOpp,
    _provider: string,
  ): Promise<{ id: string; saved: CanonicalOpp }> {
    this.upsertCalls++;
    if (this.refuse.has(record.external_id)) throw new ForbiddenError(`may not write ${record.external_id}`);
    if (this.failOn.has(record.external_id)) {
      throw new Error(`sink boom for ${record.external_id}`);
    }
    const localId = `local-${record.external_id}`;
    this.rows.set(record.external_id, record);
    return { id: localId, saved: record };
  }

  async deleteByExternalId(
    _userId: string,
    externalId: string,
  ): Promise<{ id: string } | null> {
    if (!this.rows.has(externalId)) return null;
    this.rows.delete(externalId);
    return { id: `local-${externalId}` };
  }
}

class FakeRecorder implements IIntegrationRunRecorder {
  readonly starts: Array<{ runId: string; input: unknown }> = [];
  readonly items: RecordItemInput[] = [];
  readonly completions: Array<{ runId: string; input: CompleteRunInput }> = [];
  private nextId = 1;

  async startRun(input: Parameters<IIntegrationRunRecorder['startRun']>[0], readCursor: ReadCursor) {
    const cursorBefore = await readCursor();
    const id = `run-${this.nextId++}`;
    this.starts.push({ runId: id, input });
    return { id, cursorBefore };
  }

  async renewRun(): Promise<boolean> {
    return true;
  }

  transaction<R>(work: () => Promise<R>): Promise<R> {
    return work();
  }
  async recordItem(input: RecordItemInput): Promise<void> {
    this.items.push(input);
  }

  async completeRun(runId: string, input: CompleteRunInput, saveCursor?: SaveCursor): Promise<void> {
    await saveCursor?.();
    this.completions.push({ runId, input });
  }
}

// ─── Shared fixtures ────────────────────────────────────────────────────────

const SUB: IntegrationSubscriptionView = {
  id: 'sub-1',
  domain: 'opportunity',
  externalRef: null,
};

function makeInput(overrides: Partial<{
  tenantId: string | null;
  direction: 'inbound' | 'outbound';
  action: 'poll' | 'cdc' | 'webhook' | 'manual' | 'writeback';
}> = {}) {
  return {
    subscription: SUB,
    userId: 'user-1',
    provider: 'salesforce-crm',
    direction: 'inbound' as const,
    action: 'poll' as const,
    tenantId: null,
    ...overrides,
  };
}

function makeOrchestrator(
  source: IChangeSource<CanonicalOpp>,
  sink: IIntegrationSink<CanonicalOpp>,
  recorder: IIntegrationRunRecorder,
  cursors: MemoryCursorStore,
  emitter: IIntegrationChangeEmitter | null = null,
) {
  return new ExecuteIntegrationUseCase<CanonicalOpp>(
    source,
    cursors,
    new DeepEqualDiffer<CanonicalOpp>(),
    sink,
    recorder,
    testAccess({ tenants: true, grants: { system: { 'task.update': ['tenant'] } } }),
    new RunsInHand(),
    false,
    emitter,
  );
}

/** `execute`, called as a method. */
const bound = (runner: Pick<IntegrationRunner<CanonicalOpp>, 'execute'>) => ({
  execute: (input: Parameters<typeof runner.execute>[0]) => runner.execute(input),
});

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('ExecuteIntegrationUseCase', () => {
  let cursors: MemoryCursorStore;
  let sink: FakeSink;
  let recorder: FakeRecorder;

  beforeEach(() => {
    cursors = new MemoryCursorStore();
    sink = new FakeSink();
    recorder = new FakeRecorder();
  });

  describe('a sink the runner cannot compare with (SYNC-DIFF-1)', () => {
    const made = (compares: unknown) => () =>
      makeOrchestrator(new ArrayChangeSource([]), Object.assign(new FakeSink(), { compares }) as never, recorder, cursors);
    const wayOut = '`readonly compares = default<Entity>Compares;`';

    it('is refused when the runner is made, and names the sink and the way out', () => {
      for (const compares of [undefined, null]) {
        expect(made(compares)).toThrow(SinkComparesError);
        expect(made(compares)).toThrow(`FakeSink has no \`compares\``);
        expect(made(compares)).toThrow(wayOut);
      }
      expect(recorder.starts).toEqual([]);
    });

    it('is refused for a word there is no comparison for, and names the key', () => {
      for (const word of ['Value', 'toString', undefined]) {
        expect(made({ amount: word })).toThrow(SinkComparesError);
        expect(made({ amount: word })).toThrow(`FakeSink.compares.amount is '${word}', which is no comparison`);
        expect(made({ amount: word })).toThrow(wayOut);
      }
    });

    it('goes on at keys `compares` does not name, and tells of each once a run, with the sink and what to write', async () => {
      const warned: string[] = [];
      const before = getLoggerFactory();
      setLoggerFactory((context) => ({ ...before(context), warn: (message: unknown) => void warned.push(String(message)) }));
      const told = () => warned.filter((line) => line.startsWith('not in '));
      try {
        const record = (id: string, more: object) =>
          ({ externalId: id, operation: 'created', record: { external_id: id, amount: 1, ...more }, cursor: id }) as never;
        const source = new ArrayChangeSource([
          record('a', { nickname: 'x', threadId: 't', left: undefined }),
          record('b', { nickname: 'y', threadId: null }),
          record('c', { nickname: 'z', late: 1 }),
        ]);
        const orch = makeOrchestrator(source, new FakeSink(), recorder, cursors);
        expect(await orch.execute(makeInput())).toMatchObject({ status: 'success', recordsProcessed: 3 });
        const says = (keys: string) =>
          `not in FakeSink's \`compares\`: ${keys}. A change in these alone is not noticed: subscription=${makeInput().subscription.id}. ` +
          "Name each there: how it is compared if FakeSink writes it, `not_compared` if it doesn't. " +
          "FakeSink writes stageName, which the record doesn't have: is it there by another name?";
        expect(told()).toEqual([says('nickname, threadId'), says('late')]);
        // The next run says it again.
        await orch.execute(makeInput());
        expect(told()).toHaveLength(4);

        // A synced parent's key, beside the sink's local one; and nothing more to say where every column is given.
        const child = Object.assign(new FakeSink(), { compares: { external_id: 'not_compared', amount: 'value', accountId: 'not_compared', userId: 'if_empty' } });
        await makeOrchestrator(new ArrayChangeSource([record('a', { accountExternalId: 'x' })]), child as never, recorder, cursors).execute(makeInput());
        expect(told().at(-1)).toEndWith("if it doesn't. accountExternalId: the row's parent, which stays empty until `buildWrite` hands it on.");
      } finally {
        setLoggerFactory(before);
      }
    });
  });

  describe('empty iterable', () => {
    it('records no_changes and does not advance cursor', async () => {
      const source = new ArrayChangeSource([]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      const result = await orch.execute(makeInput());

      expect(result.status).toBe('no_changes');
      expect(result.recordsFound).toBe(0);
      expect(result.recordsProcessed).toBe(0);
      expect(result.cursorAfter).toBeNull();
      expect(await cursors.get(SUB.id)).toBeNull();
      expect(recorder.completions[0]?.input.status).toBe('no_changes');
      expect(recorder.items).toHaveLength(0);
    });
  });

  describe('created happy path', () => {
    it('upserts, records operation=created, advances cursor', async () => {
      const change: Change<CanonicalOpp> = {
        externalId: 'ext-1',
        operation: 'created',
        record: { external_id: 'ext-1', amount: 100, stageName: 'Prospecting' },
        cursor: { systemModstamp: '2026-04-21T13:00:00Z' },
        source: 'poll',
      };
      const source = new ArrayChangeSource([change]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      const result = await orch.execute(makeInput());

      expect(result.status).toBe('success');
      expect(result.recordsFound).toBe(1);
      expect(result.recordsProcessed).toBe(1);
      expect(result.recordsFailed).toBe(0);
      expect(result.cursorAfter).toEqual({
        systemModstamp: '2026-04-21T13:00:00Z',
      });
      expect(await cursors.get(SUB.id)).toEqual({
        systemModstamp: '2026-04-21T13:00:00Z',
      });
      expect(sink.rows.get('ext-1')).toEqual(change.record);
      expect(recorder.items).toHaveLength(1);
      expect(recorder.items[0].operation).toBe('created');
      expect(recorder.items[0].status).toBe('success');
      expect(recorder.items[0].localId).toBe('local-ext-1');
      // external_id is the record's identity: the sink names it not_compared, so it is never in changedFields.
      expect(recorder.items[0].changedFields).toEqual({
        amount: { from: null, to: 100 },
        stageName: { from: null, to: 'Prospecting' },
      });
    });
  });

  describe('updated happy path', () => {
    it('diffs, upserts, records operation=updated with changed_fields', async () => {
      sink.rows.set('ext-1', {
        external_id: 'ext-1',
        amount: 100,
        stageName: 'Prospecting',
      });
      const change: Change<CanonicalOpp> = {
        externalId: 'ext-1',
        operation: 'updated',
        record: {
          external_id: 'ext-1',
          amount: 120,
          stageName: 'Prospecting',
        },
        cursor: { systemModstamp: 'c2' },
        source: 'poll',
      };
      const source = new ArrayChangeSource([change]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput());

      expect(recorder.items[0].operation).toBe('updated');
      expect(recorder.items[0].changedFields).toEqual({
        amount: { from: 100, to: 120 },
      });
    });
  });

  describe('deleted happy path', () => {
    it('soft-deletes, records operation=deleted', async () => {
      sink.rows.set('ext-1', { external_id: 'ext-1', amount: 100 });
      const change: Change<CanonicalOpp> = {
        externalId: 'ext-1',
        operation: 'deleted',
        cursor: { systemModstamp: 'c3' },
        source: 'poll',
      };
      const source = new ArrayChangeSource([change]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput());

      expect(sink.rows.has('ext-1')).toBe(false);
      expect(recorder.items[0].operation).toBe('deleted');
      expect(recorder.items[0].localId).toBe('local-ext-1');
      expect(recorder.items[0].changedFields).toEqual({});
    });

    it('records noop when deleting a missing record', async () => {
      const change: Change<CanonicalOpp> = {
        externalId: 'missing',
        operation: 'deleted',
        cursor: { v: 1 },
        source: 'poll',
      };
      const source = new ArrayChangeSource([change]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput());

      expect(recorder.items[0].operation).toBe('noop');
      expect(recorder.items[0].localId).toBeNull();
    });
  });

  describe('a record the source could not say anything about (`unread`)', () => {
    // Named like a lost connection, which from the sink would stop the run: from the source it is that record's.
    const why = Object.assign(new Error('isDeleted broke'), { code: 'ECONNRESET' });
    const changes: Change<CanonicalOpp>[] = [
      { externalId: 'a', operation: 'unread', error: why, cursor: 1, source: 'poll' },
      { externalId: 'b', operation: 'updated', record: { external_id: 'b', amount: 2 }, cursor: 2, source: 'poll' },
    ];

    it('fails that record with its error, keeps its row, and writes the next one', async () => {
      sink.rows.set('a', { external_id: 'a', amount: 1 });
      const result = await makeOrchestrator(new ArrayChangeSource(changes), sink, recorder, cursors).execute(makeInput());

      expect(result).toMatchObject({ status: 'success', recordsFound: 2, recordsProcessed: 1, recordsFailed: 1 });
      expect(sink.rows.get('a')).toEqual({ external_id: 'a', amount: 1 });
      expect(sink.rows.get('b')).toEqual({ external_id: 'b', amount: 2 });
      expect(recorder.items.map((i) => [i.externalId, i.operation, i.status])).toEqual([
        ['a', 'updated', 'failed'],
        ['b', 'created', 'success'],
      ]);
      expect(recorder.items[0]!.error).toContain('isDeleted broke');
    });
  });

  describe('a source that lost its position', () => {
    const reading = (then: () => void): IChangeSource<CanonicalOpp> => ({
      label: 'lost',
      async *listChanges(_sub, cursor, run) {
        if (cursor !== null) return;
        run?.positionLost('410 gone');
        run?.positionLost('a second reason');
        yield { externalId: 'a', operation: 'updated', record: { external_id: 'a', amount: 1 }, cursor: 1, source: 'poll' };
        then();
      },
    });
    let lines: string[];
    const before = getLoggerFactory();
    const listening = async <R>(work: () => Promise<R>): Promise<R> => {
      lines = [];
      setLoggerFactory((context) => ({ ...before(context), warn: (m: unknown) => void lines.push(String(m)), error: () => {} }));
      try {
        return await work();
      } finally {
        setLoggerFactory(before);
      }
    };
    const lost = () => lines.filter((line) => line.includes('lost its position'));

    it('has the first reason on the result and one warning, and the next run has none', async () => {
      const orch = await listening(async () => makeOrchestrator(reading(() => {}), sink, recorder, cursors));
      const first = await listening(() => orch.execute(makeInput()));
      expect(first).toMatchObject({ status: 'success', positionLost: '410 gone' });
      expect(lost()).toEqual(['the source lost its position (410 gone), so everything is read again: subscription=sub-1.']);

      const next = await listening(() => orch.execute(makeInput()));
      expect(next).toMatchObject({ status: 'no_changes', positionLost: null });
      expect(lost()).toEqual([]);
    });

    it('says something of its own when the source gives no words', async () => {
      const source: IChangeSource<CanonicalOpp> = {
        label: 'lost',
        async *listChanges(_sub, _cursor, run) {
          run?.positionLost('');
        },
      };
      const orch = await listening(async () => makeOrchestrator(source, sink, recorder, cursors));
      const result = await listening(() => orch.execute(makeInput()));
      expect(result.positionLost).toBe('the source gave no reason');
    });

    it('keeps the reason as text a column can hold', async () => {
      const source: IChangeSource<CanonicalOpp> = {
        label: 'lost',
        async *listChanges(_sub, _cursor, run) {
          run?.positionLost('410\u0000gone');
        },
      };
      const orch = await listening(async () => makeOrchestrator(source, sink, recorder, cursors));
      const result = await listening(() => orch.execute(makeInput()));
      expect(result.positionLost).not.toContain('\u0000');
      expect(result.positionLost).toContain('gone');
    });

    it('keeps the reason on a run that then fails', async () => {
      const source = reading(() => {
        throw new Error('boom');
      });
      const orch = await listening(async () => makeOrchestrator(source, sink, recorder, cursors));
      const result = await listening(() => orch.execute(makeInput()));
      expect(result).toMatchObject({ status: 'failed', positionLost: '410 gone' });
    });
  });

  describe('noop emission', () => {
    it('records noop without calling upsert when differ returns noop', async () => {
      const existing: CanonicalOpp = {
        external_id: 'ext-1',
        amount: 100,
        stageName: 'Prospecting',
      };
      sink.rows.set('ext-1', existing);
      const change: Change<CanonicalOpp> = {
        externalId: 'ext-1',
        operation: 'updated',
        record: { ...existing },
        cursor: { v: 1 },
        source: 'poll',
      };
      const source = new ArrayChangeSource([change]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput());

      expect(recorder.items[0].operation).toBe('noop');
      expect(recorder.items[0].localId).toBeNull();
      expect(recorder.items[0].changedFields).toEqual({});
      // Sink.upsertByExternalId was not called — row in the map is the
      // pre-existing reference (the change-record copy would also equal,
      // but we assert `upsertByExternalId` did not run by checking the
      // map still points to `existing`).
      expect(sink.upsertCalls).toBe(0);
      expect(sink.rows.get('ext-1')).toBe(existing);
    });
  });

  describe('reprojectsOnNoop capability (#375)', () => {
    it('calls upsertByExternalId on a noop diff when the sink declares it', async () => {
      sink.reprojectsOnNoop = true;
      const existing: CanonicalOpp = {
        external_id: 'ext-1',
        amount: 100,
        stageName: 'Prospecting',
      };
      sink.rows.set('ext-1', existing);
      const change: Change<CanonicalOpp> = {
        externalId: 'ext-1',
        operation: 'updated',
        // Canonically identical → differ returns 'noop'. A custom-field-only
        // edit (EAV bag) looks exactly like this to the canonical differ.
        record: { ...existing },
        cursor: { v: 1 },
        source: 'poll',
      };
      const source = new ArrayChangeSource([change]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput());

      // The sink WAS called so it can reproject side data the differ can't see.
      expect(sink.upsertCalls).toBe(1);
      // Canonical state is unchanged → audit operation is still 'noop'...
      expect(recorder.items[0].operation).toBe('noop');
      expect(recorder.items[0].changedFields).toEqual({});
      // ...but the local id returned by the upsert is captured.
      expect(recorder.items[0].localId).toBe('local-ext-1');
    });

    it('still short-circuits on a noop diff when the sink does not declare it', async () => {
      // reprojectsOnNoop is undefined (absent) — byte-identical to today.
      const existing: CanonicalOpp = {
        external_id: 'ext-1',
        amount: 100,
        stageName: 'Prospecting',
      };
      sink.rows.set('ext-1', existing);
      const change: Change<CanonicalOpp> = {
        externalId: 'ext-1',
        operation: 'updated',
        record: { ...existing },
        cursor: { v: 1 },
        source: 'poll',
      };
      const source = new ArrayChangeSource([change]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput());

      expect(sink.upsertCalls).toBe(0);
      expect(recorder.items[0].operation).toBe('noop');
      expect(recorder.items[0].localId).toBeNull();
    });
  });

  describe('per-item failure', () => {
    it('failed item does not abort the run; counts.failed increments', async () => {
      sink.failOn.add('boom');
      const changes: Change<CanonicalOpp>[] = [
        {
          externalId: 'boom',
          operation: 'created',
          record: { external_id: 'boom', amount: 100 },
          cursor: { v: 1 },
          source: 'poll',
        },
        {
          externalId: 'ok',
          operation: 'created',
          record: { external_id: 'ok', amount: 200 },
          cursor: { v: 2 },
          source: 'poll',
        },
      ];
      const source = new ArrayChangeSource(changes);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      const result = await orch.execute(makeInput());

      expect(result.recordsFound).toBe(2);
      expect(result.recordsProcessed).toBe(1);
      expect(result.recordsFailed).toBe(1);
      expect(result.status).toBe('success');
      expect(await cursors.get(SUB.id)).toEqual({ v: 2 });

      const boomItem = recorder.items.find((i) => i.externalId === 'boom');
      const okItem = recorder.items.find((i) => i.externalId === 'ok');
      expect(boomItem?.status).toBe('failed');
      expect(boomItem?.error).toContain('sink boom for boom');
      expect(okItem?.status).toBe('success');
    });
  });

  describe('the cursor never passes a record the run had no right to skip (CURSOR-1)', () => {
    const at = (externalId: string, cursor: unknown): Change<CanonicalOpp> => ({
      externalId,
      operation: 'created',
      record: { external_id: externalId, amount: 1 },
      cursor,
      source: 'poll',
    });
    const run = (...changes: Change<CanonicalOpp>[]) =>
      makeOrchestrator(new ArrayChangeSource(changes), sink, recorder, cursors).execute(makeInput());

    it('every record failed: the run failed, and the cursor stays where it was', async () => {
      await cursors.put(SUB.id, { v: 0 });
      sink.failOn.add('a').add('b');
      const result = await run(at('a', { v: 1 }), at('b', { v: 2 }));

      expect(result.status).toBe('failed');
      expect(result.error).toContain('all 2 records failed');
      expect(result.recordsFailed).toBe(2);
      expect(result.recordsPassedOver).toBe(0);
      expect(result.cursorAfter).toEqual({ v: 0 });
      expect(await cursors.get(SUB.id)).toEqual({ v: 0 });
      expect(recorder.completions[0]?.input.cursorAfter).toEqual({ v: 0 });
    });

    it('so the next run, once the cause is gone, reads and writes the same records', async () => {
      sink.failOn.add('a').add('b');
      const source = new ArrayChangeSource([at('a', { v: 1 }), at('b', { v: 2 })]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput());
      sink.failOn.clear();
      const second = await orch.execute(makeInput());

      expect(source.seenCursors).toEqual([null, null]);
      expect(second.recordsProcessed).toBe(2);
      expect(await cursors.get(SUB.id)).toEqual({ v: 2 });
    });

    it('some failed: the run moves on, and says how many it passed over', async () => {
      sink.failOn.add('b').add('d');
      const result = await run(at('a', { v: 1 }), at('b', { v: 2 }), at('c', { v: 3 }), at('d', { v: 4 }));

      expect(result.status).toBe('success');
      expect(result.recordsFailed).toBe(2);
      expect(result.recordsPassedOver).toBe(2);
      expect(await cursors.get(SUB.id)).toEqual({ v: 4 });
    });

    it.each([
      ['first', ['x', 'a', 'b'], null, 0],
      ['in the middle', ['a', 'x', 'b'], { v: 1 }, 1],
      ['last', ['a', 'b', 'x'], { v: 2 }, 2],
    ] as const)('refused %s: the run stops there, with the cursor before it', async (_where, ids, cursor, written) => {
      sink.refuse.add('x');
      const result = await run(...ids.map((id, i) => at(id, { v: i + 1 })));

      expect(result.status).toBe('failed');
      expect(result.error).toBe("stopped at record 'x': may not write x");
      expect(result.recordsProcessed).toBe(written);
      expect(result.recordsFound).toBe(written + 1);
      expect(result.recordsPassedOver).toBe(0);
      expect(result.cursorAfter).toEqual(cursor);
      expect(await cursors.get(SUB.id)).toEqual(cursor);
      expect(recorder.items.at(-1)).toMatchObject({ externalId: 'x', status: 'failed', error: 'may not write x' });
    });

    it('a record refused after one that failed: only what the saved cursor is past was passed over', async () => {
      sink.failOn.add('b');
      sink.refuse.add('x');
      const result = await run(at('a', { v: 1 }), at('b', { v: 2 }), at('x', { v: 3 }));

      expect(await cursors.get(SUB.id)).toEqual({ v: 2 });
      expect(result.recordsFailed).toBe(2);
      expect(result.recordsPassedOver).toBe(1);
    });

    it('nothing written before the refusal: the cursor stays, though records failed before it', async () => {
      sink.failOn.add('b');
      sink.refuse.add('x');
      const result = await run(at('b', { v: 1 }), at('x', { v: 2 }));

      expect(await cursors.get(SUB.id)).toBeNull();
      expect(result.recordsPassedOver).toBe(0);
    });

    it('records that share a cursor with the refused one are read again with it', async () => {
      sink.failOn.add('c');
      sink.refuse.add('x');
      const result = await run(at('a', { ts: 1 }), at('b', { ts: 2 }), at('c', { ts: 2 }), at('x', { ts: 2 }));

      expect(await cursors.get(SUB.id)).toEqual({ ts: 1 });
      expect(result.recordsPassedOver).toBe(0);
    });

    it('a source that gives its cursor only at the end of the read: a run stopped earlier saves none', async () => {
      sink.refuse.add('x');
      await run(at('a', undefined), at('x', undefined), at('b', { syncToken: 't' }));
      expect(await cursors.get(SUB.id)).toBeNull();

      await run(at('a', undefined), at('b', undefined), at('x', { syncToken: 't' }));
      expect(await cursors.get(SUB.id)).toBeNull();

      sink.refuse.clear();
      sink.failOn.add('x');
      const result = await run(at('a', undefined), at('x', undefined), at('b', { syncToken: 't' }));
      expect(await cursors.get(SUB.id)).toEqual({ syncToken: 't' });
      expect(result.recordsPassedOver).toBe(1);
    });

    it('the cursor cannot be saved: the result says it stayed, and that nothing was passed over', async () => {
      sink.failOn.add('a');
      cursors.put = async () => {
        throw new Error('disk full');
      };
      const result = await run(at('a', { v: 1 }), at('b', { v: 2 }));

      expect(result).toMatchObject({ status: 'failed', error: 'cursor put failed: disk full', cursorAfter: null, recordsPassedOver: 0 });
    });

    it("the run's log cannot be written in the middle (an outage): the run stops, after the last record settled", async () => {
      sink.failOn.add('b').add('c');
      const record = recorder.recordItem.bind(recorder);
      recorder.recordItem = async (item) => {
        if (item.status === 'failed') throw new Error('connection lost');
        return record(item);
      };
      const result = await run(at('a0', { v: 0 }), at('a', { v: 1 }), at('b', { v: 2 }), at('c', { v: 3 }));

      // `a0`'s time, not `a`'s: nothing says `a` was the last record of its time.
      expect(result).toMatchObject({ status: 'failed', error: "the log row of record 'b' could not be written: connection lost", recordsFound: 3, recordsPassedOver: 0 });
      expect(await cursors.get(SUB.id)).toEqual({ v: 0 });
    });

    it('the source throws after a failure and nothing written: the cursor stays', async () => {
      sink.failOn.add('a');
      const source = new ThrowingChangeSource([at('a', { v: 1 })], new Error('session expired'));
      const result = await makeOrchestrator(source, sink, recorder, cursors).execute(makeInput());

      expect(result.error).toContain('session expired');
      expect(await cursors.get(SUB.id)).toBeNull();
    });
  });

  describe('source iterator throw', () => {
    const change = (externalId: string, v: number): Change<CanonicalOpp> => ({
      externalId,
      operation: 'created',
      record: { external_id: externalId, amount: 100 },
      cursor: { v },
      source: 'poll',
    });
    const throwAfter = (...changes: Array<Change<CanonicalOpp>>) =>
      makeOrchestrator(new ThrowingChangeSource(changes, new Error('session expired')), sink, recorder, cursors).execute(makeInput());

    it('saves the position before the last time settled and marks the run failed', async () => {
      const result = await throwAfter(change('ext-1', 1), change('ext-2', 2));

      expect(result).toMatchObject({ status: 'failed', recordsProcessed: 2, cursorAfter: { v: 1 } });
      expect(result.error).toBe('session expired');
      expect(await cursors.get(SUB.id)).toEqual({ v: 1 });
      expect(recorder.completions[0]?.input.status).toBe('failed');
    });

    it('records that share a time are read again when the source breaks among them', async () => {
      // `ext-4` shares the time of `ext-2` and `ext-3`, and the source never gave it.
      await throwAfter(change('ext-1', 1), change('ext-2', 2), change('ext-3', 2));

      expect(await cursors.get(SUB.id)).toEqual({ v: 1 });
    });

    it('the source throws with one time settled: the cursor stays', async () => {
      await throwAfter(change('ext-1', 1), change('ext-2', 1));

      expect(await cursors.get(SUB.id)).toBeNull();
    });

    it('handles source throwing before any change yields', async () => {
      const source = new ThrowingChangeSource([], new Error('connect timeout'));
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      const result = await orch.execute(makeInput());

      expect(result.status).toBe('failed');
      expect(result.recordsFound).toBe(0);
      expect(await cursors.get(SUB.id)).toBeNull();
    });
  });

  describe('tenantId propagation', () => {
    it('passes tenantId to startRun, recordItem, and the result', async () => {
      const change: Change<CanonicalOpp> = {
        externalId: 'ext-1',
        operation: 'created',
        record: { external_id: 'ext-1', amount: 100 },
        cursor: { v: 1 },
        source: 'poll',
      };
      const source = new ArrayChangeSource([change]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput({ tenantId: 'tenant-a' }));

      expect((recorder.starts[0].input as { tenantId?: string }).tenantId).toBe(
        'tenant-a',
      );
      expect(recorder.items[0].tenantId).toBe('tenant-a');
    });
  });

  describe('a run is the app\'s own work (ACCESS-2b-1)', () => {
    const PERSON = { userId: 'user-9', tenantId: 'tenant-b', roles: ['member'], grants: new Map() };
    const actorOf = (who: RequesterContext | undefined) =>
      who && { kind: who.kind, roles: who.roles, tenant: 'tenantId' in who ? who.tenantId : 'none named', may: [...who.grants!.keys()] };

    /** Run one change through a source, a sink and an emitter that write down who they ran as. */
    async function actorsOf(input: { tenantId?: string | null }, startedBy?: RequesterContext) {
      const seen = new Map<string, ReturnType<typeof actorOf>>();
      const witness = (where: string) => void seen.set(where, actorOf(tryGetRequester()));
      class WitnessSource extends ArrayChangeSource {
        override async *listChanges(...args: Parameters<ArrayChangeSource['listChanges']>) {
          witness('source');
          yield* super.listChanges(...args);
        }
      }
      class WitnessSink extends FakeSink {
        override async upsertByExternalId(...args: Parameters<FakeSink['upsertByExternalId']>) {
          witness('sink');
          return super.upsertByExternalId(...args);
        }
      }
      const source = new WitnessSource([
        { externalId: 'ext-1', operation: 'created', record: { external_id: 'ext-1', amount: 1 }, cursor: { v: 1 }, source: 'poll' },
      ]);
      const orch = makeOrchestrator(source, new WitnessSink(), recorder, cursors, {
        emitChange: async () => witness('change emitter'),
      });
      const { tenantId: _tenantId, ...rest } = makeInput();
      const run = () => orch.execute({ ...rest, ...input });
      const result = await (startedBy ? withRequester(startedBy, run) : run());
      expect(result.status).toBe('success');
      return seen;
    }

    it.each([
      ['a tenant', { tenantId: 'tenant-a' }, undefined, 'tenant-a'],
      ['null, the rows that belong to none', { tenantId: null }, undefined, null],
      ['nothing, inside a job\'s run that has none', {}, systemActor(undefined), 'none named'],
      ['nothing, inside a job\'s run', {}, systemActor('tenant-c'), 'tenant-c'],
      ['nothing, inside a run for the rows that belong to none', {}, systemActor(null), null],
      ['nothing, started by a person: their tenant, and still not them', {}, PERSON, 'tenant-b'],
      ['a tenant other than the one that started it', { tenantId: 'tenant-a' }, PERSON, 'tenant-a'],
      ["a job's run for the rows that belong to none, as its step hands it on", { tenantId: SYSTEM_TENANT }, undefined, null],
      ["a job's run that has none, as its step hands it on", { tenantId: NO_TENANT }, undefined, 'none named'],
    ])('named %s', async (_what, input, startedBy, tenant) => {
      const actor = { kind: 'system' as const, roles: ['system'], tenant, may: ['task.update'] };
      expect(Object.fromEntries(await actorsOf(input, startedBy))).toEqual({ source: actor, sink: actor, 'change emitter': actor });
      // The run's log and its rows say the same tenant.
      const logged = tenant === 'none named' ? undefined : tenant;
      expect([(recorder.starts[0]!.input as { tenantId?: string | null }).tenantId, recorder.items[0]!.tenantId]).toEqual([logged, logged]);
    });

    describe('nobody is signed in: the rule a job\'s start has', () => {
      const RUNNERS: Record<string, (tenants: boolean) => Promise<Pick<IntegrationRunner<CanonicalOpp>, 'execute'>>> = {
        'IntegrationRunner (pattern-stack)': async (tenants) =>
          new IntegrationRunner<CanonicalOpp>({
            access: testAccess({ tenants }), source: new ArrayChangeSource([]), cursors, differ: new DeepEqualDiffer<CanonicalOpp>(), sink, recorder, runs: new RunsInHand(),
          }),
        "ExecuteIntegrationUseCase (Nest's container)": async (tenants) => {
          const moduleRef = await Test.createTestingModule({
            imports: [
              AccessModule.forRoot({ source: 'config', grants: { system: {} }, defaultRole: null, tenants, routed: [] }),
              IntegrationModule.forRoot({ backend: 'memory' }),
            ],
            providers: [
              { provide: INTEGRATION_CHANGE_SOURCE, useValue: new ArrayChangeSource([]) },
              { provide: INTEGRATION_SINK, useValue: sink },
              ExecuteIntegrationUseCase,
            ],
          })
            .overrideProvider(INTEGRATION_RUN_RECORDER)
            .useValue(recorder)
            .compile();
          return moduleRef.get(ExecuteIntegrationUseCase);
        },
      };
      const NOBODY: Array<[string, <T>(fn: () => Promise<T>) => Promise<T>]> = [
        ['a public route, or a script', (fn) => withNoRequester(fn)],
        ['a public route behind a step that sets the tenant', (fn) => withRequester({ tenantId: 'tenant-host' }, fn)],
      ];
      const { tenantId: _none, ...unnamed } = makeInput();

      for (const [runner, build] of Object.entries(RUNNERS)) {
        for (const [who, as] of NOBODY) {
          it(`${runner}, ${who}: refused with no tenant named, and no run is opened`, async () => {
            for (const tenants of [true, false]) {
              const { execute } = bound(await build(tenants));
              const refused = await as(() => execute(unnamed)).then(() => null, (err: unknown) => err);
              expect(refused).toBeInstanceOf(StartedByNobodyError);
              const { message } = refused as Error;
              expect(message).toContain("the integration run of subscription 'sub-1' was started with nobody signed in");
              expect(message).toContain(tenants ? 'execute({ …, tenantId }), or execute({ …, tenantId: null }) for rows that belong to none (only an entity with \'tenant_scoped: { nullable: true }\' has any).' : 'execute({ …, tenantId: null })');
              expect(recorder.starts).toEqual([]);
            }
          });

          it(`${runner}, ${who}: it goes on when the run names the tenant, or null`, async () => {
            for (const tenants of [true, false]) {
              const { execute } = bound(await build(tenants));
              for (const tenantId of ['tenant-a', null]) {
                expect((await as(() => execute({ ...unnamed, tenantId }))).status).toBe('no_changes');
                expect((recorder.starts.at(-1)!.input as { tenantId?: string | null }).tenantId).toBe(tenantId);
              }
            }
          });
        }

        it(`${runner}: somebody signed in, a key with a role, and the app's own work go on`, async () => {
          const { execute } = bound(await build(false));
          for (const who of [PERSON, { userId: 'u', roles: [] }, { roles: ['syncer'], tenantId: 'tenant-k' }, systemActor(undefined)]) {
            expect((await withRequester(who, () => execute(unnamed))).status).toBe('no_changes');
          }
        });
      }
    });

    it.each([[undefined], [NO_TENANT]])('with multi_tenant on, %p is no tenant: refused before the run is opened', async (tenantId) => {
      const orch = new ExecuteIntegrationUseCase<CanonicalOpp>(
        new ArrayChangeSource([]), cursors, new DeepEqualDiffer<CanonicalOpp>(), sink, recorder, testAccess(), new RunsInHand(), true,
      );
      const refused = await withRequester({ userId: 'u' }, () => orch.execute({ ...makeInput(), tenantId })).then(() => null, (err: Error) => err.name);
      expect([refused, recorder.starts.length]).toEqual(['MissingTenantIdError', 0]);
    });
  });

  it.each([[null], [SYSTEM_TENANT]])('with multi_tenant on, %p is the rows with no tenant: the run goes on', async (tenantId) => {
    const orch = new ExecuteIntegrationUseCase<CanonicalOpp>(
      new ArrayChangeSource([]), cursors, new DeepEqualDiffer<CanonicalOpp>(), sink, recorder, testAccess(), new RunsInHand(), true,
    );
    await withRequester({ userId: 'u' }, () => orch.execute({ ...makeInput(), tenantId }));
    expect((recorder.starts[0]!.input as { tenantId?: string | null }).tenantId).toBe(null);
  });

  it("a subscription that is another tenant's: it is refused at its start, with no run row", async () => {
    cursors = new MemoryCursorStore();
    cursors.subscriptions.set(SUB.id, { connectionId: 'c', adapter: 'a', domain: 'd', externalRef: null, updatedAt: new Date(0), tenantId: 'tenant-b' });
    const source = new ArrayChangeSource([{ externalId: 'a', operation: 'created', record: { external_id: 'a', amount: 1 } as CanonicalOpp, cursor: { v: 1 } } as Change<CanonicalOpp>]);
    const orch = new ExecuteIntegrationUseCase<CanonicalOpp>(source, cursors, new DeepEqualDiffer<CanonicalOpp>(), sink, recorder, testAccess(), new RunsInHand());
    const run = withRequester({ userId: 'u' }, () => orch.execute({ ...makeInput(), tenantId: 'tenant-a' }));
    await expect(run).rejects.toBeInstanceOf(SubscriptionNotFoundError);
    expect(recorder.starts).toHaveLength(0);
    expect(sink.upsertCalls).toBe(0);
  });

  describe('cursor passthrough (#226-2)', () => {
    it('passes null cursor on first run (no prior persisted cursor)', async () => {
      const source = new ArrayChangeSource([]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput());

      expect(source.seenCursors).toEqual([null]);
    });

    it('passes the persisted cursor value on subsequent runs', async () => {
      // Seed the cursor store with a prior value.
      await cursors.put(SUB.id, { systemModstamp: '2026-04-21T10:00:00Z' });

      const change: Change<CanonicalOpp> = {
        externalId: 'ext-1',
        operation: 'created',
        record: { external_id: 'ext-1', amount: 100 },
        cursor: { systemModstamp: '2026-04-21T13:00:00Z' },
        source: 'poll',
      };
      const source = new ArrayChangeSource([change]);
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput());

      expect(source.seenCursors).toEqual([
        { systemModstamp: '2026-04-21T10:00:00Z' },
      ]);
    });
  });

  describe('one transaction for a record (SYNC-TX-1)', () => {
    const change = (externalId: string, v: number): Change<CanonicalOpp> => ({
      externalId,
      operation: 'created',
      record: { external_id: externalId, amount: 1 },
      cursor: { v },
      source: 'poll',
    });
    const run = (...changes: Change<CanonicalOpp>[]) =>
      makeOrchestrator(new ArrayChangeSource(changes), sink, recorder, cursors).execute(makeInput());
    const cut = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    /** `upsertByExternalId` throws `error()` the first `times` times. */
    const failing = (times: number, error: () => Error) => {
      const upsert = sink.upsertByExternalId.bind(sink);
      let left = times;
      sink.upsertByExternalId = async (userId, record, provider) => {
        if (left-- > 0) {
          sink.upsertCalls++;
          throw error();
        }
        return upsert(userId, record, provider);
      };
    };
    let transactions: number;
    beforeEach(() => {
      transactions = 0;
      const open = recorder.transaction.bind(recorder);
      recorder.transaction = (work) => {
        transactions++;
        return open(work);
      };
    });

    it('an unchanged record opens none', async () => {
      sink.rows.set('a', { external_id: 'a', amount: 1 });
      const result = await run(change('a', 1));

      expect(transactions).toBe(0);
      expect(recorder.items.map((i) => i.operation)).toEqual(['noop']);
      expect(result.status).toBe('success');
    });

    it("an error that isn't the record's own is tried once more, from the read", async () => {
      failing(1, cut);
      const result = await run(change('a', 1));

      expect(result).toMatchObject({ status: 'success', recordsProcessed: 1, recordsFailed: 0 });
      expect(sink.upsertCalls).toBe(2);
      expect(recorder.items.map((i) => i.status)).toEqual(['success']);
    });

    it('twice: the run stops before that record, which gets no log row', async () => {
      sink.rows.set('a', { external_id: 'a', amount: 0 });
      const upsert = sink.upsertByExternalId.bind(sink);
      sink.upsertByExternalId = async (userId, record, provider) => {
        if (record.external_id === 'b') throw cut();
        return upsert(userId, record, provider);
      };
      const result = await run(change('a', 1), change('b', 2), change('c', 3));

      expect(result).toMatchObject({
        status: 'failed',
        error: "stopped before record 'b': socket hang up",
        recordsFound: 2,
        recordsProcessed: 1,
        recordsFailed: 0,
        cursorAfter: { v: 1 },
      });
      expect(recorder.items.map((i) => i.externalId)).toEqual(['a']);
      expect(recorder.completions[0]?.input.error).toBe(result.error ?? '');
    });

    it('a write a sink already ran twice itself is not run again', async () => {
      failing(5, () => new GivenUpError(2, Object.assign(new Error('deadlock detected'), { code: '40P01' })));
      const result = await run(change('a', 1));

      expect(sink.upsertCalls).toBe(1);
      expect(result.error).toStartWith("stopped before record 'a': ");
    });

    it('a refusal gets no second try, whatever its cause', async () => {
      failing(5, () => Object.assign(new ForbiddenError('may not write a'), { cause: cut() }));
      const result = await run(change('a', 1));

      expect(sink.upsertCalls).toBe(1);
      expect(result.error).toBe("stopped at record 'a': may not write a");
      expect(recorder.items.map((i) => i.status)).toEqual(['failed']);
    });

    it('a record with no usable external id is passed over: never written, and its log row says where it stood', async () => {
      const cases = [
        [null, 'it is null', '(no id)'],
        ['', 'it is empty', '(no id)'],
        ['x\u0000', 'it has a NUL character', 'x'],
      ] as const;
      for (const [id, why, loggedAs] of cases) {
        recorder.items.length = 0;
        const result = await run(change('a', 1), { ...change('b', 2), externalId: id as unknown as string }, change('c', 3));

        expect(result).toMatchObject({ status: 'success', recordsFound: 3, recordsProcessed: 2, recordsFailed: 1, cursorAfter: { v: 3 } });
        expect([...sink.rows.keys()].sort()).toEqual(['a', 'c']);
        expect(recorder.items.filter((i) => i.status === 'failed')).toMatchObject([
          { externalId: loggedAs, error: `the source sent a record with no usable external id (${why}): the one after 'a'` },
        ]);
      }
    });

    it('one that comes first says so', async () => {
      await run({ ...change('b', 2), externalId: '' }, change('c', 3));
      expect(recorder.items[0]?.error).toEndWith(': the first of the run');
    });

    it('a transaction that cannot be opened or committed is not the record’s', async () => {
      // A failover, as the driver says it: no code, and no failed query around it.
      const lost = () => new Error('the server went away');
      for (const when of ['opening', 'committing'] as const) {
        recorder.transaction = async (work) => {
          if (when === 'opening') throw lost();
          await work(undefined as never);
          sink.rows.delete(when); // rolled back with the rest
          throw lost();
        };
        const result = await run(change(when, 1));

        expect(result).toMatchObject({ status: 'failed', recordsFailed: 0, error: `stopped before record '${when}': the server went away` });
      }
    });

    /** A sink whose write takes no `tx`, and an emitter that notes what it was given. */
    const noTxSink = () => {
      const upsert = sink.upsertByExternalId.bind(sink);
      sink.upsertByExternalId = async (userId: string, record: CanonicalOpp, provider: string) => upsert(userId, record, provider);
    };
    const published: string[] = [];
    let publishFails = 0;
    const emitter: IIntegrationChangeEmitter = {
      emitChange: async (event) => {
        if (publishFails-- > 0) throw cut();
        published.push(`${event.action} ${event.externalId}`);
      },
    };
    const emitting = (...changes: Change<CanonicalOpp>[]) =>
      makeOrchestrator(new ArrayChangeSource(changes), sink, recorder, cursors, emitter).execute(makeInput());

    it('a sink that takes no `tx`, its publish failing once: the second try sends what the first one wrote', async () => {
      noTxSink();
      published.length = 0;
      publishFails = 1;
      const result = await emitting(change('a', 1));

      expect(result).toMatchObject({ status: 'success', recordsProcessed: 1 });
      expect(sink.upsertCalls).toBe(1);
      expect(published).toEqual(['created a']);
      expect(recorder.items.map((i) => i.operation)).toEqual(['created']);
    });

    it('failing twice: the run says the row is there and its event is not', async () => {
      noTxSink();
      publishFails = 2;
      const result = await emitting(change('a', 1));

      expect(result.error).toBe("stopped before record 'a': socket hang up. Its row is written and its event is not");
      expect(sink.upsertCalls).toBe(1);
    });

    it('a commit whose answer is lost: the record is read again, so that no event is sent twice', async () => {
      noTxSink();
      published.length = 0;
      publishFails = 0;
      let commits = 0;
      recorder.transaction = async (work) => {
        const done = await work(undefined as never);
        if (++commits === 1) throw cut();
        return done;
      };
      const result = await emitting(change('a', 1));

      expect(result.status).toBe('success');
      expect(published).toEqual(['created a']);
      expect(recorder.items.map((i) => i.operation)).toEqual(['created', 'noop']);
    });
  });

  describe('always completes run (finally semantics)', () => {
    it('completeRun fires even if the source throws immediately', async () => {
      const source = new ThrowingChangeSource([], new Error('boom'));
      const orch = makeOrchestrator(source, sink, recorder, cursors);
      await orch.execute(makeInput());

      expect(recorder.completions).toHaveLength(1);
      expect(recorder.completions[0].input.status).toBe('failed');
    });
  });
});
