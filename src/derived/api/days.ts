/**
 * Where a result holds a day with no time (a `date` column), per table: the table's own columns
 * (`entityTableColumns`), and the relations that lead to a table with one. A way in with no transport of its own for dates (tRPC, MCP) sends such a field as
 * `2027-03-12`, and `runtime/days.ts` finds it by this map. The relations are REL-1's edges, so a relation added by an
 * include is covered. Only the tables that hold a day, or lead to one, are in it.
 *
 * CLI-only, like `project.ts`: not in `package.json` `files`.
 */
import type { DayMap } from '../../../runtime/days.js';
import { camelCase } from '../../config/file-naming.js';
import { buildRelationGraph, junctionIdentity } from '../../emitters/relations/build-graph.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import { inheritsOf } from '../../schema/inheritance.js';
import { entityTableColumns, type DefinitionOf, type EntityTableDefinition } from '../tables/entity.js';

export function deriveDays(relations: RelationsEmitContext): DayMap {
	const definitionOf: DefinitionOf = (name, why) => {
		const found = relations.definitions.get(name);
		if (!found) throw new Error(`[codegen] days: ${why}: '${name}' has no entity YAML.`);
		return found;
	};
	// The table's own columns, so one no field declares is found too: a day a `match:` copies from its target.
	const daysOf = (definition: EntityTableDefinition): string[] =>
		entityTableColumns({ definition, definitionOf, tenancyColumn: relations.tenancyColumn, behaviorsTimezone: true })
			.filter((column) => column.kind === 'date')
			.map((column) => column.prop);

	const own = new Map<string, string[]>();
	for (const definition of relations.definitions.values()) {
		// A family child reads flat: its base's columns are on its own row.
		const base = inheritsOf(definition)?.base;
		const inherited = base === undefined ? [] : daysOf(definitionOf(base, `'${definition.entity.name}' inherits it`));
		own.set(definition.entity.plural, [...new Set([...inherited, ...daysOf(definition)])]);
	}
	for (const junction of relations.junctions) {
		const days = Object.entries(junction.fields ?? {}).flatMap(([name, field]) => (field.type === 'date' ? [camelCase(name)] : []));
		own.set(junctionIdentity(junction).plural, days);
	}

	const edges = new Map(buildRelationGraph(relations).tables.map((t) => [t.table, t.edges]));
	const holds = new Set([...own].filter(([, days]) => days.length > 0).map(([table]) => table));
	for (let grew = true; grew; ) {
		grew = false;
		for (const [table, list] of edges) {
			if (holds.has(table) || !list.some((e) => holds.has(e.targetTable))) continue;
			holds.add(table);
			grew = true;
		}
	}
	return Object.fromEntries(
		[...holds].sort().map((table) => [
			table,
			{
				days: own.get(table) ?? [],
				relations: Object.fromEntries((edges.get(table) ?? []).filter((e) => holds.has(e.targetTable)).map((e) => [e.key, e.targetTable])),
			},
		]),
	);
}
