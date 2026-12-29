/**
 * PostgresCursorStore — Drizzle-backed `ICursorStore` (SYNC-4).
 *
 * Reads/writes `integration_subscriptions.cursor` directly — no service
 * composition. Consumers that want a service layer around subscriptions
 * wire it themselves; the port's contract is just cursor persistence.
 *
 * ## What `put` stamps
 *
 * `put` writes three columns in one statement: `cursor`, `last_integration_at`,
 * and `updated_at`. Rationale: SYNC-1's scheduling index
 * `(enabled, last_integration_at)` is useless if `last_integration_at` doesn't advance
 * with every cursor put. Every real consumer needs this stamped, so
 * bundling it here avoids every consumer wrapping the port in a service
 * layer just to stamp a timestamp.
 *
 * ## Multi-tenancy
 *
 * A `tenantId` that is given is used, whatever the option says: a string scopes to that tenant, `null` to the rows with
 * none. With `INTEGRATION_MULTI_TENANT` on, leaving it out throws `MissingTenantIdError` (`assertTenantId`, SYNC-6).
 *
 * With the option off, `get` and `put` by a named tenant also match a subscription with no `tenant_id`: nothing asked
 * anyone to fill it in. Another tenant's row stays closed, and the list is strict.
 *
 * A `put` that changes no row throws `SubscriptionNotSavedError`.
 */
import { and, desc, eq, isNull, or, type SQL } from 'drizzle-orm';
import type { DrizzleClient, DrizzleTx } from '../../types/drizzle';
import type {
  CursorClaim,
  CursorSnapshot,
  ICursorStore,
} from './integration-cursor-store.protocol';
import { integrationSubscriptions } from './integration-audit.schema';
import { assertTenantId, SubscriptionNotFoundError, SubscriptionNotSavedError } from './integration-errors';

export class PostgresCursorStore implements ICursorStore {
  private readonly multiTenant: boolean;

  constructor(
    private readonly db: DrizzleClient,
    multiTenant?: boolean,
  ) {
    this.multiTenant = multiTenant ?? false;
  }

  async get(
    subscriptionId: string,
    tenantId?: string | null,
    claim?: CursorClaim,
  ): Promise<unknown | null> {
    const where = this.buildWhere(subscriptionId, tenantId, 'cursor.get');

    const read = (claim?.tx ?? this.db)
      .select({ cursor: integrationSubscriptions.cursor })
      .from(integrationSubscriptions)
      .where(where)
      .limit(1);
    // `no key update`: the foreign key of a run's row can still be checked.
    const rows = await (claim ? read.for('no key update') : read);

    if (rows.length === 0 && claim) throw new SubscriptionNotFoundError(subscriptionId, tenantId);
    return rows[0]?.cursor ?? null;
  }

  async put(
    subscriptionId: string,
    cursor: unknown,
    tenantId?: string | null,
    tx?: DrizzleTx,
  ): Promise<void> {
    const where = this.buildWhere(subscriptionId, tenantId, 'cursor.put');
    // Every statement on the same connection: a pool of one has no second.
    const db = tx ?? this.db;

    const saved = await db
      .update(integrationSubscriptions)
      .set({
        cursor,
        lastIntegrationAt: new Date(),
        updatedAt: new Date(),
      })
      .where(where)
      .returning({ id: integrationSubscriptions.id });
    if (saved.length > 0) return;

    const found = await db
      .select({ id: integrationSubscriptions.id })
      .from(integrationSubscriptions)
      .where(eq(integrationSubscriptions.id, subscriptionId))
      .limit(1);
    throw new SubscriptionNotSavedError(subscriptionId, tenantId, found.length > 0);
  }

  async listAll(tenantId?: string | null): Promise<CursorSnapshot[]> {
    assertTenantId(tenantId, {
      multiTenant: this.multiTenant,
      operation: 'cursor.listAll',
    });

    const where =
      tenantId === undefined
        ? undefined
        : tenantId === null
          ? isNull(integrationSubscriptions.tenantId)
          : eq(integrationSubscriptions.tenantId, tenantId);

    const rows = await this.db
      .select({
        id: integrationSubscriptions.id,
        connectionId: integrationSubscriptions.connectionId,
        adapter: integrationSubscriptions.adapter,
        domain: integrationSubscriptions.domain,
        externalRef: integrationSubscriptions.externalRef,
        cursor: integrationSubscriptions.cursor,
        lastIntegrationAt: integrationSubscriptions.lastIntegrationAt,
        updatedAt: integrationSubscriptions.updatedAt,
        tenantId: integrationSubscriptions.tenantId,
      })
      .from(integrationSubscriptions)
      .where(where)
      .orderBy(desc(integrationSubscriptions.updatedAt));

    return rows.map((row) => ({
      subscriptionId: row.id,
      connectionId: row.connectionId,
      adapter: row.adapter,
      domain: row.domain,
      externalRef: row.externalRef,
      cursor: row.cursor ?? null,
      lastIntegrationAt: row.lastIntegrationAt,
      updatedAt: row.updatedAt,
      tenantId: row.tenantId,
    }));
  }

  /**
   * Centralized WHERE clause — `get` and `put` share identical semantics.
   * Drift here would let a caller read under one tenancy rule and write
   * under another.
   */
  private buildWhere(
    subscriptionId: string,
    tenantId: string | null | undefined,
    operation: string,
  ): SQL | undefined {
    assertTenantId(tenantId, {
      multiTenant: this.multiTenant,
      operation,
    });
    const byId = eq(integrationSubscriptions.id, subscriptionId);
    // A tenant that is named is used, whatever `multiTenant` says: the option only makes naming one compulsory.
    if (tenantId === undefined) return byId;
    const unowned = isNull(integrationSubscriptions.tenantId);
    if (tenantId === null) return and(byId, unowned);
    const own = eq(integrationSubscriptions.tenantId, tenantId);
    return and(byId, this.multiTenant ? own : or(own, unowned));
  }
}
