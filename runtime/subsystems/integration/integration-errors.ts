/**
 * Typed errors + shared boundary helpers for the integration subsystem.
 *
 * Classes (not bare Error) so consumers can `instanceof` them in catch
 * blocks and exception filters can map them to HTTP codes.
 *
 * Mirrors the shape of `events-errors.ts` and `jobs-errors.ts`.
 */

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
 * A key the record has and the sink's `compares` doesn't name (SYNC-DIFF-1). Leaving it out in silence would lose every
 * change to it, so the run stops before the record: it passes over nothing.
 */
export class UncomparedFieldError extends Error {
  override readonly name = 'UncomparedFieldError';
  readonly nonRetryable = true;
  constructor(
    readonly field: string,
    sink = 'the sink',
  ) {
    super(
      `\`${field}\` is on the record and not in ${sink}'s \`compares\`: name it there, ` +
        `\`not_compared\` if the sink doesn't write it, or leave it off the record`,
    );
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
