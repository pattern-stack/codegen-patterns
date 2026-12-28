/**
 * SYNC-DELETE-1, part 2: the three shipped sources, run into rows on real Postgres through the GENERATED sink of `ticket`
 * (`soft_delete`, `emit_changes`) and the runner. Two things are held here: a source that says a record was deleted
 * deletes its row, and nothing else ever does.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

let h: typeof import('./sync-record.harness');
let truncateAll: any;
let closeDb: any;
let getTestDb: any;
let IntegrationRunner: any;
let IncrementalReadBase: any;
let PollChangeSource: any;
let WebhookChangeSource: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ truncateAll, closeDb, getTestDb } = await import('./setup'));
  ({ IntegrationRunner } = await import('@shared/subsystems/integration/integration-runner'));
  ({ IncrementalReadBase } = await import('@shared/subsystems/integration/incremental-read'));
  ({ PollChangeSource } = await import('@shared/subsystems/integration/poll-change-source'));
  ({ WebhookChangeSource } = await import('@shared/subsystems/integration/webhook-change-source'));
  h = await import('./sync-record.harness');
});

let subscription: string;

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
  subscription = await h.subscription();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

/** What one answer of the provider holds: a live record, one marked deleted, or a delete with no record. */
type Item = { id: string; title?: string; gone?: 'mark' | 'ref' };
/** An answer: its items, and whether the read breaks off after them. */
interface Answer {
  readonly items: readonly Item[];
  readonly breaks?: boolean;
  /** Ids the fetch by id does not answer (incremental read only). */
  readonly unfetched?: readonly string[];
}

const record = (item: Item) => ({ externalId: item.id, title: item.title ?? `ticket ${item.id}`, amount: null });
const mapping = [{ source: 'externalId', target: 'external_id' }];
type IsDeleted = (record: { externalId: string }) => boolean;

function callback(answer: Answer, isDeleted: IsDeleted | undefined) {
  const read = async function* () {
    for (const item of answer.items) {
      const cursor = { at: item.id };
      if (item.gone === 'ref') yield { deleted: true, externalId: item.id, cursor };
      else yield { record: record(item), cursor };
    }
    if (answer.breaks) throw new Error('the connection broke');
  };
  return Object.assign(read, { isDeleted });
}

/** Each shipped source, over the same answer. */
const SOURCES: Record<string, (answer: Answer, isDeleted?: IsDeleted) => any> = {
  polling: (answer, isDeleted) =>
    new PollChangeSource({
      adapter: callback(answer, isDeleted),
      config: { mode: 'poll', poll: { cursor: { kind: 'timestamp', field: 'externalId' } }, mapping, filters: [] },
    }),
  webhook: (answer, isDeleted) =>
    new WebhookChangeSource({
      queue: callback(answer, isDeleted),
      config: { mode: 'webhook', webhook: {}, mapping, filters: [] },
    }),
  'incremental read': (answer) => {
    class Tickets extends IncrementalReadBase {
      readonly label = 'tickets';
      async *enumerate() {
        yield answer.items.map((item) => ({ externalId: item.id, cursor: { at: item.id }, meta: {}, deleted: item.gone !== undefined }));
        if (answer.breaks) throw new Error('the connection broke');
      }
      async hydrate(ids: string[]) {
        const unfetched = answer.unfetched ?? [];
        return new Map(
          ids.filter((id) => !unfetched.includes(id)).map((id) => [id, record(answer.items.find((i) => i.id === id)!)]),
        );
      }
      toCanonical(raw: unknown) {
        return raw;
      }
    }
    return new Tickets();
  },
};

async function sync(source: any) {
  const runner = new IntegrationRunner({ ...h.partsOn(getTestDb()), source });
  return runner.execute({
    subscription: { id: subscription, domain: 'ticket' },
    userId: '00000000-0000-4000-8000-000000000001',
    provider: h.PROVIDER,
    direction: 'inbound',
    action: 'poll',
    tenantId: null,
  });
}

const three: Item[] = [{ id: 't-1' }, { id: 't-2' }, { id: 't-3' }];
const stored = async () =>
  (await h.rows('SELECT external_id, title, deleted_at FROM tickets ORDER BY external_id')).map(
    (r) => `${r.external_id} ${r.title}${r.deleted_at === null ? '' : ' (deleted)'}`,
  );
const untouched = ['t-1 ticket t-1', 't-2 ticket t-2', 't-3 ticket t-3'];
const deleteEvents = async () => (await h.eventsByRecord()).filter((e) => e.includes('deleted'));
const items = async (runId: string) => (await h.items(runId)).map((i) => `${i.external_id} ${i.operation} ${i.status}`);

d('a lost position, on the run it happened in (SYNC-DELETE-1)', () => {
  const lost = async () => (await h.rows('SELECT status, position_lost FROM integration_runs ORDER BY started_at')).map((r) => [r.status, r.position_lost]);

  test('is stored though the run then fails, a NUL character and all, and the next run has none', async () => {
    class Lost extends IncrementalReadBase {
      readonly label = 'lost';
      async *enumerate(_mode: unknown, _filter: unknown, _size: unknown, ctx: any) {
        if (ctx.subscription.externalRef === 'once') {
          ctx.positionLost('410\u0000gone');
          throw new Error('the connection broke');
        }
      }
      async hydrate() {
        return new Map();
      }
      toCanonical(raw: unknown) {
        return raw;
      }
    }
    const run = (externalRef: string) =>
      new IntegrationRunner({ ...h.partsOn(getTestDb()), source: new Lost() }).execute({
        subscription: { id: subscription, domain: 'ticket', externalRef },
        userId: '00000000-0000-4000-8000-000000000001',
        provider: h.PROVIDER,
        direction: 'inbound',
        action: 'poll',
        tenantId: null,
      });

    expect((await run('once')).status).toBe('failed');
    expect((await run('again')).positionLost).toBeNull();

    const rows = await lost();
    expect(rows).toEqual([
      ['failed', expect.stringContaining('gone')],
      ['no_changes', null],
    ]);
    const recent = await h.partsOn(getTestDb()).recorder.listRecent(2, subscription, null);
    expect(recent.map((r: any) => r.positionLost)).toEqual([null, rows[0]![1]]);
  });

  test('is stored by the recorder as text a column takes, whoever hands it over', async () => {
    const { recorder } = h.partsOn(getTestDb());
    const { id } = await recorder.startRun({ subscriptionId: subscription, direction: 'inbound', action: 'poll', tenantId: null }, async () => null);
    await recorder.completeRun(id, { status: 'success', recordsFound: 0, recordsProcessed: 0, cursorAfter: null, durationMs: 1, positionLost: 'a\u0000b' });
    expect((await lost())[0]![1]).toContain('a');
  });
});

for (const kind of ['polling', 'webhook', 'incremental read']) {
  d(`${kind}: a delete (SYNC-DELETE-1)`, () => {
    const make = (answer: Answer, isDeleted?: IsDeleted) => SOURCES[kind]!(answer, isDeleted);

    test('that the source says marks that row, sends one event and leaves the others', async () => {
      await sync(make({ items: three }));
      const run = await sync(make({ items: [{ id: 't-2', gone: 'ref' }] }));

      expect(await items(run.runId)).toEqual(['t-2 deleted success']);
      expect(await stored()).toEqual(['t-1 ticket t-1', 't-2 ticket t-2 (deleted)', 't-3 ticket t-3']);
      expect(await deleteEvents()).toEqual(['ticket_deleted t-2']);
    });

    test('is never made of an empty answer', async () => {
      await sync(make({ items: three }));
      const run = await sync(make({ items: [] }));
      expect(run.status).toBe('no_changes');
      expect(await stored()).toEqual(untouched);
      expect(await deleteEvents()).toEqual([]);
    });

    test('is never made of an answer that breaks off', async () => {
      await sync(make({ items: three }));
      const run = await sync(make({ items: [{ id: 't-1', title: 'new' }], breaks: true }));
      expect(run.status).toBe('failed');
      expect((await stored()).slice(1)).toEqual(untouched.slice(1));
      expect((await stored())[0]).not.toContain('(deleted)');
      expect(await deleteEvents()).toEqual([]);
    });

    test('is never made of a shorter answer', async () => {
      await sync(make({ items: three }));
      await sync(make({ items: [{ id: 't-3' }] }));
      expect(await stored()).toEqual(untouched);
      expect(await deleteEvents()).toEqual([]);
    });
  });
}

d('an incremental read: a record `hydrate` does not answer (SYNC-DELETE-1)', () => {
  test('of three ids leaves all three rows, and writes the other two', async () => {
    await sync(SOURCES['incremental read']!({ items: three }));
    const changed = three.map((item) => ({ ...item, title: 'new' }));
    const run = await sync(SOURCES['incremental read']!({ items: changed, unfetched: ['t-2'] }));

    expect(await items(run.runId)).toEqual(['t-1 updated success', 't-3 updated success']);
    expect(await stored()).toEqual(['t-1 new', 't-2 ticket t-2', 't-3 new']);
    expect(await deleteEvents()).toEqual([]);
  });
});

for (const kind of ['polling', 'webhook']) {
  d(`${kind}: \`isDeleted\`, for a record that comes whole (SYNC-DELETE-1)`, () => {
    const changed: Item[] = three.map((item) => ({ ...item, title: 'new' }));
    const about = (id: string, answer: () => unknown) => ((r: { externalId: string }) => (r.externalId === id ? answer() : false)) as IsDeleted;

    test('`true` marks the row', async () => {
      await sync(SOURCES[kind]!({ items: three }));
      const run = await sync(SOURCES[kind]!({ items: three }, about('t-2', () => true)));
      expect(await items(run.runId)).toEqual(['t-1 noop success', 't-2 deleted success', 't-3 noop success']);
      expect(await stored()).toContain('t-2 ticket t-2 (deleted)');
    });

    test.each([
      ['a throw', () => { throw new Error('no status'); }],
      ['a promise', () => Promise.resolve(true)],
      ['undefined', () => undefined],
    ])('%s fails that record: its row is as it was, and the next one is written', async (_what, answer) => {
      await sync(SOURCES[kind]!({ items: three }));
      const run = await sync(SOURCES[kind]!({ items: changed }, about('t-2', answer)));

      expect(run).toMatchObject({ status: 'success', recordsProcessed: 2, recordsFailed: 1 });
      expect(await items(run.runId)).toEqual(['t-1 updated success', 't-2 updated failed', 't-3 updated success']);
      expect(await stored()).toEqual(['t-1 new', 't-2 ticket t-2', 't-3 new']);
      expect(await deleteEvents()).toEqual([]);
    });
  });
}
