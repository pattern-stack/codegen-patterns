/**
 * The API document's tags and groups, over the whole entity set (OPENAPI-GROUPS): a tag per entity that has routes,
 * a group per bounded context. Printed into `<generated>/openapi-groups.ts`.
 */

import { OTHER_GROUP, type OpenApiGroups, type OpenApiTag } from '../../../runtime/shared/openapi/tag-groups.js';
import type { ProjectApiSurface } from './types.js';

/** What the derivation reads of a definition. */
export interface GroupedDefinition {
	entity: { name: string; context?: string; description?: string };
}

/** `sales_entities` as a reader says it: `Sales entities`. */
function readable(context: string): string {
	const words = context.replace(/[_-]+/g, ' ').trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

export function deriveOpenApiGroups(surface: ProjectApiSurface, definitions: Iterable<GroupedDefinition>): OpenApiGroups {
	const routed: { tag: OpenApiTag; context: string | undefined }[] = [];
	for (const { entity } of definitions) {
		// The surface decides whether an entity has routes: `tag` is there exactly when it has.
		const name = surface.entities[entity.name]?.http.tag;
		if (name === undefined) continue;
		const tag = entity.description === undefined ? { name } : { name, description: entity.description };
		routed.push({ tag, context: entity.context });
	}

	// One group per name as read, in any case. Taken in context order, so the groups are in it too and a shared group
	// has the name of its first context.
	const byName = new Map<string, { name: string; tags: string[] }>();
	for (const { tag, context } of [...routed].sort((a, b) => (a.context ?? '').localeCompare(b.context ?? ''))) {
		const name = context === undefined ? OTHER_GROUP : readable(context);
		const key = name.toLowerCase();
		const isOther = key === OTHER_GROUP.toLowerCase();
		const group = byName.get(key) ?? { name: isOther ? OTHER_GROUP : name, tags: [] };
		group.tags.push(tag.name);
		byName.set(key, group);
	}
	const groups = [...byName.values()]
		.sort((a, b) => Number(a.name === OTHER_GROUP) - Number(b.name === OTHER_GROUP))
		.map((group) => ({ name: group.name, tags: group.tags.sort((a, b) => a.localeCompare(b)) }));

	const tags = new Map(routed.map((r) => [r.tag.name, r.tag]));
	return { tags: groups.flatMap((group) => group.tags.map((name) => tags.get(name)!)), groups };
}
