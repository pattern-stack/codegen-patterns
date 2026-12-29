/**
 * Integration subsystem — cursor-store protocol (port)
 *
 * Subscription-addressed cursor persistence. The subscription row IS the
 * cursor owner — addressable by id, scoped by
 * `(integration, adapter, domain, external_ref)` at the subscription level.
 *
 * Cursor shape is opaque at this seam; strategies type it internally
 * (polling: `{ systemModstamp }`, CDC: `{ replayId }`, webhook: `{ ts }`).
 * The Drizzle backend stores this as `integration_subscriptions.cursor` jsonb.
 *
 * ## Multi-tenancy (SYNC-4)
 *
 * Both methods accept an optional `tenantId`. When `INTEGRATION_MULTI_TENANT` is
 * enabled (SYNC-6), the Drizzle backend MUST scope every read/write by
 * `tenant_id`, and a missing value throws `MissingTenantIdError` at the module
 * boundary. When the flag is off, naming one is not compulsory. A value that is
 * given is used by both backends: `null` is the rows with no tenant.
 *
 * Why a signature change instead of a tenant-proxy wrapper: multi-tenant
 * correctness bugs are silent and dangerous (cross-tenant cursor tampering).
 * An explicit signature catches omissions at the type boundary; proxies
 * hide who's enforcing. Matches JOB-8 / EVT-6 precedent — tenant ids flow
 * through input shapes, not through wrapper layers.
 */
import type { DrizzleTx } from '../../types/drizzle';

/**
 * Denormalized snapshot of one `integration_subscriptions` row for the OBS-5
 * observability composer (epic #195). `cursor` is opaque (the port's
 * contract); the rest is subscription metadata needed to label the snapshot
 * in a dashboard/API surface.
 *
 * The Drizzle backend reads this directly from `integration_subscriptions`. Memory
 * backends derive it from the seedable `subscriptions` side-map — tests
 * that want meaningful snapshots must seed first.
 */
export interface CursorSnapshot {
  readonly subscriptionId: string;
  readonly connectionId: string;
  readonly adapter: string;
  readonly domain: string;
  readonly externalRef: string | null;
  readonly cursor: unknown | null;
  readonly lastIntegrationAt: Date | null;
  readonly updatedAt: Date;
  readonly tenantId: string | null;
}

/**
 * The start of a run (SYNC-LOCK-1): `get` locks the subscription's row in this transaction, until it ends, and throws
 * `SubscriptionNotFoundError` when there is none for the tenant. A backend with no transaction is given no `tx`.
 */
export interface CursorClaim {
  readonly tx?: DrizzleTx;
}

export interface ICursorStore {
  /**
   * Return the last persisted cursor for `subscriptionId`, or `null`.
   *
   * @param tenantId  required when `INTEGRATION_MULTI_TENANT` is on (backend
   *                  scopes the SELECT by tenant); used whenever given.
   * @param claim     lock the row and read it, as a run's start does.
   */
  get(subscriptionId: string, tenantId?: string | null, claim?: CursorClaim): Promise<unknown | null>;

  /**
   * Persist `cursor` for `subscriptionId`. Overwrites.
   *
   * The Drizzle backend also stamps `last_integration_at` + `updated_at` on the
   * same row so the scheduling index `(enabled, last_integration_at)` stays
   * accurate without consumers wrapping the port. The memory backend
   * ignores timestamps.
   *
   * @param tenantId  required when `INTEGRATION_MULTI_TENANT` is on (backend
   *                  scopes the UPDATE by tenant); used whenever given.
   * @param tx        the transaction every statement of the save runs on, when given.
   */
  put(
    subscriptionId: string,
    cursor: unknown,
    tenantId?: string | null,
    tx?: DrizzleTx,
  ): Promise<void>;

  /**
   * Return one `CursorSnapshot` per `integration_subscriptions` row, ordered by
   * `updated_at DESC`. Consumed by the OBS-5 observability composer to
   * surface current cursor state per subscription.
   *
   * @param tenantId  required by Drizzle backend when `INTEGRATION_MULTI_TENANT`
   *                  is on (throws `MissingTenantIdError` otherwise). Used
   *                  whenever given.
   */
  listAll(tenantId?: string | null): Promise<CursorSnapshot[]>;
}
