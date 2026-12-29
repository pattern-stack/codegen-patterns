/**
 * SYNC-DELETE-1, part 2: how each shipped source says that a record was deleted, and what it does not take for a delete.
 * No database: the changes are what is read here. `test/scaffold/tests/sync-source-deletes.test.ts` runs them into rows.
 */
import { describe, expect, it } from 'bun:test';
import type { DetectionConfig } from '../../../../runtime/subsystems/integration/detection-config.schema';
import { IncrementalReadBase, type ReadContext, type ReadMode, type Ref } from '../../../../runtime/subsystems/integration/incremental-read';
import type { Change, IntegrationSubscriptionView } from '../../../../runtime/subsystems/integration/integration-change-source.protocol';
import { PollChangeSource, type PollFetchCallback } from '../../../../runtime/subsystems/integration/poll-change-source';
import { WebhookChangeSource, type WebhookFetchCallback } from '../../../../runtime/subsystems/integration/webhook-change-source';

const subscription: IntegrationSubscriptionView = { id: 's', domain: 'event' };

interface Rec {
  external_id: string;
  event_id: string;
  status?: string;
}
const rec = (id: string, status?: string): Rec => ({ external_id: id, event_id: `e-${id}`, status });

const collect = async <T>(it: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
};

// ─── Incremental read ───────────────────────────────────────────────────────

/** Records what reaches each of the vendor seams. */
class Events extends IncrementalReadBase<Rec> {
  readonly label = 'events';
  readonly seen: string[] = [];

  constructor(
    private readonly refs: Ref[],
    private readonly gone: readonly string[] = [],
  ) {
    super();
  }

  protected async *enumerate(_mode: ReadMode, _filter?: unknown, _size?: number, _ctx?: ReadContext): AsyncIterable<Ref[]> {
    yield this.refs;
  }
  protected async hydrate(ids: string[]): Promise<Map<string, unknown>> {
    this.seen.push(`hydrate ${ids.join(',')}`);
    return new Map(ids.filter((id) => !this.gone.includes(id)).map((id) => [id, rec(id)]));
  }
  protected toCanonical(raw: unknown): Rec {
    this.seen.push(`canonical ${(raw as Rec).external_id}`);
    return raw as Rec;
  }
  protected override matchesRef(ref: Ref): boolean {
    this.seen.push(`ref ${ref.externalId}`);
    return ref.externalId !== 'x';
  }
  protected override matchesRecord(record: Rec): boolean {
    this.seen.push(`record ${record.external_id}`);
    return true;
  }
}

class AtomicEvents extends Events {
  protected override readonly cursorDivisible = false;
}

const ref = (externalId: string, deleted?: boolean): Ref => ({ externalId, cursor: `c-${externalId}`, meta: {}, deleted });
const changes = (of: Change<Rec>[]) => of.map((c) => `${c.operation} ${c.externalId}`);

describe('an incremental read: `deleted: true` on a ref', () => {
  it('is a delete in its place, with no record, and no filter, `hydrate` or `toCanonical` sees it', async () => {
    const source = new Events([ref('a'), ref('x', true), ref('b')]);
    const out = await collect(source.listChanges(subscription, null));

    expect(changes(out)).toEqual(['updated a', 'deleted x', 'updated b']);
    expect(out[1]).toEqual({ externalId: 'x', operation: 'deleted', cursor: 'c-x', source: 'poll' });
    expect(source.seen).toEqual(['ref a', 'ref b', 'hydrate a,b', 'canonical a', 'record a', 'canonical b', 'record b']);
  });

  it('alone, calls no `hydrate`', async () => {
    const source = new Events([ref('y', true)]);
    expect(changes(await collect(source.listChanges(subscription, null)))).toEqual(['deleted y']);
    expect(source.seen).toEqual([]);
  });

  it('is left out of `read()`', async () => {
    const source = new Events([ref('a'), ref('y', true)]);
    expect((await collect(source.read({ mode: { kind: 'full' } }))).map((r) => r.externalId)).toEqual(['a']);
  });

  it('carries the cursor when it is last in an atomic read', async () => {
    const out = await collect(new AtomicEvents([ref('a'), ref('y', true)]).listChanges(subscription, null));
    expect(out.map((c) => [c.operation, c.cursor])).toEqual([
      ['updated', undefined],
      ['deleted', 'c-y'],
    ]);
  });

  it.each([
    ['a word', 'cancelled', 'string'],
    ['a number', 1, 'number'],
    ['null', null, 'null'],
    ['a promise', Promise.resolve(true), 'a promise'],
  ])('that is %s fails that ref by name, and the next one is read', async (_what, odd, is) => {
    const source = new Events([ref('a', false), ref('b', odd as never), ref('c')]);
    const out = await collect(source.listChanges(subscription, null));
    expect(changes(out)).toEqual(['updated a', 'unread b', 'updated c']);
    expect(String((out[1] as { error: Error }).error.message)).toBe(
      `events: \`deleted\` of 'b' is ${is}, and has to be true, false or left out`,
    );
    expect(source.seen).toContain('hydrate a,c');
    // `read()` has no run to fail one record of, so it stops.
    await expect(collect(source.read({ mode: { kind: 'full' } }))).rejects.toThrow("`deleted` of 'b'");
  });

  it('has no cursor in the middle of an atomic read: only the last item has the token', async () => {
    const out = await collect(new AtomicEvents([ref('a'), ref('y', true), ref('b')]).listChanges(subscription, null));
    expect(out.map((c) => [c.externalId, c.cursor])).toEqual([
      ['a', undefined],
      ['y', undefined],
      ['b', 'c-b'],
    ]);
  });

  it('is not made up for a record `hydrate` does not answer: two of three ids, two records and no delete', async () => {
    const source = new Events([ref('a'), ref('b'), ref('c')], ['b']);
    expect(changes(await collect(source.listChanges(subscription, null)))).toEqual(['updated a', 'updated c']);
  });

  it('tells the run that the position is lost, through `ctx.positionLost`', async () => {
    class Lost extends Events {
      protected override async *enumerate(_m: ReadMode, _f?: unknown, _s?: number, ctx?: ReadContext) {
        ctx?.positionLost?.('410 gone');
        yield [ref('a')];
      }
    }
    const told: string[] = [];
    await collect(new Lost([]).listChanges(subscription, 'old', { positionLost: (why) => void told.push(why) }));
    expect(told).toEqual(['410 gone']);
    // With nobody to tell, the read goes on.
    expect(changes(await collect(new Lost([]).listChanges(subscription, 'old')))).toEqual(['updated a']);
  });
});

describe('an incremental read: `isDeleted`, for a record that comes whole', () => {
  class Marked extends Events {
    constructor(
      refs: Ref[],
      private readonly answer: (r: Rec) => unknown,
    ) {
      super(refs);
    }
    protected override isDeleted(record: Rec): boolean {
      this.seen.push(`isDeleted ${record.external_id}`);
      return this.answer(record) as boolean;
    }
  }
  const run = (answer: (r: Rec) => unknown, ...refs: Ref[]) => {
    const source = new Marked(refs, answer);
    return collect(source.listChanges(subscription, null)).then((out) => ({ out, source }));
  };

  it('is a delete for `true`, asked after `toCanonical`, and `matchesRecord` never sees it', async () => {
    const { out, source } = await run((r) => r.external_id === 'b', ref('a'), ref('b'));
    expect(changes(out)).toEqual(['updated a', 'deleted b']);
    expect(out[1]).toEqual({ externalId: 'b', operation: 'deleted', cursor: 'c-b', source: 'poll' });
    expect(source.seen.slice(3)).toEqual(['canonical a', 'isDeleted a', 'record a', 'canonical b', 'isDeleted b']);
  });

  it('is left out of `read()`', async () => {
    const source = new Marked([ref('a'), ref('b')], (r) => r.external_id === 'b');
    expect((await collect(source.read({ mode: { kind: 'full' } }))).map((r) => r.externalId)).toEqual(['a']);
  });

  it.each([
    ['throws', () => { throw new Error('no status'); }, 'no status'],
    ['answers a promise', () => Promise.resolve(true), 'isDeleted answered a promise'],
    ['answers undefined', () => undefined, 'isDeleted answered undefined'],
    ['answers a word', () => 'cancelled', 'isDeleted answered string'],
  ])('that %s fails that record, and the next one is read', async (_what, answer, message) => {
    const { out } = await run((r) => (r.external_id === 'b' ? answer() : false), ref('a'), ref('b'), ref('c'));
    expect(changes(out)).toEqual(['updated a', 'unread b', 'updated c']);
    expect(String((out[1] as { error: Error }).error.message)).toContain(message);
  });
});

// ─── Polling and webhook ────────────────────────────────────────────────────

const mapping = [{ source: 'external_id', target: 'external_id' }];
const pollConfig = (provenance?: 'cdc'): DetectionConfig =>
  ({ mode: 'poll', poll: { cursor: { kind: 'timestamp', field: 'event_id' }, provenance }, mapping, filters: [] }) as never;
const hookConfig = { mode: 'webhook', webhook: { eventIdField: 'event_id' }, mapping, filters: [] } as unknown as DetectionConfig;

/** The same records through both, with the same `isDeleted`. */
const WHOLE = {
  polling: (records: Rec[], isDeleted?: (r: Rec) => boolean) => {
    const adapter: PollFetchCallback<Rec> = async function* () {
      for (const record of records) yield { record, cursor: record.external_id };
    };
    adapter.isDeleted = isDeleted;
    return new PollChangeSource({ adapter, config: pollConfig() });
  },
  webhook: (records: Rec[], isDeleted?: (r: Rec) => boolean) => {
    const queue: WebhookFetchCallback<Rec> = async function* () {
      for (const record of records) yield { record, cursor: record.external_id };
    };
    queue.isDeleted = isDeleted;
    return new WebhookChangeSource({ queue, config: hookConfig });
  },
};

describe('a polling callback: `{ deleted: true, externalId, cursor }`', () => {
  it('is a delete with no record', async () => {
    const adapter: PollFetchCallback<Rec> = async function* () {
      yield { deleted: true, externalId: 'x', cursor: 7 };
    };
    const out = await collect(new PollChangeSource({ adapter, config: pollConfig() }).listChanges(subscription, null));
    expect(out).toEqual([{ externalId: 'x', operation: 'deleted', cursor: 7, source: 'poll' }]);
  });

  it('carries its `dedupKey` under cdc provenance, and needs one there', async () => {
    const of = (dedupKey?: string) => {
      const adapter: PollFetchCallback<Rec> = async function* () {
        yield { deleted: true, externalId: 'x', cursor: 1, dedupKey };
      };
      return collect(new PollChangeSource({ adapter, config: pollConfig('cdc') }).listChanges(subscription, null));
    };
    expect((await of('evt-1'))[0]).toMatchObject({ operation: 'deleted', source: 'cdc', dedupKey: 'evt-1' });
    await expect(of()).rejects.toThrow("a deleted item of cdc provenance is missing string 'dedupKey'");
  });

  it('needs an external id', async () => {
    const adapter: PollFetchCallback<Rec> = async function* () {
      yield { deleted: true, externalId: '', cursor: 1 };
    };
    const source = new PollChangeSource({ adapter, config: pollConfig() });
    await expect(collect(source.listChanges(subscription, null))).rejects.toThrow("a deleted item is missing string 'externalId'");
  });
});

describe('polling under cdc: a delete by `isDeleted`', () => {
  it('keeps the `dedupKey` of its record', async () => {
    const adapter: PollFetchCallback<Rec> = async function* () {
      yield { record: rec('b', 'gone'), cursor: 'b' };
    };
    adapter.isDeleted = () => true;
    const out = await collect(new PollChangeSource({ adapter, config: pollConfig('cdc') }).listChanges(subscription, null));
    expect(out).toEqual([{ externalId: 'b', operation: 'deleted', cursor: 'b', source: 'cdc', dedupKey: 'e-b' }]);
  });
});

describe('a webhook queue: `{ deleted: true, externalId, cursor }`', () => {
  it('is a delete with no record, its `eventId` the dedup key when it has one', async () => {
    const queue: WebhookFetchCallback<Rec> = async function* () {
      yield { deleted: true, externalId: 'x', eventId: 'evt-9', cursor: 7 };
      yield { deleted: true, externalId: 'y' };
    };
    const out = await collect(new WebhookChangeSource({ queue, config: hookConfig }).listChanges(subscription, null));
    expect(out).toEqual([
      { externalId: 'x', operation: 'deleted', cursor: 7, source: 'webhook', dedupKey: 'evt-9' },
      { externalId: 'y', operation: 'deleted', cursor: null, source: 'webhook', dedupKey: undefined },
    ]);
  });

  it('needs an external id', async () => {
    const queue: WebhookFetchCallback<Rec> = async function* () {
      yield { deleted: true, externalId: '' };
    };
    const source = new WebhookChangeSource({ queue, config: hookConfig });
    await expect(collect(source.listChanges(subscription, null))).rejects.toThrow("is missing string 'externalId'");
  });
});

describe.each(Object.entries(WHOLE))('%s: `isDeleted`, for a record that comes whole', (_name, make) => {
  const records = [rec('a'), rec('b', 'gone'), rec('c')];
  const run = (isDeleted?: (r: Rec) => boolean) => collect(make(records, isDeleted).listChanges(subscription, null));

  it('is a delete for `true`, with no record, and the record for `false`', async () => {
    const out = await run((r) => r.status === 'gone');
    expect(changes(out)).toEqual(['updated a', 'deleted b', 'updated c']);
    expect(out[1]!.record).toBeUndefined();
    expect(out[1]!.cursor).toBe('b');
  });

  it('is asked as a member of the callback', async () => {
    let self: unknown;
    const out = await run(function (this: unknown) {
      self = this;
      return false;
    });
    expect(typeof self).toBe('function');
    expect(changes(out)).toEqual(['updated a', 'updated b', 'updated c']);
  });

  it.each([
    ['throws', () => { throw new Error('no status'); }, 'no status'],
    ['answers a promise', () => Promise.resolve(true), 'isDeleted answered a promise'],
    ['answers a rejected promise', () => Promise.reject(new Error('later')), 'isDeleted answered a promise'],
    ['answers undefined', () => undefined, 'isDeleted answered undefined'],
    ['answers a word', () => 'cancelled', 'isDeleted answered string'],
    ['answers null', () => null, 'isDeleted answered null'],
  ])('%s: that record is `unread`, and the next one is read', async (_what, answer, message) => {
    const out = await run(((r: Rec) => (r.external_id === 'b' ? answer() : false)) as never);
    expect(changes(out)).toEqual(['updated a', 'unread b', 'updated c']);
    const b = out[1] as Extract<Change<Rec>, { operation: 'unread' }>;
    expect(b.record).toBeUndefined();
    expect(String((b.error as Error).message)).toContain(message);
  });
});

describe.each(['polling', 'webhook'])('%s: a `deleted` that is not a boolean', (kind) => {
  const run = (items: unknown[]) => {
    const callback = async function* () {
      yield* items as never[];
    };
    const source =
      kind === 'polling'
        ? new PollChangeSource<Rec>({ adapter: callback, config: pollConfig(), label: 'src' })
        : new WebhookChangeSource<Rec>({ queue: callback, config: hookConfig, label: 'src' });
    return collect(source.listChanges(subscription, null));
  };

  it.each([
    ['1 on a delete', { deleted: 1, externalId: 'b', cursor: 1 }, 'number'],
    ["'true' on a delete", { deleted: 'true', externalId: 'b', cursor: 1 }, 'string'],
    ['1 beside a record', { deleted: 1, record: rec('b'), cursor: 1 }, 'number'],
    ['null beside a record', { deleted: null, record: rec('b'), cursor: 1 }, 'null'],
  ])('%s fails that record by name, and the next one is read', async (_what, item, is) => {
    const out = await run([item, { record: rec('c'), cursor: 2 }]);
    expect(changes(out)).toEqual(['unread b', 'updated c']);
    expect(String((out[0] as { error: Error }).error.message)).toBe(
      `src: \`deleted\` of 'b' is ${is}, and has to be true, false or left out`,
    );
  });
});

describe('a source that has nothing, or breaks off', () => {
  it.each(Object.entries(WHOLE))('%s: an empty answer is no change at all', async (_name, make) => {
    expect(await collect(make([]).listChanges(subscription, 'here'))).toEqual([]);
  });

  it('incremental read: an empty answer is no change at all', async () => {
    expect(await collect(new Events([]).listChanges(subscription, 'here'))).toEqual([]);
  });
});
