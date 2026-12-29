/**
 * DrizzleIntegrationRunRecorder — Drizzle-backed `IIntegrationRunRecorder` (SYNC-4).
 *
 * Generic write path only — extracted from the source app's
 * `IntegrationRunRecorderService`, minus CRM-specific convenience methods. Those
 * stay consumer-owned; the subsystem ships the substrate.
 *
 * ## Responsibilities
 *
 *   - `startRun`     — INSERT integration_runs row in status='running', returns id.
 *   - `recordItem`   — validates `changedFields` via `FieldDiffSchema.parse`
 *                      BEFORE the INSERT; a malformed shape throws before
 *                      any DB call fires. Enforces the ADR-0003 contract at
 *                      the write boundary.
 *   - `completeRun`  — UPDATE integration_runs with terminal status, counts,
 *                      cursor_after, duration_ms, completed_at.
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
import { and, desc, eq, isNull, type SQL } from 'drizzle-orm';
import type { DrizzleClient, DrizzleTx } from '../../types/drizzle';
import type {
  CompleteRunInput,
  IIntegrationRunRecorder,
  RecordItemInput,
  StartRunInput,
  IntegrationRunSummary,
} from './integration-run-recorder.protocol';
import { integrationRuns, integrationRunItems, integrationSubscriptions } from './integration-audit.schema';
import { FieldDiffSchema } from './integration-field-diff.protocol';
import { assertTenantId } from './integration-errors';

export class DrizzleIntegrationRunRecorder implements IIntegrationRunRecorder {
  private readonly multiTenant: boolean;

  constructor(
    private readonly db: DrizzleClient,
    multiTenant?: boolean,
  ) {
    this.multiTenant = multiTenant ?? false;
  }

  async startRun(input: StartRunInput): Promise<{ id: string }> {
    assertTenantId(input.tenantId, {
      multiTenant: this.multiTenant,
      operation: 'startRun',
    });

    const rows = await this.db
      .insert(integrationRuns)
      .values({
        subscriptionId: input.subscriptionId,
        direction: input.direction,
        action: input.action,
        status: 'running',
        cursorBefore: input.cursorBefore ?? null,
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
    return { id };
  }

  transaction<R>(work: (tx?: DrizzleTx) => Promise<R>): Promise<R> {
    // A plain transaction, not `onceMore`: the runner's second try runs the record again from its read (SYNC-TX-1).
    return this.db.transaction((tx) => work(tx as DrizzleTx));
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

    await (tx ?? this.db).insert(integrationRunItems).values({
      integrationRunId: input.integrationRunId,
      entityType: input.entityType,
      externalId: input.externalId,
      localId: input.localId ?? null,
      operation: input.operation,
      status: input.status,
      changedFields: input.changedFields,
      title: input.title ?? null,
      error: input.error ?? null,
      tenantId: input.tenantId ?? null,
    });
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
      tenantId: row.tenantId,
    }));
  }

  async completeRun(runId: string, input: CompleteRunInput): Promise<void> {
    await this.db
      .update(integrationRuns)
      .set({
        status: input.status,
        recordsFound: input.recordsFound,
        recordsProcessed: input.recordsProcessed,
        cursorAfter: input.cursorAfter ?? null,
        durationMs: input.durationMs,
        error: input.error ?? null,
        completedAt: new Date(),
      })
      .where(eq(integrationRuns.id, runId));
  }
}
