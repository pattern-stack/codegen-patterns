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

/** An entity as the tenant it shares is worked out: its family's base, and the rows it is part of. */
export interface TenantKin {
	readonly name: string;
	readonly base: string | null;
	readonly owners: readonly string[];
}

/**
 * The entities that have to say `tenant_scoped` for `name` to have a tenant, sorted. A row and its parts share one (P5), so
 * what it is part of says it and every part of that; a family keeps it on the base (R5), so a child is never among them.
 * Nor is the tenant itself (`tenant`, `null` when it is outside the app): it can't say it, and its parts share nothing through it.
 */
export function tenantSayersOf(name: string, set: Iterable<TenantKin>, tenant: string | null): string[] {
	const all = [...set].filter((e) => e.name !== tenant).map((e) => ({ ...e, owners: e.owners.filter((owner) => owner !== tenant) }));
	const sharing = new Set([name]);
	for (let size = 0; size !== sharing.size; ) {
		size = sharing.size;
		for (const { name: at, base, owners } of all) {
			const kin = [at, ...(base === null ? [] : [base]), ...owners];
			if (kin.some((n) => sharing.has(n))) kin.forEach((n) => sharing.add(n));
		}
	}
	return all.filter((e) => sharing.has(e.name) && e.base === null).map((e) => e.name).sort();
}

/** The tenant column at each end of a key: the entity's own (or its base's), `null` when that entity is not tenant-scoped. */
export interface KeyTenants {
	readonly own: string | null;
	readonly target: string | null;
}

/**
 * The composite-key pairs a key-holding relationship's foreign key carries beyond `id`, `[local, target's]`: its `match:`
 * pairs (RFC-0006 §2.4), then the tenant, when both ends are tenant-scoped (KEY-1). With the tenant in it the database
 * refuses a row that points into another tenant: the key is `(order_id, tenant) → orders(id, tenant)`, and the target offers
 * `unique(id, tenant)` for it. One rule for every edge that holds a key: a reference, a to-one role, a part's owner.
 *
 * - `cross_tenant: true` leaves the tenant out: that reference may point outside its tenant.
 * - Two column names are one tenant: every scoped read compares both to the same requester.
 * - A reference that IS the tenant column (`workspace_id` onto `workspace`) has no tenant beside it to hold.
 *
 * The ONE reader of "which columns does this key match". `src/derived/constraints/keys.ts` looks both ends up.
 */
export function keyPairsOf(
	rel: {
		readonly type: string;
		readonly foreign_key?: string;
		readonly match?: readonly string[] | Readonly<Record<string, string>> | null;
		readonly cross_tenant?: true | null;
	},
	tenants: KeyTenants,
): Array<[string, string]> {
	const pairs = matchPairsOf(rel);
	const { own, target } = tenants;
	if (own === null || target === null || rel.cross_tenant === true || rel.foreign_key === own) return pairs;
	return pairs.some(([local]) => local === own) ? pairs : [...pairs, [own, target]];
}
