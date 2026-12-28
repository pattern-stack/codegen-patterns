/**
 * An entity hidden from a way in can't be read through a neighbour (ADR-051 §2). A read carries the entity's references,
 * its parts in full, and whatever an allowed include names, so a contact read over MCP would carry its account's
 * reference even when the account says `expose: [rest]`. Every entity a read reaches must have every way in the reader
 * has. One with no way in at all (`api: false`) is not reached: the shapes leave it out and the include allowlist refuses
 * a path through it.
 *
 * Checked over the whole set, for the ways in the project generates. What it reads is what the reads themselves are
 * built from: the shapes' edges (`shapeEdges`), the compiled include allowlist over REL-1's graph, and the entities that
 * hold an `eav: true` entity's custom fields (`customFieldEntities`), which its reads and writes with fields go through.
 *
 * In a family the two directions differ. A kind's row carries its base's columns, and they are its own, so a kind may be
 * exposed where its base is not. A base's list, update and delete reach every kind's rows, so a kind hidden where its base
 * is exposed would promise something it does not do: refused (`hiddenKinds`). Not in `package.json` `files`: CLI-only, like `project.ts`.
 */

import { buildRelationGraph } from '../../emitters/relations/build-graph.js';
import { buildIncludeAllowlists } from '../../emitters/relations/build-includes.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import type { WayIn } from '../../schema/expose.js';
import { inheritanceChildrenOf } from '../../schema/inheritance.js';
import { partsOf } from '../../schema/parts.js';
import { isSeenThrough } from '../../schema/people.js';
import { shapeEdges } from '../shapes/index.js';
import { EAV_FIELD_VALUE_ENTITY } from '../wiring/classes.js';
import { exposure, waysInOf } from './exposure.js';

export interface ExposureIssue {
	/** The entity whose YAML to look at first. */
	readonly entity: string;
	readonly message: string;
}

/** One entity a read reaches, and how. */
interface Reached {
	readonly target: string;
	readonly by: string;
	/** It holds the reader's custom fields: a read leaves out a hidden reference, and never these. */
	readonly customFields?: boolean;
}

/**
 * The entities an `eav: true` entity's custom fields are in, those with a YAML: the values', and the one that names each
 * field. `api: false` on them takes away their own ways in and nothing else, since the fields are still their owner's.
 */
export function customFieldEntities(definition: EntityDefinition, byName: ReadonlyMap<string, EntityDefinition>): string[] {
	if (!definition.eav) return [];
	return [EAV_FIELD_VALUE_ENTITY, byName.get(EAV_FIELD_VALUE_ENTITY)?.eav_definition_table].filter(
		(name): name is string => name !== undefined && byName.has(name),
	);
}

/** Everything a set gets wrong about who can be reached how: a way in the project does not generate, a kind its base gives away, the neighbours. */
export function exposureIssues(relations: RelationsEmitContext, generated: readonly WayIn[]): ExposureIssue[] {
	const definitions = [...relations.definitions.values()].sort((a, b) => a.entity.name.localeCompare(b.entity.name));
	return [...notGenerated(definitions, generated), ...hiddenKinds(definitions, generated), ...neighbours(relations, definitions, generated)];
}

/** `expose:` naming a way in the project does not generate: the entity would lose one with nothing said. */
function notGenerated(definitions: readonly EntityDefinition[], generated: readonly WayIn[]): ExposureIssue[] {
	return definitions.flatMap(({ entity: { name, expose } }) => {
		const missing = (expose ?? []).filter((way) => !generated.includes(way));
		if (missing.length === 0) return [];
		return [
			{
				entity: name,
				message:
					`'${name}' says 'expose: [${expose!.join(', ')}]', and this project does not generate ${missing.join(' or ')}. ` +
					`It generates ${generated.length > 0 ? generated.join(', ') : 'no way in'}: name only those, or drop 'expose' for all of them.`,
			},
		];
	});
}

/**
 * A kind hidden from a way in its base is exposed to. One with no way in at all (`api: false`) is not: it says it has no
 * routes of its own, and its rows are still its base's.
 */
function hiddenKinds(definitions: readonly EntityDefinition[], generated: readonly WayIn[]): ExposureIssue[] {
	return definitions.flatMap((base) =>
		inheritanceChildrenOf(base.entity.name, definitions).flatMap(({ name: kind }) => {
			const definition = definitions.find((d) => d.entity.name === kind)!;
			if (waysInOf(definition).length === 0) return [];
			const hidden = waysInOf(base).filter((way) => generated.includes(way) && !exposure(definition, way).exposed);
			if (hidden.length === 0) return [];
			const list = hidden.join(' and ');
			const { name } = base.entity;
			return [
				{
					entity: kind,
					message:
						`'${kind}' is not exposed to ${list}, and its base '${name}' is: listing, changing and deleting a '${name}' there reaches every '${kind}' too. ` +
						`Expose '${kind}' to ${list} too, or leave ${list} out of the 'expose:' of '${name}'.`,
				},
			];
		}),
	);
}

function neighbours(relations: RelationsEmitContext, definitions: readonly EntityDefinition[], generated: readonly WayIn[]): ExposureIssue[] {
	const byName = new Map(definitions.map((d) => [d.entity.name, d]));
	const ways = (name: string): WayIn[] => waysInOf(byName.get(name)!).filter((way) => generated.includes(way));
	const reached = readsReach(relations, definitions, byName);

	return definitions.flatMap((reader) => {
		const name = reader.entity.name;
		const from = ways(name);
		const seen = new Set<string>();
		return (reached.get(name) ?? []).flatMap(({ target, by, customFields }) => {
			const hidden = from.filter((way) => !exposure(byName.get(target)!, way).exposed);
			if (hidden.length === 0 || seen.has(target)) return [];
			seen.add(target);
			const list = hidden.join(' and ');
			const why = `'${target}' is not exposed to ${list}, and '${name}' is: `;
			return [
				{
					entity: target,
					message: customFields
						? `${why}it holds the custom fields that reading and writing '${name}' there goes through (${by}). ` +
							`Expose '${target}' to ${list} too, or leave ${list} out of the 'expose:' of '${name}'.`
						: `${why}reading '${name}' there shows its ${target} (${by}). ` +
							`Expose '${target}' to ${list} too, or hide it everywhere with 'api: false', ${isSeenThrough(byName.get(target)!, (n) => byName.get(n)) ? "and a read shows a person's reference alone" : 'which every read leaves out'}.`,
				},
			];
		});
	});
}

/** For each entity, what its reads reach: what the shapes read by default, its custom fields, then what an allowed include adds. */
function readsReach(
	relations: RelationsEmitContext,
	definitions: readonly EntityDefinition[],
	byName: ReadonlyMap<string, EntityDefinition>,
): Map<string, Reached[]> {
	const visible = (name: string) => byName.has(name) && waysInOf(byName.get(name)!).length > 0;
	/** `detailed`'s edges, and each part's own. `within`: the owners above, so a cycle the parts rules refuse ends here. */
	const shapeReach = (name: string, within: readonly string[]): Reached[] => {
		const isPart = within.length > 0;
		return shapeEdges(byName.get(name)!, partsOf(name, definitions))
			.filter((edge) => visible(edge.target) && !(isPart && edge.owner) && !within.includes(edge.target))
			.flatMap((edge) => [
				{ target: edge.target, by: edge.origin },
				...(edge.kind === 'part' ? shapeReach(edge.target, [...within, name]) : []),
			]);
	};
	// A family child is read flat, with no hop of its own (S6); as a part, it is nested as any part is.
	const reached = new Map(definitions.map((d) => [d.entity.name, d.inherits ? [] : shapeReach(d.entity.name, [])]));

	for (const d of definitions) {
		const targets = customFieldEntities(d, byName).filter(visible);
		reached.get(d.entity.name)!.push(...targets.map((target) => ({ target, by: `${d.entity.name}.eav`, customFields: true })));
	}

	const nameOf = new Map(definitions.map((d) => [d.entity.plural, d.entity.name]));
	for (const { reader, at, path, table } of allowedIncludes(relations)) {
		// A junction's rows are no entity: they have no `expose:` of their own.
		const target = nameOf.get(table);
		if (target !== undefined) reached.get(reader)!.push({ target, by: `${reader}.${at}: '${path}'` });
	}
	return reached;
}

/** One path a caller may ask an entity's read for. */
export interface AllowedInclude {
	/** The entity that is read. */
	readonly reader: string;
	/** Where its YAML allows it: `api.includes.find_by_id`. */
	readonly at: string;
	readonly path: string;
	/** The table the last hop reaches, by its schema export: an entity's `plural`, or a junction's. */
	readonly table: string;
}

/** Every include path the set allows, each prefix of a longer one too, over REL-1's graph. */
export function allowedIncludes(relations: RelationsEmitContext): AllowedInclude[] {
	const graph = buildRelationGraph(relations);
	const edgesOf = new Map(graph.tables.map((t) => [t.table, new Map(t.edges.map((e) => [e.key, e.targetTable]))]));
	return buildIncludeAllowlists(relations, graph).flatMap(({ entity, table: root, routes }) =>
		routes.flatMap(({ route, paths }) =>
			paths.map(({ path }) => {
				let table = root;
				for (const key of path.split('.')) table = edgesOf.get(table)!.get(key)!;
				return { reader: entity, at: `api.includes.${route}`, path, table };
			}),
		),
	);
}
