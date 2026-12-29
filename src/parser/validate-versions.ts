/**
 * Versions cross-validator (`version_of`, VERSION-1). Runs over the whole parsed set, beside `validate-parts.ts` (a
 * version is a part, so the part rules hold for it too). What it refuses is of three sorts:
 *
 *   - a name or a behavior a version can't have (its own columns, `live_version`, soft delete, a family);
 *   - a row that could be written past the freeze, or that the copy of a version could not make (a sync, a link that is part
 *     of nothing, a unique the copied row would break, a circle);
 *   - a key that would leave a draft, or its owner, impossible to delete, or change a frozen row in place.
 *
 * Pure: it never throws and returns issues; the CLI surfaces them. Each message names the entity, the key, what was
 * found and what to write instead. "Not built" marks a case that could be supported and isn't.
 */

import type { AnalysisIssue, ParsedEntity, ParsedRelationship } from '../analyzer/types.js';
import { camelCase } from '../config/file-naming.js';
import { cascadeSteps, takenWith } from '../derived/cascades/index.js';
import { uniqueFactsOf } from '../derived/constraints/uniques.js';
import { resolvedBehaviorNames } from '../patterns/implied-behaviors.js';
import { familyRelationKey } from '../schema/inheritance.js';
import { linkEndsOf } from '../schema/links.js';
import { holdsKey, isVersionOf, ownsTarget } from '../schema/relationship-kinds.js';
import { isTenantScoped } from '../schema/tenancy.js';
import {
	LIVE_VERSION,
	VERSION_COLUMNS,
	versionTreesOf,
	type VersionDefinitionInput,
	type VersionTreeFacts,
} from '../schema/versions.js';

export interface ValidateVersionsOptions {
	/** Every junction of the project, by name and ends: a link to a row under a version that is part of nothing is refused, a junction or an entity (PART-3). */
	junctions: ReadonlyArray<{ name: string; between: readonly string[] }>;
	/** The project's `tenancy.column`, resolved by the caller through `TenancyConfigSchema`: which entities are links depends on it. */
	tenancyColumn: string;
}

/** A parsed entity as the version facts read it (`src/schema/versions.ts` takes the YAML's shape). */
export function versionDefinitionOf(e: ParsedEntity): VersionDefinitionInput {
	return {
		entity: { name: e.name },
		relationships: Object.fromEntries(
			[...e.relationships].map(([name, r]) => [name, { type: r.type, target: r.target, foreign_key: r.foreignKey, inverse: r.inverse }]),
		),
		...(e.inherits ? { inherits: e.inherits } : {}),
	};
}

export function validateVersions(entities: ParsedEntity[], options: ValidateVersionsOptions): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];
	const byName = new Map(entities.map((e) => [e.name, e]));
	const trees = versionTreesOf(entities.map(versionDefinitionOf));
	if (trees.length === 0) return issues;
	const steps = cascadeSteps(
		entities.map((e) => ({
			entity: { name: e.name },
			...(e.inherits ? { inherits: e.inherits } : {}),
			relationships: Object.fromEntries([...e.relationships].map(([name, r]) => [name, { type: r.type, target: r.target, foreign_key: r.foreignKey, on_delete: r.onDelete }])),
		})),
	);
	const membersOf = (tree: VersionTreeFacts): string[] => [tree.version, ...tree.parts.map((p) => p.entity)];
	// What an edit of a draft can delete: a row of any version's tree, and everything that goes with it.
	const goesWithADraft = takenWith(trees.flatMap(membersOf).map((name) => ({ name })), steps);

	const error = (entity: ParsedEntity, type: string, message: string, field?: string): void => {
		issues.push({
			severity: 'error',
			type,
			entity: entity.name,
			...(field !== undefined ? { field } : {}),
			message: `'${entity.name}': ${message}`,
			path: entity.sourcePath,
		});
	};
	const versionRel = (e: ParsedEntity): ParsedRelationship => [...e.relationships.values()].find((r) => isVersionOf(r))!;
	const behaviorsOf = (e: ParsedEntity): string[] => resolvedBehaviorNames(e.behaviors, { pattern: e.pattern, patterns: e.patterns });

	// The project's links that no side owns: its junctions, and the entities whose natural key is a pair (`linkEndsOf`) and that
	// are part of nothing. One that is part of something goes with that, in a version's tree or outside one: an answer that is
	// part of a submission and refers to a question is not the version's to copy.
	const links: ReadonlyArray<{ ends: readonly string[]; junction: string } | { ends: readonly string[]; entity: ParsedEntity }> = [
		...options.junctions.map((j) => ({ ends: j.between, junction: j.name })),
		...entities.flatMap((entity) => {
			const ends = [...entity.relationships.values()].some((rel) => ownsTarget(rel)) ? null : linkEndsOf(entity, options.tenancyColumn);
			return ends === null ? [] : [{ ends, entity }];
		}),
	];

	const versionOfOwner = new Map<string, string>();
	// A cascade on an entity above two trees is said once.
	const said = new Set<string>();
	for (const tree of trees) {
		const version = byName.get(tree.version)!;
		const rel = versionRel(version);
		const where = `relationships.${rel.name} (version_of '${tree.owner}')`;

		const other = versionOfOwner.get(tree.owner);
		if (other !== undefined) {
			error(version, 'version_of_twice', `${where} is not built: '${tree.owner}' already has versions, '${other}'.`, rel.name);
		}
		versionOfOwner.set(tree.owner, tree.version);

		// ── What a version itself can't have ─────────────────────────────────
		const own = new Map(VERSION_COLUMNS.map((c) => [c.name, c]));
		for (const name of [...version.fields.keys(), ...[...version.relationships.values()].filter((r) => holdsKey(r)).map((r) => r.foreignKey)]) {
			if (own.has(name)) error(version, 'version_column_declared', `'${name}' comes with version_of: rename yours.`, name);
		}
		const owner = byName.get(tree.owner);
		if (owner) {
			const taken = liveVersionTakenBy(owner, entities);
			if (taken !== null) {
				error(owner, 'version_live_name_taken', `'${LIVE_VERSION}' is ${taken}, and it is the name of the edge to the live '${version.name}': rename yours.`);
			}
		}
		if (behaviorsOf(version).includes('soft_delete')) {
			error(version, 'version_soft_delete', 'soft_delete is refused on a version: it is never hidden. Delete a draft, retire the live one. Remove soft_delete.');
		}
		if (version.inherits || version.discriminator !== undefined) {
			error(
				version,
				'version_in_family',
				`${where} on ${version.inherits ? `a child of '${version.inherits.base}'` : 'the base of a family'} is not built: put the kinds on a part of the version.`,
				rel.name,
			);
		}
		const outer = trees.find((t) => t !== tree && (t.version === tree.owner || t.parts.some((p) => p.entity === tree.owner)));
		if (outer) {
			error(
				version,
				'version_in_version',
				`${where} is not built: '${tree.owner}' ${outer.version === tree.owner ? 'is a version itself' : `already freezes with '${outer.version}'`}. ` +
					"Make it a 'part_of' there.",
				rel.name,
			);
		}

		// A circle through the version itself is said at the reference that closes it (`versionReference`).
		if (tree.cycle !== null && !tree.cycle.includes(tree.version)) {
			error(
				version,
				'version_circle',
				`${tree.cycle.map((n) => `'${n}'`).join(', ')} refer to each other in a circle, so a new draft could not copy either first. Remove one of the references.`,
			);
		}

		validateTree(tree);
	}
	return issues;

	/** The rules on every entity of a tree, the version included. */
	function validateTree(tree: VersionTreeFacts): void {
		const members = new Set(membersOf(tree));
		// The owner, and in turn what each of those is part of and the base it is a kind of: deleting any of them deletes the
		// version. Nearest first. `asBase`: the ones reached from a kind of theirs.
		const above = new Set<string>([tree.owner]);
		const asBase = new Set<string>();
		for (const name of above) {
			const at = byName.get(name);
			for (const r of at?.relationships.values() ?? []) if (ownsTarget(r)) above.add(r.target);
			if (at?.inherits && !above.has(at.inherits.base)) {
				above.add(at.inherits.base);
				asBase.add(at.inherits.base);
			}
		}
		// What else goes in a delete that takes the owner, and so the version, by the nearest it goes with: another part of the
		// owner, something under an owner further up, or the base row of a kind among those. A reference to one says what it
		// does. Such a delete starts from any of those above, or from anything else that takes the owner's row, such as what a
		// kind of the owner is part of.
		const siblings = new Map<string, string>();
		const goesWith = (shared: string, startsAsBase: boolean): Map<string, readonly string[]> => takenWith([{ name: shared, asBase: startsAsBase }], steps);
		const takers = entities.filter((e) => !above.has(e.name) && !members.has(e.name) && goesWith(e.name, false).has(tree.owner)).map((e) => e.name);
		for (const shared of [...above, ...takers]) {
			for (const name of goesWith(shared, asBase.has(shared)).keys()) {
				if (!above.has(name) && !members.has(name) && !siblings.has(name)) siblings.set(name, takers.includes(name) ? name : shared);
			}
		}
		refuseOwnerCascades(tree, above, asBase);
		const inside = insideColumns(tree, members);

		for (const link of links) {
			const end = link.ends.find((name) => members.has(name));
			if (end === undefined) continue;
			const far = link.ends.find((name) => name !== end) ?? end;
			const [on, what, how] = 'entity' in link ? [link.entity, 'this link', ''] : [byName.get(end)!, `junction '${link.junction}'`, 'Write it as an entity. '];
			error(
				on,
				'version_link',
				`${what} is not built: '${end}' ${underWords(tree, end)}, and a link that is part of nothing would neither freeze nor be copied with it. ` +
					`${how}If it is content of the version, make it 'part_of' '${end}', referring to '${far}'. ` +
					`If it is said from outside (who reviews this '${end}'), leave 'natural_key' off the pair.`,
			);
		}

		for (const name of members) {
			const e = byName.get(name)!;
			const part = tree.parts.find((p) => p.entity === name) ?? null;
			const isChild = part !== null && part.key === 'id' && e.inherits !== undefined;
			const base = e.inherits?.base;

			const behaviors = behaviorsOf(e);
			if (behaviors.includes('user_tracking')) {
				error(
					e,
					'version_user_tracking',
					`user_tracking is refused ${inWords(tree, name)}: a version is one thing for everyone who can see its owner. Put user_tracking on '${tree.owner}'.`,
				);
			}
			if (behaviors.includes('external_id_tracking')) {
				error(e, 'version_synced', `external ids (Integrated, external_id_tracking) are not built ${inWords(tree, name)}: a sync would write past the freeze.`);
			}
			if (e.eav || e.customFields) {
				const which = e.eav ? ' (eav)' : '';
				error(e, 'version_eav', `custom fields${which} are not built ${inWords(tree, name)}: they are written past the freeze.`);
			}

			// A child is under its version through its base's row, so an owner of its own would be a second way up (or, with
			// a base outside, half a row for a draft to copy).
			const ownOwner = e.inherits === undefined ? undefined : [...e.relationships.values()].find((r) => ownsTarget(r));
			if (ownOwner) {
				error(
					e,
					'version_child_owner',
					`relationships.${ownOwner.name}: under a version, a child of '${base}' has no owner of its own. Put the '${ownOwner.type}' on '${base}'.`,
					ownOwner.name,
				);
			}

			// ── Uniques the copy would break, and a natural key that reaches past its version ──
			const uniques = [
				...[...e.fields.values()].filter((f) => f.unique).map((f) => ({ at: `fields.${f.name}.unique`, fields: [f.name], where: undefined, natural: false, nullsNotDistinct: undefined, acrossTenants: false })),
				...e.uniqueIndexes.map((u, i) => ({
					at: `unique_indexes[${i}]`,
					fields: u.fields,
					where: u.where,
					natural: u.natural_key === true,
					nullsNotDistinct: u.nulls_not_distinct,
					acrossTenants: u.tenant === false,
				})),
			];
			const key = part === null || isChild ? null : part.key;
			for (const u of uniques) {
				const columns = u.fields.map((f) => (typeof f === 'string' ? f : f.expression)).join(', ');
				// An expression's value is the same in the copied row, so only a column can keep the two apart.
				const named = u.fields.filter((f) => typeof f === 'string');
				if (part === null) {
					if (u.fields.includes('number') || (u.where !== undefined && keepsDraftsOut(u.where))) continue;
					error(
						e,
						'version_unique',
						`${u.at} (${columns}): a new draft copies this row, and the value would then be there twice. Add 'number' to it` +
							(u.where === undefined ? ", or 'where: \"frozen_at IS NOT NULL\"' (with a name) so drafts are left out." : ", or 'frozen_at IS NOT NULL' to its where: so drafts are left out."),
					);
					continue;
				}
				if (u.natural && key !== null && !u.fields.includes(key)) {
					error(e, 'version_natural_key', `${u.at} (${columns}): an upsert on this natural_key could find a row of another version. Add '${key}' to it.`);
					continue;
				}
				const columnsInside = inside.get(name)!;
				// The copy changes an optional key only where it has a value, so that saves the rule only if two empty ones don't collide.
				const emptyCollide = uniqueFactsOf({
					keys: u.fields.map((f) =>
						typeof f === 'string'
							? { name: f, prop: f, nullable: columnsInside.get(f) === 'optional' || canBeEmpty(e, f) }
							: { expression: [{ text: f.expression }] },
					),
					tenant: !isTenantScoped(e.tenantScoped) ? null : u.acrossTenants ? 'global' : { name: 'tenant', prop: 'tenant', nullable: true },
					where: u.where === undefined ? null : [{ text: u.where }],
					nullsNotDistinct: u.nullsNotDistinct,
					names: { name: u.at, noTenantName: u.at },
				}).some((fact) => fact.nullsNotDistinct);
				if (named.some((f) => columnsInside.get(f) === 'required' || (columnsInside.get(f) === 'optional' && !emptyCollide))) continue;
				error(
					e,
					'version_unique',
					`${u.at} (${columns}): a new draft copies this row, and the value would then be there twice. Add ${key === null ? `a key of '${name}' into the version` : `'${key}'`} to it` +
						(u.where === undefined ? '.' : '; the where: does not help, because the copy matches it too.'),
				);
			}

			// ── Keys: what goes when, and what can't ─────────────────────────────
			for (const r of e.relationships.values()) {
				if (!holdsKey(r) || ownsTarget(r)) continue;
				const at = r.role !== undefined ? `roles.${r.role}` : `relationships.${r.name}`;
				const together = members.has(r.target) || above.has(r.target);
				if (part === null) {
					versionReference(tree, above, e, at, r);
					const shared = siblings.get(r.target);
					if (shared !== undefined && r.onDeleteWritten !== true) {
						error(
							e,
							'version_sibling_reference',
							`${at}: ${togetherWords(tree, r.target, shared)}, and '${shared}' may be impossible to delete while a version refers to one. ` +
								"Write 'on_delete: restrict' to say so, or declare the reference on a part of the version.",
							r.name,
						);
					}
				} else if (together && isChild) {
					error(e, 'version_child_reference', `${at}: '${r.target}' goes in one delete with this row, and a reference to one is not built on a child of '${base}'. Declare it on '${base}', with 'on_delete: cascade'.`, r.name);
				} else if (asBase.has(r.target) && r.onDelete === 'cascade' && goesWithADraft.has(r.target)) {
					// The row it names is some kind's base, and a draft's edit deletes one of another kind. A `restrict` is refused below.
					const own = [...above].find((name) => byName.get(name)?.inherits?.base === r.target);
					const step = lastCascade(r.target);
					error(
						e,
						'version_draft_cascade',
						`${at}: ${draftPath(r.target)} would take this row out of a frozen version. ` +
							`Refer to '${own}' itself${step === null ? '' : `, or write 'on_delete: restrict' on '${step}'`}.`,
						r.name,
					);
				} else if (together && r.onDelete !== 'cascade') {
					error(
						e,
						'version_reference',
						`${at}: 'on_delete: ${r.onDelete}' to '${r.target}' ` +
							(r.onDelete === 'set_null'
								? 'would change a frozen row. '
								: `could make a draft, or its '${tree.owner}', impossible to delete: both rows go in one delete. `) +
							"Write 'on_delete: cascade'." +
							(members.has(r.target) ? ' Nothing can delete a row of a frozen version by itself.' : ` Then deleting a '${r.target}' takes the rows that refer to it out of old versions too.`),
						r.name,
					);
				} else if (!together && isChild && r.onDelete === 'cascade') {
					error(
						e,
						'version_child_cascade',
						`${at}: 'on_delete: cascade' is not built on a child of '${base}' under a version. ` +
							`Use 'on_delete: restrict'${goesWithADraft.has(r.target) ? '' : `, or declare the reference on '${base}'`}.`,
						r.name,
					);
				} else if (!together && (r.onDelete === 'cascade' || r.onDelete === 'set_null') && goesWithADraft.has(r.target)) {
					const shared = siblings.get(r.target);
					error(
						e,
						'version_draft_cascade',
						`${at}: ${draftPath(r.target)} would ${r.onDelete === 'cascade' ? 'take this row out of' : 'change this row in'} a frozen version. ` +
							`Write 'on_delete: restrict': a '${r.target}' then can't be deleted while a version refers to one` +
							`${shared === undefined || shared === r.target ? '' : `, and '${shared}' may be impossible to delete too`}. ${orAPart(tree, members, r.target)}`,
						r.name,
					);
				} else if (siblings.has(r.target) && r.onDeleteWritten !== true) {
					const shared = siblings.get(r.target)!;
					// Where a cascade is refused it is not offered: on a family child, and to what a draft's edit can delete.
					const byDraft = goesWithADraft.has(r.target);
					error(
						e,
						'version_sibling_reference',
						`${at}: ${togetherWords(tree, r.target, shared)}, so say what deleting one does. ` +
							(isChild || byDraft
								? `Write 'on_delete: restrict': '${shared}' may then be impossible to delete while a version refers to one. ` +
									(byDraft ? orAPart(tree, members, r.target) : `Or declare the reference on '${base}', where it can cascade.`)
								: `'on_delete: cascade': the rows that refer to it go, out of old versions too. ` +
									`'on_delete: restrict': '${shared}' may be impossible to delete while a version refers to one.`),
						r.name,
					);
				}
			}
			const keyed = new Set([...e.relationships.values()].filter((r) => holdsKey(r)).map((r) => r.foreignKey));
			for (const f of e.fields.values()) {
				if (f.foreignKey === undefined || keyed.has(f.name)) continue;
				const target = [...members, ...above].map((n) => byName.get(n)).find((t) => t && (t.table === f.foreignKey!.table || t.plural === f.foreignKey!.table));
				if (target === undefined) continue;
				if (part === null) {
					versionReference(tree, above, e, `fields.${f.name}.foreign_key`, { target: target.name, name: f.name });
					continue;
				}
				error(
					e,
					'version_reference',
					`fields.${f.name}.foreign_key: '${target.name}' goes in one delete with this row, and a field's key has no 'on_delete'. ` +
						"Declare it under relationships: as a belongs_to with 'on_delete: cascade'.",
					f.name,
				);
			}
		}
	}

	/**
	 * What a version's own reference can't be. A part that goes with a row it refers to leaves its version one part
	 * shorter; a version that does is gone whole, live or not, and its number is then given out again.
	 */
	function versionReference(
		tree: VersionTreeFacts,
		above: ReadonlySet<string>,
		e: ParsedEntity,
		at: string,
		r: Pick<ParsedRelationship, 'target' | 'onDelete' | 'name'>,
	): void {
		if (tree.parts.some((p) => p.entity === r.target)) {
			error(
				e,
				'version_refers_inside',
				`${at}: '${r.target}' is under this version, so a new draft could copy neither first (inserting the version and filling the key afterwards is not built). ` +
					`Mark the row instead: a boolean field on '${r.target}', with a partial unique over its key when only one row may carry it.`,
				r.name,
			);
		} else if (r.target === tree.version || above.has(r.target)) {
			error(
				e,
				'version_own_reference',
				`${at} is not built: it refers to ${r.target === tree.version ? `another version of the same '${tree.owner}'` : `a '${r.target}', which this version is under already`}. ` +
					`With 'on_delete: cascade', deleting that one would delete a frozen version whole; with 'on_delete: restrict', '${tree.owner}' could be impossible to delete. ` +
					'Keep what it says in a field without a key (a number, a name).',
				r.name,
			);
		} else if (r.onDelete === 'cascade') {
			error(
				e,
				'version_own_cascade',
				`${at}: with 'on_delete: cascade', deleting a '${r.target}' deletes every version that refers to it whole, the live one too. ` +
					`Use 'on_delete: restrict'${goesWithADraft.has(r.target) ? '' : ', or declare the reference on a part of the version: then only that part goes'}.`,
				r.name,
			);
		} else if (r.onDelete === 'set_null' && goesWithADraft.has(r.target)) {
			error(
				e,
				'version_draft_cascade',
				`${at}: ${draftPath(r.target)} would change this row when it is frozen. Write 'on_delete: restrict': a '${r.target}' then can't be deleted while a version refers to one.`,
				r.name,
			);
		}
	}

	/** Why a reference must say its `on_delete`: the two rows go in one delete, which starts at `shared`. */
	function togetherWords(tree: VersionTreeFacts, target: string, shared: string): string {
		return `deleting a '${shared}' also deletes '${target === shared ? tree.owner : target}' rows`;
	}

	/** `deleting a 'question' of a draft deletes its 'flag', and that`: how an edit of a draft reaches a row of `name`. */
	function draftPath(name: string): string {
		const [first, ...then] = goesWithADraft.get(name)!;
		const start = trees.some((tree) => tree.version === first) ? `deleting a draft '${first}'` : `deleting a '${first}' of a draft`;
		return then.length === 0 ? start : `${start} deletes its ${then.map((n) => `'${n}'`).join(', and with it its ')}, and that`;
	}

	/** The last cascade the author wrote on that way, as `memo.flag`: with a `restrict` there, the edit goes no further. */
	function lastCascade(name: string): string | null {
		const way = goesWithADraft.get(name)!;
		for (let i = way.length - 1; i > 0; i--) {
			const written = [...(byName.get(way[i]!)?.relationships.values() ?? [])].find((r) => holdsKey(r) && !ownsTarget(r) && r.target === way[i - 1] && r.onDelete === 'cascade');
			if (written) return `${way[i]}.${written.name}`;
		}
		return null;
	}

	/** The third way out. A part that refers to a part that refers to it is a circle, so its references into the tree must go. */
	function orAPart(tree: VersionTreeFacts, members: ReadonlySet<string>, target: string): string {
		const into = [...new Set([...(byName.get(target)?.relationships.values() ?? [])].filter((r) => holdsKey(r) && members.has(r.target)).map((r) => r.target))];
		return `Or make what it says a part of '${tree.version}'${into.length === 0 ? '' : `, without its reference to ${into.map((n) => `'${n}'`).join(' and ')}`}.`;
	}

	/**
	 * A cascade to what a draft's edit can delete, on the version's owner or on what takes the owner's row with its own: what
	 * the owner is part of or a kind of, a kind of the owner, and what that is part of. The edit would delete the owner whole,
	 * with every version it has. A cascade from anything else (a person whose data is erased) is the author's choice.
	 */
	function refuseOwnerCascades(tree: VersionTreeFacts, above: ReadonlySet<string>, asBase: ReadonlySet<string>): void {
		// Each with whether only its base row is taken, by one of its kinds: its other kinds are then not in the line. One that is
		// reached as a base first and whole later is asked again.
		const line = new Map([...above].map((name): [string, boolean] => [name, asBase.has(name)]));
		const queue = [...line];
		const add = (name: string, base: boolean): void => {
			if (line.has(name) && (base || line.get(name) === false)) return;
			line.set(name, base);
			queue.push([name, base]);
		};
		for (const [name, base] of queue) {
			const e = byName.get(name);
			for (const r of e?.relationships.values() ?? []) if (ownsTarget(r)) add(r.target, false);
			if (e?.inherits) add(e.inherits.base, true);
			if (!base) for (const kind of entities) if (kind.inherits?.base === name) add(kind.name, false);
		}
		for (const name of line.keys()) {
			const e = byName.get(name);
			for (const r of e?.relationships.values() ?? []) {
				if (!holdsKey(r) || ownsTarget(r) || r.onDelete !== 'cascade' || !goesWithADraft.has(r.target) || said.has(`${name}.${r.name}`)) continue;
				said.add(`${name}.${r.name}`);
				error(
					e!,
					'version_owner_cascade',
					`${r.role !== undefined ? `roles.${r.role}` : `relationships.${r.name}`}: ${draftPath(r.target)} would delete ` +
						`${name === tree.owner ? `this '${name}'` : `this row, and the '${tree.owner}' that goes with it`} with every version it has, frozen ones too. ` +
						`Write 'on_delete: restrict': a '${r.target}' then can't be deleted while a '${name}' refers to one. Or 'set_null', on an optional key.`,
					r.name,
				);
			}
		}
	}

	/**
	 * Per entity of a tree, the columns whose value a copy changes: its keys to rows of the version, and the columns a
	 * `match:` holds to one. A unique that names one lets the copied row in. `optional`: the column can be NULL, and
	 * two NULLs may count as equal. A matched column the entity has says so itself (KEY-1); one it doesn't have is empty
	 * whenever the reference is.
	 */
	function insideColumns(tree: VersionTreeFacts, members: ReadonlySet<string>): Map<string, Map<string, 'required' | 'optional'>> {
		const out = new Map<string, Map<string, 'required' | 'optional'>>([[tree.version, new Map([['id', 'required']])]]);
		for (const part of tree.parts) {
			const e = byName.get(part.entity)!;
			const columns = new Map<string, 'required' | 'optional'>([['id', 'required']]);
			for (const r of e.relationships.values()) {
				if (!holdsKey(r) || !members.has(r.target)) continue;
				const kind = canBeEmpty(e, r.foreignKey) ? 'optional' : 'required';
				columns.set(r.foreignKey, kind);
				for (const [local, target] of Object.entries(r.match ?? {})) {
					if (!out.get(r.target)?.has(target)) continue;
					const itsOwn = e.fields.has(local) || [...e.relationships.values()].some((o) => holdsKey(o) && o.foreignKey === local);
					columns.set(local, itsOwn ? (canBeEmpty(e, local) ? 'optional' : 'required') : kind);
				}
			}
			out.set(part.entity, columns);
		}
		return out;
	}
}

/** Whether a column can be empty: a key's own `nullable:` first, then its field's. */
function canBeEmpty(e: ParsedEntity, column: string): boolean {
	const key = [...e.relationships.values()].find((r) => holdsKey(r) && r.foreignKey === column);
	return key?.nullable ?? e.fields.get(column)?.nullable ?? false;
}

/**
 * Whether a partial unique's predicate leaves every draft out: it says one of the version's times IS NOT NULL (a draft
 * has none of them), with no OR to let one in.
 */
function keepsDraftsOut(where: string): boolean {
	const times = VERSION_COLUMNS.filter((c) => c.kind === 'instant').map((c) => c.name);
	return new RegExp(`\\b(${times.join('|')})\\s+is\\s+not\\s+null\\b`, 'i').test(where) && !/\bor\b/i.test(where);
}

/** `'x' is a version` / `'x' is under the version 'y'`. */
const underWords = (tree: VersionTreeFacts, name: string): string => (name === tree.version ? 'is a version' : `is under the version '${tree.version}'`);
/** `refused on a version` / `refused under the version 'y'`. */
const inWords = (tree: VersionTreeFacts, name: string): string => (name === tree.version ? 'on a version' : `under the version '${tree.version}'`);

/** What the owner already calls `live_version`, or `null`. Keyed as the relations manifest keys them (camelCase). */
function liveVersionTakenBy(owner: ParsedEntity, entities: readonly ParsedEntity[]): string | null {
	const key = camelCase(LIVE_VERSION);
	for (const r of owner.relationships.values()) if (camelCase(r.name) === key) return `relationship '${r.name}'`;
	for (const role of owner.roles?.keys() ?? []) if (camelCase(role) === key) return `role '${role}'`;
	if (owner.inherits && familyRelationKey(owner.inherits.base) === key) return 'its base';
	for (const e of entities) {
		if (e.inherits?.base === owner.name && familyRelationKey(e.name) === key) return `its child '${e.name}'`;
		for (const r of e.relationships.values()) {
			if (ownsTarget(r) && r.target === owner.name && camelCase(r.inverse ?? '') === key) return `the inverse of '${e.name}.${r.name}'`;
		}
	}
	return null;
}
