/**
 * Shapes — how an entity looks when read (ADR-048 §3, SHAPES-1), derived once from the YAML set (ADR-046).
 *
 *   reference  the id plus `shapes.reference`'s columns ({ id } when none are declared). No hops.
 *   summary    the id plus `shapes.summary`'s columns (every column when none are declared), plus every referred
 *              entity (a `belongs_to`'s target, a to-one role's actor) as its reference.
 *   detailed   every column, every referred entity as its reference, the parts in full (each as its `asPart`).
 *   asPart     a part's `detailed` without its edge back to the owner, which is what the owner nests. `null` for an
 *              entity that is not a part.
 *
 * A hop is keyed exactly as REL-1's relations manifest keys the edge (`build-graph.ts`): a key-holding relationship
 * or a to-one role by its name camelCased, an owner's parts by the part's `inverse` camelCased. `exposed` says whether the hop's target has
 * an HTTP data plane: the HTTP defaults drop a hop that is not (ADR-044's 2026-09-20 revision), internal reads keep it.
 *
 * Kept dependency-light: `entity-locals.js` imports it from the shipped `src/` tree.
 */

import { camelCase } from '../../config/file-naming.js';
import type { FieldNullabilityDeclaration } from '../../schema/field-nullability.js';
import { holdsKey, ownsTarget } from '../../schema/relationship-kinds.js';
import type { OwnedPart } from '../../schema/parts.js';
import { apiEnabled } from '../api/entity.js';
import { deriveRoleRelationships, roleRelationId, type RoleDefinition } from '../../roles/derive.js';

/** The parts of an entity definition the shapes read (raw YAML or the parsed form). */
export interface ShapesDefinitionInput {
	readonly entity: { readonly name: string };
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
	readonly api?: unknown;
	readonly inherits?: unknown;
}

export interface ShapeHop {
	/** The relation key, as `relations.ts` keys it. */
	readonly key: string;
	/** `reference`: the target's reference. `part`: the part's `asPart`, as a list. */
	readonly kind: 'reference' | 'part';
	/** The entity the hop reaches. */
	readonly target: string;
	/** Whether the target has an HTTP data plane; the HTTP defaults drop a hop that does not. */
	readonly exposed: boolean;
	/** A reference that can read back `null` (`ShapesInput.referenceOptional`). Always false for a part (a list). */
	readonly nullable: boolean;
	/** The YAML that causes the hop. */
	readonly origin: string;
}

export interface EntityShapes {
	/** Column props, `id` first. */
	readonly reference: { readonly columns: readonly string[]; readonly origin: string | null };
	/** `columns: null` reads every column. A declared summary carries the paging column (`ShapesInput.pagingColumn`). */
	readonly summary: { readonly columns: readonly string[] | null; readonly hops: readonly ShapeHop[]; readonly origin: string | null };
	readonly detailed: { readonly hops: readonly ShapeHop[] };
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
		rel: { readonly type?: string; readonly foreign_key?: string; readonly nullable?: boolean | null; readonly target: string },
	) => boolean;
	/**
	 * Every column the entity's table really has (`deriveTableColumns`: declared fields, key columns, behavior and
	 * tenant columns, a family child's copies), snake_case name and Drizzle prop. A shape may name any of them (S2), and
	 * this is the one source of their props.
	 */
	readonly columns: readonly { readonly column: string; readonly prop: string }[];
	/**
	 * The column the list pages on beside `id` (`created_at` with `timestamps`), or `null`. A declared `summary` always
	 * carries it, as it always carries `id`: the list's cursor is `(created_at, id)`.
	 */
	readonly pagingColumn: string | null;
}

/** A shape that names what the entity cannot read (S2, and S3 for a part's name). */
export class ShapesError extends Error {}

export function deriveEntityShapes(input: ShapesInput): EntityShapes {
	const { definition, parts, lookup } = input;
	const name = definition.entity.name;
	const exposedEntity = (target: string): boolean => {
		const def = target === name ? definition : lookup(target);
		if (def === null) {
			throw new Error(`[codegen] '${name}': a shape reaches '${target}', which has no entity YAML in the set.`);
		}
		return apiEnabled(def as never);
	};

	// The key-holding edges the relations manifest carries, each read as its target's reference: a declared
	// `belongs_to`, and a `cardinality: one` role (CAP-2: a `belongs_to` keyed by the role, `build-graph.ts`). The
	// roles are merged as `prompt.js` merges them, so a definition the hygen pipeline already merged comes out the
	// same. A `cardinality: many` role is a list through its junction, not a reference: no shape reads it.
	let ownEdge: string | null = null;
	const references: ShapeHop[] = [];
	const relationships = { ...(definition.relationships ?? {}), ...deriveRoleRelationships(definition.roles ?? undefined) };
	for (const [rel, r] of Object.entries(relationships)) {
		if (!r || !holdsKey(r) || ('through' in r && r.through) || !r.target) continue;
		if (ownsTarget(r)) ownEdge = camelCase(rel);
		const role = (r as { role?: string }).role;
		references.push({
			key: camelCase(rel),
			kind: 'reference',
			target: r.target,
			exposed: exposedEntity(r.target),
			nullable: input.referenceOptional(rel, { ...r, target: r.target }),
			origin: role ? roleRelationId(name, role) : `${name}.relationships.${rel}`,
		});
	}
	const partHops: ShapeHop[] = parts.map((p) => ({
		key: camelCase(p.inverse),
		kind: 'part',
		target: p.name,
		exposed: exposedEntity(p.name),
		nullable: false,
		origin: `${p.name}.relationships.${p.relationship}`,
	}));
	const detailed = [...references, ...partHops];

	// S2 / S3 against the real table: every name a declared column, never a part's name (a part is read only in
	// `detailed`, and in full). The single-file half (S3 for a relationship or role, S4, S5, S6) is the schema's.
	const propOf = new Map(input.columns.map((c) => [c.column, c.prop]));
	const partNames = new Map(parts.map((p) => [p.inverse, p.name]));
	const columnsOf = (shape: 'reference' | 'summary', names: readonly string[], always: readonly string[]): string[] => {
		const props = ['id'];
		for (const n of [...names, ...always]) {
			const prop = propOf.get(n);
			if (prop === undefined) {
				const at = `'${name}.shapes.${shape}'`;
				const part = partNames.get(n);
				throw new ShapesError(
					part !== undefined
						? `S3 — ${at} names '${n}', the parts '${part}' (its inverse). A shape lists columns: the parts are read only in 'detailed', in full.`
						: `S2 — ${at} names '${n}', which is not a column of '${name}'. Columns: ${input.columns.map((c) => c.column).filter((c) => c !== 'id').join(', ')}.`,
				);
			}
			if (!props.includes(prop)) props.push(prop);
		}
		return props;
	};
	const paging = input.pagingColumn === null ? [] : [input.pagingColumn];

	return {
		reference: {
			columns: columnsOf('reference', definition.shapes?.reference ?? [], []),
			origin: definition.shapes?.reference ? `${name}.shapes.reference` : null,
		},
		summary: {
			columns: definition.shapes?.summary ? columnsOf('summary', definition.shapes.summary, paging) : null,
			hops: references,
			origin: definition.shapes?.summary ? `${name}.shapes.summary` : null,
		},
		detailed: { hops: detailed },
		asPart: ownEdge === null ? null : { hops: detailed.filter((h) => h.key !== ownEdge) },
		readSurface: definition.inherits === undefined || definition.inherits === null ? 'shaped' : 'flat',
	};
}
