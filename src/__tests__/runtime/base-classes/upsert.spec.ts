/**
 * The upsert every repository shares (UPSERT-1), without a database: what it may set, how a batch is split into
 * statements, when it opens a transaction, and which error a row it left alone becomes.
 *
 * What Postgres does with the statements is `test/scaffold/tests/upsert.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { date, PgDialect, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

import { BaseRepository, type BehaviorConfig, type ConflictKey } from '../../../../runtime/base-classes/base-repository';
import {
	EmptyKeyError,
	fillDerivedColumns,
	KindMismatchError,
	OutOfScopeWriteError,
	RepeatedKeyError,
} from '../../../../runtime/base-classes/inheritance';
import { CrossUserWriteError, withAllTenants, withRequester } from '../../../../runtime/base-classes/tenant-context';
import { rowsNamed } from '../../../../runtime/base-classes/scope-filters';
import { askedOnce } from '../../../../runtime/base-classes/versions';
import { MissingReferenceError } from '../../../../runtime/db-constraint-errors';

const parents = pgTable('parents', { id: text('id').primaryKey(), kind: text('kind') });
const lists = pgTable('lists', { id: text('id').primaryKey(), userId: text('user_id'), deletedAt: timestamp('deleted_at') });
const things = pgTable('things', {
	id: text('id').primaryKey(),
	tenantId: text('tenant_id'),
	userId: text('user_id'),
	kind: text('kind'),
	code: text('code'),
	alias: text('alias'),
	level: text('level').default('basic'),
	day: date('day').defaultNow(),
	sort: text('sort').default('memo'),
	listId: text('list_id'),
	value: text('value'),
	note: text('note'),
	parentId: text('parent_id'),
	otherParentId: text('other_parent_id'),
	parentKind: text('parent_kind'),
	createdAt: timestamp('created_at'),
	updatedAt: timestamp('updated_at'),
});

type Row = Record<string, unknown>;
interface Statement {
	/** `db`, `tx`, or a `transaction` opened on one of them. */
	on: string;
	values: Row[];
	conflict: { target: Array<{ name: string }>; targetWhere?: SQL; setWhere?: SQL; set: Record<string, SQL> };
}

const dialect = new PgDialect();
const render = (value: unknown): string => dialect.sqlToQuery(value as SQL).sql;

/** What the client answers a read with: the same rows for all, or by the read's text. */
type Kinds = Row[] | ((read: string) => Row[]);

/** A client that records each statement. `returned` answers one: by default, each row it was given. */
function client(on: string, statements: Statement[], returned: (values: Row[], n: number) => Row[], kinds: Kinds = [], reads: SQL[] = []): any {
	return {
		insert: () => ({
			values: (values: Row[]) => ({
				onConflictDoUpdate: (conflict: Statement['conflict']) => ({
					// Run when awaited: the repository also asks a statement how many values it binds, and runs nothing then.
					returning: () => {
						const run = async () => {
							statements.push({ on, values, conflict });
							return returned(values, statements.length).map((row) => ({ ...row, upsertCreated: true }));
						};
						return { toSQL: () => ({ params: [] }), then: (done: (rows: any[]) => unknown, failed: (error: unknown) => unknown) => run().then(done, failed) };
					},
				}),
			}),
		}),
		select: () => ({
			from: () => ({
				// The read behind a row the write did not return: by default no row is there.
				innerJoin: (_keys: unknown, _on: unknown) => ({
					where: async (where: SQL) => {
						reads.push(where);
						return [];
					},
				}),
				// A read, with a `limit` or without one: awaited as it is, or through `limit()`.
				where: (where: SQL) => {
					reads.push(where);
					const rows = typeof kinds === 'function' ? kinds(render(where)) : kinds;
					return Object.assign(Promise.resolve(rows), { limit: async () => rows });
				},
			}),
		}),
		transaction: async (run: (tx: unknown) => Promise<unknown>) =>
			run(client(`${on} > transaction`, statements, returned, kinds, reads)),
	};
}

class Things extends BaseRepository<Row, typeof things, never> {
	readonly table = things;
	protected override readonly behaviors: BehaviorConfig;
	protected override readonly discriminator: string | null;

	constructor(db: unknown, over: Partial<BehaviorConfig> & { discriminator?: string; derived?: boolean } = {}) {
		super(db as never);
		const { discriminator, derived, ...behaviors } = over;
		this.behaviors = { timestamps: false, softDelete: false, userTracking: false, tenantScoped: false, ...behaviors } as BehaviorConfig;
		this.discriminator = discriminator ?? null;
		this.derived = derived === true;
	}

	private readonly derived: boolean;
	protected override deriveColumns(data: Row, mode: 'create' | 'update'): Row {
		if (!this.derived) return data;
		const source = (fkKey: 'parentId' | 'otherParentId') => ({
			fkKey, fkColumn: things[fkKey], parentTable: parents, parentId: parents.id, parentValue: parents.kind,
		});
		return fillDerivedColumns('thing', data, mode, [{ key: 'parentKind', sources: [source('parentId'), source('otherParentId')] }]);
	}

	set(input: Row, key: string[] = ['code']): Record<string, string> {
		return Object.fromEntries(Object.entries(this.conflictSet(input, key)).map(([k, v]) => [k, render(v)]));
	}
	upsert(rows: Row[], key: ConflictKey = { conflictTarget: ['code'] }, tx?: unknown) {
		return this.upsertRows(rows, key, tx as never);
	}
	one(row: Row, key: ConflictKey = { conflictTarget: ['code'] }, tx?: unknown) {
		return this.upsertRow(row, key, tx as never);
	}
}

/** A repository, the statements it issues, and how to run it. */
function setup(
	over: ConstructorParameters<typeof Things>[1] = {},
	returned: (values: Row[], n: number) => Row[] = (values, n) => values.map((v, i) => ({ id: `${n}.${i}`, ...v })),
	kinds: Kinds = [],
) {
	const statements: Statement[] = [];
	const reads: SQL[] = [];
	const db = client('db', statements, returned, kinds, reads);
	return { statements, reads, repo: new Things(db, over), tx: client('tx', statements, returned, kinds, reads) };
}
const thrown = (run: Promise<unknown>): Promise<any> => run.then(() => null, (error) => error);
const as = <T>(fn: () => Promise<T>): Promise<T> => withRequester({ userId: 'u', organizationId: null }, fn);

describe('under a version (VERSION-1), an upsert names the row`s owner in its key', () => {
	// A `thing` is a part of a list that is a version of its parent. What the guard then reads is `versions.test.ts`, on Postgres.
	const version = {
		entity: 'list',
		table: lists,
		timestamps: false,
		owner: { entity: 'parent', table: parents, key: 'userId' },
		parts: [{ entity: 'thing', table: things, key: 'listId', of: lists, refs: [], timestamps: false }],
	};

	it('refuses any other key before a statement, one row or many', async () => {
		for (const run of [(r: Things) => r.one({ code: 'a', listId: 'l' }), (r: Things) => r.upsert([{ code: 'a', listId: 'l' }, { code: 'b', listId: 'l' }])]) {
			const { repo, statements, reads } = setup({ version });
			expect((await thrown(run(repo))).message).toBe(
				"Things: an upsert on (code) is refused under a version, because it could change a row of another version, frozen or not. " +
					"Upsert on a unique that names 'listId', or update the rows by id.",
			);
			expect([statements, reads]).toEqual([[], []]);
		}
	});

	it('asks the same of a version`s own row, which a key without its owner could take from another one', async () => {
		const own = { ...version, table: things, owner: { entity: 'parent', table: parents, key: 'parentId' }, parts: [] };
		const { repo, statements } = setup({ version: own });
		const key = { conflictTarget: ['code', 'level'], emptyValuesEqual: true } as const;
		expect((await thrown(repo.upsert([{ code: 'a', parentId: 'p' }], key))).message).toContain("Upsert on a unique that names 'parentId' and 'number'");
		// Its owner alone says whose version it is, not that it is a draft.
		expect((await thrown(repo.upsert([{ id: '1', code: 'a', parentId: 'p' }], { conflictTarget: ['id', 'parentId'] }))).message).toContain("names 'parentId' and 'number'");
		expect(statements).toEqual([]);
	});

	it('and of a family child, which is under its base`s row', async () => {
		const child = { ...version, parts: [{ ...version.parts[0]!, key: 'id', of: parents }, { ...version.parts[0]!, entity: 'parent', table: parents }] };
		const { repo, statements } = setup({ version: child });
		expect((await thrown(repo.one({ code: 'a' }))).message).toContain("Upsert on a unique that names 'id'");
		expect(statements).toEqual([]);
	});

	it('asks once for the rows that name the same owner and the same references', () => {
		const refs = [{ key: 'parentId', of: parents }];
		const tree = { ...version, parts: [{ ...version.parts[0]!, refs }] };
		const row = (input: Row) => ({ kind: 'create' as const, input });
		const rows = [row({ listId: 'l', code: 'a' }), row({ listId: 'l', code: 'b' }), row({ listId: 'm', code: 'a' }), row({ listId: 'l', parentId: 'p' }), row({ listId: 'l', parentId: null })];
		expect(askedOnce(tree, things, rows)).toEqual([rows[0]!, rows[2]!, rows[3]!]);
		// Two references are two questions, and so are one and none: joined, the second row's would never be asked.
		const named = [row({ listId: 'l', parentId: 'p' }), row({ listId: 'l', parentId: 'q' }), row({ listId: 'l' }), row({ listId: 'l', parentId: 'q', code: 'b' })];
		expect(askedOnce(tree, things, named)).toEqual([named[0]!, named[1]!, named[2]!]);
		const others = [{ kind: 'delete' as const, id: '1' }, { kind: 'delete' as const, id: '1' }];
		expect(askedOnce(tree, things, others)).toEqual(others);
	});

	it('changes nothing for an entity under no version', async () => {
		const { repo, statements } = setup();
		await repo.one({ code: 'a', listId: 'l' });
		expect(statements.map((s) => s.on)).toEqual(['db > transaction']);
	});
});

describe('conflictSet: what an upsert may set', () => {
	it('is `excluded.<column>` for each column the input names, by the column`s own name', () => {
		expect(setup().repo.set({ code: 'a', value: 'v', otherParentId: 'p' })).toEqual({
			value: 'excluded."value"',
			otherParentId: 'excluded."other_parent_id"',
		});
	});

	it('leaves an `undefined` one alone and clears an explicit null', () => {
		expect(Object.keys(setup().repo.set({ code: 'a', value: undefined, note: null }))).toEqual(['note']);
	});

	it.each<[string, string, Partial<BehaviorConfig> & { discriminator?: string }]>([
		['the key', 'code', {}],
		['the id', 'id', {}],
		['the tenant', 'tenantId', { tenantScoped: true, tenantColumn: 'tenantId' }],
		['the user of a user_tracking entity', 'userId', { userTracking: true }],
		['the discriminator of a family base', 'kind', { discriminator: 'kind' }],
	])('never holds %s', (_name, column, over) => {
		expect(Object.keys(setup(over).repo.set({ code: 'a', value: 'v', [column]: 'x' }))).toEqual(['value']);
	});

	it('holds a user column that is no axis, and a `kind` that is no discriminator', () => {
		expect(Object.keys(setup().repo.set({ code: 'a', userId: 'u', kind: 'k' }))).toEqual(['userId', 'kind']);
	});

	it("keeps the created_at `timestamps` made, and sets one the entity declares itself like any other column", () => {
		expect(Object.keys(setup({ timestamps: true }).repo.set({ code: 'a', createdAt: 'x' }))).toEqual(['updatedAt']);
		expect(Object.keys(setup().repo.set({ code: 'a', createdAt: 'x' }))).toEqual(['createdAt']);
	});

	it('moves updated_at when the entity has timestamps, whatever the input names', () => {
		expect(setup({ timestamps: true }).repo.set({ code: 'a' })).toEqual({ updatedAt: 'excluded."updated_at"' });
	});

	it('with nothing to set, sets the id to itself, so the row still comes back', () => {
		expect(setup().repo.set({ code: 'a' })).toEqual({ id: '"things"."id"' });
	});

	it('derives a `match:` column again from the key the row names, and from the row`s own column where it names none', () => {
		const { repo } = setup({ derived: true });
		expect(repo.set({ code: 'a', otherParentId: 'p' }).parentKind).toBe(
			'coalesce((select "_parent"."kind" from "parents" as "_parent" where "_parent"."id" = "things"."parent_id"), ' +
				'(select "_parent"."kind" from "parents" as "_parent" where "_parent"."id" = excluded."other_parent_id"), ' +
				// A parent that isn't there: the key refuses the row. An empty reference has no key to refuse it, so it derives nothing.
				`case when excluded."other_parent_id" is not null then '' else ` +
				'(select "_parent"."kind" from "parents" as "_parent" where "_parent"."id" = excluded."other_parent_id") end)',
		);
		expect(Object.keys(repo.set({ code: 'a', value: 'v' }))).toEqual(['value']);
	});

	it('refuses a key that is no column, by name', () => {
		expect(() => setup().repo.set({ code: 'a', colour: 'red' })).toThrow("Things: table has no column 'colour'");
	});
});

describe('upsertRows: one statement per set of columns, in input order', () => {
	it('rows that name the same columns share one statement, whatever their order in the row', async () => {
		const { repo, statements } = setup();
		await repo.upsert([{ code: 'a', value: '1', note: 'n' }, { note: 'm', value: '2', code: 'b' }]);
		expect(statements.map((s) => s.values.map((v) => v.code))).toEqual([['a', 'b']]);
	});

	it('rows that name different ones do not, and the result is in input order', async () => {
		const { repo, statements } = setup();
		const written = await repo.upsert([{ code: 'a', value: '1' }, { code: 'b', note: 'n' }, { code: 'c', value: '3' }]);
		expect(statements.map((s) => [s.values.map((v) => v.code), Object.keys(s.conflict.set)])).toEqual([
			[['b'], ['note']],
			[['a', 'c'], ['value']],
		]);
		expect(written.map(({ row }) => row.code)).toEqual(['a', 'b', 'c']);
		expect(written[0]).toEqual({ row: { id: '2.0', code: 'a', value: '1' }, created: true, changed: true });
	});

	it('a row with no tenant goes to the index of its own, where the key says there is one', async () => {
		const over = { tenantScoped: true, tenantColumn: 'tenantId', tenantNullable: true } as const;
		for (const [index, target] of [[{ noTenantIndex: true }, ['alias']], [{ emptyValuesEqual: true }, ['tenant_id', 'alias']]] as const) {
			const { repo, statements } = setup(over);
			await withRequester({ userId: 'u', organizationId: null, tenantId: null }, () =>
				repo.upsert([{ alias: 'a', value: '1' }], { conflictTarget: ['alias'], ...index }),
			);
			expect(statements[0]!.conflict.target.map((c) => c.name)).toEqual([...target]);
			expect(statements[0]!.conflict.targetWhere === undefined ? null : render(statements[0]!.conflict.targetWhere)).toBe(
				'noTenantIndex' in index ? '("things"."tenant_id" is null)' : null,
			);
		}
	});

	it('an empty batch issues nothing', async () => {
		const { repo, statements } = setup();
		expect(await repo.upsert([])).toEqual([]);
		expect(statements).toEqual([]);
	});
});

describe('upsertRows: a row of the batch is written before a row that names it (IMPORT-1)', () => {
	const nodes = pgTable('nodes', { id: text('id').primaryKey(), code: text('code'), parentId: text('parent_id').references((): any => nodes.id), note: text('note') });
	class Nodes extends Things {
		override readonly table = nodes as never;
	}
	const written = async (rows: Row[]) => {
		const { statements } = setup();
		const db = client('db', statements, (values) => values.map((v) => ({ ...v })), [], []);
		await new Nodes(db).upsert(rows);
		return statements.map((s) => s.values.map((v) => v.code).join(''));
	};
	const node = (id: string, parentId: string | null, over: Row = {}): Row => ({ id, code: id, parentId, ...over });

	it('by depth, then by the columns named, then by the key; one statement for each run of one shape', async () => {
		// `a` under `b` under `c`; `d` and `e` stand on nothing.
		expect(await written([node('a', 'b'), node('e', null), node('b', 'c'), node('c', null), node('d', 'outside')])).toEqual(['cdeba']);
		expect(await written([node('a', 'b', { note: 'n' }), node('b', 'c'), node('c', null)])).toEqual(['cb', 'a']);
	});

	it('rows that name each other, and a row that names itself, stand as deep as one another', async () => {
		expect(await written([node('c', 'b'), node('b', 'a'), node('a', 'b'), node('d', 'd')])).toEqual(['abdc']);
	});

	it('a chain as long as a batch', async () => {
		const chain = Array.from({ length: 30_000 }, (_, i) => node(String(100_000 - i), i === 29_999 ? null : String(99_999 - i)));
		const statements = await written(chain);
		expect(statements[0]!.startsWith('70001')).toBe(true);
	});
});

describe('the rows a batch names are asked for in pieces (IMPORT-1)', () => {
	it('70,000 ids take three reads, and each is answered', async () => {
		const asked: number[] = [];
		const on = {
			select: () => ({
				from: () => ({
					where: async (where: SQL) => {
						const { params } = dialect.sqlToQuery(where);
						asked.push(params.length);
						return params.map((named) => ({ named }));
					},
				}),
			}),
		};
		const ids = Array.from({ length: 70_000 }, (_, i) => `p${i}`);
		const there = await rowsNamed(on as never, parents, parents.id, ids, undefined);
		expect(asked).toEqual([30_000, 30_000, 10_000]);
		expect([ids.every(there), there('p70000')]).toEqual([true, false]);
	});
});

describe('upsertRows: a batch lands whole or not at all', () => {
	const two = [{ code: 'a', value: '1' }, { code: 'b', value: '2' }];
	const mixed = [{ code: 'a', value: '1' }, { code: 'b', note: '2' }];
	const where = async (rows: Row[], over: ConstructorParameters<typeof Things>[1], inTx: boolean) => {
		const { repo, statements, tx } = setup(over);
		await withRequester({ userId: 'u', organizationId: null }, () => repo.upsert(rows, undefined, inTx ? tx : undefined));
		return [...new Set(statements.map((s) => s.on))];
	};

	it('any batch runs in a transaction: a row the write leaves alone stays locked until it is read (IMPORT-1)', async () => {
		expect(await where([two[0]!], { userTracking: true }, false)).toEqual(['db > transaction']);
		expect(await where(two, {}, false)).toEqual(['db > transaction']);
		expect(await where(mixed, {}, false)).toEqual(['db > transaction']);
		expect(await where(two, { userTracking: true }, false)).toEqual(['db > transaction']);
		expect(await where(two, { discriminator: 'kind' }, false)).toEqual(['db > transaction']);
	});

	it('inside a caller`s transaction a batch of any size runs in a savepoint, so the caller can catch a refusal', async () => {
		expect(await where(two, {}, true)).toEqual(['tx > transaction']);
		expect(await where([two[0]!], {}, true)).toEqual(['tx > transaction']);
	});

	it('… and so do rows with no tenant, where the scope asks for none: a global unique can have found another tenant`s row (T1)', async () => {
		const over = { tenantScoped: true, tenantColumn: 'tenantId', tenantNullable: true } as const;
		const batch = async (rows: Row[]) => {
			const { repo, statements } = setup(over);
			await withRequester({ userId: 'u', organizationId: null, tenantId: 't' }, () =>
				withAllTenants(() => repo.upsert(rows, { conflictTarget: ['code'], noTenantIndex: true })),
			);
			return statements.map(({ on, conflict }) => [on, conflict.setWhere === undefined ? null : render(conflict.setWhere)]);
		};
		const inTenant = (tenantId: string | null) => two.map((row) => ({ ...row, tenantId }));
		const compared = '("things"."value") is distinct from (excluded."value")';
		expect(await batch(inTenant(null))).toEqual([['db > transaction', `((("things"."tenant_id" is null)) and (${compared}))`]]);
		// A row in a tenant targets that tenant's own index, which nothing else fits.
		expect(await batch(inTenant('t'))).toEqual([['db > transaction', compared]]);
	});

	it('`upsertRow` is one write, in the caller`s transaction or one of its own', async () => {
		const { repo, statements, tx } = setup();
		expect(await repo.one(two[0]!)).toMatchObject({ row: { code: 'a' }, created: true });
		await repo.one(two[0]!, undefined, tx);
		expect(statements.map((s) => s.on)).toEqual(['db > transaction', 'tx']);
	});
});

describe('upsertRows: whose rows (USER-1)', () => {
	it('a row belongs to the user it names, else to the acting one, and naming another is refused before any statement', async () => {
		const { repo, statements } = setup({ userTracking: true });
		await as(() => repo.upsert([{ code: 'a' }, { code: 'b', userId: 'u' }]));
		expect(statements.flatMap((s) => s.values.map((v) => v.userId))).toEqual(['u', 'u']);
		expect(await thrown(as(() => repo.upsert([{ code: 'c' }, { code: 'd', userId: 'other' }])))).toBeInstanceOf(CrossUserWriteError);
		expect(statements).toHaveLength(1);
	});

	const scope = { timestamps: false, softDelete: true, userTracking: true, tenantScoped: false } as const;
	const part = { ownerScope: { table: lists, key: 'listId', scope } };
	const batch = [{ code: 'a', listId: 'l' }, { code: 'b', listId: 'l' }, { code: 'c', listId: 'm' }];

	it("a part's owner is one the caller can read, each read once, and a soft-deleted one counts, as an update has it", async () => {
		const { repo, reads, statements } = setup(part, undefined, [{ named: 'l' }, { named: 'm' }]);
		await as(() => repo.upsert(batch));
		expect(reads.map((read) => dialect.sqlToQuery(read)).map(({ sql, params }) => [sql, params])).toEqual([
			['(("lists"."id" in ($1, $2)) and ("lists"."user_id" = $3))', ['l', 'm', 'u']],
		]);
		expect(render(statements[0]!.conflict.setWhere)).toContain('exists (select 1 from "lists"');
	});

	it("a family base's row that its kind's owner hides is left alone, by every statement an upsert here goes through (FAM-2)", async () => {
		const children = [{ table: parents, ownerScope: { table: lists, key: 'kind', scope } }];
		for (const upsert of [(repo: Things) => repo.upsert([{ code: 'a' }, { code: 'b' }]), (repo: Things) => repo.one({ code: 'a' })]) {
			const { repo, statements } = setup({ children });
			await as(() => upsert(repo));
			// As `update()` has it: the user counts, the soft delete doesn't.
			expect(statements.map((s) => render(s.conflict.setWhere))).toEqual([
				// The guard, and no column to differ: these rows name only their key.
				'((not exists (select 1 from "parents" where "parents"."id" = "things"."id" and not exists (select 1 from "lists" where (("lists"."id" = "parents"."kind") and ("lists"."user_id" = $1))))) and (false))',
			]);
			expect(await thrown(as(() => upsert(setup({ children }, () => []).repo)))).toBeInstanceOf(OutOfScopeWriteError);
		}
	});

	it("an owner the caller can't read is an id that names no row, and nothing is written", async () => {
		for (const [readable, refused] of [[[], 'l'], [[{ named: 'l' }], 'm']] as Array<[Row[], string]>) {
			// The second read is of the row the upsert would update, for the key it has: there is none.
			const { repo, statements, reads } = setup(part, undefined, (read) => (read.startsWith('(("lists"."id" in') ? readable : []));
			const error = await thrown(as(() => repo.upsert(batch)));
			expect(error).toBeInstanceOf(MissingReferenceError);
			expect(error.message).toBe(`Key (list_id)=(${refused}) is not present in table "lists".`);
			expect(reads).toHaveLength(2);
			expect(statements).toEqual([]);
		}
	});
});

describe('upsertRows: a row that is there already is left alone (IMPORT-1)', () => {
	const where = async (row: Row, over: ConstructorParameters<typeof Things>[1] = {}) => {
		const { repo, statements } = setup(over);
		await repo.upsert([row]);
		return render(statements[0]!.conflict.setWhere);
	};

	it('compares what the input names, not the key, `updated_at`, or a derived `match:` column', async () => {
		expect(await where({ code: 'a', value: 'v', note: null }, { timestamps: true })).toBe(
			'("things"."value", "things"."note") is distinct from (excluded."value", excluded."note")',
		);
		expect(await where({ code: 'a', otherParentId: 'p' }, { derived: true })).toBe(
			'("things"."other_parent_id") is distinct from (excluded."other_parent_id")',
		);
	});

	it('writes no row that is there when it names only its key, or rows are only ever added', async () => {
		expect(await where({ code: 'a' }, { timestamps: true })).toBe('false');
		expect(await where({ code: 'a', value: 'v' }, { insertOnly: 'thing' })).toBe('false');
	});

	it('reads the rows the write did not return, and puts each at its input`s place', async () => {
		const there = [{ upsertAt: 2, id: 'c', code: 'c' }, { upsertAt: 0, id: 'a', code: 'a' }, { upsertAt: 1, id: 'b', code: 'b' }];
		const { repo } = setup({}, () => [{ id: 'b', code: 'b', value: 'new' }]);
		Object.assign(repo, { underKeys: async () => there });
		const written = await repo.upsert([{ code: 'a', value: '1' }, { code: 'b', value: 'new' }, { code: 'c', value: '3' }]);
		expect(written.map(({ row, created, changed }) => [row.code, row.value, created, changed])).toEqual([
			['a', undefined, false, false],
			['b', 'new', true, true],
			['c', undefined, false, false],
		]);
		expect(written[0]!.row).not.toHaveProperty('upsertAt');
	});

	it('one row under two inputs is one key twice', async () => {
		const { repo } = setup({}, () => []);
		Object.assign(repo, { underKeys: async () => [{ upsertAt: 0, id: 'a' }, { upsertAt: 1, id: 'a' }] });
		expect(await thrown(repo.upsert([{ code: 'a', value: '1' }, { code: 'a', value: '1' }]))).toBeInstanceOf(RepeatedKeyError);
	});
});

describe('upsertRows: refusals', () => {
	it('updates only a row `update()` would, of the same kind', async () => {
		const { repo, statements } = setup({ userTracking: true, discriminator: 'kind' });
		await withRequester({ userId: 'u', organizationId: null }, () => repo.upsert([{ code: 'a', kind: 'memo' }]));
		expect(render(statements[0]!.conflict.setWhere)).toBe('(((("things"."kind" = excluded."kind") and ("things"."user_id" = $1))) and (false))');
	});

	const refusing = (over: ConstructorParameters<typeof Things>[1], kinds: Row[] = []) =>
		thrown(
			withRequester({ userId: 'u', organizationId: null }, () =>
				setup(over, (values) => values.slice(1), kinds).repo.upsert([{ code: 'a', kind: 'memo' }, { code: 'b', kind: 'memo' }]),
			),
		);

	it('a row left alone is out of scope, or of another kind', async () => {
		expect(await refusing({ userTracking: true })).toBeInstanceOf(OutOfScopeWriteError);
		expect(await refusing({ userTracking: true, discriminator: 'kind' })).toBeInstanceOf(OutOfScopeWriteError);
		const kind = await refusing({ userTracking: true, discriminator: 'kind' }, [{ id: 'x' }]);
		expect(kind).toBeInstanceOf(KindMismatchError);
		expect(kind.expectedKind).toBe('memo');
	});

	it('reads which it was once, on a family base only, by what the insert carried: IS NULL for an empty key value, the default for one left out', async () => {
		const plain = setup({ userTracking: true }, () => []);
		const base = setup({ userTracking: true, discriminator: 'kind' }, () => []);
		const key = { conflictTarget: ['code', 'alias', 'level'], emptyValuesEqual: true };
		await withRequester({ userId: 'u', organizationId: null }, async () => {
			await thrown(plain.repo.upsert([{ code: 'a' }], key));
			await thrown(base.repo.upsert([{ code: 'a', alias: null, kind: 'memo' }], key));
		});
		// Both read the rows under their keys first; only a family base reads a second time, for the other kind.
		expect(plain.reads).toHaveLength(1);
		// Matched any other way, the read misses the row, and another kind under this key is reported as another user's row.
		// And only among the caller's own, or the answer would say what kind another user's row is.
		expect(base.reads.slice(1).map(render)).toEqual([
			'(("things"."kind" <> $1) and ((("things"."code" = $2) and (("things"."alias" is null)) and ("things"."level" = $3))) and ("things"."user_id" = $4))',
		]);
	});

	it('a date key left out went in as today, not as the moment `now()` is', async () => {
		const { repo, reads } = setup({ userTracking: true, discriminator: 'kind' }, () => []);
		await as(() => thrown(repo.upsert([{ kind: 'memo' }], { conflictTarget: ['day'] })));
		expect(reads.slice(1).map(render)).toEqual(['(("things"."kind" <> $1) and ("things"."day" = cast(now() as date)) and ("things"."user_id" = $2))']);
	});

	it('a kind left out is the one the column gives it: that is what the refusal names, and what the read compares', async () => {
		const refused = async (kinds: Row[]) => {
			const { repo, reads } = setup({ userTracking: true, discriminator: 'sort' }, () => [], kinds);
			return { error: await as(() => thrown(repo.upsert([{ code: 'a' }]))), read: dialect.sqlToQuery(reads[1]!) };
		};
		const mine = await refused([{ id: 'x' }]);
		expect(mine.read).toMatchObject({ sql: '(("things"."sort" <> $1) and ("things"."code" = $2) and ("things"."user_id" = $3))', params: ['memo', 'a', 'u'] });
		expect(mine.error).toBeInstanceOf(KindMismatchError);
		expect(mine.error.expectedKind).toBe('memo');
		expect((await refused([])).error).toBeInstanceOf(OutOfScopeWriteError);
	});

	it('an empty value in the key is refused before any statement, naming the column and the ways out', async () => {
		const scoped = { tenantScoped: true, tenantColumn: 'tenantId', tenantNullable: true } as const;
		const inTenant = (tenantId: string | null) => (fn: () => Promise<unknown>) => withRequester({ userId: 'u', organizationId: null, tenantId }, fn);
		const key = { conflictTarget: ['code', 'alias'] };
		const cases: Array<[string | null, (fn: () => Promise<unknown>) => Promise<unknown>, ConflictKey, Row, object?]> = [
			['alias', as, key, { code: 'a' }],
			['alias', as, key, { code: 'a', alias: null }],
			[null, as, { ...key, emptyValuesEqual: true }, { code: 'a', alias: null }],
			// A key left to its default is not empty.
			[null, as, { conflictTarget: ['level'] }, {}],
			['alias', inTenant('t'), { ...key, noTenantIndex: true }, { code: 'a' }, scoped],
			['tenant_id', inTenant(null), key, { code: 'a', alias: 'x' }, scoped],
			[null, inTenant(null), { ...key, noTenantIndex: true }, { code: 'a', alias: 'x' }, scoped],
			// NOT NULL is Postgres's to refuse.
			[null, as, { conflictTarget: ['id'] }, { code: 'a' }],
		];
		for (const [column, by, unique, row, over] of cases) {
			const { repo, statements } = setup(over);
			const error = await thrown(by(() => repo.upsert([row], unique)));
			expect(error?.column ?? null).toBe(column);
			expect(statements).toHaveLength(column === null ? 1 : 0);
			if (column === null) continue;
			expect(error).toBeInstanceOf(EmptyKeyError);
			expect(error.message).toContain(
				"Give each row one. For a field, 'required: true' makes sure of it; or, when being empty is itself a value, declare its " +
					"unique under 'unique_indexes:' with 'nulls_not_distinct: true', in place of 'unique: true'.",
			);
		}
	});

	it('one key twice is named, whether one statement refuses it or two return one row', async () => {
		const driver = Object.assign(new Error('cannot affect row a second time'), { code: '21000' });
		const wrapped = new Error('Failed query', { cause: driver });
		const inOne = setup({}, () => {
			throw wrapped;
		});
		const error = await thrown(inOne.repo.upsert([{ code: 'a', value: '1' }, { code: 'a', value: '2' }]));
		expect(error).toBeInstanceOf(RepeatedKeyError);
		expect(error.message).toContain('Things: two rows of the batch have the same (code)');
		expect(error.cause).toBe(wrapped);

		// The second statement finds the first's row, of another kind.
		const underTwoKinds = setup({ discriminator: 'kind' }, (values, n) => (n === 1 ? [{ id: 'one', ...values[0] }] : []), [{ id: 'one' }]);
		expect(await thrown(underTwoKinds.repo.upsert([{ code: 'a', kind: 'memo' }, { code: 'a', kind: 'letter' }]))).toBeInstanceOf(RepeatedKeyError);

		const acrossTwo = setup({}, () => [{ id: 'one' }]);
		expect(await thrown(acrossTwo.repo.upsert([{ code: 'a', value: '1' }, { code: 'a', note: '2' }]))).toBeInstanceOf(RepeatedKeyError);
	});

	it('any other error is the driver`s', async () => {
		const driver = Object.assign(new Error('duplicate key'), { code: '23505' });
		const { repo } = setup({}, () => {
			throw driver;
		});
		expect(await thrown(repo.upsert([{ code: 'a' }]))).toBe(driver);
	});
});

describe('a batch of any size (IMPORT-1)', () => {
	/** A client that builds each statement with Drizzle, so what it binds is what Postgres would be sent. */
	const building = () => {
		const statements: Array<{ bound: number; codes: unknown[] }> = [];
		const db: any = {
			insert: (table: typeof things) => ({
				values: (values: Row[]) => ({
					onConflictDoUpdate: (conflict: any) => ({
						returning: (fields: any) => {
							const built = drizzle.mock().insert(table).values(values as any).onConflictDoUpdate(conflict).returning(fields);
							const run = async () => {
								statements.push({ bound: built.toSQL().params.length, codes: values.map((row) => row['code']) });
								return values.map((row) => ({ ...row, id: row['code'], upsertCreated: true }));
							};
							return { toSQL: () => built.toSQL(), then: (done: any, failed: any) => run().then(done, failed) };
						},
					}),
				}),
			}),
			transaction: (run: (tx: unknown) => unknown) => run(db),
		};
		return { db, statements };
	};

	// A `match:` column of two sources binds more for a row than it has columns, and the same whether the keys are empty.
	const rows = Array.from({ length: 20_000 }, (_, i) => ({
		code: String(i).padStart(5, '0'),
		parentId: i % 3 === 0 ? null : 'p',
		otherParentId: i % 2 === 0 ? null : 'q',
		value: 'v',
		note: 'n',
	}));

	it('no statement binds more than Postgres takes, and the answer is in the caller`s order', async () => {
		const { db, statements } = building();
		const written = await new Things(db, { derived: true }).upsert([...rows].reverse());
		expect(statements.length).toBeGreaterThan(1);
		expect(Math.max(...statements.map(({ bound }) => bound))).toBeLessThanOrEqual(65_535);
		expect(statements.flatMap(({ codes }) => codes)).toEqual(rows.map(({ code }) => code));
		expect(written.map(({ row }) => row['code'])).toEqual(rows.map(({ code }) => code).reverse());
	});

	it('two shapes are written in one order, however the batch met them', async () => {
		const mixed = [{ code: 'b', note: 'n' }, { code: 'd', value: 'v' }, { code: 'a', note: 'n' }, { code: 'c', value: 'v' }];
		const written = async (batch: Row[]) => {
			const { db, statements } = building();
			await new Things(db).upsert(batch);
			return statements.map(({ codes }) => codes);
		};
		expect(await written(mixed)).toEqual(await written([...mixed].reverse()));
	});
});
