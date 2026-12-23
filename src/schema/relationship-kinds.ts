/**
 * What each relationship `type:` is (ADR-048 §2, PART-1) — the ONE table every reader asks instead of comparing a
 * type literal. A site that wants "the foreign key lives on this table" reads `holdsKey`; a site that wants "this
 * edge owns its target" reads `owns`. A new type is a new row, and `satisfies` makes `tsc` refuse a type with none.
 *
 * Two kinds of edge hold a key: **refers to** (`belongs_to`) and **owns** (`part_of`, declared on the part, and
 * `version_of`, a part that is also a version of its owner: VERSION-1). The other two are the reverse of a
 * `belongs_to`, declared on the side that is referred to.
 *
 * Hygen-safe: its one import (`rowFor`) imports nothing, so `entity-locals.js` and `templates/_shared/*.mjs` can read it.
 */

import { rowFor } from '../utils/keyed-row.js';

/** Every relationship `type:` the entity YAML accepts. The schema's enum is built from this list. */
export const RELATIONSHIP_TYPES = ['belongs_to', 'part_of', 'version_of', 'has_many', 'has_one'] as const;

export type RelationshipType = (typeof RELATIONSHIP_TYPES)[number];

/** The YAML's `on_delete:` values (ADR-021). Kept here so the row's default is typed without importing the schema. */
export type RelationshipOnDelete = 'restrict' | 'cascade' | 'set_null' | 'no_action';

export interface RelationshipKind {
	/** The foreign key is on the declaring entity's own table. */
	readonly holdsKey: boolean;
	/** How many target rows one declaring row reaches. */
	readonly cardinality: 'one' | 'many';
	/** The declaring entity is a part of the target (ADR-048 §2): it lives and dies with it. */
	readonly owns: boolean;
	/** The `on_delete:` an absent key means — `null` where the type holds no key. */
	readonly onDelete: RelationshipOnDelete | null;
	/** Whether the YAML may write `on_delete:` (a `part_of` is always `cascade`). */
	readonly onDeleteWritable: boolean;
	/** Whether the YAML may write `nullable: true` (a part always has its owner). */
	readonly nullableAllowed: boolean;
	/** Whether `inverse:` must be written (a `part_of`'s inverse is the owner's edge to its parts). */
	readonly inverseRequired: boolean;
	/**
	 * Whether the key column gets a single-column index when its field does not say (`index:`). A part's key is
	 * queried by every include of the owner and every cascade, so it is indexed; a reference's is the author's call.
	 */
	readonly indexedByDefault: boolean;
	/**
	 * The join this edge is to a reader that knows only the three join shapes and not ownership (the semantic model,
	 * which query-surface reads): a `part_of` joins as the `belongs_to` it stores.
	 */
	readonly joinShape: 'belongs_to' | 'has_many' | 'has_one';
	/**
	 * The declaring entity is a version of its owner (`version_of`, VERSION-1): it gets a version's columns, states and
	 * operations, and everything under it freezes with it (`src/schema/versions.ts`).
	 */
	readonly versions: boolean;
	/**
	 * Whether an owner's whole read (`detailed`, SHAPES-1) carries these rows in full. A version is asked for by name:
	 * nesting them would read every version ever made.
	 */
	readonly readWithOwner: boolean;
}

export const RELATIONSHIP_KINDS = {
	belongs_to: {
		holdsKey: true,
		cardinality: 'one',
		owns: false,
		onDelete: 'restrict',
		onDeleteWritable: true,
		nullableAllowed: true,
		inverseRequired: false,
		indexedByDefault: false,
		joinShape: 'belongs_to',
		versions: false,
		readWithOwner: false,
	},
	part_of: {
		holdsKey: true,
		cardinality: 'one',
		owns: true,
		onDelete: 'cascade',
		onDeleteWritable: false,
		nullableAllowed: false,
		inverseRequired: true,
		indexedByDefault: true,
		joinShape: 'belongs_to',
		versions: false,
		readWithOwner: true,
	},
	version_of: {
		holdsKey: true,
		cardinality: 'one',
		owns: true,
		onDelete: 'cascade',
		onDeleteWritable: false,
		nullableAllowed: false,
		inverseRequired: true,
		// The unique on (owner, number) leads with the key, so it serves every lookup by owner.
		indexedByDefault: false,
		joinShape: 'belongs_to',
		versions: true,
		readWithOwner: false,
	},
	has_many: {
		holdsKey: false,
		cardinality: 'many',
		owns: false,
		onDelete: null,
		onDeleteWritable: false,
		nullableAllowed: false,
		inverseRequired: false,
		indexedByDefault: false,
		joinShape: 'has_many',
		versions: false,
		readWithOwner: false,
	},
	has_one: {
		holdsKey: false,
		cardinality: 'one',
		owns: false,
		onDelete: null,
		onDeleteWritable: false,
		nullableAllowed: false,
		inverseRequired: false,
		indexedByDefault: false,
		joinShape: 'has_one',
		versions: false,
		readWithOwner: false,
	},
} as const satisfies Record<RelationshipType, RelationshipKind>;

/** The row for a relationship type; a type with no row is refused, naming the rows. */
export function relationshipKind(type: string): RelationshipKind {
	return rowFor<RelationshipType, RelationshipKind>('relationship type', RELATIONSHIP_KINDS, type);
}

/** Does this relationship put its foreign key on the declaring table (`belongs_to`, `part_of`, `version_of`)? */
export function holdsKey(rel: { readonly type?: string | null }): boolean {
	// A raw-YAML reader may hold a declaration whose `type` is absent; the schema refuses it before generation, and
	// a missing type holds no key.
	return typeof rel.type === 'string' && relationshipKind(rel.type).holdsKey;
}

/** Is the declaring entity a part of the target (`part_of`, `version_of`)? */
export function ownsTarget(rel: { readonly type?: string | null }): boolean {
	// As `holdsKey`: a raw-YAML declaration with no `type` owns nothing.
	return typeof rel.type === 'string' && relationshipKind(rel.type).owns;
}

/** Is the declaring entity a version of the target (`version_of`)? */
export function isVersionOf(rel: { readonly type?: string | null }): boolean {
	return typeof rel.type === 'string' && relationshipKind(rel.type).versions;
}

/** Does the target's whole read carry these rows in full (`part_of`, never `version_of`)? */
export function readWithOwner(rel: { readonly type?: string | null }): boolean {
	return typeof rel.type === 'string' && relationshipKind(rel.type).readWithOwner;
}

/**
 * Does the relationship's key column get a single-column index? What its field says (`index:`), else the type's default
 * (PART-1: a part's key, which every include and cascade queries). A key with no field of its own also takes the
 * relationship's `index`, which a role's derived `belongs_to` sets (CAP-2: a role edge exists to be traversed).
 */
export function keyIsIndexed(
	rel: { readonly type: string; readonly index?: boolean },
	field: { readonly index?: boolean } | null | undefined,
): boolean {
	const { indexedByDefault } = relationshipKind(rel.type);
	return field ? (field.index ?? indexedByDefault) === true : rel.index === true || indexedByDefault;
}

/**
 * The `on_delete:` a key-holding relationship acts on: what the YAML wrote, else its type's default. The ONE reader of
 * the default; `null` for a type that holds no key.
 */
export function onDeleteOf(rel: {
	readonly type: string;
	readonly on_delete?: RelationshipOnDelete | null;
}): RelationshipOnDelete | null {
	const kind = relationshipKind(rel.type);
	if (!kind.holdsKey) return null;
	return rel.on_delete ?? kind.onDelete;
}
