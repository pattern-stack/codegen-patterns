/**
 * IntegratedEntityRepository integration-surface unit tests (#374).
 *
 * Exercises the generic inbound-integration write surface — integrationUpsertOne (FK
 * resolution: opportunistic-null + no-clobber + provider scoping), toProjection
 * (omit provider), findByExternalIdProjected, deleteByExternalId (each
 * `delete`), and the batch integrationUpsert (per-input provider, skip
 * incomplete) — against an in-memory query mock that sequences results and
 * captures the values/set/where args.
 */
import { describe, it, expect, mock } from 'bun:test';
import { IntegratedEntityRepository } from '../../../../runtime/base-classes/integrated-entity-repository';
import type { IntegrationUpsertConfig } from '../../../../runtime/base-classes/integration-upsert-config';
import { OutOfScopeWriteError } from '../../../../runtime/base-classes/inheritance';
import type { DrizzleClient, DrizzleTx } from '../../../../runtime/types/drizzle';
import type { SQL } from 'drizzle-orm';
import { UNSCOPED, tableScope } from '../../../../runtime/base-classes/scope-filters';
import {
  CrossTenantWriteError,
  MissingTenantIdError,
  SYSTEM_ACTOR_ID,
  withAllTenants,
  withRequester,
} from '../../../../runtime/base-classes/tenant-context';
import { drizzle } from 'drizzle-orm/node-postgres';
import { PgDialect, pgTable, text, timestamp, type PgTable } from 'drizzle-orm/pg-core';

// ============================================================================
// Test entity / table / config
// ============================================================================

interface Account {
  id: string;
  externalId: string | null;
  provider: string | null;
  userId: string;
  name: string;
  domain: string | null;
  parentAccountId: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
}

interface AccountIntegrationWrite {
  externalId: string;
  userId: string;
  name: string;
  domain: string | null;
  parentAccountExternalId?: string | null;
  fields?: Record<string, unknown>;
}

// A REAL Drizzle table: REL-0 resolves columns through `getColumns(table)`,
// which reads `table[Table.Symbol.Columns]` — an object literal cast to the
// table type has no such symbol.
const accountsTable = pgTable('accounts', {
  id: text('id').primaryKey(),
  externalId: text('external_id'),
  provider: text('provider'),
  userId: text('user_id'),
  name: text('name'),
  domain: text('domain'),
  parentAccountId: text('parent_account_id'),
  createdAt: timestamp('created_at'),
  updatedAt: timestamp('updated_at'),
  deletedAt: timestamp('deleted_at'),
  deletedAtSource: timestamp('deleted_at_source'),
});

const baseConfig: IntegrationUpsertConfig = {
  conflictTarget: ['provider', 'externalId'],
  writeColumns: ['userId', 'name', 'domain'],
  fkResolvers: [
    { column: 'parentAccountId', writeKey: 'parentAccountExternalId', lookup: 'self' },
  ],
  localFks: [],
  projectionColumns: [
    'id', 'externalId', 'userId', 'name', 'domain', 'parentAccountId', 'createdAt', 'updatedAt',
  ],
  eav: false,
  delete: 'tombstone',
};

// ============================================================================
// Sequencing query mock — each terminal await yields the next queued result.
// Captures the last values()/set()/where() args for assertions.
// ============================================================================

interface MockHandle {
  db: DrizzleClient & DrizzleTx;
  /** queue a result for the next awaited query */
  enqueue: (rows: unknown[]) => void;
  capture: { values: unknown[]; set: unknown[]; conflict: unknown[] };
}

function makeMock(): MockHandle {
  const queue: unknown[][] = [];
  const capture = { values: [] as unknown[], set: [] as unknown[], conflict: [] as unknown[] };

  const query: Record<string, unknown> & PromiseLike<unknown> = {
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve(queue.length ? queue.shift() : []).then(resolve),
    catch: () => Promise.resolve([]),
    finally: (cb: () => void) => Promise.resolve([]).finally(cb),
  };

  const passthrough = [
    'select', 'from', '$dynamic', 'where', 'limit', 'offset', 'orderBy',
    'insert', 'returning', 'update', 'delete', 'innerJoin',
  ];
  for (const m of passthrough) query[m] = mock(() => query);
  query['values'] = mock((v: unknown) => { capture.values.push(v); return query; });
  query['set'] = mock((v: unknown) => { capture.set.push(v); return query; });
  query['onConflictDoUpdate'] = mock((v: unknown) => { capture.conflict.push(v); return query; });
  query['transaction'] = mock((cb: (tx: unknown) => unknown) => cb(query));

  return {
    db: query as unknown as DrizzleClient & DrizzleTx,
    enqueue: (rows) => queue.push(rows),
    capture,
  };
}

class AccountRepository extends IntegratedEntityRepository<
  Account,
  typeof accountsTable,
  AccountIntegrationWrite,
  Account
> {
  readonly table = accountsTable;
  protected readonly integrationConfig: IntegrationUpsertConfig;
  protected readonly behaviors = { timestamps: true, softDelete: false, userTracking: false, tenantScoped: false };

  constructor(db: DrizzleClient, config: IntegrationUpsertConfig = baseConfig) {
    super(db);
    this.integrationConfig = config;
  }
}

function row(over: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    externalId: 'ext-1',
    provider: 'hubspot',
    userId: 'user-1',
    name: 'Acme',
    domain: 'acme.com',
    parentAccountId: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
    ...over,
  };
}

// ============================================================================
// Tests
// ============================================================================

describe('IntegratedEntityRepository.integrationUpsertOne — the kind of a joined-table base (ACCESS-2c-1)', () => {
  // `domain` stands in for the kind column: the runtime knows it by its key alone.
  class KindedRepository extends AccountRepository {
    protected override readonly discriminator = 'domain';
    protected override readonly childKinds = { partner: 'PartnerService.create' };
  }
  const write = (kind: string) => ({ externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: kind });

  it("refuses a kind with a table of its own, before a statement: a row here would have no child", async () => {
    const m = makeMock();
    await expect(new KindedRepository(m.db).integrationUpsertOne(write('partner'), 'hubspot')).rejects.toThrow(
      "kind 'partner' has a child table. Create it through PartnerService.create, which writes both rows.",
    );
    expect(m.capture.values).toEqual([]);
  });

  it('writes a base-only kind on a new row, and leaves the kind of a row that is there alone', async () => {
    const m = makeMock();
    m.enqueue([row({ domain: 'plain' })]);
    await new KindedRepository(m.db).integrationUpsertOne(write('plain'), 'hubspot');
    expect((m.capture.values[0] as Record<string, unknown>).domain).toBe('plain');
    const { set } = m.capture.conflict[0] as { set: Record<string, unknown> };
    expect('domain' in set).toBe(false);
    expect(set.name).toBe('Acme');
  });
});

describe('IntegratedEntityRepository.integrationUpsertOne — FK resolution', () => {
  it('resolves a self-FK opportunistically and writes it into values + set', async () => {
    const m = makeMock();
    m.enqueue([{ id: 'parent-1' }]); // FK resolution SELECT
    m.enqueue([row({ parentAccountId: 'parent-1' })]); // upsert RETURNING
    const repo = new AccountRepository(m.db);

    await repo.integrationUpsertOne(
      { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: 'acme.com', parentAccountExternalId: 'parent-ext' },
      'hubspot',
    );

    const values = m.capture.values[0] as Record<string, unknown>;
    expect(values.externalId).toBe('ext-1');
    expect(values.provider).toBe('hubspot');
    expect(values.parentAccountId).toBe('parent-1');
    const conflict = m.capture.conflict[0] as { set: Record<string, unknown> };
    // No-clobber: resolved FK IS in set (non-null this run).
    expect(conflict.set.parentAccountId).toBe('parent-1');
    // Identity columns never in set.
    expect(conflict.set.externalId).toBeUndefined();
    expect(conflict.set.provider).toBeUndefined();
    // #845: createdAt is stamped (never left to a session-zone DEFAULT now())
    // and stays out of `set`, so a conflicting row keeps its original value.
    expect(values.createdAt).toBeInstanceOf(Date);
    expect(values.createdAt).toBe(values.updatedAt);
    expect('createdAt' in conflict.set).toBe(false);
  });

  it('leaves FK null and OMITS it from set when parent is unresolved (no-clobber)', async () => {
    const m = makeMock();
    m.enqueue([]); // FK resolution finds nothing
    m.enqueue([row()]);
    const repo = new AccountRepository(m.db);

    await repo.integrationUpsertOne(
      { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null, parentAccountExternalId: 'missing' },
      'hubspot',
    );

    const values = m.capture.values[0] as Record<string, unknown>;
    expect(values.parentAccountId).toBeNull();
    const conflict = m.capture.conflict[0] as { set: Record<string, unknown> };
    // Never clobber a previously-resolved parent with null.
    expect('parentAccountId' in conflict.set).toBe(false);
  });

  it('leaves FK null when no parentExternalId is supplied (does not query)', async () => {
    const m = makeMock();
    m.enqueue([row()]); // only the upsert RETURNING — no FK SELECT
    const repo = new AccountRepository(m.db);

    await repo.integrationUpsertOne(
      { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null },
      'hubspot',
    );

    const values = m.capture.values[0] as Record<string, unknown>;
    expect(values.parentAccountId).toBeNull();
  });

  it('scopes the FK lookup by provider', async () => {
    const m = makeMock();
    m.enqueue([{ id: 'parent-1' }]);
    m.enqueue([row()]);
    const repo = new AccountRepository(m.db);

    await repo.integrationUpsertOne(
      { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null, parentAccountExternalId: 'p-ext' },
      'salesforce',
    );

    // where() was called for the FK SELECT (provider-scoped and().eq()).
    expect((m.db as any).where).toHaveBeenCalled();
    const values = m.capture.values[0] as Record<string, unknown>;
    expect(values.provider).toBe('salesforce');
  });
});

describe('IntegratedEntityRepository.integrationUpsertOne — projection', () => {
  it('projects only projectionColumns (omits provider/providerMetadata)', async () => {
    const m = makeMock();
    m.enqueue([row({ parentAccountId: null })]); // no FK ext id → no SELECT
    const repo = new AccountRepository(m.db);

    const proj = await repo.integrationUpsertOne(
      { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: 'acme.com' },
      'hubspot',
    ) as unknown as Record<string, unknown>;

    expect(proj.id).toBe('acc-1');
    expect(proj.externalId).toBe('ext-1');
    expect(proj.name).toBe('Acme');
    expect('provider' in proj).toBe(false);
    expect('providerMetadata' in proj).toBe(false);
    expect('deletedAt' in proj).toBe(false);
  });
});

describe('IntegratedEntityRepository.integrationUpsertOne — EAV seam', () => {
  it('calls writeCustomFields when eav and fields non-empty', async () => {
    const m = makeMock();
    m.enqueue([row()]);
    const repo = new AccountRepository(m.db, { ...baseConfig, eav: true });
    const spy = mock(async () => {});
    // @ts-expect-error override protected for test
    repo.writeCustomFields = spy;

    await repo.integrationUpsertOne(
      { externalId: 'ext-1', userId: 'user-2', name: 'Acme', domain: null, fields: { tier: 'gold' } },
      'hubspot',
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2]).toBe('user-1'); // the saved row's owner, whoever the record names (USER-1)
    expect(spy.mock.calls[0][3]).toEqual({ tier: 'gold' });
  });

  it('does NOT call writeCustomFields when eav is false', async () => {
    const m = makeMock();
    m.enqueue([row()]);
    const repo = new AccountRepository(m.db, { ...baseConfig, eav: false });
    const spy = mock(async () => {});
    // @ts-expect-error override protected for test
    repo.writeCustomFields = spy;

    await repo.integrationUpsertOne(
      { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null, fields: { tier: 'gold' } },
      'hubspot',
    );

    expect(spy).not.toHaveBeenCalled();
  });

  it('does NOT call writeCustomFields when fields bag is empty', async () => {
    const m = makeMock();
    m.enqueue([row()]);
    const repo = new AccountRepository(m.db, { ...baseConfig, eav: true });
    const spy = mock(async () => {});
    // @ts-expect-error override protected for test
    repo.writeCustomFields = spy;

    await repo.integrationUpsertOne(
      { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null, fields: {} },
      'hubspot',
    );

    expect(spy).not.toHaveBeenCalled();
  });
});

describe('IntegratedEntityRepository.findByExternalIdProjected', () => {
  it('returns the projection when a row matches (provider-scoped)', async () => {
    const m = makeMock();
    m.enqueue([row()]);
    const repo = new AccountRepository(m.db);

    const found = await repo.findByExternalIdProjected('ext-1', 'hubspot');
    const proj = found!.record as unknown as Record<string, unknown>;
    expect(proj.id).toBe('acc-1');
    expect('provider' in proj).toBe(false);
  });

  it('returns null when no row matches', async () => {
    const m = makeMock();
    m.enqueue([]);
    const repo = new AccountRepository(m.db);

    const proj = await repo.findByExternalIdProjected('missing', 'hubspot');
    expect(proj).toBeNull();
  });
});

describe('IntegratedEntityRepository.deleteByExternalId', () => {
  it('tombstone-by-clearing when delete: tombstone', async () => {
    const m = makeMock();
    m.enqueue([{ id: 'acc-1' }]);
    const repo = new AccountRepository(m.db, { ...baseConfig, delete: 'tombstone' });

    const res = await repo.deleteByExternalId('ext-1', 'hubspot');
    expect(res).toEqual({ id: 'acc-1' });
    const set = m.capture.set[0] as Record<string, unknown>;
    expect(set.externalId).toBeNull();
    expect(set.provider).toBeNull();
    expect('deletedAt' in set).toBe(false);
  });

  it('sets deletedAt and deletedAtSource when delete: soft', async () => {
    const m = makeMock();
    m.enqueue([{ id: 'acc-1' }]);
    const repo = new AccountRepository(m.db, { ...baseConfig, delete: 'soft' });

    await repo.deleteByExternalId('ext-1', 'hubspot');
    const set = m.capture.set[0] as Record<string, unknown>;
    expect(set.deletedAt).toBeInstanceOf(Date);
    expect(set.deletedAtSource).toEqual(set.deletedAt);
    expect('externalId' in set).toBe(false);
  });

  it('writes nothing with delete: noop', async () => {
    const m = makeMock();
    const repo = new AccountRepository(m.db, { ...baseConfig, delete: 'noop' });

    expect(await repo.deleteByExternalId('ext-1', 'hubspot')).toBeNull();
    expect(m.capture.set).toEqual([]);
  });

  it('returns null when no row matched', async () => {
    const m = makeMock();
    m.enqueue([]);
    const repo = new AccountRepository(m.db);

    expect(await repo.deleteByExternalId('ghost', 'hubspot')).toBeNull();
  });

  it('takes only a row that is not deleted, so a delete read again changes nothing (SYNC-TX-1)', async () => {
    const whereSql = async (mode: 'soft' | 'tombstone') => {
      const m = makeMock();
      m.enqueue([]);
      await new AccountRepository(m.db, { ...baseConfig, delete: mode }).deleteByExternalId('ext-1', 'hubspot');
      return new PgDialect().sqlToQuery((m.db as any).where.mock.calls[0][0]).sql;
    };

    expect(await whereSql('soft')).toContain('"deleted_at" is null');
    expect(await whereSql('tombstone')).not.toContain('"deleted_at" is null');
  });
});

describe('IntegratedEntityRepository.integrationUpsert (batch)', () => {
  it('returns [] for empty input without touching the db', async () => {
    const m = makeMock();
    const repo = new AccountRepository(m.db);
    expect(await repo.integrationUpsert([])).toEqual([]);
    expect((m.db as any).transaction).not.toHaveBeenCalled();
  });

  it('skips rows missing externalId or provider', async () => {
    const m = makeMock();
    // one valid input: FK skip (no parent ext) → upsert RETURNING → re-select row
    m.enqueue([row()]);   // upsert RETURNING
    m.enqueue([row()]);   // re-select by id
    const repo = new AccountRepository(m.db);

    const out = await repo.integrationUpsert([
      { name: 'no-ext' } as Partial<Account>,                         // skipped (no externalId)
      { externalId: 'ext-2' } as Partial<Account>,                    // skipped (no provider)
      { externalId: 'ext-1', provider: 'hubspot', userId: 'u', name: 'Acme' } as Partial<Account>,
    ]);

    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('acc-1');
  });

  it('reads provider per-input', async () => {
    const m = makeMock();
    m.enqueue([row()]);
    m.enqueue([row()]);
    const repo = new AccountRepository(m.db);

    await repo.integrationUpsert([
      { externalId: 'ext-1', provider: 'salesforce', userId: 'u', name: 'A' } as Partial<Account>,
    ]);
    const values = m.capture.values[0] as Record<string, unknown>;
    expect(values.provider).toBe('salesforce');
  });
});

// #746: `pattern: Integrated` emits no `user_id` column, so a user-ownership
// finder on the family base is a public method that throws on every global
// integrated table (reference data synced from a provider). Ownership finders
// belong to whatever declares the user axis, not to the integration pattern.
describe('IntegratedEntityRepository — no user-ownership finders (#746)', () => {
  it.each(['findAllByUserId', 'findVisibleByUserId'])('does not expose %s', (method) => {
    expect(method in IntegratedEntityRepository.prototype).toBe(false);
  });
});

// ============================================================================
// #791 — a tenant column other than tenant_id
// ============================================================================

describe('IntegratedEntityRepository — tenantColumn (#791)', () => {
  const orgAccounts = pgTable('org_accounts', {
    id: text('id').primaryKey(),
    externalId: text('external_id'),
    provider: text('provider'),
    organizationId: text('organization_id'),
    userId: text('user_id'),
    name: text('name'),
    domain: text('domain'),
    parentAccountId: text('parent_account_id'),
    createdAt: timestamp('created_at'),
    updatedAt: timestamp('updated_at'),
  });

  class OrgAccountRepository extends IntegratedEntityRepository<
    Account,
    typeof orgAccounts,
    AccountIntegrationWrite & { organizationId?: string },
    Account
  > {
    readonly table = orgAccounts;
    // A HAND-WRITTEN config that forgets the tenant prefix and lists the
    // tenant column as a write column — the runtime backstops both.
    protected readonly integrationConfig: IntegrationUpsertConfig = {
      ...baseConfig,
      writeColumns: ['userId', 'name', 'domain', 'organizationId'],
    };
    protected readonly behaviors = {
      timestamps: true,
      softDelete: false,
      userTracking: false,
      tenantScoped: true,
      tenantColumn: 'organizationId',
    };
  }

  it('stamps, prefixes the conflict target with, and never `set`s the configured column', async () => {
    const { withRequester } = await import('../../../../runtime/base-classes/tenant-context');
    const m = makeMock();
    m.enqueue([row()]);
    const repo = new OrgAccountRepository(m.db);

    await withRequester({ userId: 'u1', organizationId: 'org-a', tenantId: 'org-a' }, () =>
      repo.integrationUpsertOne(
        { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null },
        'hubspot',
      ),
    );

    const values = m.capture.values[0] as Record<string, unknown>;
    expect(values.organizationId).toBe('org-a');
    expect('tenantId' in values).toBe(false);
    const conflict = m.capture.conflict[0] as {
      target: Array<{ name: string }>;
      set: Record<string, unknown>;
    };
    expect(conflict.target.map((c) => c.name)).toEqual(['organization_id', 'provider', 'external_id']);
    expect('organizationId' in conflict.set).toBe(false);
  });
});

// ============================================================================
// USER-1 — a synced row belongs to a user
// ============================================================================

describe('IntegratedEntityRepository.integrationUpsertOne — a user-tracked entity (USER-1)', () => {
  class OwnedAccountRepository extends AccountRepository {
    protected override readonly behaviors = { timestamps: true, softDelete: false, userTracking: true, tenantScoped: false };
  }
  const job = { userId: SYSTEM_ACTOR_ID, scope: 'superuser' } as const;
  const write = (userId?: string) =>
    ({ externalId: 'ext-1', userId, name: 'Acme', domain: null }) as unknown as AccountIntegrationWrite;
  const conflictOf = (m: MockHandle) => m.capture.conflict[0] as { set: Record<string, unknown>; setWhere?: SQL };

  it('inserts the owner the record names; a conflict sets it only where the row has none', async () => {
    const m = makeMock();
    m.enqueue([row()]);
    await withRequester(job, () => new OwnedAccountRepository(m.db).integrationUpsertOne(write('user-1'), 'hubspot'));
    expect((m.capture.values[0] as Record<string, unknown>).userId).toBe('user-1');
    const owner = new PgDialect().sqlToQuery(conflictOf(m).set.userId as SQL).sql;
    expect(owner).toMatch(/^coalesce\("\w+"\."user_id", excluded\."user_id"\)$/);
    expect(conflictOf(m).setWhere).toBeUndefined();
  });

  it("a request's conflict carries its own user, and a row it can't write is refused", async () => {
    const m = makeMock();
    const upsert = withRequester({ userId: 'user-2' }, () =>
      new OwnedAccountRepository(m.db).integrationUpsertOne(write(), 'hubspot'),
    );
    await expect(upsert).rejects.toThrow(OutOfScopeWriteError);
    expect((m.capture.values[0] as Record<string, unknown>).userId).toBe('user-2');
    const where = new PgDialect().sqlToQuery(conflictOf(m).setWhere!);
    expect(where.sql).toMatch(/"user_id" = \$1/);
    expect(where.params).toEqual(['user-2']);
  });

  it("a synced base row that its kind's owner hides is refused too (FAM-2)", async () => {
    class BaseAccountRepository extends AccountRepository {
      protected override readonly behaviors = {
        timestamps: true, softDelete: false, userTracking: false, tenantScoped: false as const,
        children: [{ table: accountsTable, ownerScope: { table: accountsTable, key: 'parentAccountId', scope: { softDelete: true, userTracking: true, tenantScoped: false as const } } }],
      };
    }
    const m = makeMock();
    const upsert = withRequester({ userId: 'user-2' }, () => new BaseAccountRepository(m.db).integrationUpsertOne(write(), 'hubspot'));
    await expect(upsert).rejects.toThrow(OutOfScopeWriteError);
    expect(new PgDialect().sqlToQuery(conflictOf(m).setWhere!).sql).toMatch(/^not exists \(select 1 from "accounts" where .* and not exists \(select 1 from "accounts" where .*"user_id" = \$1/);
  });

  it('in a job, a record that names nobody is refused by name before any statement', async () => {
    for (const nobody of [undefined, 'system']) {
      const m = makeMock();
      const upsert = withRequester(job, () => new OwnedAccountRepository(m.db).integrationUpsertOne(write(nobody), 'hubspot'));
      await expect(upsert).rejects.toThrow(/^OwnedAccountRepository: .*Name the owner with userId/);
      expect((m.db as unknown as { transaction: ReturnType<typeof mock> }).transaction).not.toHaveBeenCalled();
    }
  });
});

// ============================================================================
// `match:` — a derived column is filled on the integration upsert too (RFC-0006 §2.4, #875 S4 review)
// ============================================================================

describe('IntegratedEntityRepository.integrationUpsertOne — derived match: columns', () => {
  class DerivingRepository extends AccountRepository {
    readonly modes: string[] = [];
    protected override deriveColumns(data: Record<string, unknown>, mode: 'create' | 'update'): Record<string, unknown> {
      this.modes.push(mode);
      return { ...data, derivedKind: `derived-on-${mode}` };
    }
  }

  it('runs the INSERT values and the conflict SET through deriveColumns', async () => {
    const m = makeMock();
    m.enqueue([row()]);
    const repo = new DerivingRepository(m.db);

    await repo.integrationUpsertOne(
      { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null },
      'hubspot',
    );

    expect(repo.modes).toEqual(['create', 'update']);
    const values = m.capture.values[0] as Record<string, unknown>;
    expect(values.derivedKind).toBe('derived-on-create');
    const conflict = m.capture.conflict[0] as { set: Record<string, unknown> };
    expect(conflict.set.derivedKind).toBe('derived-on-update');
  });
});

// ============================================================================
// Parents that are not integrated, and a family child as a parent
// (docs/specs/integration-local-parent-keys.md)
// ============================================================================

describe('IntegratedEntityRepository.integrationUpsertOne — local FKs (a parent that is not integrated)', () => {
  // `parentAccountId` stands in for a local key such as `homeId`: the write carries it as given.
  const localConfig = (strict: boolean): IntegrationUpsertConfig => ({
    ...baseConfig,
    fkResolvers: [],
    localFks: [{ column: 'parentAccountId', strict }],
  });
  const write = (parentAccountId: string | null | undefined) =>
    ({ externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null, parentAccountId }) as unknown as AccountIntegrationWrite;

  it('writes the local key as given into values and set, without a lookup', async () => {
    const m = makeMock();
    m.enqueue([row({ parentAccountId: 'home-1' })]); // only the upsert RETURNING: no FK SELECT
    const repo = new AccountRepository(m.db, localConfig(true));

    await repo.integrationUpsertOne(write('home-1'), 'hubspot');

    const values = m.capture.values[0] as Record<string, unknown>;
    expect(values.parentAccountId).toBe('home-1');
    const conflict = m.capture.conflict[0] as { set: Record<string, unknown> };
    expect(conflict.set.parentAccountId).toBe('home-1');
    expect((m.db as unknown as Record<string, ReturnType<typeof mock>>).select).not.toHaveBeenCalled();
  });

  it('refuses a missing NOT NULL local key, naming the column and why', async () => {
    const m = makeMock();
    const repo = new AccountRepository(m.db, localConfig(true));
    await expect(repo.integrationUpsertOne(write(undefined), 'hubspot')).rejects.toThrow(
      "AccountRepository.integrationUpsertOne: 'parentAccountId' is required — its parent is not integrated, " +
        "so the write carries the parent's local id (fill 'parentAccountId' in the sink's buildWrite)",
    );
    expect(m.capture.values).toEqual([]);
  });

  it('leaves an absent nullable local key out of values and set: the change says nothing about the parent', async () => {
    const m = makeMock();
    m.enqueue([row()]);
    const repo = new AccountRepository(m.db, localConfig(false));

    await repo.integrationUpsertOne(write(undefined), 'hubspot');

    expect('parentAccountId' in (m.capture.values[0] as Record<string, unknown>)).toBe(false);
    expect('parentAccountId' in (m.capture.conflict[0] as { set: Record<string, unknown> }).set).toBe(false);
  });

  it('clears a nullable local key on an explicit null: the change says "no parent"', async () => {
    const m = makeMock();
    m.enqueue([row()]);
    const repo = new AccountRepository(m.db, localConfig(false));

    await repo.integrationUpsertOne(write(null), 'hubspot');

    expect((m.capture.values[0] as Record<string, unknown>).parentAccountId).toBeNull();
    const set = (m.capture.conflict[0] as { set: Record<string, unknown> }).set;
    expect('parentAccountId' in set).toBe(true);
    expect(set.parentAccountId).toBeNull();
  });

  it('treats an empty local key as no id: refused when NOT NULL, cleared when nullable', async () => {
    const strict = new AccountRepository(makeMock().db, localConfig(true));
    await expect(strict.integrationUpsertOne(write(''), 'hubspot')).rejects.toThrow("'parentAccountId' is required");

    const m = makeMock();
    m.enqueue([row()]);
    await new AccountRepository(m.db, localConfig(false)).integrationUpsertOne(write(''), 'hubspot');
    expect((m.capture.conflict[0] as { set: Record<string, unknown> }).set.parentAccountId).toBeNull();
  });

  it('refuses an explicit null for a NOT NULL local key', async () => {
    const repo = new AccountRepository(makeMock().db, localConfig(true));
    await expect(repo.integrationUpsertOne(write(null), 'hubspot')).rejects.toThrow("'parentAccountId' is required");
  });
});

describe('IntegratedEntityRepository.integrationUpsertOne — a family child as the parent (via)', () => {
  const communications = pgTable('communications', {
    id: text('id').primaryKey(),
    externalId: text('external_id'),
    provider: text('provider'),
  });
  const meetings = pgTable('meetings', { id: text('id').primaryKey() });

  it('refuses a base lookup whose config leaves out via, naming the resolver', async () => {
    const m = makeMock();
    const repo = new AccountRepository(m.db, {
      ...baseConfig,
      fkResolvers: [{ column: 'parentAccountId', writeKey: 'parentAccountExternalId', lookup: 'base', ref: tableScope(communications, UNSCOPED) }],
    });
    await expect(
      repo.integrationUpsertOne(
        { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null, parentAccountExternalId: 'x' },
        'hubspot',
      ),
    ).rejects.toThrow("AccountRepository.integrationConfig.fkResolvers['parentAccountId']: a 'base' lookup needs 'via'");
  });

  it("resolves on the base's (provider, external_id) through an inner join on the parent's own table", async () => {
    const m = makeMock();
    m.enqueue([{ id: 'meeting-1' }]); // the joined SELECT
    m.enqueue([row({ parentAccountId: 'meeting-1' })]);
    const repo = new AccountRepository(m.db, {
      ...baseConfig,
      fkResolvers: [
        { column: 'parentAccountId', writeKey: 'parentAccountExternalId', lookup: 'base', ref: tableScope(communications, UNSCOPED), via: meetings, strict: true },
      ],
    });

    await repo.integrationUpsertOne(
      { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null, parentAccountExternalId: 'mtg-ext' },
      'hubspot',
    );

    const q = m.db as unknown as Record<string, ReturnType<typeof mock>>;
    expect(q.from).toHaveBeenCalledWith(communications);
    expect(q.innerJoin.mock.calls[0]![0]).toBe(meetings);
    expect((m.capture.values[0] as Record<string, unknown>).parentAccountId).toBe('meeting-1');
  });

  it('refuses when the base row is of another kind (the join finds no child row)', async () => {
    const m = makeMock();
    m.enqueue([]); // a communication with that external id, but no meeting row under it
    const repo = new AccountRepository(m.db, {
      ...baseConfig,
      fkResolvers: [
        { column: 'parentAccountId', writeKey: 'parentAccountExternalId', lookup: 'base', ref: tableScope(communications, UNSCOPED), via: meetings, strict: true },
      ],
    });
    await expect(
      repo.integrationUpsertOne(
        { externalId: 'ext-1', userId: 'user-1', name: 'Acme', domain: null, parentAccountExternalId: 'email-ext' },
        'hubspot',
      ),
    ).rejects.toThrow("unresolved parent 'email-ext' (provider 'hubspot') for 'parentAccountId'");
  });
});

// ============================================================================
// IDENT-1 — a parent is found by its identity in the caller's tenant, and an identity upsert needs an identity.
// The SQL each statement renders, through a fake `pg` client that records it.
// ============================================================================

describe('IntegratedEntityRepository.integrationUpsertOne — the parent lookup and the conflict target, as SQL (IDENT-1)', () => {
  const TENANT = '11111111-1111-4111-8111-111111111111';
  const suppliers = pgTable('suppliers', {
    id: text('id').primaryKey(),
    externalId: text('external_id'),
    provider: text('provider'),
    tenantId: text('tenant_id'),
    userId: text('user_id'),
    deletedAt: timestamp('deleted_at'),
    deletedAtSource: timestamp('deleted_at_source'),
  });
  const vehicles = pgTable('vehicles', { id: text('id').primaryKey() });
  const purchases = pgTable('purchases', {
    id: text('id').primaryKey(),
    externalId: text('external_id'),
    provider: text('provider'),
    tenantId: text('tenant_id'),
    userId: text('user_id'),
    name: text('name'),
    supplierId: text('supplier_id'),
    vehicleId: text('vehicle_id'),
    parentId: text('parent_id'),
    deletedAt: timestamp('deleted_at'),
    deletedAtSource: timestamp('deleted_at_source'),
  });
  // Every axis on: what is left out of the lookup is left out on purpose.
  const SUPPLIERS = tableScope(suppliers, {
    tenantScoped: true,
    tenantColumn: 'tenantId',
    softDelete: true,
    userTracking: true,
  });
  const resolvers = {
    parent: { column: 'supplierId', writeKey: 'supplierExternalId', lookup: 'parent', ref: SUPPLIERS, strict: true },
    base: { column: 'vehicleId', writeKey: 'vehicleExternalId', lookup: 'base', ref: SUPPLIERS, via: vehicles, strict: true },
    self: { column: 'parentId', writeKey: 'parentExternalId', lookup: 'self', strict: true },
  } as const;
  type Behaviors = { timestamps: boolean; softDelete: boolean; userTracking: boolean } & (
    | { tenantScoped: true; tenantColumn: string; tenantNullable?: true }
    | { tenantScoped: false }
  );
  const SCOPED: Behaviors = { timestamps: false, softDelete: true, userTracking: true, tenantScoped: true, tenantColumn: 'tenantId' };
  /** The same table, some of whose rows belong to no tenant (`tenant_scoped: { nullable: true }`). */
  const SCOPED_NULLABLE: Behaviors = { ...SCOPED, tenantNullable: true };
  const PLAIN: Behaviors = { timestamps: false, softDelete: false, userTracking: false, tenantScoped: false };

  /** A purchases repository over the fake client; every statement returns one row. */
  const setup = (behaviors: Behaviors, over: Partial<IntegrationUpsertConfig>) => {
    const statements: { text: string; values: unknown[] }[] = [];
    const client = {
      query: async (cfg: { text: string }, values?: unknown[]) => {
        if (!/^(begin|commit|rollback)/.test(cfg.text)) statements.push({ text: cfg.text, values: values ?? [] });
        return { rows: [['row-1', 'e', 'crm', null, null, 'n', null, null, null, null, null]], fields: [] };
      },
    };
    class PurchaseRepository extends IntegratedEntityRepository<any, PgTable, any, any, any> {
      readonly table = purchases as unknown as PgTable;
      protected readonly behaviors = behaviors as any;
      protected readonly integrationConfig: IntegrationUpsertConfig = {
        conflictTarget: behaviors.tenantScoped ? ['tenantId', 'provider', 'externalId'] : ['provider', 'externalId'],
        writeColumns: ['name'],
        fkResolvers: [],
        localFks: [],
        projectionColumns: ['id'],
        eav: false,
        delete: 'tombstone',
        ...over,
      };
    }
    const db = drizzle({ client: client as never });
    const repo = new PurchaseRepository(db as never);
    const sync = (write: Record<string, unknown> = {}) =>
      repo.integrationUpsertOne({ externalId: 'p-1', name: 'order', ...write }, 'crm', db as never);
    return { sync, statements };
  };
  const inTenant = <T>(tenantId: string | null, fn: () => Promise<T>) =>
    withRequester({ userId: 'user-1', organizationId: null, tenantId }, fn);

  for (const [lookup, key, table] of [
    ['parent', 'supplierExternalId', '"suppliers"'],
    ['base', 'vehicleExternalId', '"suppliers"'],
    ['self', 'parentExternalId', '"purchases"'],
  ] as const) {
    it(`${lookup}: the identity in the caller's tenant, and neither the lifecycle nor the user`, async () => {
      const { sync, statements } = setup(SCOPED, { fkResolvers: [resolvers[lookup]] });
      await inTenant(TENANT, () => sync({ [key]: 'x-1' }));
      const { text, values } = statements[0]!;
      expect(text).toStartWith('select');
      expect(text).toContain(`${table}."provider" = $1`);
      expect(text).toContain(`${table}."external_id" = $2`);
      expect(text).toContain(`${table}."tenant_id" = $3`);
      expect(values.slice(0, 3)).toEqual(['crm', 'x-1', TENANT]);
      expect(text).not.toContain('deleted_at');
      expect(text).not.toContain('user_id');
    });

    it(`${lookup}: with no tenant, only a row with no tenant`, async () => {
      const { sync, statements } = setup(SCOPED_NULLABLE, { fkResolvers: [resolvers[lookup]] });
      await inTenant(null, () => sync({ [key]: 'x-1' }));
      expect(statements[0]!.text).toContain(`${table}."tenant_id" is null`);
    });
  }

  it('a user_tracking parent is found by a requester with a tenant and no user (#853): an identity is the tenant`s, not a user`s', async () => {
    const { sync, statements } = setup({ ...SCOPED, userTracking: false }, { fkResolvers: [resolvers.parent] });
    await withRequester({ organizationId: null, tenantId: TENANT } as never, () => sync({ supplierExternalId: 's-1' }));
    expect(statements).toHaveLength(2);
  });

  it('a parent that is not tenant-scoped is found from any tenant, and with no requester', async () => {
    const shared = { ...resolvers.parent, ref: tableScope(suppliers, UNSCOPED) };
    const { sync, statements } = setup(PLAIN, { fkResolvers: [shared] });
    await sync({ supplierExternalId: 's-1' });
    expect(statements[0]!.text).not.toContain('"suppliers"."tenant_id"');
  });

  describe('from a child that is not tenant-scoped, the parent`s own scope decides', () => {
    const child = () => setup(PLAIN, { fkResolvers: [resolvers.parent] });
    const write = { supplierExternalId: 's-1' };

    it('refuses with no requester', async () => {
      const { sync, statements } = child();
      await expect(sync(write)).rejects.toThrow(/No requester context active/);
      expect(statements).toEqual([]);
    });

    it('refuses a requester with no tenant, naming the resolver', async () => {
      const { sync, statements } = child();
      const run = withRequester({ userId: 'user-1', organizationId: null }, () => sync(write));
      await expect(run).rejects.toThrow(MissingTenantIdError);
      await expect(run).rejects.toThrow("PurchaseRepository.integrationConfig.fkResolvers['supplierId']");
      expect(statements).toEqual([]);
    });

    it('refuses inside withAllTenants(): one external id names a row in every tenant', async () => {
      const { sync, statements } = child();
      const run = inTenant(TENANT, () => withAllTenants(() => sync(write)));
      await expect(run).rejects.toThrow(CrossTenantWriteError);
      await expect(run).rejects.toThrow("fkResolvers['supplierId']");
      expect(statements).toEqual([]);
    });
  });

  it('refuses a parent lookup whose config names no ref, naming the resolver', async () => {
    const { ref: _left_out, ...bare } = resolvers.parent;
    const { sync } = setup(PLAIN, { fkResolvers: [bare] });
    await expect(sync({ supplierExternalId: 's-1' })).rejects.toThrow(
      "PurchaseRepository.integrationConfig.fkResolvers['supplierId']: a 'parent' lookup needs 'ref'",
    );
  });

  describe('the conflict target', () => {
    const conflict = (text: string) => /on conflict (.*) do update/.exec(text)?.[1];

    it('a tenant`s row: the tenant and the identity', async () => {
      const { sync, statements } = setup(SCOPED, { noTenantIndex: true });
      await inTenant(TENANT, () => sync());
      expect(conflict(statements[0]!.text)).toBe('("tenant_id","provider","external_id")');
    });

    it('a row with no tenant: the index of its own', async () => {
      const { sync, statements } = setup(SCOPED_NULLABLE, { noTenantIndex: true });
      await inTenant(null, () => sync());
      expect(conflict(statements[0]!.text)).toBe('("provider","external_id") where ("purchases"."tenant_id" is null)');
    });

    it('... and where every row needs a tenant, the write is refused by name before any statement (KEY-1)', async () => {
      const { sync, statements } = setup(SCOPED, {});
      await expect(inTenant(null, () => sync())).rejects.toThrow(/^PurchaseRepository: this write names no tenant/);
      expect(statements).toHaveLength(0);
    });

    it('an entity that is not tenant-scoped: the identity', async () => {
      const { sync, statements } = setup(PLAIN, {});
      await sync();
      expect(conflict(statements[0]!.text)).toBe('("provider","external_id")');
    });
  });

  it('refuses a write with no identity before any statement, naming what is empty', async () => {
    for (const externalId of [null, undefined, '']) {
      const { sync, statements } = setup(PLAIN, {});
      await expect(sync({ externalId })).rejects.toThrow(
        "PurchaseRepository: a synced row needs an identity: 'external_id' is empty. Two empty values never collide, so every run would " +
          'insert another row. Nothing was written.',
      );
      expect(statements).toEqual([]);
    }
  });
});
