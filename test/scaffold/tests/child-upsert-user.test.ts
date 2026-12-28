/**
 * IMPORT-1: a user-tracked family child's upsert against real Postgres. Another person's row under the key, with the same
 * values, is refused, never called unchanged, and nothing is written.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const OWNER = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';

let getTestDb: any;
let truncateAll: any;
let closeDb: any;
let sql: any;
let withRequester: any;
let OutOfScopeWriteError: any;
let StampRepository: any;
let InkStampRepository: any;

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	({ sql } = await import('drizzle-orm'));
	({ withRequester } = await import('@shared/base-classes/tenant-context'));
	({ OutOfScopeWriteError } = await import('@shared/base-classes/inheritance'));
	({ StampRepository } = await import('@gen/modules/stamps/stamp.repository'));
	({ InkStampRepository } = await import('@gen/modules/ink-stamps/ink-stamp.repository'));
});
beforeEach(async () => {
	if (SHOULD_RUN_SCAFFOLD) await truncateAll();
});
afterAll(async () => {
	if (SHOULD_RUN_SCAFFOLD) await closeDb();
});

d('a user-tracked child`s upsert', () => {
	const repo = () => new InkStampRepository(getTestDb(), new StampRepository(getTestDb()));
	const as = <T>(userId: string, fn: () => Promise<T>): Promise<T> => withRequester({ userId, organizationId: null, tenantId: null }, fn);
	const versions = async () =>
		(await getTestDb().execute(sql.raw('SELECT s.xmin::text AS base, i.xmin::text AS child, i.colour FROM stamps s JOIN ink_stamps i USING (id)'))).rows;
	const input = (colour = 'blue') => ({ code: 'a', colour });

	test('the owner`s own row again is unchanged, and another person`s is refused also with equal values', async () => {
		const first = await as(OWNER, () => repo().upsertByNaturalKey(input()));
		const again = await as(OWNER, () => repo().upsertByNaturalKey(input()));
		expect([first.changed, again.changed, again.created]).toEqual([true, false, false]);

		const before = await versions();
		for (const colour of ['blue', 'red']) {
			await expect(as(OTHER, () => repo().upsertByNaturalKey(input(colour)))).rejects.toThrow(OutOfScopeWriteError);
		}
		expect(await versions()).toEqual(before);
	});
});
