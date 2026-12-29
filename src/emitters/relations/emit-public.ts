/**
 * `<generated>/public.ts` (HTTP-1, `docs/specs/HTTP-1.md`): `public<Entity>(row)`, what a route gives out of a row and of
 * every related row it holds. One table over the whole set and one file, not a function beside each entity's shapes:
 * the relation graph has cycles, so functions beside each entity would import each other.
 *
 * What is public comes from `outputColumns` alone, and which relations a row may hold from the graph the manifest is
 * printed from. A relation to an entity with no way in (`api: false`) is left out, but for a person's (`seen_through`,
 * PEOPLE-1), which keeps the columns of their reference: the shapes say which (`ShapeHop.exposed`), as they do for a
 * generated answer. An encrypted column is dropped too: no generated answer holds one, since its entity is closed (USER-1).
 */

import { camelCase } from '../../config/file-naming.js';
import { waysInOf } from '../../derived/api/exposure.js';
import { entityClassName } from '../../derived/api/names.js';
import { entityTableColumns } from '../../derived/tables/entity.js';
import { outputColumns } from '../../derived/tables/columns.js';
import { junctionTable } from '../../derived/tables/junction.js';
import { shapesOverSet } from '../../derived/shapes/project.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { inheritsOf } from '../../schema/inheritance.js';
import { isEncrypted } from '../../../runtime/base-classes/encrypted.js';
import { junctionIdentity, type RelationGraph } from './build-graph.js';
import type { RelationsEmitContext } from './types.js';

export const PUBLIC_ROWS_FILE = 'public.ts';

/** The entry a relation to a closed person leads to: their reference alone, whatever columns the row was read with. */
const referenceEntry = (person: string) => `${person}.reference`;

/** One entity's, link's or person's reference's public columns, by prop, and the relations its rows may hold. */
export interface PublicEntry {
	readonly name: string;
	/** Whether it gets a function of its own: every entity does, a link's rows and a reference are reached through another's. */
	readonly entity: boolean;
	readonly columns: readonly string[];
	readonly relations: readonly (readonly [key: string, target: string])[];
}

export function derivePublicRows(ctx: RelationsEmitContext, graph: RelationGraph): PublicEntry[] {
	const { definitions, junctions, tenancyColumn } = ctx;
	const definitionOf = (name: string) => definitions.get(name)!;
	/** The graph's table identifiers: an entity's is its plural, a link's its exported const. */
	const nameOfTable = new Map<string, string>();
	const closed = new Set<string>();
	for (const entry of ctx.entities) {
		nameOfTable.set(entry.plural, entry.name);
		if (waysInOf(definitionOf(entry.name)).length === 0) closed.add(entry.name);
	}
	for (const junction of junctions) {
		const { name, plural, tableVar } = junctionIdentity(junction);
		nameOfTable.set(plural, name);
		nameOfTable.set(tableVar, name);
	}
	const columnsOf = (definition: EntityDefinition) => entityTableColumns({ definition, definitionOf, tenancyColumn, behaviorsTimezone: false });
	const shapesOf = shapesOverSet(ctx, columnsOf);
	const people = new Set<string>();
	const relationsOf = new Map<string, [string, string][]>();
	for (const { table, edges } of graph.tables) {
		const source = nameOfTable.get(table);
		if (source === undefined) continue;
		const definition = definitions.get(source);
		const shown = new Set(definition ? shapesOf(definition).detailed.hops.flatMap((hop) => (hop.exposed ? [hop.key] : [])) : []);
		relationsOf.set(
			source,
			edges.flatMap((edge): [string, string][] => {
				const target = nameOfTable.get(edge.targetTable);
				if (target === undefined) return [];
				if (!closed.has(target)) return [[edge.key, target]];
				if (!shown.has(edge.key)) return [];
				people.add(target);
				return [[edge.key, referenceEntry(target)]];
			}),
		);
	}

	const shownColumns = (name: string): string[] =>
		outputColumns(columnsOf(definitionOf(name)))
			.filter((c) => !isEncrypted(c.name, c.kind))
			.map((c) => c.prop);

	const entities = ctx.entities.map((entry): PublicEntry => {
		const definition = definitionOf(entry.name);
		const base = inheritsOf(definition)?.base;
		// A kind is read flat, with its base's columns and whatever the base's read held.
		const owners = base === undefined ? [entry.name] : [base, entry.name];
		const columns = owners.flatMap(shownColumns);
		// The custom fields are read as one `fields` object beside the columns.
		if (owners.some((o) => definitionOf(o).eav === true || definitionOf(o).custom_fields !== undefined)) columns.push('fields');
		const relations = new Map(owners.flatMap((o) => relationsOf.get(o) ?? []));
		return { name: entry.name, entity: true, columns: [...new Set(columns)], relations: [...relations] };
	});
	const links = junctions.map((junction): PublicEntry => {
		const { name } = junctionIdentity(junction);
		return {
			name,
			entity: false,
			columns: junctionTable(junction)
				.columns.filter((c) => !isEncrypted(c.name, c.kind))
				.map((c) => camelCase(c.name)),
			relations: relationsOf.get(name) ?? [],
		};
	});
	const references = [...people].map(
		(name): PublicEntry => ({ name: referenceEntry(name), entity: false, columns: shapesOf(definitionOf(name)).reference.columns, relations: [] }),
	);
	return [...entities, ...links, ...references].sort((a, b) => a.name.localeCompare(b.name));
}

const BANNER = `// @generated by @pattern-stack/codegen — do not edit.
// Run \`codegen entity new --all\` to regenerate.
//
// What a route gives out of a row (docs/specs/HTTP-1.md): \`public<Entity>(row)\` keeps the entity's public columns, goes
// into every related row the row holds, each with its own public columns, and drops a relation to an \`api: false\`
// entity. A person's (\`seen_through\`) stays, as their reference and nothing else. A list is mapped, \`null\` stays
// \`null\`, and a row may lack any column or relation. The service's \`get\` and \`page\` already give public rows.
`;

export function renderPublicRows(entries: readonly PublicEntry[], outputImport: string): string {
	const object = (pairs: readonly string[]) => (pairs.length === 0 ? '{}' : `{ ${pairs.join(', ')} }`);
	const table = entries
		.map((e) => {
			const columns = object(e.columns.map((c) => `${c}: true`));
			const relations = object(e.relations.map(([key, target]) => `${key}: '${target}'`));
			return `\t${e.name.includes('.') ? `'${e.name}'` : e.name}: {\n\t\tcolumns: ${columns},\n\t\trelations: ${relations},\n\t},\n`;
		})
		.join('');
	const functions = entries
		.filter((e) => e.entity)
		.map((e) => {
			const pascal = entityClassName(e.name);
			const type = `RuntimePublicRow<typeof PUBLIC_ROWS, '${e.name}', TRow>`;
			return (
				`/** What a route gives out of a \`${e.name}\`: a row, a list of them, or \`null\`. */\n` +
				`export type Public${pascal}<TRow> = ${type};\n` +
				`export function public${pascal}<TRow>(row: TRow): Public${pascal}<TRow> {\n` +
				`\treturn runtimePublicRow(PUBLIC_ROWS, '${e.name}', row);\n}\n`
			);
		})
		.join('\n');
	return (
		`${BANNER}import { publicRow as runtimePublicRow, type PublicRow as RuntimePublicRow } from '${outputImport}';\n\n` +
		`export const PUBLIC_ROWS = {\n${table}} as const;\n\n${functions}`
	);
}
