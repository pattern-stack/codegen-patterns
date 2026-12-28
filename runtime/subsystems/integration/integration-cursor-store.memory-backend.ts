/**
 * MemoryCursorStore — in-memory backend for `ICursorStore` (SYNC-3).
 *
 * Test double that lets consumers exercise `ExecuteIntegrationUseCase` (SYNC-5) and
 * other cursor-consuming code paths without Postgres. Mirrors the role of
 * `MemoryEventBus` and `MemoryJobStore`: plain keyed state, tests take a
 * direct reference for `beforeEach` resets.
 *
 * Cursor values are stored by reference — the port's `get`/`put` contract
 * treats them as opaque `unknown`. Callers that want durable value-equality
 * semantics should snapshot via JSON before `put` and reparse after `get`;
 * this is what the Drizzle backend (SYNC-4) does implicitly via jsonb
 * round-trip. The memory backend intentionally does not simulate the
 * serialize/deserialize cycle — consumers who care should test against
 * Postgres.
 *
 * ## Multi-tenancy
 *
 * A `tenantId` that is given is used, as the Drizzle backend uses it (`null`:
 * the rows with none). A subscription is one tenant's (its seeded `tenantId`,
 * or, unseeded, the one that first saved its cursor): another tenant reads
 * nothing of it, and saving its cursor throws `SubscriptionNotSavedError`. A
 * seeded one with no tenant is open to a named tenant only with the option off.
 * Nothing here throws on a missing `tenantId`.
 *
 * A claim (a run's start) of another tenant's subscription throws `SubscriptionNotFoundError`. One nobody seeded is not
 * refused: nothing here says whether it is there.
 *
 * Not shipped in the upstream consumer; this is a subsystem-first addition for the
 * test surface. Consumed by:
 *   - SYNC-5 unit tests (`ExecuteIntegrationUseCase` against synthetic sources)
 *   - SYNC-6 module tests (`IntegrationModule.forRoot({ backend: 'memory' })`)
 */
import type {
  CursorClaim,
  CursorSnapshot,
  ICursorStore,
} from './integration-cursor-store.protocol';
import type { MemoryIntegrationSubscription } from './integration-run-recorder.memory-backend';
import { SubscriptionNotFoundError, SubscriptionNotSavedError } from './integration-errors';

export class MemoryCursorStore implements ICursorStore {
  /**
   * Subscription-id → last persisted cursor. Public so tests can inspect
   * or pre-seed state; production callers MUST go through `get`/`put`.
   */
  readonly cursors: Map<string, unknown> = new Map();

  /**
   * Seedable subscription metadata for `listAll` — the memory backend
   * stores only `subscriptionId → cursor` in its write path, so the
   * snapshot shape (`connectionId`, `adapter`, `domain`, `externalRef`,
   * timestamps) has no natural source without test seeding. Tests populate
   * this map; unseeded entries get empty-string metadata and `new Date(0)`
   * timestamps so the shape stays stable. Production paths go through the
   * Drizzle backend.
   */
  readonly subscriptions: Map<string, MemoryIntegrationSubscription> = new Map();

  /** Subscription-id → the tenant that first saved its cursor. */
  private readonly savedBy: Map<string, string> = new Map();

  constructor(private readonly multiTenant: boolean = false) {}

  /** Whose a subscription is, `null` when nothing says. */
  private tenantOf(subscriptionId: string): string | null {
    const seeded = this.subscriptions.get(subscriptionId);
    return (seeded ? seeded.tenantId : this.savedBy.get(subscriptionId)) ?? null;
  }

  private isAnothers(subscriptionId: string, tenantId: string | null | undefined): boolean {
    if (tenantId === undefined) return false;
    const owner = this.tenantOf(subscriptionId);
    if (owner !== null) return owner !== tenantId;
    return tenantId !== null && this.multiTenant && this.subscriptions.has(subscriptionId);
  }

  async get(
    subscriptionId: string,
    tenantId?: string | null,
    claim?: CursorClaim,
  ): Promise<unknown | null> {
    if (this.isAnothers(subscriptionId, tenantId)) {
      if (claim) throw new SubscriptionNotFoundError(subscriptionId, tenantId);
      return null;
    }
    // `Map.get` returns `undefined` for missing keys; the port contract
    // returns `null`. Normalize here so callers can `=== null`-check.
    const value = this.cursors.get(subscriptionId);
    return value === undefined ? null : value;
  }

  async put(
    subscriptionId: string,
    cursor: unknown,
    tenantId?: string | null,
  ): Promise<void> {
    if (this.isAnothers(subscriptionId, tenantId)) throw new SubscriptionNotSavedError(subscriptionId, tenantId, true);
    if (typeof tenantId === 'string' && !this.subscriptions.has(subscriptionId)) this.savedBy.set(subscriptionId, tenantId);
    // Overwrite semantics — matches the port contract and the Drizzle
    // backend's `ON CONFLICT DO UPDATE` behavior.
    this.cursors.set(subscriptionId, cursor);
  }

  async listAll(tenantId?: string | null): Promise<CursorSnapshot[]> {
    const snapshots: CursorSnapshot[] = [];
    for (const [subscriptionId, cursor] of this.cursors.entries()) {
      const meta = this.subscriptions.get(subscriptionId);
      const owner = this.tenantOf(subscriptionId);
      if (tenantId !== undefined && owner !== tenantId) continue;
      snapshots.push({
        subscriptionId,
        connectionId: meta?.connectionId ?? '',
        adapter: meta?.adapter ?? '',
        domain: meta?.domain ?? '',
        externalRef: meta?.externalRef ?? null,
        cursor: cursor ?? null,
        lastIntegrationAt: meta?.lastIntegrationAt ?? null,
        updatedAt: meta?.updatedAt ?? new Date(0),
        tenantId: owner,
      });
    }
    return snapshots.sort(
      (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
    );
  }

  /** Reset state. Tests call this in `beforeEach`. */
  clear(): void {
    this.cursors.clear();
    this.subscriptions.clear();
    this.savedBy.clear();
  }
}
