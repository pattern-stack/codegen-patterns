/**
 * Which entities must stop syncing with one that has to (SYNC-1): its family (R8), for a base and its kinds share one
 * mode. A message that says "write `sync: api` on it" names every one of them. A live entity that refers to one that is
 * not live stays as it is: the frontend leaves that relation out (`graph-model.ts`).
 */

import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { inheritanceChildrenOf, inheritsOf } from '../../schema/inheritance.js';
import type { SyncMode } from '../../schema/sync.js';
import { resolveSync } from './mode.js';

export interface TogetherInput {
	definitions: readonly EntityDefinition[];
	/** The entities that sync now. Only these have anything to change. */
	syncs: (entity: string) => boolean;
}

/** The same of a whole set. */
export function togetherInput({ definitions }: RelationsEmitContext, projectMode: SyncMode): TogetherInput {
	return {
		definitions: [...definitions.values()],
		syncs: (name) => resolveSync(definitions.get(name)!.entity.sync, projectMode).mode === 'electric',
	};
}

/** The entities that have to write `sync: api` when `entity` does, itself first, the rest by name. */
export function changedTogether(entity: string, input: TogetherInput): string[] {
	const byName = new Map(input.definitions.map((d) => [d.entity.name, d]));
	const base = inheritsOf(byName.get(entity)!)?.base ?? entity;
	const family = [base, ...inheritanceChildrenOf(base, input.definitions).map((c) => c.name)];
	const others = family.filter((name) => name !== entity && input.syncs(name));
	return [entity, ...others.sort((a, b) => a.localeCompare(b))];
}
