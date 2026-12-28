/**
 * Integration subsystem — run-recorder protocol (port)
 *
 * `IIntegrationRunRecorder` is the write side of the audit log. `ExecuteIntegrationUseCase`
 * (SYNC-5) calls `startRun` at the top of the loop, `recordItem` for each
 * processed change, and `completeRun` in a `finally` block so a run always
 * reaches a terminal status.
 *
 * The Drizzle backend (SYNC-4) persists against `integration_runs` / `integration_run_items`
 * from the SYNC-1 schema; `MemoryRunRecorder` is the memory backend.
 *
 * `changed_fields` on `recordItem` is validated by the implementation via
 * `FieldDiffSchema.parse` (ADR-0003 contract). Orchestrator callers pass the
 * `DiffResult` the differ returned — `'noop'` is translated to `{}` by the
 * orchestrator before reaching the recorder, so the recorder's input is
 * always a `FieldDiff`.
 */
import { storableText } from '../../failure-reason';
import type { DrizzleTx } from '../../types/drizzle';
import type { FieldDiff } from './integration-field-diff.protocol';

// ============================================================================
// Lifecycle — inputs
// ============================================================================

/** Args for `startRun`. Mirrors the non-nullable columns on `integration_runs`. */
export interface StartRunInput {
  readonly subscriptionId: string;
  readonly direction: 'inbound' | 'outbound';
  readonly action: 'poll' | 'cdc' | 'webhook' | 'manual' | 'writeback';
  /**
   * Tenant id when `INTEGRATION_MULTI_TENANT` is enabled. The recorder's own
   * boundary rule (SYNC-6) enforces non-null when the flag is on;
   * orchestrator passes it through from `ExecuteIntegrationInput.tenantId`.
   */
  readonly tenantId?: string | null;
}

/** Args for `recordItem`. Mirrors the non-nullable columns on `integration_run_items`. */
export interface RecordItemInput {
  readonly integrationRunId: string;
  readonly entityType: string;
  readonly externalId: string;
  readonly localId?: string | null;
  readonly operation: 'created' | 'updated' | 'deleted' | 'noop';
  readonly status: 'success' | 'failed' | 'skipped';
  /**
   * Structured per-field diff — ADR-0003. `{}` for noop / skipped items.
   * The recorder validates this against `FieldDiffSchema` on every write.
   */
  readonly changedFields: FieldDiff;
  readonly title?: string | null;
  readonly error?: string | null;
  readonly tenantId?: string | null;
}

/** Args for `completeRun`. */
export interface CompleteRunInput {
  readonly status: 'success' | 'no_changes' | 'failed';
  readonly recordsFound: number;
  readonly recordsProcessed: number;
  readonly cursorAfter: unknown | null;
  readonly durationMs: number;
  readonly error?: string | null;
  /** Why the source lost its position and read everything again (SYNC-DELETE-1); `null` when it didn't. */
  readonly positionLost?: string | null;
}

/** `positionLost` as a backend stores it: text a column takes (a NUL character would fail the run's end). */
export const storedReason = (why: string | null | undefined): string | null =>
  why === null || why === undefined ? null : storableText(why, 2000);

/**
 * Reads the subscription's cursor inside the start of a run, on its transaction: `cursors.get(id, tenant, { tx })`,
 * which locks the row, so that no other run starts or ends until this start has.
 */
export type ReadCursor = (tx?: DrizzleTx) => Promise<unknown | null>;

/** Saves the subscription's cursor inside the end of a run, on its transaction: `cursors.put(id, cursor, tenant, tx)`. */
export type SaveCursor = (tx?: DrizzleTx) => Promise<void>;

// ============================================================================
// Read projection — `listRecent`
// ============================================================================

/**
 * Denormalized view of one `integration_runs` row, JOINed against
 * `integration_subscriptions` to surface `connectionId` in a single read. Consumed
 * by the OBS-5 observability composer (epic #195).
 *
 * `recordsProcessed` is the denormalized column on `integration_runs` — it does NOT
 * count `integration_run_items` rows. A correlated subquery per run would be
 * required for a true item count; deferred as a follow-up if needed.
 *
 * Memory backends can't know `connectionId` without subscription metadata
 * — see each memory backend for the seedable `subscriptions` side-map that
 * tests populate. When metadata is missing, memory backends emit an empty
 * string so the shape stays stable (documented in the memory backend).
 */
export interface IntegrationRunSummary {
  readonly id: string;
  readonly subscriptionId: string;
  /** Resolved by Drizzle via JOIN; empty string from memory if not seeded. */
  readonly connectionId: string;
  readonly status: 'running' | 'success' | 'no_changes' | 'failed';
  readonly startedAt: Date;
  readonly completedAt: Date | null;
  readonly recordsProcessed: number;
  /** Why the source lost its position in this run, or `null`. */
  readonly positionLost: string | null;
  readonly tenantId: string | null;
}

// ============================================================================
// IIntegrationRunRecorder
// ============================================================================

export interface IIntegrationRunRecorder {
  /**
   * Claims the subscription and opens its `integration_runs` row in `status = 'running'`, with a lease (SYNC-LOCK-1).
   * In one transaction: `readCursor`; the subscription's runs whose lease has ended are closed as `failed`; another
   * still running throws `IntegrationAlreadyRunningError`, and so does a lock that can't be had in time.
   */
  startRun(input: StartRunInput, readCursor: ReadCursor): Promise<{ id: string; cursorBefore: unknown | null }>;

  /** Renews the lease of a run that is still `running`. `false`: it was closed. */
  renewRun(runId: string): Promise<boolean>;

  /**
   * Appends one `integration_run_items` row, on `tx` when given one. Throws if `changedFields` is malformed, and
   * `IntegrationRunLostError` if the run is closed: the row is added only while it is `running`.
   */
  recordItem(input: RecordItemInput, tx?: DrizzleTx): Promise<void>;

  /**
   * Runs `work` in one transaction of the database the log is in, which is the one the synced rows are in, and runs it
   * once: what a failed one costs is the caller's to decide. A backend with no transaction calls `work(undefined)`, and
   * then nothing is rolled back.
   */
  transaction<R>(work: (tx?: DrizzleTx) => Promise<R>): Promise<R>;

  /**
   * Finalizes a run that is still `running`; a closed one throws `IntegrationRunLostError`. `saveCursor` runs in the
   * same transaction, before the close (SYNC-LOCK-1): both are there or neither, so a lost run never moves the cursor.
   * It saves the subscription's row, which locks it, as the start does first. The orchestrator closes every run that
   * keeps its lease, `'failed'` when the source threw or the app is stopping; one whose process died is closed by the
   * next start of the subscription.
   */
  completeRun(runId: string, input: CompleteRunInput, saveCursor?: SaveCursor): Promise<void>;

  /**
   * Recent `integration_runs` rows ordered by `started_at DESC`, capped at `limit`.
   *
   * Filter is `subscriptionId` — the natural FK on `integration_runs`. An
   * integration-wide view requires filtering on `integration_subscriptions.connection_id`
   * through the JOIN and is deferred as a follow-up (epic #195 OBS-4 spec).
   *
   * @param limit           hard cap on rows returned (no implicit default)
   * @param subscriptionId  optional FK filter; omit for cross-subscription view
   * @param tenantId        required by Drizzle backend when
   *                        `INTEGRATION_MULTI_TENANT` is on (throws
   *                        `MissingTenantIdError` otherwise). Used whenever
   *                        given
   */
  listRecent(
    limit: number,
    subscriptionId?: string,
    tenantId?: string | null,
  ): Promise<IntegrationRunSummary[]>;
}
