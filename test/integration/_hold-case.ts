/**
 * One case of the same-rows guard (`_same-rows.ts`) as tests: once as it is, and once with each of its scope's tests taken
 * out of the printer, which the guard must report by exactly the rows that test alone hides.
 */
import { beforeAll, describe, expect, it } from 'bun:test';

import type { PgTable } from 'drizzle-orm/pg-core';

import type { TableScope } from '../../runtime/base-classes/scope-filters';
import { feedRule } from '../../runtime/sync/feed-rule';
import { eachTestMissing, hiddenOnlyBy, sameRows, WrongRowsError, type SameRowsCase, type World } from './_same-rows';

/** The tests a scope asks, its own and those of the rows it follows, by path. */
export const testsOf = (scope: TableScope<PgTable>): string[] => eachTestMissing(scope).map(({ test }) => test);

/** The tests of a followed row that `feed-follows` holds, and only it: exactly these, which it checks. */
export const FOLLOWED_TESTS = [
	'baseScope.ownerScope.softDelete',
	'baseScope.softDelete',
	'children.courseId.softDelete',
	'ends.courseId.softDelete',
	'ends.courseId.tenantScoped',
	'ends.studentId.tenantScoped',
	'ownerScope.children.courseId.softDelete',
	'ownerScope.ownerScope.softDelete',
	'ownerScope.softDelete',
];

/** What the guard throws, or null when it passes. */
export const thrown = (run: Promise<void>): Promise<unknown> => run.then(() => null, (error: unknown) => error);

/** @param world asked for when a test runs: the suite starts it in its `beforeAll`. */
export function holdCase(c: SameRowsCase, world: () => World): void {
	describe(`the feed and the repository, for a ${c.entity}`, () => {
		beforeAll(() => c.seed());

		it('hold the rows each caller may read, at the first read and after every change', () => sameRows(world(), c), 60_000);

		for (const { test, scope } of eachTestMissing(c.scope)) {
			it(`a rule without ${test} is reported, by exactly the rows that test alone hides`, async () => {
				for (const [caller, requester] of Object.entries(c.callers)) {
					const one = { ...c, callers: { [caller]: requester } };
					const error = await thrown(sameRows(world(), one, (_scope, ...rest) => feedRule(scope, ...rest)));
					expect(error).toBeInstanceOf(WrongRowsError);
					expect(error).toMatchObject({
						entity: c.entity,
						caller,
						feed: { extra: hiddenOnlyBy(c, caller, test), missing: [] },
						repository: { extra: [], missing: [] },
					});
				}
			}, 60_000);
		}
	});
}
