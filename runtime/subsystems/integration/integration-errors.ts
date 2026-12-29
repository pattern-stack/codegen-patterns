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
