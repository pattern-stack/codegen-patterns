/**
 * The same-rows guard (SYNC-0): the generated repository and a caller's Electric feed each hold exactly the rows the case
 * says that caller reads, at the first read and after every change.
 *
 * It compares rows, not SQL: two printers can each look right and disagree, and only Electric knows what Electric does
 * with the text. And it compares both with a list written by hand, not only with each other: the repository's flags and the
 * manifest's scope are rendered from one YAML, so a test lost before either is rendered leaves them equal, and wrong.
 *
 * What keeps the guard able to fail:
 *
 *  - The case lists every row its seed writes, for every caller: visible, or the tests that hide it. A row it doesn't
 *    list is refused.
 *  - For every caller, each test the scope asks must hide a row that no other test hides. A case without one is refused.
 *  - {@link eachTestMissing}: the suite runs each case again with one test taken out of the printer, and expects exactly the
 *    rows that test alone hides. So the names in the list are checked too.
 */
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgTable } from 'drizzle-orm/pg-core';

import { tableScope, type ScopeConfig, type TableScope } from '../../runtime/base-classes/scope-filters';
import { column } from '../../runtime/base-classes/table-columns';
import { withRequester, type RequesterContext } from '../../runtime/base-classes/tenant-context';
import { feedRule } from '../../runtime/sync/feed-rule';
import { rowFor } from '../../src/utils/keyed-row';
import type { ElectricStack } from './_electric';
import { Feed } from './_feed';

/** What a caller gets of a row: they read it, or these tests of the scope (by their key) hide it from them. */
export type Expected = 'visible' | readonly string[];

/** A name for the caller, as a failure says it: "a member of tenant A". */
type CallerName = string;
type RowId = string;

export interface RowChange {
	/** As a failure names it: "tenant A's task is deleted". */
	readonly name: string;
	readonly apply: () => Promise<unknown>;
	/** The rows each caller reads after it. Every caller, also one the change does not concern. */
	readonly visible: Readonly<Record<CallerName, readonly RowId[]>>;
}

/** One entity to hold to the guard. */
export interface SameRowsCase {
	readonly entity: string;
	/** The entity's scope, as the GENERATED manifest carries it. */
	readonly scope: TableScope<PgTable>;
	/** The GENERATED repository's list, every row of it. Run as each caller. */
	readonly list: () => Promise<readonly { readonly id: string }[]>;
	/** Who reads. Each has a feed, and all of them stay open through every change. */
	readonly callers: Readonly<Record<CallerName, RequesterContext>>;
	/** Writes the rows, once. */
	readonly seed: () => Promise<unknown>;
	/** Every row the seed writes, and what each caller gets of it. By hand: this is what is right. */
	readonly rows: Readonly<Record<RowId, Readonly<Record<CallerName, Expected>>>>;
	/** Made in order while the feeds are open. Together they leave the rows as the seed did, so a case can run again. */
	readonly changes: readonly RowChange[];
}

export interface World {
	readonly stack: Pick<ElectricStack, 'shapeUrl'>;
	readonly db: NodePgDatabase;
}

/** What one side holds against what the case lists. */
export interface Difference {
	readonly extra: readonly RowId[];
	readonly missing: readonly RowId[];
}

/** The feed, the repository or both don't hold the rows the case lists. */
export class WrongRowsError extends Error {
	override readonly name = 'WrongRowsError';

	constructor(
		readonly entity: string,
		readonly caller: CallerName,
		readonly feed: Difference,
		readonly repository: Difference,
		when: string,
		where: string | null,
	) {
		const say = ({ extra, missing }: Difference): string =>
			[
				...(extra.length > 0 ? [`has ${extra.join(', ')}, which they must not read`] : []),
				...(missing.length > 0 ? [`lacks ${missing.join(', ')}`] : []),
			].join('; ') || 'as listed';
		super(
			[
				`${entity}, read by ${caller}, ${when}: not the rows the case lists.`,
				`  the feed: ${say(feed)}`,
				`  the repository: ${say(repository)}`,
				`  the feed's rule: ${where ?? 'every row'}`,
			].join('\n'),
		);
	}
}

const sorted = (ids: readonly RowId[]): RowId[] => [...ids].sort();
const same = (a: readonly RowId[], b: readonly RowId[]): boolean => sorted(a).join() === sorted(b).join();
const difference = (held: readonly RowId[], listed: readonly RowId[]): Difference => ({
	extra: held.filter((id) => !listed.includes(id)),
	missing: listed.filter((id) => !held.includes(id)),
});

/** The rows a caller has this of, as the case lists them. */
const rowsWhere = (c: SameRowsCase, caller: CallerName, is: (expected: Expected) => boolean): RowId[] =>
	Object.entries(c.rows).flatMap(([id, by]) => (is(rowFor(`${c.entity} ${id}: the caller`, by, caller)) ? [id] : []));

/** The rows that one test, and no other, hides from a caller: what they would read if it were lost. */
export const hiddenOnlyBy = (c: SameRowsCase, caller: CallerName, test: string): RowId[] =>
	rowsWhere(c, caller, (expected) => expected !== 'visible' && expected.length === 1 && expected[0] === test);

/** Refuses a case that some wrong rule would pass. */
async function checkCase({ db }: World, c: SameRowsCase): Promise<void> {
	const refuse = (why: string): never => {
		throw new Error(`the ${c.entity} case shows nothing: ${why}`);
	};
	const { table } = c.scope;
	const seeded = (await db.select({ id: column(table, 'id', c.entity) }).from(table)).map((row) => String(row.id));
	const { extra, missing } = difference(seeded, Object.keys(c.rows));
	if (extra.length > 0) refuse(`the table has ${extra.join(', ')}, which it doesn't list`);
	if (missing.length > 0) refuse(`it lists ${missing.join(', ')}, which the table doesn't have`);
	for (const caller of Object.keys(c.callers)) {
		if (rowsWhere(c, caller, (expected) => expected === 'visible').length === 0) refuse(`${caller} reads no row`);
		for (const { test } of eachTestMissing(c.scope)) {
			if (hiddenOnlyBy(c, caller, test).length === 0) refuse(`no row is hidden from ${caller} by ${test} alone`);
		}
	}
}

/** A caller's feed, and the rows the case says they read now. */
interface Reader {
	readonly caller: CallerName;
	readonly requester: RequesterContext;
	readonly feed: Feed;
	listed: readonly RowId[];
}

/**
 * Holds one entity to the guard. Throws {@link WrongRowsError}, naming the entity, the caller and the rows.
 *
 * A write made before this is called must have reached Electric (follow it in an open feed): one that exists already
 * answers "up to date" from before a write it hasn't heard of.
 *
 * @param print the printer under test. The suite passes a broken one to show that this reports it.
 */
export async function sameRows(world: World, c: SameRowsCase, print: typeof feedRule = feedRule): Promise<void> {
	const check = async ({ caller, requester, feed, listed }: Reader, when: string): Promise<void> => {
		const returned = (await withRequester(requester, c.list)).map((row) => row.id);
		if (same(returned, listed) && same(feed.ids(), listed)) return;
		throw new WrongRowsError(c.entity, caller, difference(feed.ids(), listed), difference(returned, listed), when, feed.rule.where);
	};

	await checkCase(world, c);
	const readers: Reader[] = [];
	for (const [caller, requester] of Object.entries(c.callers)) {
		const feed = await Feed.open(world.stack, print(c.scope, requester, c.entity));
		readers.push({ caller, requester, feed, listed: rowsWhere(c, caller, (expected) => expected === 'visible') });
	}
	for (const reader of readers) await check(reader, 'at the first read');

	for (const change of c.changes) {
		await change.apply();
		const when = `after ${change.name}`;
		const moved: Reader[] = [];
		for (const reader of readers) {
			const listed = rowFor(`"${change.name}": the caller`, change.visible, reader.caller);
			if (!same(listed, reader.listed)) moved.push(reader);
			reader.listed = listed;
		}
		if (moved.length === 0) throw new Error(`${c.entity}: "${change.name}" moves nobody's rows, so it shows nothing.`);

		for (const reader of moved) {
			// A feed that doesn't get there in time holds the wrong rows: `check` says which.
			await reader.feed.follow(() => same(reader.feed.ids(), reader.listed));
			await check(reader, when);
		}
		// The other feeds must not have moved. They have only shown that once they have read past the change.
		const past = moved.map(({ feed }) => feed.seen).reduce((a, b) => (a > b ? a : b));
		for (const reader of readers) {
			await reader.feed.readPast(past);
			await check(reader, when);
		}
	}
}

/** Each test a scope can ask, and the scope without it. A later step that adds a test adds its row. */
const WITHOUT: Readonly<Record<string, (scope: ScopeConfig) => ScopeConfig>> = {
	softDelete: (scope) => ({ ...scope, softDelete: false }),
	tenantScoped: ({ tenantColumn: _column, ...scope }) => ({ ...scope, tenantScoped: false }),
};
/** The keys of a scope that ask nothing of a row by themselves. */
const NOT_A_TEST = new Set(['table', 'tenantColumn', 'enforcement']);

/** The scope once per test it asks, with that test taken out. A test with no row above is refused, not skipped. */
export function eachTestMissing(scope: TableScope<PgTable>): { test: string; scope: TableScope<PgTable> }[] {
	const { table, ...cfg } = scope;
	return Object.entries(cfg)
		.filter(([key, asked]) => !NOT_A_TEST.has(key) && asked !== false && asked !== undefined)
		.map(([test]) => ({
			test,
			scope: tableScope(table, rowFor('a test the same-rows guard can take out', WITHOUT, test)(cfg as ScopeConfig)),
		}));
}
