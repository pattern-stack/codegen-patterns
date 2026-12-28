/**
 * What must be true of a version's rows (`version_of`, VERSION-1), as constraint facts: one draft, one waiting and one
 * live version per owner, a number used once per owner, and no combination of columns that is not a state.
 *
 * The three partial uniques are printed from `VERSION_STATES`, the table the runtime reads a row's state from, so the
 * rule the database holds and the state the code sees cannot differ.
 *
 * None names the tenant: the owner's id is one tenant's already, and the version's key holds the two together.
 *
 * Hygen-safe: reached from `entity-locals.js`.
 */

import { versionStateConditions, type VersionState } from '../../../runtime/base-classes/version-states.js';
import { VERSION_COLUMNS } from '../../schema/versions.js';
import type { PredicateSegment } from './predicate.js';
import type { CheckFact, UniqueFact } from './types.js';

/** The states an owner has at most one version in. A past version is any number of them. */
const ONE_PER_OWNER: readonly VersionState[] = ['draft', 'waiting', 'live'];

const column = (prop: string): PredicateSegment => {
	const found = VERSION_COLUMNS.find((c) => c.prop === prop);
	if (!found) throw new Error(`version constraints: '${prop}' is not a column of a version.`);
	return { column: found.name, prop };
};

/** `frozen_at IS NOT NULL AND live_from IS NULL` */
function stateSegments(state: VersionState): PredicateSegment[] {
	return versionStateConditions(state).flatMap(({ column: prop, is }, i) => [
		...(i === 0 ? [] : [{ text: ' AND ' }]),
		column(prop),
		{ text: is === 'null' ? ' IS NULL' : ' IS NOT NULL' },
	]);
}

export interface VersionConstraints {
	readonly uniques: ReadonlyArray<{ readonly fact: UniqueFact; readonly columns: readonly string[]; readonly comment: string }>;
	readonly checks: ReadonlyArray<{ readonly fact: CheckFact; readonly comment: string }>;
}

/** `key` is the version's key to its owner. */
export function deriveVersionConstraints(input: {
	readonly table: string;
	readonly owner: string;
	readonly key: { readonly column: string; readonly prop: string };
}): VersionConstraints {
	const { table, owner, key } = input;
	const unique = (name: string, keys: UniqueFact['keys'], where: readonly PredicateSegment[] | null): UniqueFact => ({
		name,
		keys,
		where,
		nullsNotDistinct: false,
		referenced: false,
		person: false,
		tenant: null,
	});
	return {
		uniques: [
			...ONE_PER_OWNER.map((state) => ({
				fact: unique(`${table}_one_${state}_uniq`, [key], stateSegments(state)),
				columns: [key.column],
				comment: `version_of ${owner}: at most one is ${state === 'draft' ? 'a draft' : state}`,
			})),
			{
				fact: unique(`${table}_${key.column}_number_uniq`, [key, { column: 'number', prop: 'number' }], null),
				columns: [key.column, 'number'],
				comment: `version_of ${owner}: a number is used once (a draft has none); also the index on ${key.column}`,
			},
		],
		checks: [
			{
				comment: 'version_of: a version is numbered exactly when it is frozen',
				fact: {
					name: `${table}_numbered_check`,
					expression: [{ text: '(' }, column('number'), { text: ' IS NULL) = (' }, column('frozenAt'), { text: ' IS NULL)' }],
				},
			},
			{
				comment: 'version_of: only a frozen version goes live',
				fact: {
					name: `${table}_live_check`,
					expression: [column('liveFrom'), { text: ' IS NULL OR ' }, column('frozenAt'), { text: ' IS NOT NULL' }],
				},
			},
			{
				comment: 'version_of: a version ends after it began',
				fact: {
					name: `${table}_until_check`,
					expression: [
						column('liveUntil'),
						{ text: ' IS NULL OR (' },
						column('liveFrom'),
						{ text: ' IS NOT NULL AND ' },
						column('liveUntil'),
						{ text: ' >= ' },
						column('liveFrom'),
						{ text: ')' },
					],
				},
			},
		],
	};
}
