/**
 * How the browser reads each entity's rows (SYNC-3): as its `sync:` says, but for a feed with `load: on_demand`. The server
 * reads such a feed as changes only and refuses a client that asks for the whole of it, and the generated collections load
 * whole, so the browser reads the entity over REST. A base and its kinds are read one way (R8), so one of them on demand
 * puts the whole family on REST.
 *
 * The one rule: the frontend emitter and the warning of `entity new` (`./feeds.ts`) both ask here.
 */

import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { inheritsOf } from '../../schema/inheritance.js';
import type { SyncMode } from '../../schema/sync.js';
import { resolveSync } from './mode.js';

export interface BrowserRead {
	readonly mode: SyncMode;
	/** The entities whose `load: on_demand` put it on REST, by name: itself, or others of its family. Empty when none did. */
	readonly onDemand: readonly string[];
}

export function browserReads(definitions: Iterable<EntityDefinition>, projectMode: SyncMode): ReadonlyMap<string, BrowserRead> {
	const all = [...definitions];
	const familyOf = (definition: EntityDefinition): string => inheritsOf(definition)?.base ?? definition.entity.name;
	const onDemand = new Map<string, string[]>();
	for (const definition of all) {
		if (resolveSync(definition.entity.sync, projectMode).load !== 'on_demand') continue;
		const family = familyOf(definition);
		onDemand.set(family, [...(onDemand.get(family) ?? []), definition.entity.name].sort((a, b) => a.localeCompare(b)));
	}
	return new Map(
		all.map((definition) => {
			const causes = onDemand.get(familyOf(definition)) ?? [];
			const mode = causes.length > 0 ? 'api' : resolveSync(definition.entity.sync, projectMode).mode;
			return [definition.entity.name, { mode, onDemand: causes }];
		}),
	);
}
