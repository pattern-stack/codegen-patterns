/**
 * MemoryRunRecorder — in-memory backend for `IIntegrationRunRecorder` (SYNC-6).
 *
 * Test double so `IntegrationModule.forRoot({ backend: 'memory' })` is genuinely
 * end-to-end runnable without Postgres. Mirrors the role of
 * `MemoryCursorStore`: plain keyed state, `clear()` helper for
 * `beforeEach` resets, public inspection surface so tests can assert on
 * the recorded run + item timeline without scraping logs.
 *
 * Validates `changedFields` through `FieldDiffSchema.parse` on every
 * `recordItem` call — same ADR-0003 contract as the Drizzle backend. An
 * in-memory recorder that skipped the validation would be a silently
 * weaker contract than production.
 *
 * `startRun` generates a uuid via `crypto.randomUUID()` (Node 19+ / Bun).
 * We don't import `uuid` because the subsystem has no other use for it.
 *
 * ## Multi-tenancy
 *
 * `tenantId` is recorded on the in-memory row, and `listRecent` lists only the
 * tenant it is given (`null`: the runs with none). With the option on, a list
 * that names none throws, as the Drizzle one does. The writes don't: that is
 * the orchestrator's job (SYNC-6).
 */
import type {
  CompleteRunInput,
  IIntegrationRunRecorder,
  ReadCursor,
  RecordItemInput,
  SaveCursor,
  StartRunInput,
  IntegrationRunSummary,
} from './integration-run-recorder.protocol';
import { storedReason } from './integration-run-recorder.protocol';
import type { DrizzleTx } from '../../types/drizzle';
import { FieldDiffSchema } from './integration-field-diff.protocol';
import { assertTenantId, IntegrationAlreadyRunningError, IntegrationRunLostError } from './integration-errors';

/**
 * Optional per-subscription metadata a test can seed on the memory backend
 * so `listRecent` can surface `connectionId`. The memory recorder's write
 * path never persists subscription rows (it only stores runs + items), so
 * `listRecent` has no way to derive `connectionId` on its own. Tests that
 * care about the field should populate `subscriptions` before calling
 * `listRecent`; calls that don't seed get an empty string and a stable
 * shape (see `listRecent` below).
 */
export interface MemoryIntegrationSubscription {
  connectionId: string;
  adapter: string;
  domain: string;
  externalRef: string | null;
  lastIntegrationAt?: Date | null;
  updatedAt: Date;
  tenantId?: string | null;
}

/**
 * Concrete run row as held in memory. Shape mirrors the interesting
 * columns on `integration_runs` so assertions read like DB queries.
 */
export interface MemoryRunRecord {
  id: string;
  subscriptionId: string;
  direction: 'inbound' | 'outbound';
  action: 'poll' | 'cdc' | 'webhook' | 'manual' | 'writeback';
  status: 'running' | 'success' | 'no_changes' | 'failed';
  cursorBefore: unknown | null;
  cursorAfter: unknown | null;
  recordsFound: number;
  recordsProcessed: number;
  durationMs: number | null;
  error: string | null;
  positionLost: string | null;
  tenantId: string | null;
  startedAt: Date;
  completedAt: Date | null;
}

export class MemoryRunRecorder implements IIntegrationRunRecorder {
  /**
   * All started runs keyed by id. Public so tests can inspect lifecycle
   * transitions without poking through recording methods.
   */
  readonly runs: Map<string, MemoryRunRecord> = new Map();

  /**
   * Items keyed by `integration_run_id`, array order matches insertion order —
   * mirrors the timeline the `(integration_run_id, created_at)` index produces
   * in Postgres.
   */
  readonly items: Map<string, RecordItemInput[]> = new Map();

  /**
   * Seedable subscription metadata — tests populate this to make
   * `listRecent` return meaningful `connectionId` values. The memory
   * backend doesn't track subscriptions on its own (only runs + items), so
   * this map is the intentional extension point: tests write entries for
   * the subscription ids they use, production code never touches it.
   */
  readonly subscriptions: Map<string, MemoryIntegrationSubscription> = new Map();

  constructor(private readonly multiTenant: boolean = false) {}

  /** A second run of a subscription is refused in the same process. There is no lease: nothing here outlives it. */
  async startRun(input: StartRunInput, readCursor: ReadCursor): Promise<{ id: string; cursorBefore: unknown | null }> {
    const cursorBefore = await readCursor(undefined);
    // Looked for and inserted with no `await` between, so two starts can't both pass.
    const held = this.getRunsForSubscription(input.subscriptionId).find((run) => run.status === 'running');
    if (held) throw new IntegrationAlreadyRunningError(input.subscriptionId, held);
    const id = crypto.randomUUID();
    this.runs.set(id, {
      id,
      subscriptionId: input.subscriptionId,
      direction: input.direction,
      action: input.action,
      status: 'running',
      cursorBefore: cursorBefore ?? null,
      cursorAfter: null,
      recordsFound: 0,
      recordsProcessed: 0,
      durationMs: null,
      error: null,
      positionLost: null,
      tenantId: input.tenantId ?? null,
      startedAt: new Date(),
      completedAt: null,
    });
    this.items.set(id, []);
    return { id, cursorBefore };
  }

  async renewRun(runId: string): Promise<boolean> {
    return this.runs.get(runId)?.status === 'running';
  }

  /** No transaction here: `work` gets none, and a throw rolls nothing back. */
  transaction<R>(work: (tx?: DrizzleTx) => Promise<R>): Promise<R> {
    return work(undefined);
  }

  async recordItem(input: RecordItemInput): Promise<void> {
    // Same ADR-0003 contract as the Drizzle backend.
    FieldDiffSchema.parse(input.changedFields);

    const bucket = this.items.get(input.integrationRunId);
    if (!bucket) {
      throw new Error(
        `MemoryRunRecorder.recordItem: no run started for id '${input.integrationRunId}'. ` +
          `Call startRun(...) first.`,
      );
    }
    if (this.runs.get(input.integrationRunId)?.status !== 'running') throw new IntegrationRunLostError(input.integrationRunId);
    bucket.push(input);
  }

  async completeRun(runId: string, input: CompleteRunInput, saveCursor?: SaveCursor): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) {
      throw new Error(
        `MemoryRunRecorder.completeRun: no run started for id '${runId}'.`,
      );
    }
    if (run.status !== 'running') throw new IntegrationRunLostError(runId);
    // No transaction: the cursor is saved first, and a save that fails leaves the run open.
    await saveCursor?.(undefined);
    run.status = input.status;
    run.recordsFound = input.recordsFound;
    run.recordsProcessed = input.recordsProcessed;
    run.cursorAfter = input.cursorAfter ?? null;
    run.durationMs = input.durationMs;
    run.error = input.error ?? null;
    run.positionLost = storedReason(input.positionLost);
    run.completedAt = new Date();
  }

  async listRecent(
    limit: number,
    subscriptionId?: string,
    tenantId?: string | null,
  ): Promise<IntegrationRunSummary[]> {
    assertTenantId(tenantId, { multiTenant: this.multiTenant, operation: 'listRecent' });
    // As the Drizzle backend: a tenant that is named is used.
    const filtered = Array.from(this.runs.values()).filter(
      (r) =>
        (subscriptionId === undefined || r.subscriptionId === subscriptionId) &&
        (tenantId === undefined || r.tenantId === tenantId),
    );
    return filtered
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
      .slice(0, limit)
      .map((r) => ({
        id: r.id,
        subscriptionId: r.subscriptionId,
        // connectionId is only knowable if the test seeded subscriptions
        // metadata; empty string otherwise. The Drizzle backend resolves
        // it via JOIN, which is the production path.
        connectionId:
          this.subscriptions.get(r.subscriptionId)?.connectionId ?? '',
        status: r.status,
        startedAt: r.startedAt,
        completedAt: r.completedAt,
        recordsProcessed: r.recordsProcessed,
        positionLost: r.positionLost,
        tenantId: r.tenantId,
      }));
  }

  /** Reset state. Tests call this in `beforeEach`. */
  clear(): void {
    this.runs.clear();
    this.items.clear();
    this.subscriptions.clear();
  }

  // ─── test ergonomics ─────────────────────────────────────────────────

  /** All runs for a subscription, newest first. Timeline reads. */
  getRunsForSubscription(subscriptionId: string): MemoryRunRecord[] {
    return Array.from(this.runs.values())
      .filter((r) => r.subscriptionId === subscriptionId)
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  }

  /** All item rows for a run, insertion-ordered. */
  getItemsForRun(runId: string): RecordItemInput[] {
    return this.items.get(runId) ?? [];
  }
}
