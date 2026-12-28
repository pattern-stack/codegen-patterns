/**
 * Whose scope an entity's is read from (PART-2, FAM-2), over the parsed set: what P3 walks for a loop, and what a lone render
 * follows backwards. The scope itself is derived from the raw YAML (`scopeWalk`, `src/emitters/relations/scope.ts`), which
 * puts each step in its own key; `scope-steps.test.ts` holds the two to the same steps, over every model of five entities.
 */
import type { ParsedEntity } from '../analyzer/types.js';
import { ownsTarget } from '../schema/relationship-kinds.js';

/** A part's owner, by name; `undefined` for an entity that is no part. P1 allows one `part_of`. */
export function ownerName(entity: ParsedEntity): string | undefined {
	return [...entity.relationships.values()].find((r) => ownsTarget(r))?.target;
}

/**
 * The parts whose owner `entity`'s scope follows: itself (`ownerScope`), its base (`baseScope`) and its children
 * (`children`). A scope holds each such owner's whole scope, so every step from one entity's scope to another's is one of them.
 */
export function followedParts(entity: ParsedEntity, all: readonly ParsedEntity[]): ParsedEntity[] {
	return all.filter(
		(e) => (e === entity || e.name === entity.inherits?.base || e.inherits?.base === entity.name) && ownerName(e) !== undefined,
	);
}

/**
 * Per entity, the ones whose scope is read from its, however far down: its parts, its children, the base of a child that is a
 * part, a person's membership (`seen_through`, PEOPLE-1), and theirs in turn. A child's siblings come too, though their scope leaves its owner out.
 */
export function scopeFollowers(all: readonly ParsedEntity[]): (name: string) => string[] {
	const reads = new Map(
		all.map((e) => [e.name, new Set([e.inherits?.base, e.seenThrough, ...followedParts(e, all).flatMap((p) => [p.name, ownerName(p)])])]),
	);
	return (name) => {
		const out = new Set([name]);
		for (const read of out) for (const [follower, from] of reads) if (from.has(read)) out.add(follower);
		out.delete(name);
		return [...out];
	};
}
