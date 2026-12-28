/**
 * Links cross-validator (PART-3): a link against its two ends, over the whole parsed set, beside `validate-parts.ts`. Only
 * what `linkEdgesOf` calls a link is looked at, never an ordinary entity that refers to two others.
 *
 * What it finds is a **warning**, in every case: an app may mean it, so it stops nothing (`entity validate --strict` fails on
 * it, as on any warning). `links.md` shows each one word for word.
 *
 *   link_on_the_stamped_user   a link between a user's own row and a user, on the column its own `user_tracking` fills with
 *                              whoever makes it. It can't say whom the row is shared with. A shared row and that same key is a
 *                              bookmark, whose user is meant to be its maker: nothing to say.
 *   link_not_user_tracked      a link that isn't one user's as an end is. Its rows say which rows belong together, to whoever
 *                              may list it. (The same for a tenant is refused: `validate-references.ts`.)
 *
 * What it says to write has to pass the other rules: under a version nothing is one user's by itself
 * (`version_user_tracking`), so the version's owner says it.
 *
 * It reads each end's scope, which needs a set that passed the other checks (an owner that is there): the callers run it last,
 * and only then. An end whose scope still can't be read (a tenant column that is no uuid, a pattern nothing registered) never
 * generated, and is an **error** on that end, in its own words. Pure: it returns issues; the CLI surfaces them.
 */

import type { AnalysisIssue, ParsedEntity, ParsedRelationship } from '../analyzer/types.js';
import { whoseRows, type WhoseRows } from '../derived/links.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { linkEdgesOf } from '../schema/links.js';
import { USER_COLUMN, userColumnOf } from '../schema/user-column.js';
import { versionTreesOf } from '../schema/versions.js';
import type { TenancyProject } from '../schema/tenant-entity.js';
import { tenancyInput } from './validate-inheritance.js';
import { versionDefinitionOf } from './validate-versions.js';

/** The project's `tenancy.column` and `tables.prefix`, resolved by the caller. */
export type ValidateLinksOptions = TenancyProject;

/** The parsed entity as the scope derivation reads a definition (also `validate-uniques.ts`). */
export function asDefinition(e: ParsedEntity): EntityDefinition {
	return {
		...tenancyInput(e),
		entity: { name: e.name, plural: e.plural, table: e.table, pattern: e.pattern, patterns: e.patterns },
		inherits: e.inherits,
		discriminator: e.discriminator,
		relationships: Object.fromEntries(
			[...e.relationships].map(([n, r]) => [n, { type: r.type, target: r.target, foreign_key: r.foreignKey, nullable: r.nullable }]),
		),
	} as unknown as EntityDefinition;
}

const quoted = (names: readonly string[]) => [...new Set(names)].map((n) => `'${n}'`).join(' and ');

/** What to write when a link of a user's own row names a user on the column that is filled with its maker. */
const waysOut = (maker: ParsedRelationship): string =>
	`If it is for another '${maker.target}', give that end a key of its own: relationship 'with_${maker.name}' with ` +
	`'foreign_key: with_${maker.foreignKey}', and 'with_${maker.foreignKey}' in the natural key. ` +
	`If it is its maker's own, take '${maker.foreignKey}' out of the natural key.`;

export function validateLinks(entities: readonly ParsedEntity[], options: ValidateLinksOptions): AnalysisIssue[] {
	const { tenancyColumn, tablePrefix } = options;
	const byName = new Map(entities.map((e) => [e.name, e]));
	const definitions = new Map(entities.map((e) => [e.name, asDefinition(e)]));
	const issue = (severity: 'error' | 'warning', type: string, on: ParsedEntity, message: string): AnalysisIssue => ({
		severity,
		type,
		entity: on.name,
		message,
		path: on.sourcePath,
	});

	const read = new Map<string, WhoseRows | null>();
	const unreadable: AnalysisIssue[] = [];
	/** Whose rows `name`'s are, for `link`; `null`, with one error on `name`, when its own YAML doesn't let them be told. */
	const rowsOf = (name: string, link: ParsedEntity): WhoseRows | null => {
		if (!read.has(name)) {
			try {
				read.set(name, whoseRows(name, { definitions, tenancyColumn, tablePrefix }));
			} catch (err) {
				read.set(name, null);
				const why = err instanceof Error ? err.message : String(err);
				unreadable.push(issue('error', 'link_end_unreadable', byName.get(name)!, `the link '${link.name}' can't be checked against '${name}': ${why}`));
			}
		}
		return read.get(name)!;
	};

	const trees = versionTreesOf(entities.map(versionDefinitionOf));

	const warnings = entities.flatMap((link): AnalysisIssue[] => {
		const ends = linkEdgesOf(link, tenancyColumn);
		if (ends === null || !ends.every((end) => definitions.has(end.target))) return [];
		const [own, ...endRows] = [link.name, ...ends.map((end) => end.target)].map((name) => rowsOf(name, link));
		if (!own || !endRows.every((rows) => rows !== null)) return [];
		const rows = new Map(ends.map((end, i) => [end, endRows[i]!]));
		const endsWhose = (is: (rows: WhoseRows) => boolean): ParsedRelationship[] => ends.filter((end) => is(rows.get(end)!));
		const warn = (type: string, message: string) => issue('warning', type, link, message);

		// A user on `user_id`, and a row of one user's own at the other end: `user_tracking` makes that user the link's maker.
		const onUserColumn = ends.find((end) => end.foreignKey === USER_COLUMN);
		const maker = onUserColumn && endsWhose((r) => r.oneUsers).some((end) => end !== onUserColumn) ? onUserColumn : undefined;
		const tracked = userColumnOf({ entity: { pattern: link.pattern, patterns: link.patterns }, behaviors: link.behaviors }) !== null;

		const issues: AnalysisIssue[] = [];
		if (maker !== undefined && tracked) {
			const other = ends.find((end) => end !== maker)!;
			issues.push(
				warn(
					'link_on_the_stamped_user',
					`'${link.name}' links '${other.target}', a row of one user's own, to '${maker.target}' by '${maker.foreignKey}', which its ` +
						`'user_tracking' fills with whoever makes the link: a request can't name another '${maker.target}'. ${waysOut(maker)}`,
				),
			);
		}
		const users = own.oneUsers ? [] : endsWhose((r) => r.oneUsers);
		if (users.length > 0) {
			const tree = trees.find((t) => t.parts.some((part) => part.entity === link.name));
			issues.push(
				warn(
					'link_not_user_tracked',
					`'${link.name}' links ${quoted(users.map((e) => e.target))}, whose rows are each one user's, and its own rows are not: every user ` +
						'that can list it sees which rows belong together. ' +
						(tree !== undefined
							? `It is under the version '${tree.version}', which is one thing for everyone who can see its owner: write 'behaviors: [user_tracking]' on '${tree.owner}'.`
							: `Write 'behaviors: [user_tracking]' on '${link.name}'.` +
								(maker === undefined ? '' : ` That fills '${maker.foreignKey}' with whoever makes the link. ${waysOut(maker)}`)),
				),
			);
		}
		return issues;
	});
	return [...unreadable, ...warnings];
}
