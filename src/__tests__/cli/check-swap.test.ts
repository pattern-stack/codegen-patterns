/**
 * The CHECKs a push leaves as they were (ENUM-1, mend 1), with a stand-in database and kit. That Postgres prints two equal
 * rules alike is `test/scaffold/tests/check-swap.test.ts`, on a real one.
 */

import { describe, expect, it } from 'bun:test';

import { describeChecksLeft, swapChangedChecks } from '../../cli/shared/check-swap';
import { schemaStatements, type KitRunner } from '../../cli/shared/drizzle-kit';
import type { DatabaseQuery } from '../../../runtime/database-steps';

const check = (table: string, name: string, definition: string) => ({ table, name, relation: table, quoted: name, definition });

/** A database that answers the two reads of its CHECKs, the second being the temporary tables', and records every statement. */
function database(have: object[], want: object[], refuses: Record<string, string> = {}) {
	const ran: string[] = [];
	const query: DatabaseQuery = async (sql) => {
		ran.push(sql);
		if (sql.startsWith('SELECT r.relname')) return (sql.includes('pg_my_temp_schema()') ? want : have) as never;
		if (sql.startsWith('SELECT count(*)')) return [{ n: '2' }];
		const code = Object.entries(refuses).find(([part]) => sql.includes(part))?.[1];
		if (code !== undefined) throw Object.assign(new Error(`refused: ${code}`), { code });
		return [];
	};
	return { query, ran, altered: () => ran.filter((sql) => sql.startsWith('ALTER TABLE')) };
}

const STATEMENTS = [
	`CREATE TYPE "mood" AS ENUM('sad', 'ok');`,
	'CREATE TABLE "orders" (\n\t"status" text\n);\n',
	'CREATE TABLE "other"."far" (\n\t"id" uuid\n);\n',
	'CREATE INDEX "i" ON "orders" ("status");',
];

describe('swapChangedChecks', () => {
	it('asks for no schema where the database has no CHECK', async () => {
		const db = database([], []);
		let asked = 0;
		expect(await swapChangedChecks(db.query, () => (asked++, STATEMENTS))).toEqual({ changed: [], left: [] });
		expect([asked, db.ran.length]).toEqual([0, 1]);
	});

	it('makes the types and the tables without a schema, in a transaction that is rolled back', async () => {
		const db = database([check('orders', 'a', 'CHECK (x)')], []);
		await swapChangedChecks(db.query, () => STATEMENTS);
		const made = db.ran.filter((sql) => sql.startsWith('CREATE'));
		expect(made).toEqual(STATEMENTS.slice(0, 2));
		expect(db.ran.indexOf('BEGIN')).toBeLessThan(db.ran.indexOf(made[0]!));
		expect(db.ran.at(-1)).toBe('ROLLBACK');
	});

	it('replaces, in one statement each, only a rule that differs under the same table and name', async () => {
		const db = database(
			[check('orders', 'same', 'CHECK (a)'), check('orders', 'held', 'CHECK (b) NOT VALID'), check('orders', 'by_hand', 'CHECK (c)'), check('orders', 'old', 'CHECK (d)')],
			[check('orders', 'same', 'CHECK (a)'), check('orders', 'held', 'CHECK (b)'), check('orders', 'old', 'CHECK (e)'), check('notes', 'by_hand', 'CHECK (f)')],
		);
		expect(await swapChangedChecks(db.query, () => STATEMENTS)).toEqual({ changed: ['orders.old'], left: [] });
		expect(db.altered()).toEqual(['ALTER TABLE orders DROP CONSTRAINT old, ADD CONSTRAINT old CHECK (e)']);
	});

	it('a rule that rows refuse is left, with how many and what lists them, and the others are still replaced', async () => {
		const db = database(
			[check('orders', 'a', 'CHECK (old_a)'), check('orders', 'b', 'CHECK (old_b)')],
			[check('orders', 'a', 'CHECK ((x > 0))'), check('orders', 'b', 'CHECK (new_b)')],
			{ 'ADD CONSTRAINT a ': '23514' },
		);
		const swap = await swapChangedChecks(db.query, () => STATEMENTS);
		expect(swap.changed).toEqual(['orders.b']);
		expect(swap.left).toEqual([{ table: 'orders', check: 'a', reason: 'refused: 23514', rows: { count: 2, query: 'SELECT * FROM orders WHERE NOT ((x > 0))' } }]);
		expect(describeChecksLeft(swap)).toContain('orders.a: 2 rows of orders refuse the new rule\n      SELECT * FROM orders WHERE NOT ((x > 0));');
		expect(describeChecksLeft(swap)).toStartWith('Everything else was pushed');
	});

	it('any other refusal is said in the database\'s words', async () => {
		const db = database([check('orders', 'a', 'CHECK (a)')], [check('orders', 'a', 'CHECK (b)')], { 'ALTER TABLE': '55P03' });
		const swap = await swapChangedChecks(db.query, () => STATEMENTS);
		expect(describeChecksLeft(swap)).toContain('orders.a: refused: 55P03');
	});

	it('a table that cannot be made is said only where the database has a CHECK on it', async () => {
		const db = database([check('orders', 'a', 'CHECK (a)')], [], { 'CREATE TABLE "orders"': '42501' });
		const swap = await swapChangedChecks(db.query, () => STATEMENTS);
		expect(swap.left).toEqual([{ table: 'orders', check: null, reason: 'refused: 42501' }]);
		expect(describeChecksLeft(swap)).toContain("orders: its checks couldn't be compared with the schema: refused: 42501");

		const elsewhere = database([check('notes', 'a', 'CHECK (a)')], [], { 'CREATE TABLE "orders"': '42501' });
		expect((await swapChangedChecks(elsewhere.query, () => STATEMENTS)).left).toEqual([]);
	});

	it('says nothing when nothing is left', () => {
		expect(describeChecksLeft({ changed: ['orders.a'], left: [] })).toBeNull();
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
