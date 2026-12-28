/**
 * TGT-2a (G9): `renderSqliteDdl` over the baseline fixture set — every entity, the joined-table family included —
 * pinned as a golden, applied to a real `bun:sqlite` database with foreign keys on, and its SQLite-only rules
 * (NULLS NOT DISTINCT, enum / length CHECKs) shown to hold on real rows.
 *
 * Regenerate the golden with `UPDATE_SQLITE_DDL_GOLDEN=1 bun test src/__tests__/targets/sqlite-ddl.test.ts`.
 */

import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { withEntities } from '../backend/_entity-lookup';
import { REPO_ROOT, baselineSet, sqliteBaselineSet } from '../derived/_inputs';
import { backendLocalsFor } from '../derived/_render';
import { uniqueFactsOf, uniqueNames } from '../../derived/constraints/uniques';
import type { ColumnFact } from '../../derived/tables/types';
import { renderSqliteTable } from '../../targets/drizzle/sqlite/table';
import { renderSqliteDdl, type SqliteTableFacts } from '../../targets/sqlite/ddl';

const GOLDEN = join(REPO_ROOT, 'test/sqlite-ddl-golden/baseline.sql');

export function baselineTables(): SqliteTableFacts[] {
	const set = sqliteBaselineSet();
	// Its indexes are not Postgres's (REF-1, LIST-1), so the facts are asked for this target.
	return set.entities.map((d) => backendLocalsFor(set, d.entity.name, { target: { database: 'sqlite', orm: 'drizzle' } }).tableFacts as SqliteTableFacts);
}

const ddl = renderSqliteDdl(baselineTables());

describe('the baseline set as SQLite DDL', () => {
	it('matches the golden', () => {
		if (process.env.UPDATE_SQLITE_DDL_GOLDEN === '1') {
			mkdirSync(dirname(GOLDEN), { recursive: true });
			writeFileSync(GOLDEN, ddl);
		}
		expect(existsSync(GOLDEN)).toBe(true);
		expect(ddl).toBe(readFileSync(GOLDEN, 'utf-8'));
	});

	it('applies to a real database with foreign keys on, and applies again (IF NOT EXISTS)', () => {
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		db.exec(ddl);
		db.exec(ddl);
		const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").values().flat();
		expect(tables).toEqual(baselineTables().map((t) => t.name).sort());
		expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
	});
});

describe('the table facts agree with the YAML they came from (a check independent of both renderings)', () => {
	const KIND: Record<string, string> = {
		string: 'string', integer: 'integer', decimal: 'decimal', boolean: 'boolean', uuid: 'uuid',
		date: 'date', datetime: 'instant', json: 'json', string_array: 'string',
	};
	const set = baselineSet();
	it.each(set.entities.map((d) => [d.entity.name, d] as const))('%s', (name, d) => {
		const facts = backendLocalsFor(set, name).tableFacts as SqliteTableFacts;
		for (const [fieldName, raw] of Object.entries((d as { fields?: Record<string, any> }).fields ?? {})) {
			const col = facts.columns.find((c) => c.name === fieldName && c.origin === 'field');
			if (!col) continue; // a belongs_to FK field is the belongs_to column
			const want = raw.choices || raw.choices_of ? 'enum' : (KIND[raw.type ?? 'string'] ?? 'string');
			expect(`${fieldName}:${col.kind}`).toBe(`${fieldName}:${want}`);
			expect(`${fieldName}:${col.isArray}`).toBe(`${fieldName}:${raw.type === 'string_array'}`);
			if (raw.default !== undefined) expect(col.default).toEqual(raw.default === 'now' ? { now: true } : { value: raw.default });
		}
	});
});

describe('a key over several columns, on rows (KEY-1)', () => {
	const seeded = () => {
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		db.exec(ddl);
		for (const t of ['a', 'b']) {
			db.exec(`INSERT INTO customers (id, name, status, tenant_id) VALUES ('customer-${t}', 'c', 'open', '${t}')`);
			db.exec(`INSERT INTO members (id, name, tenant_id) VALUES ('member-${t}', 'm', '${t}')`);
			db.exec(`INSERT INTO orders (id, status, customer_id, tenant_id) VALUES ('order-${t}', 'open', 'customer-${t}', '${t}')`);
		}
		return db;
	};
	const note = (db: Database, order: string, tenant = 'a') =>
		db.exec(`INSERT INTO notes (id, body, author_id, customer_id, order_id, tenant_id) VALUES ('n', 'b', 'member-${tenant}', 'customer-${tenant}', '${order}', '${tenant}')`);

	it("another tenant's row is refused", () => {
		expect(() => note(seeded(), 'order-b')).toThrow(/FOREIGN KEY constraint failed/);
	});

	it('set_null empties the reference and nothing else: the reference has a key of its own beside the composite one', () => {
		const db = seeded();
		note(db, 'order-a');
		db.exec("DELETE FROM orders WHERE id = 'order-a'");
		expect(db.query('SELECT order_id, customer_id, tenant_id FROM notes').values()).toEqual([[null, 'customer-a', 'a']]);
	});
});

describe('SQLite-only rules, on rows', () => {
	const fact = (over: Partial<SqliteTableFacts> = {}): SqliteTableFacts => ({
		name: 'items',
		export: 'items',
		columns: [
			{ name: 'id', prop: 'id', path: ['id'], origin: 'id', kind: 'uuid', isArray: false, nullable: false, default: null, choices: null, maxLength: null, withTimezone: null, generatedId: true },
			{ name: 'tenant_id', prop: 'tenantId', path: ['tenant_id'], origin: 'tenant', kind: 'uuid', isArray: false, nullable: true, default: null, choices: null, maxLength: null, withTimezone: null, generatedId: false },
			{ name: 'code', prop: 'code', path: ['code'], origin: 'field', kind: 'string', isArray: false, nullable: false, default: null, choices: null, maxLength: 4, withTimezone: null, generatedId: false },
			{ name: 'state', prop: 'state', path: ['state'], origin: 'field', kind: 'enum', isArray: false, nullable: false, default: { value: 'open' }, choices: ['open', 'shut'], maxLength: null, withTimezone: null, generatedId: false },
		],
		constraints: [
			{
				kind: 'unique',
				fact: { name: 'items_tenant_id_code_uniq', keys: [{ column: 'tenant_id', prop: 'tenantId' }, { column: 'code', prop: 'code' }], where: null, nullsNotDistinct: true, referenced: false, person: false, tenant: 'each' },
			},
		],
		...over,
	});
	const open = () => {
		const db = new Database(':memory:');
		db.exec(renderSqliteDdl([fact()]));
		return db;
	};
	const insert = (db: Database, id: string, tenant: string | null, code: string, state?: string) =>
		state === undefined
			? db.query('INSERT INTO items (id, tenant_id, code) VALUES (?, ?, ?)').run(id, tenant, code)
			: db.query('INSERT INTO items (id, tenant_id, code, state) VALUES (?, ?, ?, ?)').run(id, tenant, code, state);

	it('NULLS NOT DISTINCT: two NULL-tenant rows with one code conflict; tenants keep their own codes', () => {
		const db = open();
		insert(db, 'a', null, 'x');
		expect(() => insert(db, 'b', null, 'x')).toThrow(/UNIQUE constraint failed/);
		insert(db, 'c', 't1', 'x');
		insert(db, 'd', 't2', 'x');
		expect(() => insert(db, 'e', 't1', 'x')).toThrow(/UNIQUE constraint failed/);
	});

	it('an upsert targets the NULLS NOT DISTINCT index by its expressions (TGT-2b’s ON CONFLICT)', () => {
		const db = open();
		const upsert = db.query(
			`INSERT INTO items (id, tenant_id, code, state) VALUES (?, ?, ?, ?)
			 ON CONFLICT (ifnull("tenant_id", X'00'), ifnull("code", X'00')) DO UPDATE SET state = excluded.state`,
		);
		upsert.run('a', null, 'x', 'open');
		upsert.run('b', null, 'x', 'shut');
		expect(db.query('SELECT id, state FROM items').values()).toEqual([['a', 'shut']]);
	});

	it('the id is NOT NULL (SQLite lets a TEXT primary key be NULL otherwise)', () => {
		const db = open();
		expect(() => db.query("INSERT INTO items (code) VALUES ('x')").run()).toThrow(/NOT NULL/);
	});

	it('the enum CHECK, the length CHECK and the enum default', () => {
		const db = open();
		insert(db, 'a', null, 'ok');
		expect(db.query("SELECT state FROM items WHERE id = 'a'").values()).toEqual([['open']]);
		expect(() => insert(db, 'b', null, 'ok2', 'gone')).toThrow(/CHECK constraint failed/);
		expect(() => insert(db, 'c', null, 'toolong')).toThrow(/CHECK constraint failed/);
	});

	it('a reference to a table outside the set is written (each entity has its own .sql); a cycle (#631) applies', () => {
		const ref = (to: string) => ({
			kind: 'reference' as const,
			fact: { column: 'id', targetExport: to, targetTable: to, targetColumn: 'id', targetProp: 'id' },
		});
		expect(renderSqliteDdl([fact({ constraints: [ref('ghosts')] })])).toContain('REFERENCES "ghosts"("id")');
		const cyclic = renderSqliteDdl([
			fact({ name: 'a', export: 'a', constraints: [ref('b')] }),
			fact({ name: 'b', export: 'b', constraints: [ref('a')] }),
		]);
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		db.exec(cyclic);
		expect(db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").values().flat()).toEqual(['a', 'b']);
	});

	it('a decimal range compares numbers (a decimal is TEXT here), an index says its order, expression and rows (DDL-1)', () => {
		const column = (name: string, kind: 'decimal' | 'integer' | 'string') => ({
			...fact().columns[2]!,
			name,
			prop: name,
			path: [name],
			kind,
			nullable: true,
			maxLength: null,
		});
		const table = fact({
			columns: [fact().columns[0]!, column('pct', 'decimal'), column('hour', 'integer'), column('email', 'string')],
			constraints: [
				{
					kind: 'index',
					fact: {
						name: 'items_email_idx',
						method: 'btree',
						keys: [
							{ on: { column: 'hour', prop: 'hour' }, order: 'desc', nulls: null, opclass: null },
							{ on: { expression: [{ text: 'lower(' }, { column: 'email', prop: 'email' }, { text: ')' }] }, order: 'asc', nulls: null, opclass: null },
						],
						where: [{ column: 'pct', prop: 'pct' }, { text: ' IS NOT NULL' }],
					},
				},
				{ kind: 'range', fact: { name: 'items_pct_range_check', column: 'pct', prop: 'pct', type: 'decimal', min: 0, max: 100 } },
				{ kind: 'range', fact: { name: 'items_hour_range_check', column: 'hour', prop: 'hour', type: 'integer', min: null, max: 23 } },
			],
		});
		const ddl = renderSqliteDdl([table]);
		expect(ddl).toContain('CREATE INDEX IF NOT EXISTS "items_email_idx" ON "items" ("hour" DESC, (lower("email"))) WHERE "pct" IS NOT NULL;');
		const db = new Database(':memory:');
		db.exec(ddl);
		const put = (id: string, pct: string | null, hour: number | null) => db.query('INSERT INTO items (id, pct, hour) VALUES (?, ?, ?)').run(id, pct, hour);
		put('a', '50.00', 23);
		put('b', '9', 0);
		put('c', null, null);
		expect(() => put('d', '100.5', 0)).toThrow(/items_pct_range_check|CHECK constraint failed/);
		expect(() => put('e', '-1', 0)).toThrow(/CHECK constraint failed/);
		expect(() => put('f', '1', 24)).toThrow(/CHECK constraint failed/);
	});

	it('a key that carries a kind is written with ON UPDATE CASCADE, and one that does not without it (ENUM-1)', () => {
		const key = (onUpdate: 'cascade' | null) =>
			({ kind: 'foreignKey', fact: { name: 'f', columns: ['id', 'kind'], targetTable: 'bases', targetColumns: ['id', 'kind'], onDelete: 'cascade', onUpdate, clears: null } }) as unknown as SqliteTableFacts['constraints'][number];
		const written = (onUpdate: 'cascade' | null) => renderSqliteDdl([fact({ constraints: [key(onUpdate)] })]);
		expect(written('cascade')).toContain('REFERENCES "bases"("id", "kind") ON DELETE CASCADE ON UPDATE CASCADE');
		expect(written(null)).toContain('REFERENCES "bases"("id", "kind") ON DELETE CASCADE');
		expect(written(null)).not.toContain('ON UPDATE');
	});

	it('a constraint fact no renderer knows throws, naming it, instead of leaving the constraint out', () => {
		const unknown = { kind: 'exclusion', fact: { name: 'x' } } as unknown as SqliteTableFacts['constraints'][number];
		expect(() => renderSqliteDdl([fact({ constraints: [unknown] })])).toThrow(/no rendering for the constraint fact .*exclusion/);
		expect(() => renderSqliteTable(fact({ constraints: [unknown] }), 'tCols')).toThrow(/no rendering for the constraint fact .*exclusion/);
	});
});

describe('a tenant-scoped unique over a column that can be empty (IDENT-1), on rows', () => {
	const col = (name: string, prop: string, nullable: boolean, over: Partial<ColumnFact> = {}): ColumnFact => ({
		name, prop, path: [name], origin: 'field', kind: 'string', isArray: false, nullable, default: null, choices: null,
		maxLength: null, withTimezone: null, generatedId: false, ...over,
	});
	const tenant = col('tenant_id', 'tenantId', true, { origin: 'tenant', kind: 'uuid' });
	const email = col('email', 'email', true);
	const code = col('code', 'code', true);
	const table = (nullsNotDistinct?: boolean): SqliteTableFacts => ({
		name: 'suppliers',
		export: 'suppliers',
		columns: [col('id', 'id', false, { origin: 'id', kind: 'uuid' }), tenant, email, code],
		constraints: [
			...uniqueFactsOf({ keys: [email], tenant, person: null, live: null, where: null, nullsNotDistinct, names: uniqueNames('suppliers', ['email'], 'tenant_id', undefined) }),
			// One that says an empty value is a value, before and after.
			...uniqueFactsOf({ keys: [code], tenant, person: null, live: null, where: null, nullsNotDistinct: true, names: uniqueNames('suppliers', ['code'], 'tenant_id', undefined) }),
		].map((fact) => ({ kind: 'unique' as const, fact })),
	});
	let n = 0;
	const insert = (db: Database, tenantId: string | null, mail: string | null) =>
		db.query('INSERT INTO suppliers (id, tenant_id, email, code) VALUES (?, ?, ?, ?)').run(`r${n}`, tenantId, mail, `c${n++}`);
	const indexes = (db: Database) =>
		(db.query("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").values().flat() as string[]);

	it('two plain indexes: rows with no value never collide, a value is unique per tenant and among the rows with no tenant', () => {
		const db = new Database(':memory:');
		db.exec(renderSqliteDdl([table()]));
		expect(indexes(db)).toEqual([
			'CREATE UNIQUE INDEX "suppliers_email_uniq" ON "suppliers" ("email") WHERE "tenant_id" IS NULL',
			`CREATE UNIQUE INDEX "suppliers_tenant_id_code_uniq" ON "suppliers" (ifnull("tenant_id", X'00'), ifnull("code", X'00'))`,
			'CREATE UNIQUE INDEX "suppliers_tenant_id_email_uniq" ON "suppliers" ("tenant_id", "email")',
		]);
		for (const who of ['t1', null]) {
			insert(db, who, null);
			insert(db, who, null);
			insert(db, who, 'x@example.com');
			expect(() => insert(db, who, 'x@example.com')).toThrow(/UNIQUE constraint failed/);
		}
		insert(db, 't2', 'x@example.com');
	});

	it('an existing database keeps the old rule until its ifnull(…) indexes are dropped (docs/CONSUMER-SETUP.md)', () => {
		const db = new Database(':memory:');
		// What the generator wrote before: every tenant-scoped unique was NULLS NOT DISTINCT.
		db.exec(renderSqliteDdl([table(true)]));
		db.exec(renderSqliteDdl([table()])); // the app starts on the new files: IF NOT EXISTS keeps the old index
		insert(db, 't1', null);
		expect(() => insert(db, 't1', null)).toThrow(/UNIQUE constraint failed/);

		const old = db
			.query("SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE 'CREATE UNIQUE INDEX%ifnull(%'")
			.values()
			.flat();
		for (const name of old) db.exec(`DROP INDEX "${name}"`);
		db.exec(renderSqliteDdl([table()]));
		insert(db, 't1', null);

		const fresh = new Database(':memory:');
		fresh.exec(renderSqliteDdl([table()]));
		expect(indexes(db)).toEqual(indexes(fresh));
	});
});

describe('the unique a custom-field value table gets (UPSERT-1), on rows', () => {
	const valueTable = (over: Record<string, unknown> = {}) => ({
		entity: { name: 'field_value', plural: 'field_values', pattern: 'Metadata' },
		eav_value_table: true,
		eav_definition_table: 'field_definition',
		fields: {
			entity_type: { type: 'string', required: true },
			entity_id: { type: 'uuid', required: true },
			field_definition_id: { type: 'uuid', required: true },
			user_id: { type: 'uuid', required: true },
			value: { type: 'json', required: true },
		},
		...over,
	});

	/** Adds one value of a field to an owner, in a tenant where the table has one. */
	const database = (over: Record<string, unknown> = {}) => {
		const db = new Database(':memory:');
		db.exec(renderSqliteDdl([buildBackendLocals(valueTable(over), withEntities()).tableFacts as SqliteTableFacts]));
		let id = 0;
		return (owner: string, field: string, tenant?: string | null) => {
			const row: Record<string, string | null> = {
				id: `v${++id}`, entity_type: 'lead', entity_id: owner, field_definition_id: field, user_id: 'u', value: '1',
				...(tenant === undefined ? {} : { tenant_id: tenant }),
			};
			const columns = Object.keys(row);
			db.query(`INSERT INTO field_values (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
		};
	};

	it('one value of a field per owner', () => {
		const add = database();
		add('o1', 'f1');
		add('o1', 'f2');
		add('o2', 'f1');
		expect(() => add('o1', 'f1')).toThrow(/UNIQUE/);
	});

	it('one per tenant on a tenant-scoped table, the rows with no tenant being one', () => {
		const add = database({ tenant_scoped: { nullable: true } });
		for (const tenant of ['t1', 't2', null]) {
			add('o1', 'f1', tenant);
			expect(() => add('o1', 'f1', tenant)).toThrow(/UNIQUE/);
		}
		// By default every row has a tenant (KEY-1).
		expect(() => database({ tenant_scoped: true })('o1', 'f1', null)).toThrow(/NOT NULL constraint failed: field_values.tenant_id/);
	});
});

describe('a unique per person, on rows (UNIQUE-1)', () => {
	const column = (name: string, prop: string, nullable: boolean, kind: 'uuid' | 'string') =>
		({ name, prop, path: [name], origin: 'field', kind, isArray: false, nullable, default: null, choices: null, maxLength: null, withTimezone: null, generatedId: false }) as ColumnFact;
	const tenant = column('tenant_id', 'tenantId', true, 'uuid');
	const name = column('name', 'name', false, 'string');
	const user = column('user_id', 'userId', false, 'uuid');
	const facts = uniqueFactsOf({ keys: [name], tenant, person: user, live: null, where: null, nullsNotDistinct: undefined, names: uniqueNames('tasks', ['name'], 'tenant_id', undefined) });
	const db = () => {
		const open = new Database(':memory:');
		open.exec(
			renderSqliteDdl([
				{ name: 'tasks', export: 'tasks', columns: [tenant, name, user], constraints: facts.map((fact) => ({ kind: 'unique' as const, fact })) },
			]),
		);
		return open;
	};
	const insert = (open: Database, ten: string | null, who: string) => open.query('INSERT INTO tasks (tenant_id, name, user_id) VALUES (?, ?, ?)').run(ten, 'Taxes', who);

	it('two people each hold the name, in a tenant and in none; one person holds it once', () => {
		const open = db();
		for (const ten of ['t1', 't2', null]) {
			insert(open, ten, 'u1');
			insert(open, ten, 'u2');
			expect(() => insert(open, ten, 'u1')).toThrow(/UNIQUE constraint failed/);
		}
	});
});

describe('a unique over the live rows alone, on rows (UNIQUE-1)', () => {
	const column = (name: string, prop: string, nullable: boolean, kind: 'uuid' | 'string') =>
		({ name, prop, path: [name], origin: 'field', kind, isArray: false, nullable, default: null, choices: null, maxLength: null, withTimezone: null, generatedId: false }) as ColumnFact;
	const name = column('name', 'name', false, 'string');
	const deletedAt = column('deleted_at', 'deletedAt', true, 'string');
	// A tenant that is always there, and one that may be empty: one index, and two.
	for (const nullable of [false, true]) {
		it(`a deleted row's name is free again, a live one's is taken (tenant ${nullable ? 'may be empty' : 'NOT NULL'})`, () => {
			const tenant = column('tenant_id', 'tenantId', nullable, 'uuid');
			const facts = uniqueFactsOf({ keys: [name], tenant, person: null, live: deletedAt, where: null, nullsNotDistinct: undefined, names: uniqueNames('projects', ['name'], 'tenant_id', undefined) });
			expect(facts).toHaveLength(nullable ? 2 : 1);
			const db = new Database(':memory:');
			db.exec(
				renderSqliteDdl([
					{ name: 'projects', export: 'projects', columns: [tenant, name, deletedAt], constraints: facts.map((fact) => ({ kind: 'unique' as const, fact })) },
				]),
			);
			for (const ten of nullable ? ['t1', null] : ['t1']) {
				const insert = () => db.query('INSERT INTO projects (tenant_id, name) VALUES (?, ?)').run(ten, 'Taxes');
				insert();
				expect(insert).toThrow(/UNIQUE constraint failed/);
				db.query("UPDATE projects SET deleted_at = 'then' WHERE deleted_at IS NULL").run();
				insert();
				expect(insert).toThrow(/UNIQUE constraint failed/);
				db.query("UPDATE projects SET deleted_at = 'then' WHERE deleted_at IS NULL").run();
			}
		});
	}
});
