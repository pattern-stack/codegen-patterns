/** `runtime/database-steps.ts` (DATABASE-1): what is asked, what the app says at boot, and the hint for a refused delete. */
import { describe, expect, it } from 'bun:test';

import { crashLine, databaseGaps, databaseStepHint, logCrash, reportDatabaseGaps, type DatabaseCheck } from '../../../runtime/database-steps';
import type { Logger } from '../../../runtime/logger';

const checks: DatabaseCheck[] = [
	{ on: 'notes.order', ready: 'A', missing: 'one is wrong' },
	{ on: 'notes.author', ready: 'B', missing: 'two is wrong' },
];
function logger() {
	const lines: string[] = [];
	const at = (level: string) => (m: unknown) => void lines.push(`${level}: ${String(m)}`);
	return { lines, log: { debug: at('debug'), log: at('log'), warn: at('warn'), error: at('error') } as Logger };
}

describe('databaseGaps', () => {
	it('asks every condition in one statement and gives back the ones that are not true', async () => {
		const asked: string[] = [];
		const gaps = await databaseGaps(async (sql) => (asked.push(sql), [{ ready: [true, false] }]), checks);
		expect(asked).toEqual(['SELECT ARRAY[\n  (A),\n  (B)\n] AS ready']);
		expect(gaps.map((g) => g.on)).toEqual(['notes.author']);
	});

	it('NULL is not ready (a condition over a table that is not there)', async () => {
		expect(await databaseGaps(async () => [{ ready: [null, true] }], checks)).toHaveLength(1);
	});

	it('with no steps it asks nothing', async () => {
		expect(await databaseGaps(() => Promise.reject(new Error('asked')), [])).toEqual([]);
	});
});

describe('reportDatabaseGaps, the boot line', () => {
	it('one error line names each gap, what is wrong and the command', async () => {
		const { lines, log } = logger();
		await reportDatabaseGaps(async () => [{ ready: [false, false] }], checks, log);
		expect(lines).toEqual([
			'error: not as generated: notes.order (one is wrong); notes.author (two is wrong). Run: codegen project database --push, or --apply after a migration.',
		]);
	});

	it('says nothing when the database is as generated', async () => {
		const { lines, log } = logger();
		await reportDatabaseGaps(async () => [{ ready: [true, true] }], checks, log);
		expect(lines).toEqual([]);
	});

	it('a database that is down never stops a start, and is not an error of ours', async () => {
		const { lines, log } = logger();
		await reportDatabaseGaps(() => Promise.reject(new Error('connect ECONNREFUSED')), checks, log);
		expect(lines).toEqual(['debug: could not check the database: connect ECONNREFUSED']);
	});
});

describe('a database that answered with an error', () => {
	it('was not checked, and that is an error line: Postgres\'s own words, not the wrapper\'s', async () => {
		const { lines, log } = logger();
		const wrapped = new Error('Failed query: SELECT …', { cause: Object.assign(new Error('role "reader" does not exist'), { code: '42704' }) });
		await reportDatabaseGaps(() => Promise.reject(wrapped), checks, log);
		expect(lines).toEqual(['error: could not check the database: role "reader" does not exist']);
	});

	it('a socket error\'s code is not Postgres\'s', async () => {
		const { lines, log } = logger();
		await reportDatabaseGaps(() => Promise.reject(Object.assign(new Error('write'), { code: 'EPIPE' })), checks, log);
		expect(lines).toEqual(['debug: could not check the database: write']);
	});
});

describe('databaseStepHint', () => {
	// node-postgres's error for a delete the plain SET NULL refused, as Drizzle wraps it.
	const refused = (where?: string) => ({
		cause: { code: '23502', table: 'notes', message: 'null value in column "tenant_id"', ...(where === undefined ? {} : { where }) },
	});
	const byAction = 'SQL statement "UPDATE ONLY "public"."notes" SET "order_id" = NULL, "tenant_id" = NULL WHERE $1 OPERATOR(pg_catalog.=) "order_id""';

	it('a set_null that empties the whole key names the file and the command', () => {
		const hint = databaseStepHint(refused(byAction));
		expect(hint).toContain('on notes still empties the whole key');
		expect(hint).toContain('database.sql was not applied');
		expect(hint).toContain('codegen project database --push');
	});

	it('any other NULL in a NOT NULL column is not this', () => {
		expect(databaseStepHint(refused())).toBeNull();
		expect(databaseStepHint(refused('PL/pgSQL function f() line 1'))).toBeNull();
		expect(databaseStepHint({ cause: { code: '23503', where: byAction } })).toBeNull();
		expect(databaseStepHint(new Error('boom'))).toBeNull();
		expect(databaseStepHint(null)).toBeNull();
	});
});

describe('logCrash, for every way in', () => {
	it('names what crashed, and beside a delete that `database.sql` would have let through, the file and the command', () => {
		const { lines, log } = logger();
		logCrash(log, 'order.delete', new Error('boom'));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith('error: order.delete crashed: Error: boom\n    at ');
		const refused = Object.assign(new Error('null value in column "tenant_id"'), {
			code: '23502',
			table: 'notes',
			where: 'SQL statement "UPDATE ONLY "public"."notes" SET "order_id" = NULL, "tenant_id" = NULL WHERE $1 OPERATOR(pg_catalog.=) "order_id""',
		});
		logCrash(log, 'order.delete', new Error('Failed query', { cause: refused }));
		expect(lines).toHaveLength(3);
		expect(lines[1]).toStartWith('error: order.delete crashed: Error: Failed query, caused by Error: null value in column "tenant_id" (23502, notes)');
		expect(lines[2]).toContain('<generated>/database.sql was not applied to this database');
	});
});

describe('crashLine', () => {
	/** The line without its frames, which are every line after the first that starts with `at`. */
	const said = (line: string) => line.split(/\n\s+at /)[0];
	const marked = 'Zebra Quokka';
	const nowhere = (line: string) => {
		expect(line).not.toContain('Zebra');
		expect(line).not.toContain('Quokka');
	};
	/** A query error as Drizzle makes it, under `paramsInErrors`: the statement and the values are its message. */
	const queryError = (cause: Error) =>
		Object.assign(new Error(`Failed query: insert into "people" values ($1)\nparams: ${marked}`, { cause }), {
			query: 'insert into "people" values ($1)',
			params: [marked],
		});

	it('a plain Error: what, its name and message, then the frames alone', () => {
		const line = crashLine('job crashed', new TypeError('boom'));
		expect(said(line)).toBe('job crashed: TypeError: boom');
		expect(line.split('\n').slice(1).every((frame) => /^\s+at /.test(frame))).toBe(true);
		expect(line.split('\n').length).toBeGreaterThan(1);
	});

	it('a thrown string, and nothing thrown', () => {
		expect(crashLine('job crashed', 'it broke')).toBe('job crashed: it broke');
		expect(crashLine('job crashed', undefined)).toBe('job crashed: undefined');
	});

	it('a cause chain: the query error is read as its cause, with what Postgres named', () => {
		const refused = Object.assign(new Error('null value in column "id" of relation "orders" violates not-null constraint'), {
			name: 'error',
			code: '23502',
			table: 'orders',
			column: 'id',
			detail: `Failing row contains (${marked}).`,
			where: `SQL function: ${marked}`,
		});
		const line = crashLine('order.create crashed', new Error('could not place the order', { cause: queryError(refused) }));
		expect(said(line)).toBe(
			'order.create crashed: Error: could not place the order, caused by error: null value in column "id" of relation "orders" violates not-null constraint (23502, orders.id)',
		);
		nowhere(line);
	});

	it('a 23505 whose detail holds the value: the constraint is named, the value is not (postgres.js\'s names)', () => {
		const taken = Object.assign(new Error('duplicate key value violates unique constraint "people_name_key"'), {
			code: '23505',
			table_name: 'people',
			constraint_name: 'people_name_key',
			detail: `Key (name)=(${marked}) already exists.`,
		});
		const line = crashLine('person.create crashed', queryError(taken));
		expect(said(line)).toBe(
			'person.create crashed: Error: duplicate key value violates unique constraint "people_name_key" (23505, people, people_name_key)',
		);
		nowhere(line);
	});

	it('a stack whose first lines hold the message over several lines, one of which looks like a frame', () => {
		const err = new Error(`first Zebra\n    at Quokka (in a value:1:1)\nlast`);
		const frames = crashLine('x crashed', Object.assign(queryError(new Error('refused')), { message: err.message, stack: err.stack }));
		nowhere(frames);
		expect(frames).toStartWith('x crashed: Error: refused');
	});

	it('a class 22 message loses what it quotes, however the value is written, here and in a wrapper that copied it', () => {
		const unreadable = Object.assign(new Error('invalid input syntax for type uuid: "Zebra "and"\nQuokka"'), { code: '22P02' });
		const line = crashLine('person.find crashed', queryError(unreadable));
		expect(said(line)).toBe('person.find crashed: Error: invalid input syntax for type uuid: "…" (22P02)');
		nowhere(line);
		nowhere(crashLine('import crashed', new Error(`row 4: ${unreadable.message}`, { cause: unreadable })));
	});
});
