/**
 * Versions of an entity (`version_of`, VERSION-1): the columns a version has, and what is under it. The ONE owner of
 * both: the table's columns, the DTOs, the relations manifest's tree, the validator and the frontend read them here.
 *
 * What a version's states are is the runtime's (`runtime/base-classes/version-states.ts`), a leaf this side reads too.
 *
 * Hygen-safe: it imports only schema helpers the templates read already.
 */

import { deriveRoleRelationships, type RoleDefinition } from '../roles/derive.js';
import type { ColumnKind } from '../derived/tables/types.js';
import { inheritanceChildrenOf, inheritsOf } from './inheritance.js';
import { partsOf } from './parts.js';
import { holdsKey, isVersionOf, ownsTarget } from './relationship-kinds.js';

/** One of a version's own columns. */
export interface VersionColumn {
	readonly name: string;
	readonly prop: string;
	readonly kind: Extract<ColumnKind, 'integer' | 'string' | 'instant'>;
	/** A person may write it (`label`), in any state. The others are set by the version's operations only. */
	readonly writable: boolean;
}

/** The columns `version_of` gives an entity, in table order. All nullable: a draft has none of them set but `label`. */
export const VERSION_COLUMNS: readonly VersionColumn[] = [
	{ name: 'number', prop: 'number', kind: 'integer', writable: false },
	{ name: 'label', prop: 'label', kind: 'string', writable: true },
	{ name: 'frozen_at', prop: 'frozenAt', kind: 'instant', writable: false },
	{ name: 'live_from', prop: 'liveFrom', kind: 'instant', writable: false },
	{ name: 'live_until', prop: 'liveUntil', kind: 'instant', writable: false },
];

/** What a version's column is as a YAML field: the shape the column renderer and the DTOs take a declared field in. */
const FIELD_TYPES = { integer: 'integer', string: 'string', instant: 'datetime' } as const;

/**
 * {@link VERSION_COLUMNS} as `fields:` entries, so a version's columns are printed by the same code as a declared
 * field's. `withTimezone` is the project's `behaviors.timezone`: these are columns codegen adds, as `created_at` is.
 * `live_until` has an example of its own, later than `live_from`'s, so an API docs sample is a row that can exist.
 */
export function versionFields(withTimezone: boolean): Record<string, { type: string; timezone?: boolean; example?: unknown }> {
	return Object.fromEntries(
		VERSION_COLUMNS.map((c) => [
			c.name,
			{
				type: FIELD_TYPES[c.kind],
				...(c.kind === 'instant' ? { timezone: withTimezone } : {}),
				...(c.name === 'live_until' ? { example: '2026-02-15T09:30:00.000Z' } : {}),
			},
		]),
	);
}

/** The owner's edge to its live version, beside the `inverse` that names them all. Fixed: an owner has one line of versions. */
export const LIVE_VERSION = 'live_version';

interface VersionRelationshipInput {
	readonly type: string;
	readonly target: string;
	readonly foreign_key?: string;
	readonly inverse?: string;
}

/** The parts of an entity definition this file reads: raw YAML, the zod-parsed form, or a parsed entity reduced to it. */
export interface VersionDefinitionInput {
	readonly entity: { readonly name: string };
	readonly relationships?: Readonly<Record<string, VersionRelationshipInput>> | null;
	readonly roles?: Readonly<Record<string, RoleDefinition>> | null;
	readonly inherits?: string | { base: string; as?: string };
}

/** The `version_of` of an entity: what it is a version of, and by which key. `null` for any other entity. */
export function versionRelationshipOf(
	def: Pick<VersionDefinitionInput, 'relationships'>,
): { name: string; target: string; foreignKey: string; inverse: string } | null {
	for (const [name, rel] of Object.entries(def.relationships ?? {})) {
		if (rel && isVersionOf(rel)) return { name, target: rel.target, foreignKey: rel.foreign_key ?? '', inverse: rel.inverse ?? '' };
	}
	return null;
}

/** One entity under a version, by the row above it. */
export interface VersionTreePart {
	readonly entity: string;
	/** This table's column that points at the row above: a part's key, or `id` for a family child (one id, two tables). */
	readonly key: string;
	/** The entity of the row above: the version, another part, or the child's base. */
	readonly of: string;
	/** Its other keys into the tree, by column and entity. They cascade, so each may name only a row of its own version. */
	readonly refs: ReadonlyArray<{ readonly key: string; readonly of: string }>;
}

/** A version and everything under it: its parts, their parts, and the family children of any of those. */
export interface VersionTreeFacts {
	readonly version: string;
	readonly owner: string;
	/** The version's key to its owner (a column). */
	readonly ownerKey: string;
	/** In insert order: each after the row above it, and after every other entity of the tree it refers to. */
	readonly parts: readonly VersionTreePart[];
	/** Entities of the tree, the version included, that refer to each other in a circle, so no order exists; `null` when there is one. */
	readonly cycle: readonly string[] | null;
}

/** The keys an entity holds, roles included. */
function keysOf(def: VersionDefinitionInput): VersionRelationshipInput[] {
	const relationships = { ...(def.relationships ?? {}), ...deriveRoleRelationships(def.roles ?? undefined) };
	return Object.values(relationships as Record<string, VersionRelationshipInput>).filter((rel) => rel && holdsKey(rel));
}

/** The entities an entity refers to by a key of its own, itself left out. */
function referencesOf(def: VersionDefinitionInput): string[] {
	const base = inheritsOf(def as never)?.base;
	const targets = keysOf(def).map((rel) => rel.target);
	return [...(base === undefined ? [] : [base]), ...targets].filter((target) => target !== def.entity.name);
}

/**
 * The entities that make a circle, among those that could not be ordered: the rest only wait for one. Found by leaving
 * out, again and again, an entity nothing left refers to.
 */
function circleIn(waiting: ReadonlyArray<{ entity: string }>, pointsAt: (name: string) => readonly string[]): string[] {
	let left = waiting.map((p) => p.entity);
	for (;;) {
		const pointedAt = new Set(left.flatMap((name) => pointsAt(name)));
		const next = left.filter((name) => pointedAt.has(name));
		if (next.length === left.length) return left;
		left = next;
	}
}

/** Every version tree of an entity set, sorted by version entity. */
export function versionTreesOf(definitions: Iterable<VersionDefinitionInput>): VersionTreeFacts[] {
	const defs = [...definitions];
	const byName = new Map(defs.map((def) => [def.entity.name, def]));
	const trees: VersionTreeFacts[] = [];
	for (const def of defs) {
		const rel = versionRelationshipOf(def);
		if (rel === null) continue;
		const version = def.entity.name;
		type Found = Omit<VersionTreePart, 'refs'>;
		const found = new Map<string, Found>();
		const walk = (of: string): void => {
			// A version under a version is refused (`validate-versions.ts`); it is a tree of its own, never part of this one.
			const below: Found[] = [
				...partsOf(of, defs as never).filter((p) => !p.version).map((p) => ({ entity: p.name, key: p.foreignKey, of })),
				...inheritanceChildrenOf(of, defs as never).map((c) => ({ entity: c.name, key: 'id', of })),
			];
			for (const part of below) {
				if (part.entity === version || found.has(part.entity)) continue;
				found.set(part.entity, part);
				walk(part.entity);
			}
		};
		walk(version);

		// Insert order: take, again and again, the first entity whose references inside the tree are all placed.
		const placed: Found[] = [];
		const waiting = [...found.values()];
		while (waiting.length > 0) {
			const names = new Set(waiting.map((p) => p.entity));
			const at = waiting.findIndex((p) => !names.has(p.of) && !referencesOf(byName.get(p.entity)!).some((t) => names.has(t)));
			if (at < 0) break;
			placed.push(...waiting.splice(at, 1));
		}
		// The version is inserted before everything under it, so a reference of its own to any of that closes a circle.
		const inward = referencesOf(def).filter((target) => found.has(target));
		trees.push({
			version,
			owner: rel.target,
			ownerKey: rel.foreignKey,
			parts: [...placed, ...waiting].map((part) => ({
				...part,
				refs: keysOf(byName.get(part.entity)!)
					.filter((rel) => !ownsTarget(rel) && (rel.target === version || found.has(rel.target)))
					.map((rel) => ({ key: rel.foreign_key ?? '', of: rel.target })),
			})),
			cycle: waiting.length > 0 ? circleIn(waiting, (name) => [found.get(name)!.of, ...referencesOf(byName.get(name)!)]) : inward.length > 0 ? [version, ...inward] : null,
		});
	}
	return trees.sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
}

/** The tree an entity is in, as the version itself or as an entity under it; `null` when it is under none. */
export function versionTreeWith(entityName: string, trees: readonly VersionTreeFacts[]): VersionTreeFacts | null {
	return trees.find((t) => t.version === entityName || t.parts.some((p) => p.entity === entityName)) ?? null;
}

/** The manifest constant that carries a version's tree, keyed off the table export: `price_list_versions` → `PRICE_LIST_VERSIONS_TREE`. */
export function versionTreeConstName(table: string): string {
	return `${table.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}_TREE`;
}
