/**
 * BaseRepository integration tests against real Postgres.
 *
 * No NestJS, no HTTP — just Drizzle → Postgres.
 * Tests every inherited method from BaseRepository using ContactRepository.
 *
 * REL-2 (#587) deleted `test/scaffold/shared/base-classes/base-repository.ts`,
 * the stub that used to SHADOW the runtime base for this suite (REL-0 flagged it;
 * a generated repository now calls `baseQuery` / `rootScopeRawOn`, which the stub
 * never had). So these tests now exercise the REAL contract, and three assertions
 * below changed because they were pinning the stub's drift, not a contract:
 *
 *   - `update()` and `delete()` match live rows only and return the row, or
 *     `null` for a miss (LAYER-3);
 *   - `findById()` DOES exclude a soft-deleted row — the whole point of the
 *     `softDelete` behavior, and the opposite of what the stub did.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

type Contact = any;
let ContactRepository: any;
let getTestDb: any;
let truncateAll: any;
let closeDb: any;
let contactFactory: any;
let repo: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ ContactRepository } = await import('@gen/modules/contacts/contact.repository'));
  ({ getTestDb, truncateAll, closeDb } = await import('./setup'));
  ({ contactFactory } = await import('./helpers'));
  repo = new ContactRepository(getTestDb() as any);
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

d('create', () => {
  test('returns entity with generated UUID and timestamps', async () => {
    const data = contactFactory();
    const result = await repo.create(data);

    expect(result.id).toBeDefined();
    expect(result.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(result.firstName).toBe(data.firstName);
    expect(result.lastName).toBe(data.lastName);
    expect(result.email).toBe(data.email);
    expect(result.createdAt).toBeInstanceOf(Date);
    expect(result.updatedAt).toBeInstanceOf(Date);
    expect(result.deletedAt).toBeNull();
  });

  test('creates multiple distinct entities', async () => {
    const a = await repo.create(contactFactory({ firstName: 'Alice' }));
    const b = await repo.create(contactFactory({ firstName: 'Bob' }));

    expect(a.id).not.toBe(b.id);
    expect(a.firstName).toBe('Alice');
    expect(b.firstName).toBe('Bob');
  });
});

d('findById', () => {
  test('returns the correct entity', async () => {
    const created = await repo.create(contactFactory());
    const found = await repo.findById(created.id);

    expect(found).not.toBeNull();
    expect(found!.id).toBe(created.id);
    expect(found!.email).toBe(created.email);
  });

  test('returns null for nonexistent ID', async () => {
    const found = await repo.findById('00000000-0000-0000-0000-000000000000');
    expect(found).toBeNull();
  });
});

d('findByIds', () => {
  test('returns correct subset', async () => {
    const a = await repo.create(contactFactory({ firstName: 'Alice' }));
    const b = await repo.create(contactFactory({ firstName: 'Bob' }));
    await repo.create(contactFactory({ firstName: 'Charlie' }));

    const found = await repo.findByIds([a.id, b.id]);

    expect(found).toHaveLength(2);
    const names = found.map((c: Contact) => c.firstName).sort();
    expect(names).toEqual(['Alice', 'Bob']);
  });

  test('returns empty array for empty input', async () => {
    const found = await repo.findByIds([]);
    expect(found).toEqual([]);
  });

  test('skips nonexistent IDs', async () => {
    const a = await repo.create(contactFactory());
    const found = await repo.findByIds([a.id, '00000000-0000-0000-0000-000000000000']);
    expect(found).toHaveLength(1);
  });
});

d('list', () => {
  test('returns all non-deleted entities', async () => {
    await repo.create(contactFactory({ firstName: 'Alice' }));
    await repo.create(contactFactory({ firstName: 'Bob' }));

    const all = await repo.list();
    expect(all).toHaveLength(2);
  });

  test('returns empty array when no entities exist', async () => {
    const all = await repo.list();
    expect(all).toEqual([]);
  });
});

d('count', () => {
  test('returns correct count', async () => {
    expect(await repo.count()).toBe(0);

    await repo.create(contactFactory());
    expect(await repo.count()).toBe(1);

    await repo.create(contactFactory());
    expect(await repo.count()).toBe(2);
  });
});

d('exists', () => {
  test('returns true for existing entity', async () => {
    const created = await repo.create(contactFactory());
    expect(await repo.exists(created.id)).toBe(true);
  });

  test('returns false for nonexistent ID', async () => {
    expect(await repo.exists('00000000-0000-0000-0000-000000000000')).toBe(false);
  });
});

d('update', () => {
  test('changes fields and bumps updatedAt', async () => {
    const created = await repo.create(contactFactory());

    await new Promise((r) => setTimeout(r, 10));

    const updated = await repo.update(created.id, { title: 'Mathematician' });

    expect(updated).not.toBeNull();
    expect(updated!.title).toBe('Mathematician');
    expect(updated!.firstName).toBe(created.firstName);
    expect(updated!.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
  });

  test('a nonexistent ID is null: a miss, not an error, and the same answer as a row out of scope', async () => {
    expect(await repo.update('00000000-0000-0000-0000-000000000000', { title: 'Ghost' })).toBeNull();
  });

  test('a soft-deleted row is null too, and stays as it was', async () => {
    const created = await repo.create(contactFactory({ title: 'Miss' }));
    await repo.delete(created.id);
    expect(await repo.update(created.id, { title: 'Ghost' })).toBeNull();
    // Not even an update that names `deletedAt` brings it back: that is `restore`'s.
    expect(await repo.update(created.id, { deletedAt: null })).toBeNull();
    const [row] = (await stored()).filter((r) => r.id === created.id);
    expect([row.title, row.deletedAt instanceof Date]).toEqual(['Miss', true]);
  });
});

/** Every contact row, the soft-deleted ones included. */
const stored = async (): Promise<any[]> => getTestDb().select().from((await import('../schema')).contacts);

d('delete (soft)', () => {
  test('sets deletedAt and returns the row it deleted', async () => {
    const created = await repo.create(contactFactory());
    const deleted = await repo.delete(created.id);
    expect(deleted.id).toBe(created.id);
    expect(deleted.deletedAt).toBeInstanceOf(Date);

    const rows = await repo.findByIds([created.id]);
    expect(rows).toHaveLength(0); // soft-deleted rows are filtered by findByIds
    const row = (await stored()).find((r) => r.id === created.id);
    expect(row.deletedAt).toEqual(deleted.deletedAt);
  });

  test('a second delete is null, and leaves the first one’s time', async () => {
    const created = await repo.create(contactFactory());
    const { deletedAt } = await repo.delete(created.id);
    expect(await repo.delete(created.id)).toBeNull();
    expect((await stored()).find((r) => r.id === created.id).deletedAt).toEqual(deletedAt);
  });

  test('soft-deleted entities excluded from list()', async () => {
    const a = await repo.create(contactFactory({ firstName: 'Alice' }));
    await repo.create(contactFactory({ firstName: 'Bob' }));

    await repo.delete(a.id);

    const all = await repo.list();
    expect(all).toHaveLength(1);
    expect(all[0].firstName).toBe('Bob');
  });

  test('soft-deleted entities excluded from count()', async () => {
    const a = await repo.create(contactFactory());
    await repo.create(contactFactory());

    await repo.delete(a.id);
    expect(await repo.count()).toBe(1);
  });

  test('findById EXCLUDES a soft-deleted entity', async () => {
    const created = await repo.create(contactFactory());
    await repo.delete(created.id);

    // `baseQuery()` folds the soft-delete guard into its single WHERE, so a
    // soft-deleted row is indistinguishable from one that never existed. The
    // deleted stub did not do this, which is why the old assertion said the
    // opposite.
    expect(await repo.findById(created.id)).toBeNull();
  });

  test('deleting a nonexistent ID is null, not an error', async () => {
    expect(await repo.delete('00000000-0000-0000-0000-000000000000')).toBeNull();
  });
});

d('restore', () => {
  test('brings a soft-deleted row back, and reads see it again', async () => {
    const created = await repo.create(contactFactory());
    await repo.delete(created.id);
    const restored = await repo.restore(created.id);
    expect([restored.id, restored.deletedAt]).toEqual([created.id, null]);
    expect((await repo.findById(created.id))?.id).toBe(created.id);
  });

  test('is null for a live row and for one that never was', async () => {
    const created = await repo.create(contactFactory());
    expect(await repo.restore(created.id)).toBeNull();
    expect(await repo.restore('00000000-0000-0000-0000-000000000000')).toBeNull();
  });

  test('on an entity with no soft_delete it throws, naming the repository', async () => {
    const { AccountRepository } = await import('@gen/modules/accounts/account.repository');
    await expect(new AccountRepository(getTestDb() as any).restore('x')).rejects.toThrow('AccountRepository.restore');
  });
});
