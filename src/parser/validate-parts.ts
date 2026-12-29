/**
 * Parts cross-validator (ADR-048 §2, PART-1). Every rule reads two entities — a part against its owner — so it runs
 * over the whole parsed set, beside `validate-inheritance.ts`. The rules that read one file (a `part_of` writes no
 * `nullable`, `on_delete` or `through`, and names its `inverse`) are the schema's (`entity-definition.schema.ts`).
 *
 *   P1  at most one `part_of` per entity
 *   P2  the owner is in the set and is not the part itself
 *   P3  no cycle through `part_of` (chains are fine), nor through a family: a base row is in scope only while its child's
 *       owner is (FAM-2), so a base stands between its children's owners and its own parts
 *   P4  a part's `context:` is its owner's (both absent, or the same value)
 *   P5  a part is `tenant_scoped` exactly when its owner is, on the same column
 *   P6  the owner declares no `has_many` / `has_one` onto the part over the part's key: `inverse` already is that edge
 *   P7  `inverse` names no relation the owner already has, and no column of its table or its base's: Drizzle refuses the
 *       manifest at startup when a relation has a column's name
 *   P8  a reference between two rows one delete of an owner takes can't stop it: where the row that refers can sit a step or
 *       more below the row it names, `on_delete` is `cascade` or `set_null` (under a version, `validate-versions.ts` has the rule).
 *       A part may refer to another row of its own owner's kind: a delete of that owner that takes no other row of that kind
 *       doesn't count. Nor does a delete of an owner with `soft_delete`, unless a written cascade from above deletes its rows
 *
 * That a part's key can be held to its owner's tenant is every reference's rule (`validate-references.ts`).
 *
 * Pure: it never throws and returns issues; the CLI surfaces them. Every message names the part, the owner and the key.
 */

import type { AnalysisIssue, ParsedEntity, ParsedRelationship } from '../analyzer/types.js';
import { camelCase } from '../config/file-naming.js';
import { entityTableColumns, type DefinitionOf, type EntityTableDefinition } from '../derived/tables/entity.js';
import { withCustomFieldColumns } from '../schema/custom-fields.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { resolvedBehaviorNames } from '../patterns/implied-behaviors.js';
import { cascadeSteps, deepestUnder, levelsUnder } from '../derived/cascades/index.js';
import { familyRelationKey } from '../schema/inheritance.js';
import { holdsKey, ownsTarget } from '../schema/relationship-kinds.js';
import { memberTenantColumn, tenantLine } from '../schema/tenancy.js';
import type { ProjectTenant } from '../schema/tenant-entity.js';
import { versionTreesOf } from '../schema/versions.js';
import { followedParts, ownerName } from './scope-steps.js';
import { versionDefinitionOf } from './validate-versions.js';

export interface ValidatePartsOptions extends ProjectTenant {
	/** The set's definitions, as loaded: `ParsedEntity` doesn't say which columns a table has. */
	readonly definitions: readonly EntityDefinition[];
}

/**
 * The chain from `part` back to itself, or `null` (P3). Each step goes from a part to its owner, and on to a part whose owner
 * that one's scope follows (`followedParts`): itself, its base, or a child.
 */
function cycleThrough(part: ParsedEntity, byName: ReadonlyMap<string, ParsedEntity>, all: readonly ParsedEntity[]): string[] | null {
	const seen = new Set<string>();
	const walk = (from: ParsedEntity, path: string[]): string[] | null => {
		const owner = byName.get(ownerName(from) ?? '');
		if (owner === undefined) return null;
		for (const next of followedParts(owner, all)) {
			const way = [...path, owner.name, ...(next === owner ? [] : [next.name])];
			if (next === part) return way;
			if (seen.has(next.name)) continue;
			seen.add(next.name);
			const found = walk(next, way);
			if (found !== null) return found;
		}
		return null;
	};
	return walk(part, [part.name]);
}

/**
 * The names of an entity's columns, by the name the code reads each under (`entityTableColumns`). Empty when the columns
 * can't be derived (a base or a `match:` target that isn't there): inheritance's, tenancy's or the references' rules say
 * why, and nothing is generated.
 */
function columnsOf(definition: EntityDefinition | undefined, definitionOf: DefinitionOf, tenancyColumn: string): string[] {
	if (definition === undefined) return [];
	try {
		// A time column's zone names no column, so the project's setting is not asked for.
		return entityTableColumns({ definition, definitionOf, tenancyColumn, behaviorsTimezone: true }).map((c) => c.prop);
	} catch {
		return [];
	}
}

/** A key from one row to another that the database holds on to: `restrict` or `no_action`. */
export interface HeldReference {
	/** The relationship's, the role's or the field's name. */
	readonly name: string;
	readonly target: ParsedEntity;
	/** Where the YAML writes it, under the entity: `relationships.order_line`. */
	readonly at: string;
	/** The YAML writes the `on_delete:`, so holding on is the author's word. */
	readonly written: boolean;
	/** A key under `fields:`, which has no `on_delete:`. */
	readonly ofAField: boolean;
	/** What can stop the delete, and what to write. */
	readonly says: (both: string) => string;
}

/** The entity's references that can refuse a delete of what they name. A part's owner edge is always `cascade`. */
export function heldReferences(entity: ParsedEntity, all: readonly ParsedEntity[], byName: ReadonlyMap<string, ParsedEntity>): HeldReference[] {
	const out: HeldReference[] = [];
	// `optional`: the column can be emptied, so `set_null` is a second choice.
	const choices = (target: ParsedEntity, cascade: string, optional: boolean, setNull: string): string =>
		`${cascade}: deleting ${a(target.name)} then deletes the '${entity.name}' rows that name it.` +
		(optional ? ` Or ${setNull}: they stay, without it.` : '');
	// A relation can't have a column's name, so a key that doesn't end in `_id` is given its target's.
	const taken = relationKeysOf(entity, all);
	// Each name given out is taken for the keys after it: the author may write them all.
	const relationName = (column: string, target: string): string => {
		let name = [column.replace(/_id$/, ''), target, `${target}_ref`].find((n) => !taken.has(camelCase(n)));
		for (let n = 2; name === undefined; n++) if (!taken.has(camelCase(`${target}_ref_${n}`))) name = `${target}_ref_${n}`;
		taken.set(camelCase(name), `the advised relationship for '${column}'`);
		return name;
	};
	const optionalColumn = (column: string, declared: boolean | undefined): boolean => entity.fields.get(column)?.nullable ?? declared === true;

	const keyed = new Set<string>();
	for (const rel of entity.relationships.values()) {
		if (!holdsKey(rel)) continue;
		keyed.add(rel.foreignKey);
		const target = byName.get(rel.target);
		if (ownsTarget(rel) || target === undefined || (rel.onDelete !== 'restrict' && rel.onDelete !== 'no_action')) continue;
		const cascade = rel.crossTenant ? "Remove 'cross_tenant: true' and write 'on_delete: cascade'" : "Write 'on_delete: cascade'";
		const setNull = rel.nullable === true ? "'on_delete: set_null'" : "'on_delete: set_null' with 'nullable: true'";
		out.push({
			name: rel.name,
			target,
			at: rel.role === undefined ? `relationships.${rel.name}` : `roles.${rel.role}`,
			written: rel.onDeleteWritten === true,
			ofAField: false,
			// With `match:` the key can't be emptied (the match rule refuses `set_null`).
			says: (both) =>
				`${both}, and this '${rel.onDelete}' can stop it. ` +
				choices(target, cascade, rel.match === undefined && optionalColumn(rel.foreignKey, rel.nullable), setNull),
		});
	}
	for (const field of entity.fields.values()) {
		const key = field.foreignKey;
		if (key === undefined || keyed.has(field.name)) continue;
		const target = all.find((t) => t.table === key.table || t.plural === key.table);
		if (target === undefined) continue;
		const name = relationName(field.name, target.name);
		const line = (onDelete: string) => `'${name}: { type: belongs_to, target: ${target.name}, foreign_key: ${field.name}, ${onDelete} }'`;
		out.push({
			name: field.name,
			target,
			at: `fields.${field.name}.foreign_key`,
			written: false,
			ofAField: true,
			says: (both) =>
				`${both}, and this key can stop it. A key under 'fields:' has no 'on_delete': declare it under 'relationships:'. ` +
				choices(target, `Write ${line('on_delete: cascade')}`, field.nullable, line('on_delete: set_null, nullable: true')),
		});
	}
	return out;
}

/** The relation keys an entity has, as the manifest keys them (camelCase), its columns' among them. */
function relationKeysOf(entity: ParsedEntity, all: readonly ParsedEntity[], without?: ParsedEntity): Map<string, string> {
	const taken = new Map<string, string>();
	for (const field of entity.fields.values()) taken.set(camelCase(field.name), `field '${field.name}'`);
	for (const rel of entity.relationships.values()) taken.set(camelCase(rel.name), `relationship '${rel.name}'`);
	for (const role of entity.roles?.keys() ?? []) taken.set(camelCase(role), `role '${role}'`);
	if (entity.inherits) taken.set(familyRelationKey(entity.inherits.base), `its base '${entity.inherits.base}'`);
	for (const e of all) {
		if (e.inherits?.base === entity.name) taken.set(familyRelationKey(e.name), `its child '${e.name}'`);
		if (e === without) continue;
		for (const r of e.relationships.values()) {
			if (ownsTarget(r) && r.target === entity.name) taken.set(camelCase(r.inverse ?? ''), `the parts '${e.name}' (inverse '${r.inverse}')`);
		}
	}
	return taken;
}

const a = (name: string): string => `${/^[aeiou]/.test(name) ? 'an' : 'a'} '${name}'`;

/**
 * P8. One delete of an owner takes the rows under it in steps, and Postgres checks a `restrict` or `no_action` key when the
 * step that takes the named row is done. A row a whole step further down may still be there then: the delete is refused,
 * always from two steps down, and from one step down by the order the two keys were created in, which a dump and restore
 * changes. So the row that refers is taken at its latest, by ownership alone (`deepestUnder`: a written cascade may name a
 * row outside the delete), and the row it names at its soonest (`levelsUnder`).
 *
 * A delete of X doesn't count against a part's reference to X, where the part's own `part_of` names X (or its base's, for a
 * kind with none) and the delete takes no other row of X's family. A task's dependency names another task, and a task others
 * depend on should not be deleted. One that names its own owner does stop that owner's delete; that is accepted. Where the
 * owner and the named entity are one and the same kind, the delete counts only if it takes more of that kind or of the base:
 * an album takes its photos, which are items, but no other album.
 *
 * Nor does a delete that starts at an entity with `soft_delete`: that row isn't deleted by its own delete. A written
 * cascade from above does delete it, so it counts where such a cascade names a row that can be deleted for real.
 */
function referencesThatStopADelete(
	entities: readonly ParsedEntity[],
	byName: ReadonlyMap<string, ParsedEntity>,
): Array<{ entity: ParsedEntity; field: string; message: string }> {
	const definitions = entities.map(versionDefinitionOf);
	const steps = cascadeSteps(definitions);
	// The same walk over what a row is made of, its parts and its two halves in a family: whose rows are "of one owner".
	const ownership = cascadeSteps(
		definitions.map((def) => ({
			...def,
			relationships: Object.fromEntries(Object.entries(def.relationships ?? {}).filter(([, rel]) => ownsTarget(rel))),
		})),
	);
	// Under a version every such reference has a stricter rule of its own, and one message.
	const versioned = new Set(versionTreesOf(definitions).flatMap((tree) => [tree.version, ...tree.parts.map((p) => p.entity)]));
	const familyOf = (name: string): string => byName.get(name)?.inherits?.base ?? name;
	// A family's lifecycle is its base's.
	const softDeleted = (name: string): boolean => {
		const e = byName.get(familyOf(name));
		return e !== undefined && resolvedBehaviorNames(e.behaviors, { pattern: e.pattern, patterns: e.patterns }).includes('soft_delete');
	};
	// What the keys of `name`, its base's and its kinds' name, where deleting that takes the row: a written cascade, and with
	// `parts` a `part_of` too.
	const above = (name: string, parts: boolean): string[] =>
		entities
			.filter((e) => e.name === name || e.name === familyOf(name) || e.inherits?.base === name)
			.flatMap((e) => [...e.relationships.values()])
			.filter((rel) => holdsKey(rel) && (ownsTarget(rel) ? parts : rel.onDelete === 'cascade'))
			.map((rel) => rel.target);
	// Whether a row of `name` can be deleted for real, by its own delete or by one above it.
	const deletable = (name: string, seen: Set<string>): boolean => {
		if (!softDeleted(name)) return true;
		if (seen.has(name)) return false;
		seen.add(name);
		return above(name, true).some((target) => deletable(target, seen));
	};

	// A base's row is one kind's, so its delete is asked without its kinds and then kind by kind: two kinds' parts never
	// go with one row.
	const owners = new Set(entities.map((e) => ownerName(e)).filter((name) => name !== undefined));
	const deletes = [...owners]
		.flatMap((owner) => {
			const alone = (all: typeof steps) =>
				new Map([...all].map(([from, out]) => [from, from === owner ? out.filter((step) => step.key !== 'id') : out]));
			return [
				{ owner, start: owner, ofKind: false, own: alone(ownership), all: alone(steps) },
				...entities
					.filter((e) => e.inherits?.base === owner)
					.map((kind) => ({ owner, start: kind.name, ofKind: true, own: ownership, all: steps })),
			];
		})
		// The owner of a part is asked itself; a written cascade isn't.
		.filter(({ start }) => !softDeleted(start) || above(start, false).some((target) => deletable(target, new Set([start]))))
		.map(({ owner, start, ofKind, own, all }) => {
			const rows = deepestUnder(start, own);
			// Whether this delete takes a part that is `counted`: then it takes rows of it besides the one deleted.
			const takesMore = (counted: (entity: string) => boolean) =>
				[...own].some(([from, out]) => rows.has(from) && out.some((step) => step.key !== 'id' && counted(step.to)));
			return { owner, ofKind, rows, takesMore, levels: levelsUnder(start, all) };
		})
		// The lowest owner first: it has the fewest rows under it, and a kind that owns parts stands below its base.
		.sort((x, y) => x.rows.size - y.rows.size || Number(x.ofKind) - Number(y.ofKind) || x.owner.localeCompare(y.owner));

	return entities
		.filter((e) => !versioned.has(e.name))
		.flatMap((entity) =>
			heldReferences(entity, entities, byName).flatMap((ref) => {
				const family = familyOf(ref.target.name);
				const base = byName.get(entity.inherits?.base ?? '');
				const direct = ownerName(entity) ?? (base === undefined ? undefined : ownerName(base));
				// The reference names another row of the direct owner's kind.
				const toOwnersKind = direct !== undefined && familyOf(direct) === family;
				// The owner's own kind: other kinds of the family are not more of it.
				const oneKind = direct === ref.target.name && ref.target.inherits !== undefined;
				const more = (to: string) => (oneKind ? to === direct || to === family : familyOf(to) === family);
				const stopped = deletes.find(
					({ owner, rows, takesMore, levels }) =>
						!(toOwnersKind && familyOf(owner) === family && !takesMore(more)) &&
						rows.has(entity.name) &&
						rows.has(ref.target.name) &&
						rows.get(entity.name)! - levels.get(ref.target.name)! >= 1,
				);
				if (stopped === undefined) return [];
				const message = `P8 — '${entity.name}.${ref.at}': ${ref.says(`deleting ${a(stopped.owner)} deletes both rows`)}`;
				return [{ entity, field: ref.name, message }];
			}),
		);
}

export function validateParts(entities: ParsedEntity[], options: ValidatePartsOptions): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];
	const byName = new Map(entities.map((e) => [e.name, e]));
	const definitions = new Map(options.definitions.map((d) => [d.entity.name, withCustomFieldColumns(d, options.definitions)]));
	const definitionOf: DefinitionOf = (name, why): EntityTableDefinition => {
		const found = definitions.get(name);
		if (found === undefined) throw new Error(`[codegen] ${why}: there is no entity '${name}' in the set.`);
		return found;
	};

	const error = (entity: ParsedEntity, type: string, message: string, field?: string): void => {
		issues.push({
			severity: 'error',
			type,
			entity: entity.name,
			...(field !== undefined ? { field } : {}),
			message,
			path: entity.sourcePath,
		});
	};

	const partsOfEntity = (e: ParsedEntity): ParsedRelationship[] => [...e.relationships.values()].filter((r) => ownsTarget(r));

	const tenantColumnOf = (e: ParsedEntity): string | null =>
		memberTenantColumn(e.tenantScoped, e.inherits ? byName.get(e.inherits.base)?.tenantScoped : undefined, options.tenancyColumn);

	for (const part of entities) {
		const owned = partsOfEntity(part);
		if (owned.length === 0) continue;

		// P1
		if (owned.length > 1) {
			error(
				part,
				'part_of_two_owners',
				`P1 — '${part.name}' is 'part_of' ${owned.map((r) => `'${r.target}' (relationship '${r.name}')`).join(' and ')}. ` +
					'A part has exactly one owner. A thing with two is its own entity, or a link that is a part of one side and refers to the other.',
				owned[1]!.name,
			);
			continue;
		}
		const rel = owned[0]!;
		const where = `'${part.name}.relationships.${rel.name}' (${rel.type} '${rel.target}', key '${rel.foreignKey}')`;

		// P2
		if (rel.target === part.name) {
			error(part, 'part_of_self', `P2 — ${where} names the entity itself. A part's owner is another entity.`, rel.name);
			continue;
		}
		const owner = byName.get(rel.target);
		if (!owner) {
			error(part, 'part_of_unknown_owner', `P2 — ${where}: there is no entity '${rel.target}' in the set.`, rel.name);
			continue;
		}

		// P3
		const cycle = cycleThrough(part, byName, entities);
		if (cycle !== null) {
			error(
				part,
				'part_of_cycle',
				`P3 — ${where} closes a cycle: ${cycle.join(' → ')}. Parts can have parts, but no chain returns to where it started, ` +
					"through a family either: a base row is read only while its child's owner is. Make one of the edges a 'belongs_to'.",
				rel.name,
			);
		}

		// P4
		if ((part.context ?? null) !== (owner.context ?? null)) {
			error(
				part,
				'part_of_context',
				`P4 — ${where}: a part lives in its owner's context. '${owner.name}' is in ` +
					`${owner.context ? `context '${owner.context}'` : 'no context'}, '${part.name}' in ` +
					`${part.context ? `context '${part.context}'` : 'none'}. Declare ${owner.context ? `'context: ${owner.context}'` : 'no context'} on '${part.name}'.`,
				rel.name,
			);
		}

		// P5
		const ownerTenant = tenantColumnOf(owner);
		const partTenant = tenantColumnOf(part);
		if (owner.name === options.tenantEntity) {
			// TEN-2: the tenant itself has no tenant column. A part that has one is keyed by it, or it could say it is one
			// tenant's and be a part of another; a part without one is read with its owner's row all the same.
			if (partTenant !== null && rel.foreignKey !== partTenant) {
				error(
					part,
					'part_of_tenancy',
					`P5 — ${where}: '${owner.name}' is the tenant itself, so a 'tenant_scoped' part of it is keyed by its tenant column: ` +
						`write 'foreign_key: ${partTenant}', or leave 'tenant_scoped' out: '${part.name}' is read only with its '${owner.name}' anyway.`,
					rel.name,
				);
			}
		} else if (ownerTenant !== partTenant) {
			const say = (col: string | null) => (col === null ? 'not tenant_scoped' : `tenant_scoped on '${col}'`);
			error(
				part,
				'part_of_tenancy',
				`P5 — ${where}: a part shares its owner's tenant. '${owner.name}' is ${say(ownerTenant)}, '${part.name}' is ${say(partTenant)}.` +
					(partTenant === null ? ` Write ${tenantLine(ownerTenant!, options.tenancyColumn)} on '${part.inherits?.base ?? part.name}'.` : ''),
				rel.name,
			);
		}

		// P6
		for (const o of owner.relationships.values()) {
			if (holdsKey(o) || o.target !== part.name || o.foreignKey !== rel.foreignKey) continue;
			error(
				owner,
				'part_of_declared_twice',
				`P6 — '${owner.name}.relationships.${o.name}' (${o.type} '${part.name}' over '${rel.foreignKey}') repeats ${where}, ` +
					`whose 'inverse: ${rel.inverse}' already gives '${owner.name}' that edge. Remove '${o.name}'.`,
				o.name,
			);
		}

		// P7 — what already has a name on the owner: its columns, and its relation keys as the manifest keys them (camelCase).
		const inverseKey = camelCase(rel.inverse ?? '');
		const taken = new Map<string, string>();
		for (const column of columnsOf(definitions.get(owner.name), definitionOf, options.tenancyColumn)) taken.set(column, `a column of '${owner.name}'`);
		if (owner.inherits) {
			const base = owner.inherits.base;
			for (const column of columnsOf(definitions.get(base), definitionOf, options.tenancyColumn)) taken.set(column, `a column of its base '${base}'`);
		}
		for (const [key, what] of relationKeysOf({ ...owner, fields: new Map() }, entities, part)) taken.set(key, what);
		const clash = taken.get(inverseKey);
		if (clash !== undefined) {
			error(
				part,
				'part_of_inverse_taken',
				`P7 — ${where}: 'inverse: ${rel.inverse}' names '${inverseKey}' on '${owner.name}', which is already ${clash}. Name the parts something else.`,
				rel.name,
			);
		}
	}

	// P8
	for (const { entity, field, message } of referencesThatStopADelete(entities, byName)) {
		error(entity, 'part_of_reference_stops_delete', message, field);
	}
	return issues;
}
