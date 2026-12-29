/**
 * `deriveProjectRows`: every entity's and every link's rows, from the YAML set (SYNC-3 step 2, ADR-046). Which columns a
 * property comes from is `entityTableColumns`' and `junctionTable`'s; which columns and hops a shape has is
 * `deriveEntityShapes`'; this only puts the two together. Pure: it reads what it is handed, and no file.
 */

import { junctionIdentity, scopeOfEntity, belongsToOptional } from '../../emitters/relations/build-graph.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { inheritsOf } from '../../schema/inheritance.js';
import { partsOf } from '../../schema/parts.js';
import { deriveEntityShapes, type EntityShapes, type ShapeHop } from '../shapes/index.js';
import { answerColumns } from '../tables/columns.js';
import { entityTableColumns, type DefinitionOf } from '../tables/entity.js';
import { junctionTable } from '../tables/junction.js';
import { linkFields, tableFields } from './fields.js';
import type { EntityRows, ProjectRows, RowField, RowHop, ShapeName, ShapeNode } from './types.js';

export interface ProjectRowsInput extends Pick<RelationsEmitContext, 'definitions' | 'junctions' | 'tenancyColumn' | 'tablePrefix'> {
	/** The project's `behaviors.timezone`. */
	behaviorsTimezone: boolean;
}

/** One entity, as far as its own YAML and those it names say. */
interface Facts {
	table: RowField[];
	/** The flat row: a family child's has its base's fields. */
	row: RowField[];
	shapes: EntityShapes;
}

export function deriveProjectRows(input: ProjectRowsInput): ProjectRows {
	const { definitions, junctions, tenancyColumn, tablePrefix, behaviorsTimezone } = input;
	const all = [...definitions.values()];
	const definitionOf: DefinitionOf = (name, why) => {
		const found = definitions.get(name);
		if (!found) throw new Error(`[codegen] rows: ${why}: '${name}' has no entity YAML.`);
		return found;
	};
	const scope = {
		definitions: () => definitions.values(),
		definitionOf: (name: string) => definitions.get(name) ?? null,
		pluralOf: (name: string) => definitions.get(name)?.entity.plural,
		tenancyColumn,
		tablePrefix,
	};
	const columnsOf = (definition: EntityDefinition) => entityTableColumns({ definition, definitionOf, tenancyColumn, behaviorsTimezone });

	const facts = new Map<string, Facts>();
	const factsOf = (name: string): Facts => {
		const known = facts.get(name);
		if (known) return known;
		const definition = definitionOf(name, 'a row of it is asked for') as EntityDefinition;
		const columns = columnsOf(definition);
		const table = tableFields(definition, columns);
		const inherits = inheritsOf(definition);
		const made: Facts = {
			table,
			row: inherits === null ? table : flat(factsOf(inherits.base).row, table),
			shapes: deriveEntityShapes({
				definition,
				parts: partsOf(name, all),
				lookup: (target) => definitions.get(target) ?? null,
				// REL-1's rule over the two scopes, which the HTTP schemas' `.nullable()` is printed by.
				referenceOptional: (relationship, { foreign_key, ...rel }) => {
					if (foreign_key === undefined) throw new Error(`[codegen] rows: '${name}.relationships.${relationship}' names no key column.`);
					return belongsToOptional({ fields: definition.fields ?? {} }, { ...rel, foreign_key }, scopeOfEntity(name, scope), scopeOfEntity(rel.target, scope));
				},
				columns: columns.map((c) => ({ column: c.name, prop: c.prop })),
				answerColumns: answerColumns(columns),
				pagingColumn: columns.some((c) => c.origin === 'behavior:timestamps' && c.name === 'created_at') ? 'created_at' : null,
			}),
		};
		facts.set(name, made);
		return made;
	};

	/** The named columns of the table, or every one (`null`). */
	const pick = (name: string, columns: readonly string[] | null): readonly RowField[] => {
		const { table } = factsOf(name);
		if (columns === null) return table;
		return columns.map((prop) => {
			const field = table.find((f) => f.prop === prop);
			if (!field) throw new Error(`[codegen] rows: a shape of '${name}' names '${prop}', which no answer holds.`);
			return field;
		});
	};

	/** A way in's answer has no hop to an entity with none (`ShapeHop.exposed`). */
	const hopsOf = (hops: readonly ShapeHop[]): RowHop[] =>
		hops
			.filter((h) => h.exposed)
			.map((h) => ({
				key: h.key,
				many: h.kind === 'part',
				nullable: h.nullable,
				from: h.origin,
				target: h.kind === 'part' ? node(h.target, 'asPart') : node(h.target, 'reference'),
			}));

	/**
	 * A shape as a tree. It ends: a reference has no hops, and parts have no cycle (P3).
	 *
	 * A family child's read routes answer flat (S6), so its `summary` and `detailed` are the flat row with no hops. Nested
	 * in another's answer it is its own table, which is all that read asks for.
	 */
	const node = (name: string, shape: ShapeName): ShapeNode => {
		const { table, row, shapes } = factsOf(name);
		const flatRead = shapes.readSurface === 'flat';
		// Which answers hold `fields` is the shapes' fact, which the server's reads are printed from. A reference never does.
		const { whole, summary } = shapes.customFields;
		const of = (fields: readonly RowField[], hops: RowHop[] = []): ShapeNode => ({
			entity: name,
			shape,
			fields,
			hops,
			customFields: shape === 'reference' ? false : shape === 'summary' ? summary : whole,
		});
		switch (shape) {
			case 'row':
				return of(row);
			case 'reference':
				return of(pick(name, shapes.reference.columns));
			case 'summary':
				return flatRead ? of(row) : of(pick(name, shapes.summary.columns), hopsOf(shapes.summary.hops));
			case 'detailed':
				return flatRead ? of(row) : of(table, hopsOf(shapes.detailed.hops));
			case 'asPart': {
				if (shapes.asPart === null) throw new Error(`[codegen] rows: '${name}' is nested as a part and owned by nothing.`);
				return of(table, hopsOf(shapes.asPart.hops));
			}
		}
	};

	const entities = new Map<string, EntityRows>(
		[...definitions.keys()].sort().map((name) => [
			name,
			{
				entity: name,
				table: factsOf(name).table,
				row: node(name, 'row'),
				reference: node(name, 'reference'),
				summary: node(name, 'summary'),
				detailed: node(name, 'detailed'),
			},
		]),
	);
	const links = new Map(
		junctions.map((junction) => {
			const { name } = junctionIdentity(junction);
			return [name, { link: name, table: linkFields(name, junctionTable(junction).columns, behaviorsTimezone) }] as const;
		}),
	);
	return { entities, links };
}

/**
 * A family child's flat row, as its output schema composes it: the base's fields, the kind narrowed to the child's own,
 * then the child's own.
 */
function flat(base: readonly RowField[], own: readonly RowField[]): RowField[] {
	const carried = new Map(own.filter((f) => f.origin === 'inherited' && f.kind === 'enum').map((f) => [f.prop, f]));
	return [...base.map((f) => carried.get(f.prop) ?? f), ...own.filter((f) => f.origin !== 'id' && f.origin !== 'inherited')];
}
