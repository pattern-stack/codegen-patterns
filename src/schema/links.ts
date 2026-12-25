/**
 * Which entities are links — the ONE statement of it (PART-3, ADR-048 §5).
 *
 * A link has no kind and no key of its own: it is an entity whose natural key is a pair. The key holds exactly two of its
 * key-holding edges (`belongs_to`, `part_of`, a `roles:` edge), and those two are its ends. Beside them it may hold only
 * what tells two links of one pair apart, a `date` or a field with `choices:` (`valid_from`, `type`), and the tenant column.
 *
 * With anything else in its key (an `external_id`, a `path`, a number) a row is a thing of its own that refers to two
 * others: a message, a folder. So is one keyed by three. Nor is a custom-field value table a link: its row is one value of a
 * record. A foreign key outside the natural key (who made the introduction, say) is not an end.
 *
 * Studio's selector crosses a link in one hop by this fact, which `project graph --json` hands over as `linkEnds`, and
 * `validateLinks` checks a link against its ends.
 */

import type { ParsedEntity, ParsedField, ParsedRelationship } from '../analyzer/types.js';
import { naturalKeyIndexOf } from './inheritance.js';
import { holdsKey } from './relationship-kinds.js';
import { tenantColumnName } from './tenancy.js';

/** The two entities a link joins, in the order it declares its edges; the same one twice for a self-link. */
export type LinkEnds = [string, string];

/**
 * Whether a field tells two links of one pair apart: a day, or one value of a closed list. Any field with `choices:` is that
 * list, whatever its `type:` says (`deriveFieldFacts` prints the enum), but for an array of them.
 */
function tellsLinksApart(field: ParsedField | undefined): boolean {
	if (field === undefined || field.type === 'string_array') return false;
	return field.type === 'date' || field.type === 'enum' || (field.choices?.length ?? 0) > 0;
}

/** The ends of `entity`, or `null` when it is not a link. `projectTenantColumn` is the resolved `tenancy.column`. */
export function linkEndsOf(entity: ParsedEntity, projectTenantColumn: string): LinkEnds | null {
	const edges = linkEdgesOf(entity, projectTenantColumn);
	return edges === null ? null : [edges[0].target, edges[1].target];
}

/** The two edges a link's ends are on, in the order it declares them, or `null` when `entity` is not a link. */
export function linkEdgesOf(entity: ParsedEntity, projectTenantColumn: string): [ParsedRelationship, ParsedRelationship] | null {
	if (entity.eavValueTable) return null;
	const key = entity.uniqueIndexes[naturalKeyIndexOf({ unique_indexes: entity.uniqueIndexes })];
	if (key === undefined) return null;
	// The index of a tenant-scoped entity starts with the tenant column, which its YAML may not list.
	const tenant = tenantColumnName(entity.tenantScoped, projectTenantColumn);
	const edges = [...entity.relationships.values()].filter(
		(rel) => holdsKey(rel) && (rel.foreignKey === tenant || key.fields.includes(rel.foreignKey)),
	);
	const besides = key.fields.filter((column) => column !== tenant && !edges.some((rel) => rel.foreignKey === column));
	const isPair = besides.every((column) => typeof column === 'string' && tellsLinksApart(entity.fields.get(column)));
	if (!isPair) return null;
	// The tenant is an end only when there is no third: `membership` links a user to their workspace.
	const ends = edges.length > 2 ? edges.filter((rel) => rel.foreignKey !== tenant) : edges;
	return ends.length === 2 ? [ends[0]!, ends[1]!] : null;
}
