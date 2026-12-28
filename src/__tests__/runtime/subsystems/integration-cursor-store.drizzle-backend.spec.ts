/**
 * Unit tests for PostgresCursorStore (SYNC-4).
 *
 * Pure bun:test with `drizzle-orm/pg-proxy` — no Postgres, no Docker. The
 * pg-proxy callback captures every SQL + params pair so we can assert both
 * the operation shape (SELECT/UPDATE, WHERE clauses) and the values
 * written.
 *
 * Note on param and row shapes under Drizzle 1.0: the pg codec system does
 * NOT serialize `jsonb` itself any more (0.45 did, via the column's
 * `mapToDriverValue` / `mapFromDriverValue`). A `jsonb` bind param reaches the
 * driver callback as the raw JS object, and a `jsonb` row value from the
 * driver is passed through unchanged. `pg` serializes objects for `json`/
 * `jsonb` params and parses `jsonb` columns into objects, so the object IS the
 * contract on both sides — the fixtures below return what `pg` would return.
 * `Date` params are still stringified to ISO by pg-proxy. See
 * docs/specs/DRZ-2.md §A6.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { drizzle } from 'drizzle-orm/pg-proxy';
import type { DrizzleClient } from '../../../../runtime/types/drizzle';
import { PostgresCursorStore } from '../../../../runtime/subsystems/integration/integration-cursor-store.drizzle-backend';
import { MissingTenantIdError, SubscriptionNotFoundError, SubscriptionNotSavedError } from '../../../../runtime/subsystems/integration/integration-errors';

interface Captured {
  sql: string;
  params: unknown[];
  method: string;
}

function makeCapturingDb(response: { rows: unknown[][] } | { rows: unknown[] }) {
  const captures: Captured[] = [];
  const db = drizzle(async (sql, params, method) => {
    captures.push({ sql, params, method });
    // A save asks for the changed row back: one changed, unless the test says otherwise.
    if (sql.startsWith('update') && response.rows.length === 0) return { rows: [['sub-1']] };
    return response;
  }) as unknown as DrizzleClient;
  return { db, captures };
}

/** ISO-8601 UTC timestamp in pg-proxy's stringified form. */
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z$/;

describe('PostgresCursorStore — single-tenant', () => {
  let store: PostgresCursorStore;
  let captures: Captured[];
  let db: DrizzleClient;

  beforeEach(() => {
    ({ db, captures } = makeCapturingDb({ rows: [] }));
    store = new PostgresCursorStore(db);
  });

  describe('get', () => {
    it('SELECTs cursor scoped by id only', async () => {
      ({ db, captures } = makeCapturingDb({
        rows: [[{ systemModstamp: '2026-04-21' }]] as unknown as unknown[],
      }));
      store = new PostgresCursorStore(db);

      const result = await store.get('sub-1');

      expect(result).toEqual({ systemModstamp: '2026-04-21' });
      expect(captures).toHaveLength(1);
      const [{ sql, params }] = captures;
      expect(sql.toLowerCase()).toContain('select');
      expect(sql).toContain('"integration_subscriptions"');
      expect(sql).toContain('"cursor"');
      expect(sql).toContain('"id"');
      // Single-tenant WHERE does not reference tenant_id.
      expect(sql.toLowerCase()).not.toContain('tenant_id');
      expect(params).toContain('sub-1');
    });

    it('returns null when no row exists', async () => {
      const result = await store.get('missing');
      expect(result).toBeNull();
    });

    it('returns null when the row has a null cursor column', async () => {
      ({ db, captures } = makeCapturingDb({ rows: [[null]] as unknown as unknown[] }));
      store = new PostgresCursorStore(db);
      const result = await store.get('sub-1');
      expect(result).toBeNull();
    });

    it('uses a tenantId that is given, though multi-tenant mode is off', async () => {
      await store.get('sub-1', 'tenant-a');
      await store.put('sub-1', { at: 1 }, 'tenant-a');
      await store.listAll('tenant-a');
      expect(captures).toHaveLength(3);
      for (const { sql, params } of captures) {
        expect(sql.toLowerCase().split('where')[1]).toContain('tenant_id');
        expect(params).toContain('tenant-a');
      }
    });
  });

  describe('put', () => {
    it('UPDATEs cursor, last_integration_at, and updated_at in one statement', async () => {
      await store.put('sub-1', { systemModstamp: '2026-04-21T13:00:00Z' });

      expect(captures).toHaveLength(1);
      const [{ sql, params }] = captures;
      expect(sql.toLowerCase()).toContain('update');
      expect(sql).toContain('"integration_subscriptions"');
      // All three stamped columns referenced in the SET clause.
      expect(sql).toContain('"cursor"');
      expect(sql).toContain('"last_integration_at"');
      expect(sql).toContain('"updated_at"');
      // Single-tenant WHERE scopes by id only.
      expect(sql.toLowerCase()).not.toContain('tenant_id');
      // id param present.
      expect(params).toContain('sub-1');
      // Cursor is jsonb: bound as the object itself under 1.0.
      expect(params).toContainEqual({ systemModstamp: '2026-04-21T13:00:00Z' });
    });

    it('stamps last_integration_at and updated_at with ISO timestamps around now', async () => {
      const before = Date.now();
      await store.put('sub-1', { v: 1 });
      const after = Date.now();

      const [{ params }] = captures;
      // ISO-shaped timestamps (pg-proxy stringifies Date params).
      const isoParams = params.filter(
        (p): p is string => typeof p === 'string' && ISO_RE.test(p),
      );
      expect(isoParams.length).toBeGreaterThanOrEqual(2);
      for (const iso of isoParams) {
        const t = new Date(iso).getTime();
        expect(t).toBeGreaterThanOrEqual(before);
        expect(t).toBeLessThanOrEqual(after + 100);
      }
    });
  });
});

describe('PostgresCursorStore — multi-tenant', () => {
  let store: PostgresCursorStore;
  let captures: Captured[];
  let db: DrizzleClient;

  beforeEach(() => {
    ({ db, captures } = makeCapturingDb({ rows: [] }));
    store = new PostgresCursorStore(db, true);
  });

  describe('strict tenancy enforcement', () => {
    it('throws MissingTenantIdError when get() has no tenantId', async () => {
      await expect(store.get('sub-1')).rejects.toBeInstanceOf(
        MissingTenantIdError,
      );
      // No DB call fired.
      expect(captures).toHaveLength(0);
    });

    it('throws MissingTenantIdError when put() has no tenantId', async () => {
      await expect(
        store.put('sub-1', { v: 1 }),
      ).rejects.toBeInstanceOf(MissingTenantIdError);
      expect(captures).toHaveLength(0);
    });

  });

  describe('queries scoped by tenant', () => {
    it('get() WHERE includes tenant_id and both params bind', async () => {
      await store.get('sub-1', 'tenant-a');
      expect(captures).toHaveLength(1);
      const [{ sql, params }] = captures;
      expect(sql.toLowerCase()).toContain('tenant_id');
      expect(params).toContain('sub-1');
      expect(params).toContain('tenant-a');
    });

    it('put() WHERE includes tenant_id and both params bind', async () => {
      await store.put('sub-1', { v: 1 }, 'tenant-a');
      expect(captures).toHaveLength(1);
      const [{ sql, params }] = captures;
      expect(sql.toLowerCase()).toContain('tenant_id');
      expect(params).toContain('sub-1');
      expect(params).toContain('tenant-a');
    });
  });
});

describe('PostgresCursorStore.listAll (OBS-4) — single-tenant', () => {
  let store: PostgresCursorStore;
  let captures: Captured[];
  let db: DrizzleClient;

  beforeEach(() => {
    ({ db, captures } = makeCapturingDb({ rows: [] }));
    store = new PostgresCursorStore(db);
  });

  it('returns [] when no subscriptions exist', async () => {
    expect(await store.listAll()).toEqual([]);
    expect(captures).toHaveLength(1);
    const [{ sql }] = captures;
    expect(sql.toLowerCase()).toContain('select');
    expect(sql).toContain('"integration_subscriptions"');
  });

  it('SELECTs subscription metadata ORDERed by updated_at DESC', async () => {
    await store.listAll();
    expect(captures).toHaveLength(1);
    const [{ sql }] = captures;
    expect(sql).toContain('"integration_subscriptions"');
    expect(sql).toContain('"connection_id"');
    expect(sql).toContain('"adapter"');
    expect(sql).toContain('"domain"');
    expect(sql).toContain('"external_ref"');
    expect(sql).toContain('"cursor"');
    expect(sql).toContain('"last_integration_at"');
    expect(sql).toContain('"updated_at"');
    // ORDER BY updated_at DESC.
    expect(sql.toLowerCase()).toContain('order by');
    expect(sql.toLowerCase()).toContain('desc');
    // Single-tenant: no WHERE clause at all (tenant_id appears only in
    // the SELECT projection, since it's a column on integration_subscriptions).
    expect(sql.toLowerCase()).not.toContain('where');
  });
});

describe('PostgresCursorStore.listAll (OBS-4) — multi-tenant', () => {
  let store: PostgresCursorStore;
  let captures: Captured[];
  let db: DrizzleClient;

  beforeEach(() => {
    ({ db, captures } = makeCapturingDb({ rows: [] }));
    store = new PostgresCursorStore(db, true);
  });

  it('throws MissingTenantIdError when tenantId is omitted', async () => {
    await expect(store.listAll()).rejects.toBeInstanceOf(MissingTenantIdError);
    expect(captures).toHaveLength(0);
  });

  it('WHERE includes tenant_id and binds the param', async () => {
    await store.listAll('tenant-a');
    expect(captures).toHaveLength(1);
    const [{ sql, params }] = captures;
    expect(sql.toLowerCase()).toContain('tenant_id');
    expect(params).toContain('tenant-a');
  });
});

describe('PostgresCursorStore — multiTenant constructor default', () => {
  it('defaults multiTenant to false when the token is not provided', async () => {
    // When the @Optional() inject yields undefined, the store falls back
    // to single-tenant mode. Exercising via the omitted constructor arg
    // mirrors what DI will produce when `INTEGRATION_MULTI_TENANT` is unbound.
    const { db, captures } = makeCapturingDb({ rows: [] });
    const store = new PostgresCursorStore(db, undefined);
    await store.get('sub-1');
    const [{ sql }] = captures;
    expect(sql.toLowerCase()).not.toContain('tenant_id');
  });
});

/** A database whose UPDATE changes no row; `exists` is whether the subscription is there at all. */
function savingNothing(exists: boolean) {
  const captures: Captured[] = [];
  const db = drizzle(async (sql, params, method) => {
    captures.push({ sql, params, method });
    return { rows: sql.startsWith('select') && exists ? [['sub-1']] : [] };
  }) as unknown as DrizzleClient;
  return { db, captures };
}

describe('PostgresCursorStore — a save that changed no row', () => {
  const messageOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof SubscriptionNotSavedError ? e.message : `other: ${e}`));

  it.each([[false], [true]])('throws with multiTenant %p: the row is another tenant’s', async (multiTenant) => {
    const store = new PostgresCursorStore(savingNothing(true).db, multiTenant);
    expect(await messageOf(store.put('sub-1', { at: 1 }, 'tenant-a'))).toBe("integration subscription 'sub-1' is not tenant 'tenant-a''s, so its cursor was not saved: set its tenant_id");
    expect(await messageOf(store.put('sub-1', { at: 1 }, null))).toBe("integration subscription 'sub-1' belongs to a tenant and this save is for rows with none, so its cursor was not saved");
  });

  it('throws when there is no such row, whether or not a tenant was named', async () => {
    const store = new PostgresCursorStore(savingNothing(false).db);
    for (const tenantId of [undefined, null, 'tenant-a']) {
      expect(await messageOf(store.put('sub-1', { at: 1 }, tenantId))).toBe("integration subscription 'sub-1' has no row, so its cursor was not saved");
    }
  });
});

describe('PostgresCursorStore — rows with no tenant', () => {
  const whereOf = (c: Captured) => c.sql.toLowerCase().split(' where ')[1] ?? '';

  it('with multiTenant off, get and put by a named tenant also match a row with none; the list does not', async () => {
    const { db, captures } = makeCapturingDb({ rows: [] });
    const store = new PostgresCursorStore(db);
    await store.get('sub-1', 'tenant-a');
    await store.put('sub-1', { at: 1 }, 'tenant-a');
    await store.listAll('tenant-a');
    expect(captures.map((c) => whereOf(c).includes('"tenant_id" is null'))).toEqual([true, true, false]);
    for (const c of captures) expect(c.params).toContain('tenant-a');
  });

  it('with multiTenant on, a named tenant matches its own rows only', async () => {
    const { db, captures } = makeCapturingDb({ rows: [] });
    const store = new PostgresCursorStore(db, true);
    await store.get('sub-1', 'tenant-a');
    await store.put('sub-1', { at: 1 }, 'tenant-a');
    expect(captures.map((c) => whereOf(c).includes('is null'))).toEqual([false, false]);
  });

  it.each([[false], [true]])('with multiTenant %p, null is the rows with no tenant: get, put and the list', async (multiTenant) => {
    const { db, captures } = makeCapturingDb({ rows: [] });
    const store = new PostgresCursorStore(db, multiTenant);
    await store.get('sub-1', null);
    await store.put('sub-1', { at: 1 }, null);
    await store.listAll(null);
    expect(captures.map((c) => whereOf(c).includes('"tenant_id" is null'))).toEqual([true, true, true]);
  });
});

describe('PostgresCursorStore — in a transaction (SYNC-LOCK-1)', () => {
  it('get with a claim locks the row on the transaction and reads it', async () => {
    const pool = makeCapturingDb({ rows: [] });
    const tx = makeCapturingDb({ rows: [[{ at: 1 }]] as unknown as unknown[] });
    const store = new PostgresCursorStore(pool.db);

    expect(await store.get('sub-1', null, { tx: tx.db as never })).toEqual({ at: 1 });
    expect(pool.captures).toHaveLength(0);
    expect(tx.captures[0]!.sql).toContain('for no key update');
    expect(tx.captures[0]!.sql).toContain('"tenant_id" is null');
  });

  it('get without a claim takes no lock', async () => {
    const pool = makeCapturingDb({ rows: [] });
    await new PostgresCursorStore(pool.db).get('sub-1');
    expect(pool.captures[0]!.sql).not.toContain('for ');
  });

  it('a claim of a subscription that is not there for the tenant is refused', async () => {
    const tx = makeCapturingDb({ rows: [] });
    const store = new PostgresCursorStore(tx.db, true);
    await expect(store.get('sub-1', 'acme', { tx: tx.db as never })).rejects.toBeInstanceOf(SubscriptionNotFoundError);
  });

  it('put asks its second question on the transaction too', async () => {
    const pool = makeCapturingDb({ rows: [] });
    const captures: Captured[] = [];
    // A save that changes no row, then the question why.
    const tx = drizzle(async (sql, params, method) => {
      captures.push({ sql, params, method });
      return { rows: [] };
    }) as unknown as DrizzleClient;
    const store = new PostgresCursorStore(pool.db);

    await expect(store.put('sub-1', { at: 1 }, 'acme', tx as never)).rejects.toBeInstanceOf(SubscriptionNotSavedError);
    expect(captures.map((c) => c.sql.split(' ')[0])).toEqual(['update', 'select']);
    expect(pool.captures).toHaveLength(0);
  });
});
