/**
 * How an inbound integration write names the parent of each `belongs_to` (docs/specs/integration-local-parent-keys.md).
 *
 * A `pattern: Integrated` entity's write carries its parents too. Which key it carries is a fact about the PARENT:
 *
 *   - `self`             a self-FK: the entity is integrated, so the write carries the parent's external id, resolved on
 *                        this table, in the caller's tenant.
 *   - `external_id`      the parent's own table has `external_id_tracking`: the write carries the parent's external id
 *                        (`<relationKey>ExternalId`), resolved on that table's `(provider, external_id)`.
 *   - `base_external_id` the parent is a family child (`inherits:`) whose base has `external_id_tracking` (R5 keeps it
 *                        on the base): the write carries the external id too, resolved on the BASE's `(provider,
 *                        external_id)` and joined to the parent's own table, so a base row of another kind (or one
 *                        with no child row) is unresolved rather than an id the FK would refuse.
 *   - `local_id`         neither: the parent is the app's own (`pattern: Base`), so the write carries the FK column
 *                        itself, written as given.
 *
 * The ONE derivation: the repository's `integrationConfig` (`buildIntegrationSurface`, entity-locals.js) and the
 * default sink (`buildSinkInput`) both read it, so the key the sink writes is the key the repository reads.
 *
 * Hygen-safe: templates import it.
 */

import { resolvedBehaviorNames } from '../../patterns/implied-behaviors.js';
import { relationKeyName } from '../api/names.js';
import { inheritsOf } from '../../schema/inheritance.js';

/** The behavior that gives a table its `(provider, external_id)` columns. */
const EXTERNAL_ID_TRACKING = 'external_id_tracking';

/** The kinds of parent key, one per row of {@link PARENT_KEYS}. */
export type ParentKeyKind = 'self' | 'external_id' | 'base_external_id' | 'local_id';

/**
 * Where a resolved parent key is looked up — the runtime's `IntegrationFkResolver.lookup`, one row each in its
 * `FK_LOOKUPS`: this table (`self`), the parent's table (`parent`), or the base's table joined to the parent's (`base`).
 */
export type FkLookup = 'self' | 'parent' | 'base';

/** What this reads of an entity definition: its patterns and behaviors, and its `inherits:`. */
export interface ParentDefinition {
	entity: { name: string; pattern?: string | null; patterns?: string[] | null };
	behaviors?: readonly (string | { name: string })[] | null;
	inherits?: string | { base: string; as?: string } | null;
}

/**
 * A parent's key: its kind; where it is looked up (`lookup`: the write names the parent by its external id and the
 * repository resolves it) or `null` (the write carries the FK column itself, written as given); and the base it
 * resolves through (`base_external_id` only, else `null`).
 */
export interface ParentKey {
	kind: ParentKeyKind;
	lookup: FkLookup | null;
	base: string | null;
}

/** The facts a row's predicate reads. */
interface ParentFacts {
	/** The parent is the entity itself (a self-FK). */
	self: boolean;
	/** The parent's own table has `external_id_tracking` (declared or pattern-implied). */
	tracks: boolean;
	/** The parent's base, when it is a family child, and whether the base's table has it. */
	base: { name: string; tracks: boolean } | null;
}

interface ParentKeyRow {
	kind: ParentKeyKind;
	/** Where the key is looked up; a row without one is written as given. The ONE owner of "which kinds resolve". */
	lookup?: FkLookup;
	applies: (parent: ParentFacts) => boolean;
	base: (parent: ParentFacts) => string | null;
}

/** First row whose predicate holds wins; the last always holds. */
export const PARENT_KEYS: readonly ParentKeyRow[] = [
	{ kind: 'self', lookup: 'self', applies: (p) => p.self, base: () => null },
	{ kind: 'external_id', lookup: 'parent', applies: (p) => p.tracks, base: () => null },
	{ kind: 'base_external_id', lookup: 'base', applies: (p) => p.base?.tracks === true, base: (p) => p.base!.name },
	{ kind: 'local_id', applies: () => true, base: () => null },
];

function tracksExternalIds(def: ParentDefinition): boolean {
	return resolvedBehaviorNames(def.behaviors ?? [], def.entity).includes(EXTERNAL_ID_TRACKING);
}

/**
 * The key a write of `child` carries for its `belongs_to` onto `target`. A self-FK is `self`, whatever it declares;
 * any other target is read through `definitionOf` (the project's entity lookup), which must know it: a target with no
 * definition is refused, never guessed.
 */
export function parentKeyOf(
	target: string,
	child: ParentDefinition,
	definitionOf: (name: string) => ParentDefinition | null,
): ParentKey {
	const read = (name: string): ParentDefinition => {
		const def = name === child.entity.name ? child : definitionOf(name);
		if (def === null) {
			throw new Error(
				`[codegen] ${child.entity.name}: the integration write cannot name its parent '${name}': no entity YAML declares it`,
			);
		}
		return def;
	};
	const parent = read(target);
	const inherits = inheritsOf(parent as Parameters<typeof inheritsOf>[0]);
	const facts: ParentFacts = {
		self: target === child.entity.name,
		tracks: tracksExternalIds(parent),
		base: inherits === null ? null : { name: inherits.base, tracks: tracksExternalIds(read(inherits.base)) },
	};
	const row = PARENT_KEYS.find((r) => r.applies(facts))!;
	return { kind: row.kind, lookup: row.lookup ?? null, base: row.base(facts) };
}

/**
 * The member of a synced record that names a parent by its external id: `accountExternalId`. The default sink writes it
 * (`buildSinkInput`), and no field may take its name (`validate-synced-names.ts`).
 */
export function externalIdKeyOf(
	relName: string,
	rel: { role?: string | null; foreign_key?: string },
	target: string,
	child: string,
): string {
	const name = relationKeyName({
		name: relName,
		role: rel.role ?? null,
		foreignKey: rel.foreign_key ?? `${target}_id`,
		isSelf: target === child,
	});
	return `${name}ExternalId`;
}
