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
import { familyRelationKey } from '../schema/inheritance.js';
import { holdsKey, ownsTarget } from '../schema/relationship-kinds.js';
import { memberTenantColumn, tenantLine } from '../schema/tenancy.js';
import { followedParts, ownerName } from './scope-steps.js';

export interface ValidatePartsOptions {
	/** The project's `tenancy.column`, resolved by the caller through `TenancyConfigSchema` (the one owner of the default). */
	tenancyColumn: string;
	/** The set's definitions, as loaded: `ParsedEntity` doesn't say which columns a table has. */
	definitions: readonly EntityDefinition[];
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
		if (ownerTenant !== partTenant) {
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
		for (const o of owner.relationships.values()) taken.set(camelCase(o.name), `relationship '${o.name}'`);
		for (const role of owner.roles?.keys() ?? []) taken.set(camelCase(role), `role '${role}'`);
		if (owner.inherits) taken.set(familyRelationKey(owner.inherits.base), `its base '${owner.inherits.base}'`);
		for (const e of entities) {
			if (e.inherits?.base === owner.name) taken.set(familyRelationKey(e.name), `its child '${e.name}'`);
			if (e === part) continue;
			for (const r of partsOfEntity(e)) {
				if (r.target === owner.name) taken.set(camelCase(r.inverse ?? ''), `the parts '${e.name}' (inverse '${r.inverse}')`);
			}
		}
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
	return issues;
}
