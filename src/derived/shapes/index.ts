/**
 * Shapes — how an entity looks when read (ADR-048 §3, SHAPES-1), derived once from the YAML set (ADR-046).
 *
 *   reference  the id plus `shapes.reference`'s columns ({ id } when none are declared). No hops.
 *   summary    the id plus `shapes.summary`'s columns (every column when none are declared), plus every referred
 *              entity (a `belongs_to`'s target, a to-one role's actor) as its reference.
 *   detailed   every column, every referred entity as its reference, the parts in full (each as its `asPart`). A
 *              version (`version_of`) is a part that is asked for by name, as an `insert_only` part is:
 *              both only grow, so their owner's whole read leaves them out.
 *   asPart     a part's `detailed` without its edge back to the owner, which is what the owner nests. `null` for an
 *              entity that is not a part.
 *
 * A hop is keyed exactly as REL-1's relations manifest keys the edge (`build-graph.ts`): a key-holding relationship
 * or a to-one role by its name camelCased, an owner's parts by the part's `inverse` camelCased. `exposed` says whether an answer shows
 * the hop: its target has any way in (`waysInOf`), or it is a reference to a person (`seen_through`, PEOPLE-1), which is shown with
 * none. What a way in reads by default drops the rest (ADR-044's revisions of 2026-09-20 and 2026-12-27), internal reads keep them. A target with some of the reader's ways in and not others stops the run (`neighbours.ts`).
 *
 * Kept dependency-light: `entity-locals.js` imports it from the shipped `src/` tree.
 */

import { camelCase } from '../../config/file-naming.js';
import type { FieldNullabilityDeclaration } from '../../schema/field-nullability.js';
import { holdsKey, ownsTarget } from '../../schema/relationship-kinds.js';
import type { OwnedPart } from '../../schema/parts.js';
import { isSeenThrough } from '../../schema/people.js';
import { waysInOf, type ExposureInput } from '../api/exposure.js';
import { deriveRoleRelationships, roleRelationId, type RoleDefinition } from '../../roles/derive.js';

/** The parts of an entity definition the shapes read (raw YAML or the parsed form). */
export interface ShapesDefinitionInput extends ExposureInput {
	readonly shapes?: { readonly reference?: readonly string[]; readonly summary?: readonly string[] } | null;
	readonly fields?: Record<string, FieldNullabilityDeclaration | null | undefined> | null;
	readonly relationships?: Record<
		string,
		| {
				readonly type?: string;
				readonly target?: string;
				readonly foreign_key?: string;
				readonly nullable?: boolean | null;
				readonly through?: unknown;
		  }
		| null
		| undefined
	> | null;
	readonly roles?: Record<string, RoleDefinition> | null;
	readonly inherits?: unknown;
	readonly seen_through?: string | null;
	readonly custom_fields?: unknown;
}

export interface ShapeHop {
	/** The relation key, as `relations.ts` keys it. */
	readonly key: string;
	/** `reference`: the target's reference. `part`: the part's `asPart`, as a list. */
	readonly kind: 'reference' | 'part';
	/** The entity the hop reaches. */
	readonly target: string;
	/** Whether an answer shows it: the target has a way in, or it is a person's reference. What a way in reads by default drops the rest. */
	readonly exposed: boolean;
	/** A reference that can read back `null` (`ShapesInput.referenceOptional`). Always false for a part (a list). */
	readonly nullable: boolean;
	/** The YAML that causes the hop. */
	readonly origin: string;
}

export interface EntityShapes {
	/** Column props, `id` first. */
	readonly reference: { readonly columns: readonly string[]; readonly origin: string | null };
	/** Whether each shape reads the custom fields (`custom_fields:`, FIELDS-2): `detailed` and `asPart` always, a declared `summary` when it lists `fields`. */
	readonly customFields: { readonly whole: boolean; readonly summary: boolean };
	/** `columns: null` reads every column. A declared summary carries the paging column (`ShapesInput.pagingColumn`). */
	readonly summary: { readonly columns: readonly string[] | null; readonly hops: readonly ShapeHop[]; readonly origin: string | null };
	readonly detailed: { readonly hops: readonly ShapeHop[] };
	/** The columns an answer holds, where a shape reads every column (`answerColumns`); `null` when that is all of them. */
	readonly answerColumns: readonly string[] | null;
	readonly asPart: { readonly hops: readonly ShapeHop[] } | null;
	/** How the read routes read it: `flat` for a family child (its flat reads, S6), `shaped` for every other entity. */
	readonly readSurface: 'flat' | 'shaped';
}

export interface ShapesInput {
	readonly definition: ShapesDefinitionInput;
	/** The parts that name this entity as owner (`partsOf`). */
	readonly parts: readonly OwnedPart[];
	/** Another entity's definition, by name; `null` when it has no YAML. */
	readonly lookup: (name: string) => ShapesDefinitionInput | null;
	/**
	 * Whether the reference over `relationship` can read back `null`: REL-1's rule, `belongsToOptional` over the two
	 * entities' scopes (`build-graph.ts`), so a hop the manifest types optional is optional here too: a nullable key, or
	 * a target the hop's scope can drop (soft delete, user tracking, a family base, a part's owner, another tenant) —
	 * never a part's edge to its owner (PART-2). Required: an absent rule would read every reference as present.
	 */
	readonly referenceOptional: (
		relationship: string,
		rel: { readonly type?: string; readonly foreign_key?: string; readonly nullable?: boolean | null; readonly cross_tenant?: true | null; readonly target: string },
	) => boolean;
	/**
	 * Every column the entity's table really has (`deriveTableColumns`: declared fields, key columns, behavior and
	 * tenant columns, a family child's copies), snake_case name and Drizzle prop. A shape may name any of them (S2), and
	 * this is the one source of their props.
	 */
	readonly columns: readonly { readonly column: string; readonly prop: string }[];
	/** The props of the columns that leave the server, `null` when all do (`answerColumns`, `src/derived/tables/`). */
	readonly answerColumns: readonly string[] | null;
	/**
	 * The column the list pages on beside `id` (`created_at` with `timestamps`), or `null`. A declared `summary` always
	 * carries it, as it always carries `id`: the list's cursor is `(created_at, id)`.
	 */
	readonly pagingColumn: string | null;
}

/** One edge the shapes read, before anything is asked of its target. */
export interface ShapeEdge {
	readonly key: string;
	readonly kind: 'reference' | 'part';
	readonly target: string;
	/** A part's edge back to its owner: what the owner nests leaves it out. */
	readonly owner: boolean;
	/** The key-holding relationship it is, or null for an owner's edge to its parts (the part's YAML declares that one). */
	readonly relationship: { readonly name: string; readonly rel: { readonly type?: string; readonly foreign_key?: string; readonly nullable?: boolean | null; readonly cross_tenant?: true | null; readonly target: string } } | null;
	readonly origin: string;
}

/**
 * The edges `detailed` reads: the key-holding ones the relations manifest carries, each as its target's reference (a
 * declared `belongs_to`, and a `cardinality: one` role: a `belongs_to` keyed by the role, `build-graph.ts`), then the
 * parts that are read with their owner (a version is asked for by name). The roles are merged as `prompt.js` merges them, so a definition the hygen pipeline already merged comes out the
 * same. A `cardinality: many` role is a list through its junction, not a reference: no shape reads it.
 */
export function shapeEdges(definition: ShapesDefinitionInput, parts: readonly OwnedPart[]): ShapeEdge[] {
	const name = definition.entity.name;
	const edges: ShapeEdge[] = [];
	const relationships = { ...(definition.relationships ?? {}), ...deriveRoleRelationships(definition.roles ?? undefined) };
	for (const [rel, r] of Object.entries(relationships)) {
		if (!r || !holdsKey(r) || ('through' in r && r.through) || !r.target) continue;
		const role = (r as { role?: string }).role;
		edges.push({
			key: camelCase(rel),
			kind: 'reference',
			target: r.target,
			owner: ownsTarget(r),
			relationship: { name: rel, rel: { ...r, target: r.target } },
			origin: role ? roleRelationId(name, role) : `${name}.relationships.${rel}`,
		});
	}
	for (const p of parts) {
		if (!p.readWithOwner) continue;
		edges.push({ key: camelCase(p.inverse), kind: 'part', target: p.name, owner: false, relationship: null, origin: `${p.name}.relationships.${p.relationship}` });
	}
	return edges;
}

/** A shape that names what the entity cannot read (S2, and S3 for a part's name). */
export class ShapesError extends Error {}

export function deriveEntityShapes(input: ShapesInput): EntityShapes {
	const { definition, parts, lookup } = input;
	const name = definition.entity.name;
	const exposedEntity = (target: string, kind: ShapeEdge['kind']): boolean => {
		const def = target === name ? definition : lookup(target);
		if (def === null) {
			throw new Error(`[codegen] '${name}': a shape reaches '${target}', which has no entity YAML in the set.`);
		}
		return waysInOf(def).length > 0 || (kind === 'reference' && isSeenThrough(def, lookup));
	};

	const edges = shapeEdges(definition, parts);
	const hop = ({ relationship, ...edge }: ShapeEdge): ShapeHop => ({
		key: edge.key,
		kind: edge.kind,
		target: edge.target,
		exposed: exposedEntity(edge.target, edge.kind),
		nullable: relationship === null ? false : input.referenceOptional(relationship.name, relationship.rel),
		origin: edge.origin,
	});
	const ownEdge = edges.find((e) => e.owner)?.key ?? null;
	const references = edges.filter((e) => e.kind === 'reference').map(hop);
	const partHops = edges.filter((e) => e.kind === 'part').map(hop);
	const detailed = [...references, ...partHops];

	// S2 / S3 against the real table: every name a declared column, never a part's name (a part is read only in
	// `detailed`, and in full, or is asked for by name). The single-file half (S3 for a relationship or role, S4, S5, S6) is the schema's.
	const propOf = new Map(input.columns.map((c) => [c.column, c.prop]));
	const partNames = new Map(parts.map((p) => [p.inverse, p]));
	const columnsOf = (shape: 'reference' | 'summary', names: readonly string[], always: readonly string[]): string[] => {
		const props = ['id'];
		for (const n of [...names, ...always]) {
			const prop = propOf.get(n);
			if (prop === undefined) {
				const at = `'${name}.shapes.${shape}'`;
				const part = partNames.get(n);
				throw new ShapesError(
					part !== undefined
						? `S3 — ${at} names '${n}', the ${part.version ? 'versions' : 'parts'} '${part.name}' (its inverse). A shape lists columns: ` +
							(part.readWithOwner ? "the parts are read only in 'detailed', in full." : 'the rows are asked for by name, with an include.')
						: `S2 — ${at} names '${n}', which is not a column of '${name}'. Columns: ${input.columns.map((c) => c.column).filter((c) => c !== 'id').join(', ')}.`,
				);
			}
			if (input.answerColumns !== null && !input.answerColumns.includes(prop)) {
				throw new ShapesError(
					`S7 — '${name}.shapes.${shape}' names '${n}', which never leaves the server: a behavior keeps it, or it copies a parent's ` +
						'column. Take it out; code of yours reads it with a read option of its own (`columns`).',
				);
			}
			if (!props.includes(prop)) props.push(prop);
		}
		return props;
	};
	const paging = input.pagingColumn === null ? [] : [input.pagingColumn];
	// `fields` is no column (FIELDS-1 refuses one of that name): it asks for the custom fields.
	const hasFields = definition.custom_fields !== undefined;
	const summary = definition.shapes?.summary ?? null;
	const summaryFields = hasFields && (summary === null || summary.includes('fields'));

	return {
		reference: {
			columns: columnsOf('reference', definition.shapes?.reference ?? [], []),
			origin: definition.shapes?.reference ? `${name}.shapes.reference` : null,
		},
		summary: {
			columns: summary === null ? null : columnsOf('summary', hasFields ? summary.filter((n) => n !== 'fields') : summary, paging),
			hops: references,
			origin: definition.shapes?.summary ? `${name}.shapes.summary` : null,
		},
		customFields: { whole: hasFields, summary: summaryFields },
		detailed: { hops: detailed },
		answerColumns: input.answerColumns,
		asPart: ownEdge === null ? null : { hops: detailed.filter((h) => h.key !== ownEdge) },
		readSurface: definition.inherits === undefined || definition.inherits === null ? 'shaped' : 'flat',
	};
}
