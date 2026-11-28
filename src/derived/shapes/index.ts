/**
 * Shapes — how an entity looks when read (ADR-048 §3, SHAPES-1), derived once from the YAML set (ADR-046).
 *
 *   reference  the id plus `shapes.reference`'s columns ({ id } when none are declared). No hops.
 *   summary    the id plus `shapes.summary`'s columns (every column when none are declared), plus every referred
 *              entity as its reference.
 *   detailed   every column, every referred entity as its reference, the parts in full (each as its `asPart`).
 *   asPart     a part's `detailed` without its edge back to the owner, which is what the owner nests. `null` for an
 *              entity that is not a part.
 *
 * A hop is keyed exactly as REL-1's relations manifest keys the edge (`build-graph.ts`): a key-holding relationship by
 * its name camelCased, an owner's parts by the part's `inverse` camelCased. `exposed` says whether the hop's target has
 * an HTTP data plane: the HTTP defaults drop a hop that is not (ADR-044's 2026-09-20 revision), internal reads keep it.
 *
 * Kept dependency-light: `entity-locals.js` imports it from the shipped `src/` tree.
 */

import { camelCase } from '../../config/file-naming.js';
import { deriveRoleRelationships } from '../../roles/derive.js';
import { foreignKeyColumnNullable, type FieldNullabilityDeclaration } from '../../schema/field-nullability.js';
import { holdsKey, ownsTarget } from '../../schema/relationship-kinds.js';
import type { OwnedPart } from '../../schema/parts.js';
import { apiEnabled } from '../api/entity.js';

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
	readonly roles?: Parameters<typeof deriveRoleRelationships>[0];
	readonly api?: unknown;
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
	/** A reference whose key is nullable reads back as `null` when unset. Always false for a part (a list). */
	readonly nullable: boolean;
	/** The YAML that causes the hop. */
	readonly origin: string;
}

export interface EntityShapes {
	/** Column props (camelCase), `id` first. */
	readonly reference: { readonly columns: readonly string[]; readonly origin: string | null };
	/** `columns: null` reads every column. */
	readonly summary: { readonly columns: readonly string[] | null; readonly hops: readonly ShapeHop[]; readonly origin: string | null };
	readonly detailed: { readonly hops: readonly ShapeHop[] };
	readonly asPart: { readonly hops: readonly ShapeHop[] } | null;
}

export interface ShapesInput {
	readonly definition: ShapesDefinitionInput;
	/** The parts that name this entity as owner (`partsOf`). */
	readonly parts: readonly OwnedPart[];
	/** Another entity's definition, by name; `null` when it has no YAML. */
	readonly lookup: (name: string) => ShapesDefinitionInput | null;
}

const columnsOf = (names: readonly string[] | undefined): string[] => ['id', ...(names ?? []).map(camelCase)];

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

	// The key-holding edges, a `cardinality: one` role included (it IS a belongs_to, CAP-2). Each reads as its
	// target's reference.
	const relationships = { ...(definition.relationships ?? {}), ...deriveRoleRelationships(definition.roles) };
	let ownEdge: string | null = null;
	const references: ShapeHop[] = [];
	for (const [rel, r] of Object.entries(relationships)) {
		if (!r || !holdsKey(r) || ('through' in r && r.through) || !r.target) continue;
		if (ownsTarget(r)) ownEdge = camelCase(rel);
		references.push({
			key: camelCase(rel),
			kind: 'reference',
			target: r.target,
			exposed: exposedEntity(r.target),
			nullable: foreignKeyColumnNullable(r.nullable, r.foreign_key ? definition.fields?.[r.foreign_key] ?? undefined : undefined),
			// A `cardinality: one` role arrives merged as a belongs_to that carries its role name.
			origin: (r as { role?: string }).role ? `${name}.roles.${(r as { role?: string }).role}` : `${name}.relationships.${rel}`,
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

	return {
		reference: {
			columns: columnsOf(definition.shapes?.reference),
			origin: definition.shapes?.reference ? `${name}.shapes.reference` : null,
		},
		summary: {
			columns: definition.shapes?.summary ? columnsOf(definition.shapes.summary) : null,
			hops: references,
			origin: definition.shapes?.summary ? `${name}.shapes.summary` : null,
		},
		detailed: { hops: detailed },
		asPart: ownEdge === null ? null : { hops: detailed.filter((h) => h.key !== ownEdge) },
	};
}
