/**
 * DrizzleIntegrationRunRecorder — Drizzle-backed `IIntegrationRunRecorder` (SYNC-4).
 *
 * Generic write path only — extracted from the source app's
 * `IntegrationRunRecorderService`, minus CRM-specific convenience methods. Those
 * stay consumer-owned; the subsystem ships the substrate.
 *
 * ## Responsibilities
 *
 *   - `startRun`     — claims the subscription in one transaction and inserts its run with a lease (SYNC-LOCK-1).
 *   - `renewRun`     — renews the lease of a run that is still open.
 *   - `recordItem`   — validates `changedFields` via `FieldDiffSchema.parse`
 *                      BEFORE the INSERT; a malformed shape throws before
 *                      any DB call fires. Enforces the ADR-0003 contract at
 *                      the write boundary.
 *   - `completeRun`  — in one transaction: the caller's cursor save, then the open run's terminal status, counts,
 *                      cursor_after, duration_ms, completed_at. A closed run rolls both back.
 *
 * ## Multi-tenancy
 *
 * When `INTEGRATION_MULTI_TENANT` is true (SYNC-6):
 *   - `startRun`, `recordItem` and `listRecent` require a `tenantId`: a tenant, or `null` for rows with none.
 *     Enforcement goes through the shared `assertTenantId` helper so the
 *     error message shape matches the orchestrator entry point + the
 *     cursor-store backends.
 *   - `completeRun` does NOT re-check tenancy — the run id was returned
 *     by `startRun` which already enforced it, and run ids are uuids that
 *     aren't guessable cross-tenant. Matches JOB-3's pattern of trusting
 *     the run-id for downstream mutations.
 */
import { and, desc, eq, gt, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import type { DrizzleClient, DrizzleTx } from '../../types/drizzle';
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
import { integrationRuns, integrationRunItems, integrationSubscriptions } from './integration-audit.schema';
import { FieldDiffSchema } from './integration-field-diff.protocol';
import {
  assertTenantId,
  IntegrationAlreadyRunningError,
  IntegrationRunLostError,
  IntegrationSubscriptionLockedError,
} from './integration-errors';
import { RUN_TIMING } from './run-lease';
import { sqlStateOf } from '../../failure-reason';
import { createLogger } from '../../logger';

/** When a lease taken now ends. Postgres's clock, and not `now()`, which stands still while a statement waits. */
const leaseEnd = (): SQL => sql`clock_timestamp() + make_interval(secs => ${RUN_TIMING.leaseSeconds})`;

/**
 * The recorder's transactions, whatever the database's default is. Under `repeatable read` a start would not see the
 * row of the start it waited for, and a record's or an end's transaction would fail (40001) when the run's lease was
 * renewed after it began.
 */
const READ_COMMITTED = { isolationLevel: 'read committed' } as const;

export class DrizzleIntegrationRunRecorder implements IIntegrationRunRecorder {
  private readonly multiTenant: boolean;
  private readonly logger = createLogger(DrizzleIntegrationRunRecorder.name);

  constructor(
    private readonly db: DrizzleClient,
    multiTenant?: boolean,
  ) {
    this.multiTenant = multiTenant ?? false;
  }

  async startRun(input: StartRunInput, readCursor: ReadCursor): Promise<{ id: string; cursorBefore: unknown | null }> {
    assertTenantId(input.tenantId, {
      multiTenant: this.multiTenant,
      operation: 'startRun',
    });
    const { subscriptionId } = input;
    const running = and(eq(integrationRuns.subscriptionId, subscriptionId), eq(integrationRuns.status, 'running'));

    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '2s'`);
        // Locks the subscription's row: starts and ends of its runs wait for one another here.
        const cursorBefore = await readCursor(tx as DrizzleTx);
        // Waits for the record a dead run has in hand, whose transaction holds its row.
        await tx
          .update(integrationRuns)
          .set({ status: 'failed', error: 'its lease ended', completedAt: sql`clock_timestamp()` })
          .where(
            and(
              running,
              or(
                isNull(integrationRuns.leaseUntil),
                lte(integrationRuns.leaseUntil, sql`clock_timestamp()`),
                // Further ahead than a lease lasts: nobody renewed it just now (Postgres's clock was set back).
                gt(integrationRuns.leaseUntil, leaseEnd()),
              ),
            ),
          );
        const [held] = await tx
          .select({ id: integrationRuns.id, startedAt: integrationRuns.startedAt })
          .from(integrationRuns)
          .where(running)
          .limit(1);
        if (held) throw new IntegrationAlreadyRunningError(subscriptionId, held);

        const rows = await tx
          .insert(integrationRuns)
          .values({
            subscriptionId,
            direction: input.direction,
            action: input.action,
            status: 'running',
            cursorBefore: cursorBefore ?? null,
            leaseUntil: leaseEnd(),
            tenantId: input.tenantId ?? null,
          })
          .returning({ id: integrationRuns.id });
        const id = rows[0]?.id;
        if (!id) {
          // Drizzle's insert().returning() contract: at least one row is
          // returned for every successful INSERT. A missing id would indicate
          // a driver misbehavior; throw loudly rather than return bogus data.
          throw new Error('DrizzleIntegrationRunRecorder: INSERT RETURNING produced no id');
        }
        return { id, cursorBefore };
      }, READ_COMMITTED);
    } catch (error) {
      // `lock_not_available`: the start waited out its 2 seconds.
      if (sqlStateOf(error)?.code !== '55P03') throw error;
      const locked = new IntegrationSubscriptionLockedError(subscriptionId);
      this.logger.warn(locked.message);
      throw locked;
    }
  }

  async renewRun(runId: string): Promise<boolean> {
    const renewed = await this.db
      .update(integrationRuns)
      .set({ leaseUntil: leaseEnd() })
      .where(and(eq(integrationRuns.id, runId), eq(integrationRuns.status, 'running')))
      .returning({ id: integrationRuns.id });
    return renewed.length > 0;
  }

  transaction<R>(work: (tx?: DrizzleTx) => Promise<R>): Promise<R> {
    // A plain transaction, not `onceMore`: the runner's second try runs the record again from its read (SYNC-TX-1).
    return this.db.transaction((tx) => work(tx as DrizzleTx), READ_COMMITTED);
  }

  async recordItem(input: RecordItemInput, tx?: DrizzleTx): Promise<void> {
    assertTenantId(input.tenantId, {
      multiTenant: this.multiTenant,
      operation: 'recordItem',
    });

    // ADR-0003 contract enforcement — reject malformed changedFields
    // before the DB call fires. `parse` throws a ZodError; callers see
    // the validation failure, not a DB constraint error.
    FieldDiffSchema.parse(input.changedFields);

    // The guard is in the insert: a row comes only from a run that is still open. `for share` makes a closer wait for
    // the transaction this is in, and so for the record in hand.
    const db = tx ?? this.db;
    const items = integrationRunItems;
    const added = await db
      .insert(items)
      .select(
        db
          .select({
            integrationRunId: integrationRuns.id,
            entityType: sql`${input.entityType}::text`,
            externalId: sql`${input.externalId}::text`,
            localId: sql`${input.localId ?? null}::text`,
            operation: sql`${input.operation}::text`,
            status: sql`${input.status}::text`,
            changedFields: sql`${sql.param(input.changedFields, items.changedFields)}::jsonb`,
            title: sql`${input.title ?? null}::text`,
            error: sql`${input.error ?? null}::text`,
            tenantId: sql`${input.tenantId ?? null}::text`,
          })
          .from(integrationRuns)
          .where(and(eq(integrationRuns.id, input.integrationRunId), eq(integrationRuns.status, 'running')))
          .for('share') as never,
      )
      .returning({ id: items.id });
    if (added.length === 0) throw new IntegrationRunLostError(input.integrationRunId);
  }

  async listRecent(
    limit: number,
    subscriptionId?: string,
    tenantId?: string | null,
  ): Promise<IntegrationRunSummary[]> {
    assertTenantId(tenantId, {
      multiTenant: this.multiTenant,
      operation: 'listRecent',
    });

    // JOIN against integration_subscriptions to resolve `connection_id` per run.
    // `integration_runs.subscription_id` is a non-null FK so INNER JOIN is correct;
    // there should be no orphaned runs.
    const conditions: SQL[] = [];
    if (subscriptionId !== undefined) {
      conditions.push(eq(integrationRuns.subscriptionId, subscriptionId));
    }
    // A tenant that is named is used, whatever `multiTenant` says: the option only makes naming one compulsory.
    if (tenantId !== undefined) {
      conditions.push(tenantId === null ? isNull(integrationRuns.tenantId) : eq(integrationRuns.tenantId, tenantId));
    }
    const where =
      conditions.length === 0
        ? undefined
        : conditions.length === 1
          ? conditions[0]
          : and(...conditions);

    const rows = await this.db
      .select({
        id: integrationRuns.id,
        subscriptionId: integrationRuns.subscriptionId,
        connectionId: integrationSubscriptions.connectionId,
        status: integrationRuns.status,
        startedAt: integrationRuns.startedAt,
        completedAt: integrationRuns.completedAt,
        recordsProcessed: integrationRuns.recordsProcessed,
        positionLost: integrationRuns.positionLost,
        tenantId: integrationRuns.tenantId,
      })
      .from(integrationRuns)
      .innerJoin(
        integrationSubscriptions,
        eq(integrationRuns.subscriptionId, integrationSubscriptions.id),
      )
      .where(where)
      .orderBy(desc(integrationRuns.startedAt))
      .limit(limit);

    return rows.map((row) => ({
      id: row.id,
      subscriptionId: row.subscriptionId,
      connectionId: row.connectionId,
      status: row.status,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      recordsProcessed: row.recordsProcessed,
      positionLost: row.positionLost,
      tenantId: row.tenantId,
    }));
  }

  async completeRun(runId: string, input: CompleteRunInput, saveCursor?: SaveCursor): Promise<void> {
    await this.db.transaction(async (tx) => {
      // First the subscription's row, which the save locks: the order a start locks in. The other way round, the two
      // can deadlock. A run that turns out to be closed rolls the save back.
      await saveCursor?.(tx as DrizzleTx);
      const closed = await tx
        .update(integrationRuns)
        .set({
          status: input.status,
          recordsFound: input.recordsFound,
          recordsProcessed: input.recordsProcessed,
          cursorAfter: input.cursorAfter ?? null,
          durationMs: input.durationMs,
          error: input.error ?? null,
          positionLost: storedReason(input.positionLost),
          completedAt: new Date(),
        })
        .where(and(eq(integrationRuns.id, runId), eq(integrationRuns.status, 'running')))
        .returning({ id: integrationRuns.id });
      if (closed.length === 0) throw new IntegrationRunLostError(runId);
    }, READ_COMMITTED);
  }
}
