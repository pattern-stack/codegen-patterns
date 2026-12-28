/**
 * Integration subsystem — `PollChangeSource<T>` primitive (#226-3, ADR-033).
 *
 * Generic poll-mode `IChangeSource<T>` implementation parameterized by a
 * parsed `DetectionConfig` (poll mode) and a consumer-supplied
 * `PollFetchCallback<T>`. The primitive owns:
 *
 *   - filter resolution (flat-AND vocabulary per epic decision Q3 — richer
 *     boolean expressions deferred);
 *   - field mapping → `Change.externalId` derivation;
 *   - cursor strategy passthrough (the orchestrator passes the prior cursor
 *     by-value per ADR-033 / #226-2; the callback yields the next cursor
 *     per record; the primitive simply stamps it onto `Change<T>`);
 *   - `Change<T>.source` provenance (`'poll'` by default);
 *   - middleware-chain composition (the `ChangeMiddleware<T>` shape
 *     locked in #226-1).
 *
 * Shape locks (decision memo Q5):
 *   - `PollFetchContext = { subscription, cursor, filters }` — explicitly
 *     NO `userId` / `tenantId`. Run-scope identity is closed over by the
 *     consumer at adapter construction (or resolved inside the callback
 *     via consumer services). Threading it through the seam would force
 *     port expansion every time run-context grows.
 *
 * The adapter callback returns `{ record: T; cursor: PollCursor }` — the
 * primitive does not reach into the record to extract a cursor itself.
 * `cursor.field` from `DetectionConfig.poll.cursor` is metadata for codegen
 * + adapters; the primitive trusts what the callback yielded.
 */

import type {
  DetectionConfig,
  ResolvedFilter,
} from './detection-config.schema';
import type {
  Change,
  ChangeSource,
  IChangeSource,
  IntegrationSubscriptionView,
} from './integration-change-source.protocol';
import type {
  ChangeIterator,
  ChangeMiddleware,
} from './integration-middleware.protocol';
import { badDeleted, markOf, type DeletedMark } from './source-mark';

// ============================================================================
// Cursor + adapter callback shapes
// ============================================================================

/**
 * Opaque poll-cursor shape. Each provider/entity pair binds it concretely
 * via the cursor strategy (`{ systemModstamp }`, `{ replayId }`, etc.); the
 * primitive treats it as an opaque value to pass through.
 */
export type PollCursor = unknown;

/**
 * The context the primitive forwards to the adapter callback. Locked to
 * exactly three fields per decision memo Q5 — `userId` / `tenantId` are
 * NOT here on purpose.
 */
export interface PollFetchContext {
  readonly subscription: IntegrationSubscriptionView;
  readonly cursor: PollCursor | null;
  readonly filters: readonly ResolvedFilter[];
}

/**
 * What the callback yields: a record, or a delete the provider told it of, which needs no record. `cursor` is the
 * position after it, which the orchestrator persists if the run completes successfully. `dedupKey` is the deleted
 * item's event id, and is required when `poll.provenance === 'cdc'`.
 */
export type PollItem<T> =
  | { readonly record: T; readonly cursor: PollCursor; readonly deleted?: false }
  | {
      readonly deleted: true;
      readonly externalId: string;
      readonly cursor: PollCursor;
      readonly dedupKey?: string;
      readonly record?: undefined;
    };

/**
 * Consumer-supplied fetch callback. Returns an async iterable of {@link PollItem}s; `record` is already the canonical
 * `T` (the adapter does provider-side translation). For a provider that sends a deleted record whole, with a mark on
 * it, give the callback an `isDeleted(record)` member.
 */
export interface PollFetchCallback<T> extends DeletedMark<T> {
  (ctx: PollFetchContext): AsyncIterable<PollItem<T>>;
}

// ============================================================================
// Constructor options
// ============================================================================

export interface PollChangeSourceOptions<T> {
  /** Consumer-supplied fetch callback. */
  readonly adapter: PollFetchCallback<T>;
  /**
   * Parsed detection config. MUST be `mode: 'poll'`; the constructor
   * throws if a webhook config is supplied. Codegen-emitted factories
   * call `DetectionConfigSchema.parse(...)` upstream so this is a safety
   * net, not the primary validation point.
   */
  readonly config: DetectionConfig;
  /**
   * Optional middleware chain. First element is the outermost layer:
   * sees `(subscription, cursor)` first and yielded `Change<T>` last.
   * Locked shape (#226-1) — the primitive composes them with its own
   * `listChanges` implementation as the innermost iterator.
   */
  readonly middlewares?: ReadonlyArray<ChangeMiddleware<T>>;
  /**
   * Optional human label for run logs (e.g. `'salesforce-poll-opportunity'`).
   * Defaults to a derived label based on the subscription domain at
   * construction time fallback — adapters are encouraged to provide one.
   */
  readonly label?: string;
}

// ============================================================================
// PollChangeSource<T>
// ============================================================================

export class PollChangeSource<T> implements IChangeSource<T> {
  public readonly label: string;

  private readonly adapter: PollFetchCallback<T>;
  private readonly filters: readonly ResolvedFilter[];
  private readonly externalIdSourceField: string;
  private readonly source: ChangeSource;
  /**
   * When `poll.provenance === 'cdc'`, the field on the emitted record from
   * which `Change<T>.dedupKey` is read — sourced from `poll.cursor.field`
   * (Stripe-style event endpoints carry the event id on the record itself
   * and the cursor advances over the same id). `null` for default poll
   * provenance, which does NOT populate `dedupKey`.
   */
  private readonly dedupKeySourceField: string | null;
  private readonly composed: ChangeIterator<T>;

  constructor(opts: PollChangeSourceOptions<T>) {
    if (opts.config.mode !== 'poll') {
      throw new Error(
        `PollChangeSource requires DetectionConfig.mode === 'poll'; got '${(opts.config as { mode: string }).mode}'`,
      );
    }
    const config = opts.config;

    // Field mapping: locate the entry whose canonical `target` is `external_id`.
    // Adapters emit T already-mapped, but the primitive needs to know which key
    // on T carries the external id so it can stamp `Change.externalId`. That key
    // is the mapping's `source` (the field on the emitted record), NOT its
    // `target` (the canonical column) — they differ whenever the canonical
    // record is vendor-neutral camelCase (e.g. `source: 'externalId'` →
    // `target: 'external_id'`). Source of truth is the mapping table — codegen
    // emits it from YAML, the primitive reads it here.
    const externalIdMapping = config.mapping.find(
      (m) => m.target === 'external_id',
    );
    if (!externalIdMapping) {
      throw new Error(
        "PollChangeSource: DetectionConfig.mapping must include an entry with target 'external_id' so emitted Change<T>.externalId can be populated",
      );
    }
    this.externalIdSourceField = externalIdMapping.source;

    this.adapter = opts.adapter;
    this.filters = config.filters;
    // Provenance: `mode: 'poll'` defaults to `'poll'`; opt into `'cdc'` via
    // `poll.provenance` (Stripe-style event endpoints — wired in #226-4).
    // CDC provenance also stamps `dedupKey` from the cursor's `field`, since
    // those endpoints surface a per-event id on each record (the same id the
    // cursor advances over).
    const isCdc = config.poll.provenance === 'cdc';
    this.source = isCdc ? 'cdc' : 'poll';
    this.dedupKeySourceField = isCdc ? config.poll.cursor.field : null;

    this.label =
      opts.label ?? `poll-change-source:${externalIdMapping.source}`;

    // Compose middleware chain. The terminal iterator is `this.fetch`
    // bound to `this`. First middleware in the array is the outermost
    // layer (sees subscription/cursor first, yielded changes last).
    const inner: ChangeIterator<T> = (sub, cur) => this.fetch(sub, cur);
    const middlewares = opts.middlewares ?? [];
    this.composed = middlewares.reduceRight<ChangeIterator<T>>(
      (next, mw) => mw(next),
      inner,
    );
  }

  listChanges(
    subscription: IntegrationSubscriptionView,
    cursor: unknown | null,
  ): AsyncIterable<Change<T>> {
    return this.composed(subscription, cursor);
  }

  private async *fetch(
    subscription: IntegrationSubscriptionView,
    cursor: unknown | null,
  ): AsyncIterable<Change<T>> {
    const ctx: PollFetchContext = {
      subscription,
      cursor: cursor as PollCursor | null,
      filters: this.filters,
    };

    for await (const item of this.adapter(ctx)) {
      const change = { cursor: item.cursor, source: this.source };
      // Only `true` is a delete: a record that is not sent, or not marked, is never one.
      const odd: unknown = item.deleted;
      if (odd !== true && odd !== false && odd !== undefined) {
        const externalId = this.requireString(
          (item as { externalId?: unknown }).externalId ??
            (item.record as Record<string, unknown> | undefined)?.[this.externalIdSourceField],
          'an item',
          'externalId',
        );
        yield { ...change, externalId, operation: 'unread', error: badDeleted(odd, externalId, this.label) };
        continue;
      }
      if (item.deleted === true) {
        yield {
          ...change,
          externalId: this.requireString(item.externalId, 'a deleted item', 'externalId'),
          operation: 'deleted',
          ...(this.dedupKeySourceField !== null
            ? { dedupKey: this.requireString(item.dedupKey, 'a deleted item of cdc provenance', 'dedupKey') }
            : {}),
        };
        continue;
      }

      const { record } = item;
      const externalIdRaw = (record as Record<string, unknown>)[
        this.externalIdSourceField
      ];
      if (typeof externalIdRaw !== 'string' || externalIdRaw.length === 0) {
        throw new Error(
          `PollChangeSource: record missing string '${this.externalIdSourceField}' — emitted records MUST carry the canonical external id keyed by the mapping source`,
        );
      }
      let dedupKey: string | undefined;
      if (this.dedupKeySourceField !== null) {
        const dedupRaw = (record as Record<string, unknown>)[
          this.dedupKeySourceField
        ];
        if (typeof dedupRaw !== 'string' || dedupRaw.length === 0) {
          throw new Error(
            `PollChangeSource: cdc-provenance record missing string '${this.dedupKeySourceField}' — when poll.provenance === 'cdc' the cursor.field must be present on each record so dedupKey can be populated`,
          );
        }
        dedupKey = dedupRaw;
      }

      const named = {
        ...change,
        externalId: externalIdRaw,
        ...(dedupKey !== undefined ? { dedupKey } : {}),
      };
      // A record is 'updated': the orchestrator's diff stage classifies create-vs-update against local state.
      const mark = markOf(this.adapter, record, 'PollChangeSource');
      if ('error' in mark) yield { ...named, operation: 'unread', error: mark.error };
      else if (mark.deleted) yield { ...named, operation: 'deleted' };
      else yield { ...named, operation: 'updated', record };
    }
  }

  private requireString(value: unknown, of: string, key: string): string {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`PollChangeSource: ${of} is missing string '${key}'`);
    }
    return value;
  }
}
