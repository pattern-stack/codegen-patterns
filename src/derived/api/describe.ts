/**
 * What each entity holds, for a way in that describes the data to its caller (MCP's `describe_entities`, MCP-1): the
 * fields a read returns, what each key points at, what the entity is a part or a kind of, and what a read may include.
 * Nothing is re-read from the YAML that something else derives: the columns are what `outputColumns` leaves of
 * `entityTableColumns`', the includes the compiled allowlist's. An entity the way in does not have is never named, whatever
 * points at it: only a person (`seen_through`) is, where a record comes with their reference.
 *
 * CLI-only, like `project.ts`: not in `package.json` `files`.
 */
import type { McpField, McpFieldType, McpRelated } from '../../../runtime/mcp.js';
import { camelCase } from '../../config/file-naming.js';
import { buildRelationGraph } from '../../emitters/relations/build-graph.js';
import { buildIncludeAllowlists } from '../../emitters/relations/build-includes.js';
import { belongsToOptional, scopeOfEntity } from '../../emitters/relations/scope.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import { descriptionOf } from '../../schema/description.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import type { WayIn } from '../../schema/expose.js';
import { numericRange } from '../../schema/field-range.js';
import { inheritsOf, matchPairsOf } from '../../schema/inheritance.js';
import { partsOf } from '../../schema/parts.js';
import { isSeenThrough } from '../../schema/people.js';
import { holdsKey, ownsTarget } from '../../schema/relationship-kinds.js';
import { wayInRow } from '../../targets/ways-in.js';
import { answerColumns, outputColumns } from '../tables/columns.js';
import { entityTableColumns, relationshipsOf, type DefinitionOf } from '../tables/entity.js';
import type { ColumnFact, ColumnKind } from '../tables/types.js';
import { deriveEntityShapes, type EntityShapes, type ShapeHop } from '../shapes/index.js';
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
	/** The related records a read of one row, and of a page, returns unasked (the shapes' hops). */
	readonly comesWith: { readonly one: readonly McpRelated[]; readonly page: readonly McpRelated[] };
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
	const { definitions, tenancyColumn, tablePrefix } = relations;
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
			(rel) => holdsKey(rel) && matchPairsOf(rel).some(([local, target]) => local === column && isDiscriminator(rel.target, target)),
		);
		const base = definition.discriminator === column ? definition.entity.name : isDiscriminator(owner, field) ? owner : copied?.target;
		return all.flatMap((d) => (base !== undefined && inheritsOf(d)?.base === base && !exposed(d) ? [inheritsOf(d)!.as] : []));
	};
	const columnsOf = (definition: EntityDefinition): ColumnFact[] =>
		// The zone a moment is stored with is not said here, so either answer gives the same columns.
		entityTableColumns({ definition, definitionOf, tenancyColumn, behaviorsTimezone: true });
	/** Only what an answer holds, and a caller can sort by, is a field to them (HTTP-1). */
	const shownColumns = (definition: EntityDefinition): ColumnFact[] => outputColumns(columnsOf(definition));

	const scopes = { definitions: () => all, definitionOf: (name: string) => definitions.get(name), pluralOf: (name: string) => definitions.get(name)?.entity.plural, tenancyColumn, tablePrefix };
	/** An entity's shapes, from the function its reads are printed from. */
	const shapesOf = (definition: EntityDefinition): EntityShapes => {
		const columns = columnsOf(definition);
		return deriveEntityShapes({
			definition,
			parts: partsOf(definition.entity.name, all),
			lookup: (name) => definitions.get(name) ?? null,
			// The rule the generated shapes are printed with.
			referenceOptional: (_relationship, rel) =>
				belongsToOptional(
					{ fields: definition.fields ?? {} },
					{ ...rel, foreign_key: rel.foreign_key! },
					scopeOfEntity(definition.entity.name, scopes),
					scopeOfEntity(rel.target, scopes),
				),
			columns: columns.map((c) => ({ column: c.name, prop: c.prop })),
			answerColumns: answerColumns(columns),
			pagingColumn: columns.some((c) => c.origin === 'behavior:timestamps' && c.name === 'created_at') ? 'created_at' : null,
		});
	};

	const isPerson = (name: string) => isSeenThrough(definitions.get(name)!, (n) => definitions.get(n));

	/**
	 * What each hop puts in a record: an entity referred to, in its reference's columns, or the parts in full with what
	 * comes inside each. A hop to an entity this way in does not have is not in what it reads, but for a person's reference
	 * (`seen_through`, PEOPLE-1), which an answer has all the same.
	 */
	const related = (hops: readonly ShapeHop[]): McpRelated[] =>
		hops
			.filter((hop) => hop.exposed && (named(hop.target) !== null || (hop.kind === 'reference' && isPerson(hop.target))))
			.map((hop): McpRelated => {
				const target = definitions.get(hop.target)!;
				const shapes = shapesOf(target);
				const empty = hop.nullable ? { may_be_empty: true as const } : {};
				if (hop.kind === 'reference') return { name: hop.key, entity: hop.target, fields: shapes.reference.columns, ...empty };
				const inside = related(shapes.asPart!.hops);
				return {
					name: hop.key,
					entity: hop.target,
					// A part that is a kind is read from its own table alone, so its base's fields are not there.
					fields: inheritsOf(target) === null ? 'all' : shownColumns(target).map((c) => c.prop),
					list: true,
					...(inside.length > 0 ? { comes_with: inside } : {}),
				};
			});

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
		return shownColumns(definition).map((column): McpField => {
			const target = named(keys.get(column.name) ?? '');
			const declared = definition.fields?.[column.name];
			const about = descriptionOf(declared);
			const range = numericRange(declared ?? {}, String(declared?.type), column.choices !== null);
			const hidden = hiddenKinds(definition, column.name);
			return {
				name: column.prop,
				type: FIELD_TYPES[column.kind],
				...(about === null ? {} : { about }),
				...(column.choices ? { one_of: column.choices.filter((choice) => !hidden.includes(choice)) } : {}),
				...(range.min === null ? {} : { min: range.min }),
				...(range.max === null ? {} : { max: range.max }),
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
			const shapes = shapesOf(definition);
			// A kind is read flat, from its own table and its base's, with no related record.
			const hops = shapes.readSurface === 'flat' ? { one: [], page: [] } : { one: shapes.detailed.hops, page: shapes.summary.hops };
			const owner = Object.values(definition.relationships ?? {}).find((rel) => ownsTarget(rel))?.target;
			return [
				name,
				{
					about: descriptionOf(definition.entity),
					partOf: owner === undefined ? null : named(owner),
					kindOf: base === null ? null : named(base),
					kinds: all.filter((d) => inheritsOf(d)?.base === name).flatMap((d) => named(d.entity.name) ?? []).sort(),
					fields: [...worded, ...carried],
					// A page's records have the custom fields too, where the summary reads them (FIELDS-2).
					foundFields: shapes.summary.columns === null ? null : [...shapes.summary.columns, ...(shapes.customFields.summary ? ['fields'] : [])],
					baseFields: carried.map((f) => f.name),
					queryField: queryField(definition, own),
					comesWith: { one: related(hops.one), page: related(hops.page) },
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
