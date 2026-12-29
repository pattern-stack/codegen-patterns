/**
 * What a read shows besides the entity it is asked of (ACCESS-2c-1, ADR-049 §3).
 *
 * The check is on the entity that was asked for. Related data comes through that entity's own edges, and the include
 * list is the author's, so none of it is asked about again. The table would mislead without saying so: a role with no
 * `contact.read` still sees contacts through `GET /invoices?include=contact`. This lists what each `read` shows of
 * entities that have a permission of their own, and which roles see more that way than they may read.
 *
 * A part is not listed: it has its owner's permission, unless it has a `read` of its own.
 */

import { holdsKey, ownsTarget } from '../../schema/relationship-kinds.js';
import { customFieldSetOf } from '../../schema/custom-fields.js';
import { inheritsOf } from '../../schema/inheritance.js';
import { deriveRoleRelationships } from '../../roles/derive.js';
import { buildRelationGraph, junctionIdentity } from '../../emitters/relations/build-graph.js';
import { buildIncludeAllowlists } from '../../emitters/relations/build-includes.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { ProjectApiSurface } from '../api/types.js';
import { EAV_FIELD_VALUE_ENTITY } from '../wiring/classes.js';
import { readPermissionsOf } from './catalog.js';
import { permissionName, requirementsFor } from './requirements.js';
import type { AccessTable, AlsoShown, PermissionCatalog } from './types.js';

export interface AlsoShownInput {
	relations: RelationsEmitContext;
	surface: ProjectApiSurface;
	catalog: PermissionCatalog;
	table: AccessTable;
}

export function deriveAlsoShown({ relations, surface, catalog, table }: AlsoShownInput): AlsoShown[] {
	/** permission → entity shown → every way it is shown. */
	const shown = new Map<string, Map<string, string[]>>();
	const show = (asked: string, entity: string, how: string) => {
		const asks = readPermissionsOf(catalog, asked);
		if (readPermissionsOf(catalog, entity).every((p) => asks.includes(p))) return;
		// Where a read asks for two, the entity's own is the one that says what it is for.
		const permission = asks.at(-1)!;
		const entities = shown.get(permission) ?? new Map<string, string[]>();
		const ways = entities.get(entity) ?? [];
		if (!ways.includes(how)) entities.set(entity, [...ways, how]);
		shown.set(permission, entities);
	};
	const requirements = requirementsFor(relations.definitions.values());
	const isEntity = (name: string | undefined): name is string => name !== undefined && relations.definitions.has(name);
	const customFields = customFieldSetOf(relations.definitions.values());

	for (const { name } of relations.entities) {
		const definition = relations.definitions.get(name)!;
		// `detailed`, what a read by id returns: each entity it refers to, and each single role's actor, as a reference. A
		// part's come with its owner, whose `detailed` has the part in full.
		const owner = Object.values(definition.relationships ?? {}).find((r) => ownsTarget(r))?.target;
		// Read by its owner's permission, it is said to be the owner's; one with a `read` of its own shows the owner too.
		const of = owner === undefined || readPermissionsOf(catalog, name).includes(permissionName(name, 'read')) ? '' : ` of its ${name}`;
		for (const [key, r] of Object.entries({ ...(definition.relationships ?? {}), ...deriveRoleRelationships(definition.roles ?? undefined) })) {
			if (!holdsKey(r) || !isEntity(r.target)) continue;
			show(name, r.target, `the ${key}${of}, as a reference`);
		}
		for (const kind of requirements.kindsAsked(name, 'read')) show(name, kind.name, `${name}'s own columns of each`);
		// Its answers hold them by key, and `custom-fields` lists every one the workspace has (FIELDS-2).
		if (definition.custom_fields !== undefined && customFields !== null) {
			show(name, customFields.definitions.entity.name, `the custom fields${of || ` a ${name} may have`}, by key, type and label`);
			if (isEntity(customFields.option?.entity.name)) show(name, customFields.option!.entity.name, 'their options');
		}
		const base = inheritsOf(definition)?.base;
		if (isEntity(base)) show(name, base, "its base's columns");
		// Its service takes the record's type and id, and asks nothing about the record (FIELDS-1 replaces it). The other way round there is
		// nothing to say: a read of the record with its fields asks for the fields' `read` as well.
		if (definition.eav === true && isEntity(EAV_FIELD_VALUE_ENTITY)) show(EAV_FIELD_VALUE_ENTITY, name, `any ${name}'s custom fields, by its id`);
		for (const method of surface.entities[name]!.service.methods) {
			if (method.kind !== 'junction_list' || !method.delegatesTo) continue;
			const ends = relations.junctions.find((j) => junctionIdentity(j).name === method.delegatesTo!.entity)?.between ?? [];
			// A self-link shows the entity itself, which is the permission asked for.
			for (const other of ends) if (other !== name && isEntity(other)) show(name, other, method.name);
		}
	}
	// A link's own service lists from both ends, also from one whose service has no such list (`expose_on_parent`).
	for (const junction of relations.junctions) {
		const { name } = junctionIdentity(junction);
		for (const [end, other] of [junction.between, [...junction.between].reverse()] as [string, string][]) {
			const listed = surface.entities[end]?.service.methods.some((m) => m.kind === 'junction_list' && m.delegatesTo?.entity === name);
			if (end !== other && !listed && isEntity(end) && isEntity(other)) show(end, other, `${name}'s own listAssoc`);
		}
	}

	const graph = buildRelationGraph(relations);
	const entityByTable = new Map(relations.entities.map((e) => [e.plural, e.name]));
	const edges = new Map(graph.tables.map(({ table: t, edges: list }) => [t, new Map(list.map((e) => [e.key, e.targetTable]))]));
	for (const allowed of buildIncludeAllowlists(relations, graph)) {
		for (const { path } of allowed.routes.flatMap((r) => r.paths)) {
			let at: string | undefined = allowed.table;
			for (const key of path.split('.')) at = at === undefined ? undefined : edges.get(at)?.get(key);
			const entity = at === undefined ? undefined : entityByTable.get(at);
			if (isEntity(entity)) show(allowed.entity, entity, `?include=${path}`);
		}
	}

	const holds = new Set(table.ticks.map((t) => `${t.role}\n${t.permission}`));
	return catalog.permissions.flatMap(({ name: permission }) => {
		const entities = shown.get(permission);
		if (entities === undefined) return [];
		const shows = [...entities].map(([entity, ways]) => ({ entity, ways })).sort((a, b) => a.entity.localeCompare(b.entity));
		return [
			{
				permission,
				shows,
				beyond: table.roles.flatMap((role) => {
					if (!holds.has(`${role.name}\n${permission}`)) return [];
					const more = shows.map((s) => s.entity).filter((e) => !readPermissionsOf(catalog, e).every((p) => holds.has(`${role.name}\n${p}`)));
					return more.length === 0 ? [] : [{ role: role.name, entities: more }];
				}),
			},
		];
	});
}
