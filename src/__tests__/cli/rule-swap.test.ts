/**
 * The CHECKs and indexes a push leaves as they were (ENUM-1, mend 1; UNIQUE-1, step B), with a stand-in database and kit. That
 * Postgres prints two equal rules alike is `test/scaffold/tests/project-database.test.ts`, on a real one.
 */

import { describe, expect, it } from 'bun:test';

import { describeRulesLeft, swapChangedRules } from '../../cli/shared/rule-swap';
import { schemaStatements, type KitRunner } from '../../cli/shared/drizzle-kit';
import type { DatabaseQuery } from '../../../runtime/database-steps';

const check = (table: string, name: string, definition: string) => ({ table, name, relation: table, quoted: name, definition });
const index = (table: string, name: string, rule: string, more: { predicate?: string; nullsEqual?: boolean; keys?: string[]; valid?: boolean; identity?: boolean } = {}) => ({
	...check(table, name, rule),
	dropped: name,
	keys: ['name'],
	predicate: null,
	nullsEqual: false,
	valid: true,
	identity: false,
	...more,
});

type Held = { checks?: object[]; indexes?: object[] };

/** A database that answers the reads of its rules, first its own and then the temporary tables', and records every statement. */
function database(have: Held, want: Held, refuses: Record<string, string> = {}) {
	const ran: string[] = [];
	const query: DatabaseQuery = async (sql) => {
		ran.push(sql);
		if (sql.startsWith('SELECT r.relname')) {
			const held = sql.includes('pg_my_temp_schema()') ? want : have;
			return ((sql.includes('FROM pg_index') ? held.indexes : held.checks) ?? []) as never;
		}
		if (sql.startsWith('SELECT count(*)')) return [{ n: '2' }];
		const code = Object.entries(refuses).find(([part]) => sql.includes(part))?.[1];
		if (code !== undefined) throw Object.assign(new Error(`refused: ${code}`), { code });
		return [];
	};
	return {
		query,
		ran,
		altered: () => ran.filter((sql) => sql.startsWith('ALTER TABLE')),
		/** What came after the temporary tables were rolled back. */
		after: () => ran.slice(ran.indexOf('ROLLBACK') + 1),
	};
}

const STATEMENTS = [
	`CREATE TYPE "mood" AS ENUM('sad', 'ok');`,
	'CREATE TABLE "orders" (\n\t"status" text\n);\n',
	'CREATE TABLE "other"."far" (\n\t"id" uuid\n);\n',
	'CREATE INDEX "i" ON "orders" ("status");',
	'CREATE UNIQUE INDEX CONCURRENTLY "u" ON "orders" ("status") WHERE x;',
	'CREATE INDEX "f" ON "other"."far" ("id");',
	'CREATE INDEX "m" ON "missing" ("id");',
];

describe('swapChangedRules', () => {
	it('asks for no schema where the database has no CHECK and no index', async () => {
		const db = database({}, {});
		let asked = 0;
		expect(await swapChangedRules(db.query, () => (asked++, STATEMENTS))).toEqual({ checks: [], indexes: [], left: [] });
		expect([asked, db.ran.length]).toEqual([0, 3]);
	});

	it('makes the types, the tables without a schema and their indexes, in a transaction that is rolled back', async () => {
		const db = database({ checks: [check('orders', 'a', 'CHECK (x)')] }, {});
		await swapChangedRules(db.query, () => STATEMENTS);
		const made = db.ran.filter((sql) => sql.startsWith('CREATE'));
		expect(made).toEqual([STATEMENTS[0]!, STATEMENTS[1]!, STATEMENTS[3]!, 'CREATE UNIQUE INDEX "u" ON "orders" ("status") WHERE x;']);
		expect(db.ran.indexOf('BEGIN')).toBeLessThan(db.ran.indexOf(made[0]!));
		expect(db.ran.at(-1)).toBe('ROLLBACK');
	});

	it('replaces, in one statement each, only a rule that differs under the same table and name', async () => {
		const db = database(
			{ checks: [check('orders', 'same', 'CHECK (a)'), check('orders', 'held', 'CHECK (b) NOT VALID'), check('orders', 'by_hand', 'CHECK (c)'), check('orders', 'old', 'CHECK (d)')] },
			{ checks: [check('orders', 'same', 'CHECK (a)'), check('orders', 'held', 'CHECK (b)'), check('orders', 'old', 'CHECK (e)'), check('notes', 'by_hand', 'CHECK (f)')] },
		);
		expect(await swapChangedRules(db.query, () => STATEMENTS)).toEqual({ checks: ['orders.old'], indexes: [], left: [] });
		expect(db.altered()).toEqual(['ALTER TABLE orders DROP CONSTRAINT old, ADD CONSTRAINT old CHECK (e)']);
	});

	it('a rule that rows refuse is left, with how many and what lists them, and the others are still replaced', async () => {
		const db = database(
			{ checks: [check('orders', 'a', 'CHECK (old_a)'), check('orders', 'b', 'CHECK (old_b)')] },
			{ checks: [check('orders', 'a', 'CHECK ((x > 0))'), check('orders', 'b', 'CHECK (new_b)')] },
			{ 'ADD CONSTRAINT a ': '23514' },
		);
		const swap = await swapChangedRules(db.query, () => STATEMENTS);
		expect(swap.checks).toEqual(['orders.b']);
		expect(swap.left).toEqual([
			{ table: 'orders', rule: 'a', reason: 'refused: 23514', refusing: { what: 'rows', count: 2, query: 'SELECT * FROM orders WHERE NOT ((x > 0))' } },
		]);
		expect(describeRulesLeft(swap)).toContain('orders.a: 2 rows of orders refuse the new rule\n      SELECT * FROM orders WHERE NOT ((x > 0));');
		expect(describeRulesLeft(swap)).toStartWith('Everything else was pushed');
	});

	it('any other refusal is said in the database\'s words', async () => {
		const db = database({ checks: [check('orders', 'a', 'CHECK (a)')] }, { checks: [check('orders', 'a', 'CHECK (b)')] }, { 'ALTER TABLE': '55P03' });
		const swap = await swapChangedRules(db.query, () => STATEMENTS);
		expect(describeRulesLeft(swap)).toContain('orders.a: refused: 55P03');
	});

	it('a table that cannot be made is said only where the database has a rule on it', async () => {
		const db = database({ checks: [check('orders', 'a', 'CHECK (a)')] }, {}, { 'CREATE TABLE "orders"': '42501' });
		const swap = await swapChangedRules(db.query, () => STATEMENTS);
		expect(swap.left).toEqual([{ table: 'orders', rule: null, reason: 'refused: 42501' }]);
		expect(describeRulesLeft(swap)).toContain("orders: its checks and indexes couldn't be compared with the schema: refused: 42501");

		const elsewhere = database({ indexes: [index('notes', 'a', ' USING btree (a)')] }, {}, { 'CREATE TABLE "orders"': '42501' });
		expect((await swapChangedRules(elsewhere.query, () => STATEMENTS)).left).toEqual([]);
	});

	it('replaces an index that differs, each in a transaction of its own, and leaves one made by hand', async () => {
		const db = database(
			{ indexes: [index('orders', 'same', ' USING btree (a)'), index('orders', 'by_hand', ' USING btree (b)'), index('orders', 'u', 'UNIQUE USING btree (name) WHERE x')] },
			{ indexes: [index('orders', 'same', ' USING btree (a)'), index('orders', 'u', 'UNIQUE USING btree (name) WHERE (x AND y)')] },
		);
		expect(await swapChangedRules(db.query, () => STATEMENTS)).toEqual({ checks: [], indexes: ['orders.u'], left: [] });
		expect(db.after().slice(1)).toEqual(['BEGIN', 'DROP INDEX u', 'CREATE UNIQUE INDEX u ON orders USING btree (name) WHERE (x AND y)', 'COMMIT']);
	});

	it.each([
		[{}, 'SELECT name, count(*) AS rows FROM orders WHERE name IS NOT NULL GROUP BY name HAVING count(*) > 1'],
		[{ predicate: '(x)', keys: ['a', 'lower(b)'] }, 'SELECT a, lower(b), count(*) AS rows FROM orders WHERE (x) AND a IS NOT NULL AND lower(b) IS NOT NULL GROUP BY a, lower(b) HAVING count(*) > 1'],
		[{ nullsEqual: true }, 'SELECT name, count(*) AS rows FROM orders GROUP BY name HAVING count(*) > 1'],
	])('an index that rows refuse is left, rolled back, with what lists the values: %j', async (more, query) => {
		const db = database(
			{ indexes: [index('orders', 'a', 'UNIQUE USING btree (name) WHERE x'), index('orders', 'b', ' USING btree (b)')] },
			{ indexes: [index('orders', 'a', 'UNIQUE USING btree (name)', more), index('orders', 'b', ' USING btree (b DESC)')] },
			{ 'CREATE UNIQUE INDEX a ON orders ': '23505' },
		);
		const swap = await swapChangedRules(db.query, () => STATEMENTS);
		expect(swap).toEqual({
			checks: [],
			indexes: ['orders.b'],
			left: [{ table: 'orders', rule: 'a', reason: 'refused: 23505', refusing: { what: 'values', count: 2, query } }],
		});
		expect(db.after().slice(1, 5)).toEqual(['BEGIN', 'DROP INDEX a', 'CREATE UNIQUE INDEX a ON orders USING btree (name)', 'ROLLBACK']);
		expect(describeRulesLeft(swap)).toContain(`orders.a: 2 values are in more than one row of orders, which the new rule doesn't allow\n      ${query};`);
	});

	it('makes an index again that says the same but was never finished', async () => {
		const same = 'UNIQUE USING btree (name)';
		const db = database({ indexes: [index('orders', 'u', same, { valid: false })] }, { indexes: [index('orders', 'u', same)] });
		expect((await swapChangedRules(db.query, () => STATEMENTS)).indexes).toEqual(['orders.u']);
	});

	it("gives the table its replica identity back, in the index's own transaction", async () => {
		const db = database({ indexes: [index('orders', 'u', 'UNIQUE USING btree (a)', { identity: true })] }, { indexes: [index('orders', 'u', 'UNIQUE USING btree (a DESC)')] });
		await swapChangedRules(db.query, () => STATEMENTS);
		expect(db.after().slice(-2)).toEqual(['ALTER TABLE orders REPLICA IDENTITY USING INDEX u', 'COMMIT']);
	});

	it('a count that fails hides neither the query nor what was replaced', async () => {
		const db = database(
			{ checks: [check('orders', 'c', 'CHECK (a)')], indexes: [index('orders', 'a', 'UNIQUE USING btree (name) WHERE x'), index('orders', 'b', ' USING btree (b)')] },
			{ checks: [check('orders', 'c', 'CHECK (b)')], indexes: [index('orders', 'a', 'UNIQUE USING btree (name)'), index('orders', 'b', ' USING btree (b DESC)')] },
			{ 'CREATE UNIQUE INDEX a ': '23505' },
		);
		const query: DatabaseQuery = (sql) => (sql.startsWith('SELECT count(*)') ? Promise.reject(new Error('canceling statement due to statement timeout')) : db.query(sql));
		const swap = await swapChangedRules(query, () => STATEMENTS);
		expect([swap.checks, swap.indexes]).toEqual([['orders.c'], ['orders.b']]);
		expect(swap.left).toMatchObject([{ rule: 'a', refusing: { what: 'values', count: null } }]);
		expect(describeRulesLeft(swap)).toContain('orders.a: some values are in more than one row of orders');
	});

	it("says the database's own words where the query lists nothing", async () => {
		const db = database({ indexes: [index('orders', 'a', ' USING btree (name)')] }, { indexes: [index('orders', 'a', 'UNIQUE USING btree (name COLLATE ci)')] });
		const query: DatabaseQuery = (sql) => {
			if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ n: '0' }]) as never;
			if (sql.startsWith('CREATE UNIQUE INDEX a ')) return Promise.reject(Object.assign(new Error('could not create unique index "a"'), { code: '23505', detail: 'Key (name)=(A) is duplicated.' }));
			return db.query(sql);
		};
		const swap = await swapChangedRules(query, () => STATEMENTS);
		expect(swap.left).toEqual([{ table: 'orders', rule: 'a', reason: 'could not create unique index "a" (Key (name)=(A) is duplicated.)' }]);
	});

	it('an index that cannot be made beside its temporary table is said only where the database has it', async () => {
		const refuses = { 'CREATE INDEX "i"': '42704' };
		const db = database({ indexes: [index('orders', 'i', ' USING btree (a)')] }, {}, refuses);
		expect((await swapChangedRules(db.query, () => STATEMENTS)).left).toEqual([{ table: 'orders', rule: 'i', reason: 'refused: 42704' }]);
		const without = database({ indexes: [index('orders', 'other', ' USING btree (a)')] }, {}, refuses);
		expect((await swapChangedRules(without.query, () => STATEMENTS)).left).toEqual([]);
	});

	it('says nothing when nothing is left', () => {
		expect(describeRulesLeft({ checks: ['orders.a'], indexes: ['orders.i'], left: [] })).toBeNull();
	});
});

describe('schemaStatements', () => {
	const kit = (code: number, stdout: string): KitRunner => () => ({ code, stdout, stderr: '' });

	it('gives what drizzle-kit exports', () => {
		expect(schemaStatements(kit(0, JSON.stringify({ status: 'ok', statements: STATEMENTS })), 'drizzle.config.ts')).toEqual(STATEMENTS);
	});

	// An empty answer read as an empty schema would leave every changed CHECK without a word.
	it.each([[0, ''], [0, '{"status":"ok"}'], [1, '{"statements":[]}']])('throws on exit %d with %j', (code, stdout) => {
		expect(() => schemaStatements(kit(code, stdout), 'drizzle.config.ts')).toThrow("didn't give the schema");
	});
});
