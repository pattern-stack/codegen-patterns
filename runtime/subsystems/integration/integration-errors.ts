/**
 * Typed errors + shared boundary helpers for the integration subsystem.
 *
 * Classes (not bare Error) so consumers can `instanceof` them in catch
 * blocks and exception filters can map them to HTTP codes.
 *
 * Mirrors the shape of `events-errors.ts` and `jobs-errors.ts`.
 */
import { ConflictError, NotFoundError } from '../../errors';

/**
 * Thrown by the Drizzle cursor-store / run-recorder backends AND by the
 * orchestrator entry point when `INTEGRATION_MULTI_TENANT` is enabled and the
 * call names no tenant. `null` is a value: the rows that belong to none.
 *
 * `operation` identifies the call site (e.g. `'cursor.put'`,
 * `'startRun'`, `'execute'`) so the stack-trace message points at the
 * specific boundary that rejected the input.
 */
export class MissingTenantIdError extends Error {
  override readonly name = 'MissingTenantIdError';
  constructor(operation: string) {
    super(
      `Missing tenantId for integration operation '${operation}'. IntegrationModule is ` +
        `configured with multiTenant: true, so every call names its tenant: ` +
        `tenantId: '<id>', or tenantId: null for rows that belong to none.`,
    );
  }
}

/**
 * A cursor save that changed no row. Thrown, not passed over: the run would report success and the next one would read
 * everything again. `tenantId` is the one the save named; `exists`, whether the subscription is there at all.
 */
export class SubscriptionNotSavedError extends Error {
  override readonly name = 'SubscriptionNotSavedError';
  constructor(subscriptionId: string, tenantId: string | null | undefined, exists: boolean) {
    const why =
      !exists || tenantId === undefined
        ? 'has no row, so its cursor was not saved'
        : tenantId === null
          ? 'belongs to a tenant and this save is for rows with none, so its cursor was not saved'
          : `is not tenant '${tenantId}''s, so its cursor was not saved: set its tenant_id`;
    super(`integration subscription '${subscriptionId}' ${why}`);
  }
}

/** The line a sink gets that has no `compares`: the way out of a `SinkComparesError`. */
const COMPARES_LINE =
  'Generate again. A sink of your own, or an emitted-once `<entity>.sink.ts`, gets the line that hands it on: ' +
  '`readonly compares = default<Entity>Compares;`';

/**
 * A sink the runner can't compare with (SYNC-DIFF-1): no `compares`, or a word `COMPARISONS` has no row for. Refused when
 * the runner is made, before anything is read.
 */
export class SinkComparesError extends Error {
  override readonly name = 'SinkComparesError';
  constructor(sink: string, key?: string, word?: unknown) {
    super(
      key === undefined
        ? `${sink} has no \`compares\`, so a sync can't tell what it writes. ${COMPARES_LINE}`
        : `${sink}.compares.${key} is '${String(word)}', which is no comparison. ${COMPARES_LINE}`,
    );
  }
}

/**
 * A second run of a subscription while one holds its lease (SYNC-LOCK-1): refused at its start, with no run row. `run`
 * is the one that holds it.
 */
export class IntegrationAlreadyRunningError extends ConflictError {
  constructor(subscriptionId: string, run: { readonly id: string; readonly startedAt: Date }) {
    super(
      `integration subscription '${subscriptionId}' is already being synced: run '${run.id}', started ${run.startedAt.toISOString()}`,
      { code: 'integration_already_running', details: { runId: run.id, startedAt: run.startedAt.toISOString() } },
    );
  }
}

/**
 * A start that could not get the subscription's lock within its time (SYNC-LOCK-1): no run was read, so there may be
 * none. Something holds the subscription's row or the run log (a transaction left open, a migration, a dead run's
 * record). Not "already running": a poll must not take it as nothing to do.
 */
export class IntegrationSubscriptionLockedError extends ConflictError {
  constructor(subscriptionId: string) {
    super(
      `integration subscription '${subscriptionId}' was not synced: its start could not get a lock in time, so something holds its row or the run log`,
      { code: 'integration_subscription_locked' },
    );
  }
}

/**
 * A run whose lease ended, and which another start then closed (SYNC-LOCK-1). It writes nothing more. Not a record's
 * error, and the runner doesn't try the record again.
 */
export class IntegrationRunLostError extends ConflictError {
  constructor(runId: string) {
    super(`integration run '${runId}' lost its lease and was closed, so it writes nothing more`, {
      code: 'integration_run_lost',
    });
  }
}

/**
 * The app is stopping (SYNC-LOCK-1): a start is refused, so no one is left to end its run, and a run the stop ended is
 * closed and then thrown as this, with its id. `processStopping` tells `@pattern-stack/jobs` to leave the job for
 * another process: nothing fails and no attempt is spent.
 */
export class AppIsStoppingError extends ConflictError {
  readonly processStopping = true;

  constructor(subscriptionId: string, runId?: string) {
    const what =
      runId === undefined
        ? `was not synced`
        : `was not synced to the end: its run '${runId}' was closed, and the next one reads the rest`;
    super(`integration subscription '${subscriptionId}' ${what}: the app is stopping`, {
      code: 'app_is_stopping',
      ...(runId === undefined ? {} : { details: { runId } }),
    });
  }
}

/**
 * A run of a subscription that isn't there for the tenant: refused at its start, with no run row (SYNC-LOCK-1).
 */
export class SubscriptionNotFoundError extends NotFoundError {
  constructor(subscriptionId: string, tenantId: string | null | undefined) {
    const whose = tenantId === undefined ? '' : tenantId === null ? ' among the rows with no tenant' : ` for tenant '${tenantId}'`;
    super(`there is no integration subscription '${subscriptionId}'${whose}`, {
      code: 'integration_subscription_not_found',
    });
  }
}

/**
 * Shared boundary guard — used at the orchestrator entry AND inside the
 * Drizzle backends. Keeping the check in one function guarantees every
 * `MissingTenantIdError` carries the same message shape regardless of the
 * site that raised it, which makes it easier for consumers to pattern-
 * match on the error in logs/metrics.
 *
 * When `multiTenant` is false, the function is a no-op — `tenantId` may
 * be anything (including `undefined`). When true, `undefined` throws.
 */
export function assertTenantId(
  tenantId: string | null | undefined,
  options: { multiTenant: boolean; operation: string },
): asserts tenantId is string | null {
  if (!options.multiTenant) return;
  if (tenantId === undefined) {
    throw new MissingTenantIdError(options.operation);
  }
}
