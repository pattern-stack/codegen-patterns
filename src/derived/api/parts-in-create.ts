/**
 * Which parts an owner's create takes (PART-4, ADR-046): derived once, each yes and no with the line of the YAML behind
 * it. The part's `createWithOwner` is printed from it, and every way in that takes parts in a create reads it.
 *
 * A part is taken, over a way in, when no gate below refuses it: its rows come with a whole read of the owner, both ends
 * have a create, neither has the old custom fields (`eav: true`), and both are open to that way.
 *
 * Pure, and hygen-safe (reached from `entity-locals.js`).
 */

import { camelCase } from '../../config/file-naming.js';
import { WAYS_IN_NAMES, type WayIn } from '../../schema/expose.js';
import { discriminatorKindsOf, inheritanceChildrenOf, inheritsOf, type InheritanceChild } from '../../schema/inheritance.js';
import { partsOf } from '../../schema/parts.js';
import { ownsTarget, readWithOwner } from '../../schema/relationship-kinds.js';
import type { TenancyEntityInput } from '../../schema/tenancy.js';
import { userColumnOf } from '../../schema/user-column.js';
import { ownTenantColumn, type EntityTableDefinition } from '../tables/entity.js';
import { createDisabledBy, writesDisabledBy, type EntityDefinitionInput } from './entity.js';
import { exposure } from './exposure.js';
import type { PartInCreate, YamlPath, YamlRef } from './types.js';

/** One end of a part's edge: the entity, and what the rest of the set says about it. */
interface CreateEnd {
	readonly definition: EntityDefinitionInput;
	readonly inheritanceChildren: readonly InheritanceChild[];
	readonly discriminatorKinds: readonly string[] | null;
	/** The property its tenant is in, a kind's being its base's; `null` when it is not tenant-scoped. */
	readonly tenantProp: string | null;
	/** The property its row's user is in, likewise; `null` when its rows belong to no user. */
	readonly userProp: string | null;
}

/** The whole set, and the project's `tenancy.column`. */
export interface CreateSet {
	readonly definitions: readonly EntityDefinitionInput[];
	readonly tenancyColumn: string;
}

function endOf(name: string, { definitions, tenancyColumn }: CreateSet): CreateEnd {
	const byName = (of: string): EntityDefinitionInput => {
		const found = definitions.find((d) => d.entity.name === of);
		if (found === undefined) throw new Error(`[codegen] '${of}' is an end of a part's edge, and the set has no such entity.`);
		return found;
	};
	const definition = byName(name);
	const base = inheritsOf(definition)?.base;
	const tenant = ownTenantColumn({
		definition: definition as unknown as EntityTableDefinition,
		definitionOf: (of) => byName(of) as unknown as EntityTableDefinition,
		tenancyColumn,
	});
	return {
		definition,
		inheritanceChildren: inheritanceChildrenOf(name, definitions),
		discriminatorKinds: discriminatorKindsOf(definition, definitions),
		tenantProp: tenant === null ? null : camelCase(tenant),
		userProp: userColumnOf((base === undefined ? definition : byName(base)) as unknown as TenancyEntityInput)?.prop ?? null,
	};
}

/** A line that keeps a part out of its owner's create over every way, or `null`. */
type Gate = (owner: CreateEnd, part: CreateEnd, relationship: string) => YamlRef | null;

const lineOf = (end: CreateEnd, path: YamlPath): YamlRef => ({ doc: { kind: 'entity', name: end.definition.entity.name }, path });

/** The line that leaves an entity without a create, or `null`. */
function noCreate(end: CreateEnd): YamlRef | null {
	const { entity, generate } = end.definition;
	const path = writesDisabledBy({ entity, generate }) ?? createDisabledBy(end.definition, end.inheritanceChildren, end.discriminatorKinds);
	return path === null ? null : lineOf(end, path);
}

const GATES: readonly Gate[] = [
	// A version is left out of its owner's whole read, and so out of its create.
	(_owner, part, relationship) =>
		readWithOwner(part.definition.relationships![relationship]!) ? null : lineOf(part, ['relationships', relationship, 'type']),
	// Rows that are only ever added don't come with their owner either.
	(_owner, part) => (part.definition.insert_only === true ? lineOf(part, ['insert_only']) : null),
	(owner, part) => noCreate(owner) ?? noCreate(part),
	// `eav: true`: the create use case writes the custom fields itself.
	(owner, part) => (owner.definition.eav === true ? lineOf(owner, ['eav']) : part.definition.eav === true ? lineOf(part, ['eav']) : null),
];

function derive(owner: CreateEnd, part: CreateEnd, relationship: string): PartInCreate {
	const edge = part.definition.relationships![relationship]!;
	const closed = GATES.reduce<YamlRef | null>((at, gate) => at ?? gate(owner, part, relationship), null);
	const open = lineOf(part, ['relationships', relationship]);
	const over = (way: WayIn): PartInCreate['ways'][WayIn] => {
		if (closed !== null) return { taken: false, at: closed };
		for (const end of [owner, part]) {
			const answer = exposure(end.definition, way);
			if (!answer.exposed) return { taken: false, at: lineOf(end, answer.at) };
		}
		return { taken: true, at: open };
	};
	// P5: a part's tenant column is its owner's.
	return {
		owner: owner.definition.entity.name,
		part: part.definition.entity.name,
		relationship,
		inverse: edge.inverse ?? '',
		keyProperty: camelCase(edge.foreign_key ?? ''),
		tenantProperty: part.tenantProp,
		// A part with a user of its own gets its owner's, when the owner has one to give.
		userProperty: owner.userProp !== null ? part.userProp : null,
		ways: Object.fromEntries(WAYS_IN_NAMES.map((way) => [way, over(way)])) as PartInCreate['ways'],
	};
}

/**
 * The entity's place in its owner's create, or `null` when it is no part. P1 holds a part to one owner, and P2 to one
 * that is in the set.
 */
export function inOwnersCreate(entity: string, set: CreateSet): PartInCreate | null {
	const definition = set.definitions.find((d) => d.entity.name === entity);
	const edge = Object.entries(definition?.relationships ?? {}).find(([, rel]) => ownsTarget(rel));
	if (edge === undefined) return null;
	return derive(endOf(edge[1].target, set), endOf(entity, set), edge[0]);
}

/** Every part of an owner, taken or not, sorted as `partsOf` sorts them; a kind's base's parts after its own. */
export function partsInCreate(owner: string, set: CreateSet): PartInCreate[] {
	const create = endOf(owner, set);
	const own = partsOf(owner, set.definitions).map((part) => derive(create, endOf(part.name, set), part.relationship));
	const base = inheritsOf(create.definition)?.base;
	if (base === undefined) return own;
	// A base's part is not taken in a kind's create: its `createWithOwner` asks what creating the base asks, and takes a
	// row the base's own create made.
	const at = lineOf(create, ['inherits']);
	const closed = Object.fromEntries(WAYS_IN_NAMES.map((way) => [way, { taken: false, at }])) as PartInCreate['ways'];
	const inherited = partsOf(base, set.definitions).map((part) => ({
		...derive(endOf(base, set), endOf(part.name, set), part.relationship),
		owner,
		ways: closed,
	}));
	return [...own, ...inherited];
}

/** Whether any way in takes the part. */
export function takenByAWayIn(part: PartInCreate): boolean {
	return Object.values(part.ways).some((way) => way.taken);
}
