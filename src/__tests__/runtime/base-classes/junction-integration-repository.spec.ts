/**
 * JunctionIntegrationRepository integration-surface unit tests (#374).
 *
 * Exercises strict dual-FK resolution (throw on unresolved), onConflictDoUpdate
 * on the (left,right,role) / (left,right) target, the composite build/parse
 * helpers (role + role-less variants), the non-throwing lookups
 * (findByExternalIdProjected / softDeleteByExternalId), and what a link with
 * scoped ends adds (LINK-1).
 */
import { describe, it, expect, mock } from 'bun:test';
import {
  JunctionIntegrationRepository,
  buildCompositeExternalId,
  parseCompositeExternalId,
  type JunctionIntegrationConfig,
} from '../../../../runtime/base-classes/junction-integration-repository';
import { withAllTenants, withRequester } from '../../../../runtime/base-classes/tenant-context';
import { MissingReferenceError } from '../../../../runtime/db-constraint-errors';
import type { DrizzleClient, DrizzleTx } from '../../../../runtime/types/drizzle';
import { eq } from 'drizzle-orm';
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle } from 'drizzle-orm/pg-proxy';

// ============================================================================
// Tables / config
// ============================================================================

// REAL Drizzle tables: REL-0 resolves columns through `getColumns(table)`,
// which reads `table[Table.Symbol.Columns]` — an object literal cast to the
// table type has no such symbol.
const parentColumns = {
  id: text('id').primaryKey(),
  provider: text('provider'),
  externalId: text('external_id'),
};
const opportunities = pgTable('opportunities', parentColumns);
const contacts = pgTable('contacts', parentColumns);
const junctionTable = pgTable('opportunity_contacts', {
  opportunityId: text('opportunity_id'),
  contactId: text('contact_id'),
  role: text('role'),
  createdAt: timestamp('created_at'),
  updatedAt: timestamp('updated_at'),
});

interface OppContact {
  opportunityId: string;
  contactId: string;
  role: string;
  createdAt: Date;
  updatedAt: Date;
}
interface OppContactWrite {
  opportunityExternalId: string;
  contactExternalId: string;
  role: string;
  userId: string;
}
interface OppContactProjection {
  id: string;
  opportunityId: string;
  contactId: string;
  role?: string;
  createdAt: Date;
  updatedAt: Date;
}

const roleConfig: JunctionIntegrationConfig = {
  left: { column: 'opportunityId', refTable: opportunities },
  right: { column: 'contactId', refTable: contacts },
  roleColumn: 'role',
};

// ============================================================================
// Sequencing mock (mirrors the integrated-entity spec)
// ============================================================================

function makeMock() {
  const queue: unknown[][] = [];
  const capture = { values: [] as unknown[], conflict: [] as unknown[] };
  const query: Record<string, unknown> & PromiseLike<unknown> = {
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve(queue.length ? queue.shift() : []).then(resolve),
    catch: () => Promise.resolve([]),
    finally: (cb: () => void) => Promise.resolve([]).finally(cb),
  };
  for (const m of ['select', 'from', 'where', 'limit', 'insert', 'returning', 'delete', 'update', 'set']) {
    query[m] = mock(() => query);
  }
  query['values'] = mock((v: unknown) => { capture.values.push(v); return query; });
  query['onConflictDoUpdate'] = mock((v: unknown) => { capture.conflict.push(v); return query; });
  query['transaction'] = mock((cb: (tx: unknown) => unknown) => cb(query));
  return {
    db: query as unknown as DrizzleClient & DrizzleTx,
    enqueue: (rows: unknown[]) => queue.push(rows),
    capture,
  };
}

class OppContactRepository extends JunctionIntegrationRepository<
  OppContact,
  typeof junctionTable,
  OppContactWrite,
  OppContactProjection
> {
  readonly table = junctionTable;
  protected readonly integrationConfig: JunctionIntegrationConfig;
  protected readonly behaviors = { timestamps: true, softDelete: false, userTracking: false, tenantScoped: false, ends: undefined };
  constructor(db: DrizzleClient, config: JunctionIntegrationConfig = roleConfig) {
    super(db);
    this.integrationConfig = config;
  }
}

const jrow = (): OppContact => ({
  opportunityId: 'opp-1', contactId: 'con-1', role: 'champion',
  createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-02'),
});

// ============================================================================
// Composite helpers
// ============================================================================

describe('composite externalId helpers', () => {
  it('builds and parses a 3-part role-bearing composite', () => {
    const id = buildCompositeExternalId('hubspot:42', 'hubspot:99', 'champion');
    expect(id).toBe('hubspot:42::hubspot:99::champion');
    expect(parseCompositeExternalId(id, true)).toEqual({
      left: 'hubspot:42', right: 'hubspot:99', role: 'champion',
    });
  });

  it('builds and parses a 2-part role-less composite', () => {
    const id = buildCompositeExternalId('a', 'b');
    expect(id).toBe('a::b');
    expect(parseCompositeExternalId(id, false)).toEqual({ left: 'a', right: 'b', role: undefined });
  });

  it('returns null on wrong part count', () => {
    expect(parseCompositeExternalId('a::b', true)).toBeNull();   // role expected
    expect(parseCompositeExternalId('a::b::c', false)).toBeNull(); // role not expected
  });

  it('returns null on empty part', () => {
    expect(parseCompositeExternalId('a::::c', true)).toBeNull();
  });
});

// ============================================================================
// integrationUpsertOne — strict dual-FK resolution
// ============================================================================

describe('JunctionIntegrationRepository.integrationUpsertOne', () => {
  it('resolves both parents and upserts on (left,right,role)', async () => {
    const m = makeMock();
    m.enqueue([{ id: 'opp-1' }]); // left resolution
    m.enqueue([{ id: 'con-1' }]); // right resolution
    m.enqueue([jrow()]);          // upsert RETURNING
    const repo = new OppContactRepository(m.db);

    const proj = await repo.integrationUpsertOne(
      { opportunityExternalId: 'o-ext', contactExternalId: 'c-ext', role: 'champion', userId: 'u' },
      'hubspot',
    );

    const values = m.capture.values[0] as Record<string, unknown>;
    expect(values.opportunityId).toBe('opp-1');
    expect(values.contactId).toBe('con-1');
    expect(values.role).toBe('champion');
    // #845: createdAt is stamped, never left to a session-zone DEFAULT now().
    expect(values.createdAt).toBeInstanceOf(Date);
    expect(values.createdAt).toBe(values.updatedAt);
    const conflict = m.capture.conflict[0] as { target: unknown[]; set: Record<string, unknown> };
    expect(conflict.target).toHaveLength(3); // role-inclusive
    expect('createdAt' in conflict.set).toBe(false);
    expect(proj.id).toBe('o-ext::c-ext::champion');
    // projection carries the full structural shape from the row, not just `id`
    // (regression: toProjection previously returned `{ id }` only)
    expect(proj.opportunityId).toBe('opp-1');
    expect(proj.contactId).toBe('con-1');
    expect(proj.role).toBe('champion');
    expect(proj.createdAt).toEqual(new Date('2026-01-01'));
    expect(proj.updatedAt).toEqual(new Date('2026-01-02'));
  });

  it('throws when the left parent is unresolved (strict)', async () => {
    const m = makeMock();
    m.enqueue([]); // left resolution finds nothing
    const repo = new OppContactRepository(m.db);

    await expect(
      repo.integrationUpsertOne(
        { opportunityExternalId: 'missing', contactExternalId: 'c-ext', role: 'champion', userId: 'u' },
        'hubspot',
      ),
    ).rejects.toThrow(/unresolved parent 'missing'/);
  });

  it('throws when the right parent is unresolved (strict)', async () => {
    const m = makeMock();
    m.enqueue([{ id: 'opp-1' }]); // left resolves
    m.enqueue([]);                 // right unresolved
    const repo = new OppContactRepository(m.db);

    await expect(
      repo.integrationUpsertOne(
        { opportunityExternalId: 'o-ext', contactExternalId: 'missing', role: 'champion', userId: 'u' },
        'hubspot',
      ),
    ).rejects.toThrow(/unresolved parent 'missing'/);
  });

  it('role-less junction conflicts on (left,right) and omits role from values', async () => {
    const m = makeMock();
    m.enqueue([{ id: 'opp-1' }]);
    m.enqueue([{ id: 'con-1' }]);
    m.enqueue([jrow()]);
    const repo = new OppContactRepository(m.db, { ...roleConfig, roleColumn: null });

    const proj = await repo.integrationUpsertOne(
      { opportunityExternalId: 'o-ext', contactExternalId: 'c-ext', role: 'ignored', userId: 'u' },
      'hubspot',
    );

    const values = m.capture.values[0] as Record<string, unknown>;
    expect('role' in values).toBe(false);
    const conflict = m.capture.conflict[0] as { target: unknown[] };
    expect(conflict.target).toHaveLength(2);
    expect(proj.id).toBe('o-ext::c-ext'); // 2-part composite
  });

  // `timestamps: false` (#740): nothing is stamped, the
  // projection carries no timestamps, and the conflict `set` is still a real
  // one — Drizzle throws "No values to set" on an empty `set`, which would make
  // every upsert on such a junction fail.
  it('timestamps: false — no stamp, no timestamps in the projection, a non-empty conflict set', async () => {
    class NoTimestampsRepository extends OppContactRepository {
      protected override readonly behaviors = {
        timestamps: false, softDelete: false, userTracking: false, tenantScoped: false, ends: undefined,
      };
    }
    const m = makeMock();
    m.enqueue([{ id: 'opp-1' }]);
    m.enqueue([{ id: 'con-1' }]);
    m.enqueue([jrow()]);
    const repo = new NoTimestampsRepository(m.db);

    const proj = await repo.integrationUpsertOne(
      { opportunityExternalId: 'o-ext', contactExternalId: 'c-ext', role: 'champion', userId: 'u' },
      'hubspot',
    );

    const values = m.capture.values[0] as Record<string, unknown>;
    expect('updatedAt' in values).toBe(false);
    expect('createdAt' in proj).toBe(false);
    expect('updatedAt' in proj).toBe(false);

    const conflict = m.capture.conflict[0] as { target: never; set: Record<string, unknown> };
    expect('updatedAt' in conflict.set).toBe(false);
    // The captured config must build real SQL (the mock does not run Drizzle).
    const real = drizzle(async () => ({ rows: [] }));
    const sql = real
      .insert(junctionTable)
      .values(values)
      .onConflictDoUpdate({
        target: [junctionTable.opportunityId, junctionTable.contactId, junctionTable.role],
        set: conflict.set,
      })
      .toSQL().sql;
    expect(sql).toContain('do update set "opportunity_id" =');
  });
});

// ============================================================================
// findByExternalIdProjected / softDeleteByExternalId — non-throwing resolve
// ============================================================================

describe('JunctionIntegrationRepository.findByExternalIdProjected', () => {
  it('returns null on malformed composite', async () => {
    const m = makeMock();
    const repo = new OppContactRepository(m.db);
    expect(await repo.findByExternalIdProjected('only-two::parts', 'hubspot')).toBeNull();
  });

  it('returns null when a parent is unresolved (non-throwing)', async () => {
    const m = makeMock();
    m.enqueue([]); // left unresolved
    const repo = new OppContactRepository(m.db);
    expect(await repo.findByExternalIdProjected('o::c::champion', 'hubspot')).toBeNull();
  });

  it('returns the projection when row found', async () => {
    const m = makeMock();
    m.enqueue([{ id: 'opp-1' }]); // left
    m.enqueue([{ id: 'con-1' }]); // right
    m.enqueue([jrow()]);          // row
    const repo = new OppContactRepository(m.db);
    const proj = await repo.findByExternalIdProjected('o::c::champion', 'hubspot');
    expect(proj?.id).toBe('o::c::champion');
  });
});

describe('JunctionIntegrationRepository.softDeleteByExternalId', () => {
  it('deletes by tuple and returns the composite id', async () => {
    const m = makeMock();
    m.enqueue([{ id: 'opp-1' }]); // left
    m.enqueue([{ id: 'con-1' }]); // right
    m.enqueue([{ id: 'opp-1' }]); // delete RETURNING
    const repo = new OppContactRepository(m.db);
    const res = await repo.softDeleteByExternalId('o::c::champion', 'hubspot');
    expect(res).toEqual({ id: 'o::c::champion' });
  });

  it('returns null when nothing deleted', async () => {
    const m = makeMock();
    m.enqueue([{ id: 'opp-1' }]);
    m.enqueue([{ id: 'con-1' }]);
    m.enqueue([]); // delete RETURNING empty
    const repo = new OppContactRepository(m.db);
    expect(await repo.softDeleteByExternalId('o::c::champion', 'hubspot')).toBeNull();
  });
});

// ============================================================================
// LINK-1 — a link with scoped ends: the statements each path sends
// ============================================================================

describe('JunctionIntegrationRepository with scoped ends (LINK-1)', () => {
  const orgs = pgTable('orgs', {
    ...parentColumns,
    tenantId: text('tenant_id'),
    userId: text('user_id'),
    deletedAt: timestamp('deleted_at'),
  });
  const T1 = 'tenant-1';
  const asT1 = <T>(fn: () => Promise<T>) => withRequester({ userId: 'u', organizationId: null, tenantId: T1 }, fn);

  /** A link between an org, whose scope is `end`, and a contact nothing scopes. */
  function scopedRepository(db: unknown, end: { userTracking: boolean } = { userTracking: false }) {
    class ScopedRepository extends OppContactRepository {
      protected override readonly behaviors = {
        timestamps: false,
        softDelete: false,
        userTracking: false,
        tenantScoped: false,
        ends: [
          {
            table: orgs,
            key: 'opportunityId',
            scope: { tenantScoped: true, tenantColumn: 'tenantId', softDelete: true, ...end },
          },
        ],
      } as never;
      check = this.assertFollowedReadable.bind(this);
    }
    return new ScopedRepository(db as never, {
      left: { column: 'opportunityId', refTable: orgs },
      right: { column: 'contactId', refTable: contacts },
      roleColumn: null,
    });
  }

  /** That repository over a proxy client that records each statement and answers it with one id. */
  function recording(rows: unknown[][] = [['row-1']], end?: { userTracking: boolean }) {
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    const db = drizzle(async (sql, params) => {
      sent.push({ sql, params });
      return { rows };
    });
    return { repo: scopedRepository(db, end), sent };
  }

  it("a sync resolves an end in the caller's tenant, a soft-deleted one included", async () => {
    const { repo, sent } = recording([]);
    await asT1(() => repo.findByExternalIdProjected('o::c', 'crm'));
    expect(sent[0]!.sql).toContain('"orgs"."tenant_id" = $3');
    expect(sent[0]!.params.slice(0, 3)).toEqual(['crm', 'o', T1]);
    // The differ must still see a soft-deleted parent, or its link would look new on every run.
    expect(sent[0]!.sql).not.toContain('deleted_at');
  });

  // A sync runs for a tenant. An external id is unique in one, so whose row the parent is doesn't come into it: read by
  // user, another user's parent would be "not integrated yet", and a job with no user would throw.
  it('a sync with a tenant and no user finds, reads and deletes a link to a row somebody owns', async () => {
    const { repo, sent } = recording([['row-1']], { userTracking: true });
    const asJob = <T>(fn: () => Promise<T>) => withRequester({ tenantId: T1 }, fn);
    await asJob(async () => {
      expect(await repo.findByExternalIdProjected('o::c', 'crm')).not.toBeNull();
      expect(await repo.softDeleteByExternalId('o::c', 'crm')).toEqual({ id: 'o::c' });
      // The transaction handle stands in for one: the proxy client has no transactions.
      const tx = (repo as unknown as { db: DrizzleTx }).db;
      await repo.integrationUpsertOne(
        { opportunityExternalId: 'o', contactExternalId: 'c', role: '', userId: '' },
        'crm',
        tx,
      );
    });
    // Three statements each: the org in the caller's tenant, the contact, and the link by the two ids.
    expect(sent.map((s) => s.sql.split(' ')[0])).toEqual([
      'select', 'select', 'select',
      'select', 'select', 'delete',
      'select', 'select', 'insert',
    ]);
    for (const at of [0, 3, 6]) expect(sent[at]!.params).toContain(T1);
    expect(sent.filter((s) => s.sql.includes('user_id'))).toEqual([]);
  });

  it("create reads each scoped end under its read scope first, and sends no insert when it isn't there", async () => {
    const { repo, sent } = recording([]);
    const refused = asT1(() => repo.create({ opportunityId: 'o-1', contactId: 'c-1' }));
    await expect(refused).rejects.toBeInstanceOf(MissingReferenceError);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.sql).toBe(
      'select "id" from "orgs" where (("orgs"."id" in ($1)) and (((("orgs"."deleted_at" is null)) and ("orgs"."tenant_id" = $2))))',
    );
    expect(sent[0]!.params).toEqual(['o-1', T1]);
  });

  it('an update checks only an end it moves: a link written back whole names no new one', async () => {
    // No org is readable, and the link the update matches holds o-1.
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    const db = drizzle(async (sql, params) => {
      sent.push({ sql, params });
      return { rows: sql.includes('from "opportunity_contacts"') ? [[params.includes('o-1')]] : [] };
    });
    const repo = scopedRepository(db);
    const current = eq(junctionTable.contactId, 'c-1');
    await asT1(() => repo.check({ role: 'x' }, undefined, { current }));
    expect(sent).toEqual([]);
    const kept = await asT1(() => repo.check({ opportunityId: 'o-1', contactId: 'c-1', role: 'x' }, undefined, { current }));
    // Only the end that isn't readable is asked of the links the update matches, every one of them.
    expect(sent.map((s) => s.sql)).toEqual([
      expect.stringContaining('"orgs"."id" in ($1)'),
      'select bool_and(coalesce("opportunity_contacts"."opportunity_id" = $1, false)) from "opportunity_contacts" where "opportunity_contacts"."contact_id" = $2',
    ]);
    // And it alone is left as the link has it.
    expect(Object.keys(kept)).toEqual(['opportunityId']);
    await expect(asT1(() => repo.check({ opportunityId: 'o-2' }, undefined, { current }))).rejects.toBeInstanceOf(MissingReferenceError);
  });

  it('no write runs inside withAllTenants(), and the refusal says why', async () => {
    const { repo, sent } = recording();
    await expect(
      asT1(() => withAllTenants(() => repo.create({ opportunityId: 'o-1', contactId: 'c-1' }))),
    ).rejects.toThrow(/a link has no tenant of its own to name/);
    expect(sent).toEqual([]);
  });

  it('nor when an end has no tenant column and is a part of the tenant (TEN-2)', async () => {
    const { repo, sent } = recording();
    const itself = { tenantScoped: true, tenantColumn: 'id', softDelete: false, userTracking: false } as const;
    const part = { tenantScoped: false, softDelete: false, userTracking: false, ownerScope: { table: contacts, key: 'tenantId', scope: itself } } as const;
    Object.assign(repo, { behaviors: { ...(repo as unknown as { behaviors: object }).behaviors, ends: [{ table: orgs, key: 'opportunityId', scope: part }] } });
    await expect(asT1(() => withAllTenants(() => repo.create({ opportunityId: 'o-1', contactId: 'c-1' })))).rejects.toThrow(/a link has no tenant of its own to name/);
    expect(sent).toEqual([]);
  });
});
