/**
 * What each entity holds, for a way in that describes the data to its caller (MCP's `describe_entities`, MCP-1): the
 * fields a read returns, what each key points at, what the entity is a part or a kind of, and what a read may include.
 * Nothing is re-read from the YAML that something else derives: the columns are `entityTableColumns`', the includes the
 * compiled allowlist's. An entity the way in does not have is never named, whatever points at it.
 *
 * CLI-only, like `project.ts`: not in `package.json` `files`.
 */
import type { McpField, McpFieldType } from '../../../runtime/mcp.js';
import { camelCase } from '../../config/file-naming.js';
import { buildRelationGraph } from '../../emitters/relations/build-graph.js';
import { buildIncludeAllowlists } from '../../emitters/relations/build-includes.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import { descriptionOf } from '../../schema/description.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import type { WayIn } from '../../schema/expose.js';
import { inheritsOf } from '../../schema/inheritance.js';
import { keyPairsOf, partsOf } from '../../schema/parts.js';
import { holdsKey, ownsTarget } from '../../schema/relationship-kinds.js';
import { wayInRow } from '../../targets/ways-in.js';
import { answerColumns, outputColumns } from '../tables/columns.js';
import { entityTableColumns, relationshipsOf, type DefinitionOf } from '../tables/entity.js';
import type { ColumnFact, ColumnKind } from '../tables/types.js';
import { deriveEntityShapes } from '../shapes/index.js';
import { exposure } from './exposure.js';

export interface EntityDescription {
	/** What it is (`description:`), or null when its YAML doesn't say. */
	readonly about: string | null;
	readonly partOf: string | null;
	readonly kindOf: string | null;
	readonly kinds: readonly string[];
	/** A row's fields as a read of one returns them: a kind's include its base's. */
	readonly fields: readonly McpField[];
	/** The ones a page of them has (the summary shape), or null when that is all. */
	readonly foundFields: readonly string[] | null;
	/** A kind's fields that are its base's columns and not its own. */
	readonly baseFields: readonly string[];
	/** The one field a search's text is looked for in (`queries: - name: search`, `search:`), or null. */
	readonly queryField: string | null;
	/** The include paths each read allows, by the allowlist's own route names. */
	readonly includes: Readonly<Record<string, readonly string[]>>;
}

/** Each column kind in the words a caller reads. */
const FIELD_TYPES: Readonly<Record<ColumnKind, McpFieldType>> = {
	uuid: 'id',
	string: 'text',
	integer: 'integer',
	decimal: 'decimal',
	boolean: 'boolean',
	date: 'date',
	instant: 'datetime',
	json: 'json',
	enum: 'choice',
};

export function describeEntities(relations: RelationsEmitContext, exposed: (definition: EntityDefinition) => boolean): Map<string, EntityDescription> {
	const { definitions, tenancyColumn } = relations;
	const all = [...definitions.values()];
	const definitionOf: DefinitionOf = (name, why) => {
		const found = definitions.get(name);
		if (!found) throw new Error(`[codegen] describing the entities: there is no '${name}' in the set (${why})`);
		return found;
	};
	const named = (name: string): string | null => {
		const found = definitions.get(name);
		return found && exposed(found) ? name : null;
	};
	const includes = new Map(
		buildIncludeAllowlists(relations, buildRelationGraph(relations)).map((a) => [
			a.entity,
			Object.fromEntries(a.routes.map((r) => [r.route, r.paths.map((p) => p.path)])),
		]),
	);

	/**
	 * The kinds a column's values name and this way in does not have (`api: false` under a base it does): their rows are still
	 * the base's, but the kind is not named. The column is the base's own discriminator, or another's of the same enum
	 * (`choices_of:`) or copied from it (`match:`).
	 */
	const hiddenKinds = (definition: EntityDefinition, column: string): string[] => {
		const isDiscriminator = (entity: string | undefined, field: string | undefined) => entity !== undefined && definitions.get(entity)?.discriminator === field;
		const [owner, field] = definition.fields?.[column]?.choices_of?.split('.') ?? [];
		const copied = Object.values(relationshipsOf(definition)).find(
			(rel) => holdsKey(rel) && keyPairsOf(rel, null).some(([local, target]) => local === column && isDiscriminator(rel.target, target)),
		);
		const base = definition.discriminator === column ? definition.entity.name : isDiscriminator(owner, field) ? owner : copied?.target;
		return all.flatMap((d) => (base !== undefined && inheritsOf(d)?.base === base && !exposed(d) ? [inheritsOf(d)!.as] : []));
	};
	/** What a page of the entity's rows has: its summary's columns, by the function its shapes are printed from. Null: every one. */
	const foundFields = (definition: EntityDefinition): readonly string[] | null => {
		const columns = entityTableColumns({ definition, definitionOf, tenancyColumn, behaviorsTimezone: true });
		return deriveEntityShapes({
			definition,
			parts: partsOf(definition.entity.name, all),
			lookup: (name) => definitions.get(name) ?? null,
			// Only the columns are read here, and this decides nothing about them.
			referenceOptional: () => true,
			columns: columns.map((c) => ({ column: c.name, prop: c.prop })),
			answerColumns: answerColumns(columns),
			pagingColumn: columns.some((c) => c.origin === 'behavior:timestamps' && c.name === 'created_at') ? 'created_at' : null,
		}).summary.columns;
	};

	/** The search's text field, by the name its row has. A family child searches its own table, so `own` is every field there is. */
	const queryField = (definition: EntityDefinition, own: readonly McpField[]): string | null => {
		const search = (definition.queries ?? []).find((query) => 'name' in query && query.name === 'search');
		const column = search !== undefined && 'search' in search ? search.search : undefined;
		if (column === undefined) return null;
		const field = own.find((f) => f.name === camelCase(column));
		if (!field) throw new Error(`[codegen] '${definition.entity.name}': its search looks in '${column}', which is no field of it`);
		return field.name;
	};

	const fieldsOf = (definition: EntityDefinition): McpField[] => {
		const keys = new Map(
			Object.values(relationshipsOf(definition))
				.filter((rel) => holdsKey(rel))
				.map((rel) => [rel.foreign_key, rel.target]),
		);
		// The zone a moment is stored with is not said here, so either answer gives the same columns. Only what an answer holds,
		// and a caller can sort by, is a field to them (HTTP-1).
		return outputColumns(entityTableColumns({ definition, definitionOf, tenancyColumn, behaviorsTimezone: true })).map((column: ColumnFact): McpField => {
			const target = named(keys.get(column.name) ?? '');
			const about = descriptionOf(definition.fields?.[column.name]);
			const hidden = hiddenKinds(definition, column.name);
			return {
				name: column.prop,
				type: FIELD_TYPES[column.kind],
				...(about === null ? {} : { about }),
				...(column.choices ? { one_of: column.choices.filter((choice) => !hidden.includes(choice)) } : {}),
				...(column.isArray ? { list: true } : {}),
				...(column.nullable ? { may_be_empty: true } : {}),
				...(target === null ? {} : { points_at: target }),
			};
		});
	};

	return new Map(
		all.filter(exposed).map((definition) => {
			const { name } = definition.entity;
			const base = inheritsOf(definition)?.base ?? null;
			const own = fieldsOf(definition);
			// A kind's row carries its base's columns. Where it has a copy of one (the kind, the tenant), the base's words stand.
			const ofBase = base === null ? [] : fieldsOf(definitionOf(base, `'${name}' inherits it`) as EntityDefinition);
			const worded = own.map((f): McpField => {
				const about = f.about ?? ofBase.find((b) => b.name === f.name)?.about;
				return about === undefined ? f : { ...f, about };
			});
			const carried = ofBase.filter((f) => !own.some((o) => o.name === f.name));
			const owner = Object.values(definition.relationships ?? {}).find((rel) => ownsTarget(rel))?.target;
			return [
				name,
				{
					about: descriptionOf(definition.entity),
					partOf: owner === undefined ? null : named(owner),
					kindOf: base === null ? null : named(base),
					kinds: all.filter((d) => inheritsOf(d)?.base === name).flatMap((d) => named(d.entity.name) ?? []).sort(),
					fields: [...worded, ...carried],
					foundFields: foundFields(definition),
					baseFields: carried.map((f) => f.name),
					queryField: queryField(definition, own),
					includes: includes.get(name) ?? {},
				},
			];
		}),
	);
}

/**
 * The entities with no `description:` that a way in this project generates tells its callers about, by name: what one
 * warning lists. An entity no such way in has is never told, so it is never asked for one.
 */
export function undescribedEntities(relations: Pick<RelationsEmitContext, 'definitions'>, waysIn: readonly WayIn[]): string[] {
	const telling = waysIn.filter((way) => wayInRow(way).describes);
	return [...relations.definitions.values()]
		.filter((d) => descriptionOf(d.entity) === null && telling.some((way) => exposure(d, way).exposed))
		.map((d) => d.entity.name)
		.sort();
}
