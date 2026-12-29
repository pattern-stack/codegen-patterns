/** `runtime/database-steps.ts` (DATABASE-1): what is asked, what the app says at boot, and the hint for a refused delete. */
import { describe, expect, it } from 'bun:test';

import { databaseGaps, databaseStepHint, logCrash, reportDatabaseGaps, type DatabaseCheck } from '../../../runtime/database-steps';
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
		expect(lines).toEqual(['error: order.delete crashed']);
		const refused = Object.assign(new Error('null value in column "tenant_id"'), {
			code: '23502',
			table: 'notes',
			where: 'SQL statement "UPDATE ONLY "public"."notes" SET "order_id" = NULL, "tenant_id" = NULL WHERE $1 OPERATOR(pg_catalog.=) "order_id""',
		});
		logCrash(log, 'order.delete', new Error('Failed query', { cause: refused }));
		expect(lines).toHaveLength(3);
		expect(lines[2]).toContain('<generated>/database.sql was not applied to this database');
	});
});
