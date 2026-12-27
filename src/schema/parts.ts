/**
 * Parts (ADR-048 §2, PART-1): which entities are `part_of` an owner. The ONE whole-set reader of `part_of`, as
 * `inheritanceChildrenOf` is for `inherits:` — the owner's YAML never names its parts, so every reader that needs an
 * owner's parts (the typed-include gate, the relations manifest's owner edge) asks this.
 *
 * Hygen-safe: it imports `relationship-kinds.ts` and `inheritance.ts`, both read by the hygen templates already.
 */

import { matchPairsOf } from './inheritance.js';
import { isVersionOf, ownsTarget, readWithOwner } from './relationship-kinds.js';

/** One part of an owner: the part entity, its `part_of` relationship's name, the key column, the owner's edge key. */
export interface OwnedPart {
	/** The part entity's name. */
	name: string;
	/** The name of the part's `part_of` relationship (the part → owner edge). */
	relationship: string;
	/** The part's key column (snake_case), on the part's table. */
	foreignKey: string;
	/** The owner's name for its parts (`inverse:`, snake_case as written). */
	inverse: string;
	/** The part is a version of the owner (`version_of`, VERSION-1). */
	version: boolean;
	/** The owner's whole read carries these rows in full. Versions and rows that are only ever added are asked for by name: both only grow. */
	readWithOwner: boolean;
}

interface PartInput {
	entity: { name: string };
	insert_only?: boolean;
	relationships?: Readonly<Record<string, { type: string; target: string; foreign_key?: string; inverse?: string }>> | null;
}

/** Whether a part's rows come with every whole read of its owner, or only when they are asked for by name. */
export function comesWithOwner(rel: { readonly type: string }, part: { readonly insert_only?: boolean }): boolean {
	return readWithOwner(rel) && part.insert_only !== true;
}

/** The parts that name `ownerName` as their owner, sorted by part then relationship name (a stable order). */
export function partsOf(ownerName: string, definitions: Iterable<PartInput>): OwnedPart[] {
	const out: OwnedPart[] = [];
	for (const def of definitions) {
		for (const [relationship, rel] of Object.entries(def.relationships ?? {})) {
			if (!ownsTarget(rel) || rel.target !== ownerName) continue;
			out.push({
				name: def.entity.name,
				relationship,
				foreignKey: rel.foreign_key ?? '',
				inverse: rel.inverse ?? '',
				version: isVersionOf(rel),
				readWithOwner: comesWithOwner(rel, def),
			});
		}
	}
	return out.sort((a, b) =>
		a.name !== b.name ? (a.name < b.name ? -1 : 1) : a.relationship < b.relationship ? -1 : a.relationship > b.relationship ? 1 : 0,
	);
}

/**
 * The composite-key pairs a key-holding relationship's foreign key carries beyond `id`: its `match:` pairs (RFC-0006
 * §2.4), and for a `part_of` from a tenant-scoped part, the tenant column onto the owner's (ADR-048 §2, PART-1). The
 * pin makes the database refuse a part under another tenant's owner: the key is `(owner_id, tenant) → owner(id,
 * tenant)`, and the owner offers `unique(id, tenant)` for it. P5 (`validate-parts.ts`) holds both sides to one column.
 *
 * `tenantColumn` is the PART's resolved tenant column (its own, or its base's for a family child) — `null` when it is
 * not tenant-scoped. The ONE reader of "which columns does this key match": the part's composite FK, its derived
 * columns, and the owner's unique sets (`templates/_shared/inheritance.mjs`) all read it.
 */
export function keyPairsOf(
	rel: { readonly type: string; readonly match?: readonly string[] | Readonly<Record<string, string>> | null },
	tenantColumn: string | null,
): Array<[string, string]> {
	const pairs = matchPairsOf(rel);
	if (ownsTarget(rel) && tenantColumn !== null && !pairs.some(([local]) => local === tenantColumn)) {
		pairs.push([tenantColumn, tenantColumn]);
	}
	return pairs;
}
