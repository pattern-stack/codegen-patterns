/**
 * When a link's table (`pattern: Junction`) is a live feed: **exactly when both the entities it joins are.** The one rule;
 * a junction has no `sync:` key, and needs none. So `sync: api` on an entity keeps its links out with it, and two entities
 * that sync have their links live beside them, whatever the project's mode says and whether it has a frontend or not.
 *
 * Asked by the feeds (and so by `electric.sql` and the warnings), by the junction's repository, which has a guard only when
 * there is a feed, and by the browser's graph and collections. Each says which entities are live as it knows them.
 *
 * Hygen-safe: the junction templates read it.
 */

export interface LinkFeed {
	readonly live: boolean;
	/** The ends that keep it out while the other one is live. Empty when it is live, and when neither end is: nothing is wrong. */
	readonly keptOutBy: readonly string[];
}

export function linkFeed(between: readonly string[], isLive: (entity: string) => boolean): LinkFeed {
	const out = between.filter((entity) => !isLive(entity));
	return { live: out.length === 0, keptOutBy: out.length === between.length ? [] : out };
}
