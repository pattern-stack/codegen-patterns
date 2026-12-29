/**
 * MetadataEntityRepository.upsertMany (UPSERT-1): which unique the caller's columns name. The statement itself is
 * `upsert.spec.ts`; that a `match:` column is filled per row (RFC-0006 §2.4) is checked here, through the public method.
 */
import { describe, expect, it } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect, pgTable, text } from 'drizzle-orm/pg-core';

import type { BehaviorConfig, ConflictKey } from '../../../../runtime/base-classes/base-repository';
import { MetadataEntityRepository } from '../../../../runtime/base-classes/metadata-entity-repository';
import { withRequester } from '../../../../runtime/base-classes/tenant-context';

const owners = pgTable('owners', { id: text('id').primaryKey(), userId: text('user_id') });
const tags = pgTable('tags', {
	id: text('id').primaryKey(),
	userId: text('user_id'),
	entityId: text('entity_id'),
	name: text('name'),
	note: text('note'),
	parentKind: text('parent_kind'),
});

type Tag = typeof tags.$inferSelect;
type Row = Record<string, unknown>;

/** A client that records each insert and answers with the rows it was given. Every owner it is asked for is there. */
function makeDb() {
	const statements: Array<{ values: Row[]; target: string[]; where: string }> = [];
	const db = {
		insert: () => ({
			values: (values: Row[]) => ({
				onConflictDoUpdate: ({ target, setWhere }: { target: Array<{ name: string }>; setWhere?: SQL }) => ({
					// Run when awaited: the repository also asks a statement how many values it binds, and runs nothing then.
					returning: () => {
						const run = async () => {
							const where = setWhere === undefined ? '' : new PgDialect().sqlToQuery(setWhere).sql;
							statements.push({ values, target: target.map((c) => c.name), where });
							return values.map((v, i) => ({ id: String(i), ...v, upsertCreated: true }));
						};
						return { toSQL: () => ({ params: [] }), then: (done: (rows: any[]) => unknown, failed: (error: unknown) => unknown) => run().then(done, failed) };
					},
				}),
			}),
		}),
		select: () => ({ from: () => ({ where: async () => [{ named: 'e' }] }) }),
		transaction: async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(db),
	};
	return { db, statements };
}

class TagRepository extends MetadataEntityRepository<Tag, typeof tags, never> {
	readonly table = tags;
	constructor(db: unknown, keys?: readonly ConflictKey[]) {
		super(db as never);
		if (keys !== undefined) this.uniqueKeys = keys;
	}
	protected override readonly uniqueKeys: readonly ConflictKey[] = [];
	protected override deriveColumns(data: Row, mode: 'create' | 'update'): Row {
		return mode === 'create' ? { ...data, parentKind: `of ${String(data.entityId)}` } : data;
	}
}

const keys = [{ conflictTarget: ['name'] }, { conflictTarget: ['entityId', 'name'] }] as const;

describe('MetadataEntityRepository.upsertMany', () => {
	it('upserts on the unique the columns name, in any order', async () => {
		const { db, statements } = makeDb();
		await new TagRepository(db, keys).upsertMany([{ entityId: 'e', name: 'x' }], ['name', 'entityId']);
		expect(statements.map((s) => s.target)).toEqual([['entity_id', 'name']]);
	});

	it('derives a `match:` column for each row', async () => {
		const { db, statements } = makeDb();
		await new TagRepository(db, keys).upsertMany([{ entityId: 'e1', name: 'x' }, { entityId: 'e2', name: 'y' }], ['entityId', 'name']);
		expect(statements[0]!.values.map((v) => v.parentKind)).toEqual(['of e1', 'of e2']);
	});

	it("leaves alone a row its caller can't write: a user's, or a part of one (USER-1; a child has no unique to name, below)", async () => {
		const plain = { timestamps: false, softDelete: false, userTracking: false, tenantScoped: false } as const;
		const scope = { ...plain, userTracking: true };
		for (const [behaviors, where] of [
			[scope, '"tags"."user_id" = $1'],
			[{ ...plain, ownerScope: { table: owners, key: 'entityId', scope } }, '"owners"."user_id" = $1'],
			// FAM-2: a family base, by its kind's owner.
			[{ ...plain, children: [{ table: tags, ownerScope: { table: owners, key: 'entityId', scope } }] }, 'not exists (select 1 from "tags" where'],
		] as Array<[BehaviorConfig, string]>) {
			class ScopedTagRepository extends TagRepository {
				protected override readonly behaviors = behaviors;
			}
			const { db, statements } = makeDb();
			await withRequester({ userId: 'u', organizationId: null }, () =>
				new ScopedTagRepository(db, keys).upsertMany([{ entityId: 'e', name: 'x' }], ['name']),
			);
			expect(statements.map((s) => s.where)).toEqual([expect.stringContaining(where)]);
		}
	});

	it('refuses a row of a kind that has a child table, before any statement', async () => {
		class NoticeRepository extends TagRepository {
			protected override readonly discriminator = 'note';
			protected override readonly childKinds = { letter: 'LetterService.upsertByNaturalKey' };
		}
		const { db, statements } = makeDb();
		const batch = [{ entityId: 'e', name: 'x', note: 'memo' }, { entityId: 'e', name: 'y', note: 'letter' }];
		await expect(new NoticeRepository(db, keys).upsertMany(batch, ['name'])).rejects.toThrow(
			"kind 'letter' has a child table. Create it through LetterService.upsertByNaturalKey, which writes both rows.",
		);
		expect(statements).toEqual([]);
	});

	it('refuses columns that are no unique it can upsert on, naming those that are, before any statement', async () => {
		const { db, statements } = makeDb();
		for (const columns of [['entityId'], ['id'], ['name', 'note'], []] as Array<Array<keyof typeof tags.$inferSelect>>) {
			await expect(new TagRepository(db, keys).upsertMany([{ name: 'x' }], columns)).rejects.toThrow(
				`TagRepository.upsertMany: (${columns.join(', ')}) is not a unique it can upsert on. Those it can: (name), (entityId, name). Never one: a unique with a 'where:', an expression, 'tenant: false'`,
			);
		}
		expect(statements).toEqual([]);
	});

	it("names 'after_delete: taken' where the rows are soft-deleted, since a unique there holds the live rows alone", async () => {
		class DeletedTagRepository extends TagRepository {
			protected override readonly behaviors = { timestamps: false, softDelete: true, userTracking: false };
		}
		const { db } = makeDb();
		await expect(new DeletedTagRepository(db).upsertMany([{ name: 'x' }], ['name'])).rejects.toThrow(
			"It has none. On a 'soft_delete' entity a unique needs 'after_delete: taken' for this, or it holds the live rows alone. Never one:",
		);
	});

	it('says so when the table has none, and where a joined-table child is upserted', async () => {
		const { db } = makeDb();
		await expect(new TagRepository(db).upsertMany([{ name: 'x' }], ['name'])).rejects.toThrow(
			"It has none. Never one: a unique with a 'where:', an expression, 'tenant: false' or a 'match:' column that can be empty, one that " +
				'does not name the owner of a row under a version, and any of a joined-table child, which upsertByNaturalKey writes with its base.',
		);
	});
});
