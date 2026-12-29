/**
 * Whose rows a real delete takes, for the two rules about a row that no one tenant owns: `validate-shared-deletes.ts` (a
 * person deletes it) and `validate-sync-deletes.ts` (a sync does).
 */

import { cascadeSteps, type CascadeStep, type DeletedRow, takenWith } from '../derived/cascades/index.js';
import { sinkDeleteOf } from '../derived/integration/sink-delete.js';
import { isSynced } from '../derived/integration/synced.js';
import { resolvedBehaviorNames } from '../patterns/implied-behaviors.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { inheritsOf } from '../schema/inheritance.js';
import { isTenantScoped } from '../schema/tenancy.js';
import { placeInTenant, type ProjectTenant, type TenancyProject } from '../schema/tenant-entity.js';

export interface TenantRowsInput extends ProjectTenant, TenancyProject {
	/** The set's definitions, as loaded, the app's own patterns with them. */
	readonly definitions: readonly EntityDefinition[];
}

/** Its own `soft_delete`, a pattern's included. A kind's is its base's. */
export const softDeletes = (definition: EntityDefinition): boolean =>
	resolvedBehaviorNames(definition.behaviors ?? [], definition.entity).includes('soft_delete');

/** A delete at the source takes the row itself. */
export function deletedAtSource(definition: EntityDefinition): boolean {
	if (!isSynced(definition.entity)) return false;
	return sinkDeleteOf(definition.integration?.sink?.delete, softDeletes(definition)) === 'hard';
}

/** What the two rules ask of a set. */
export function tenantRowsIn({ definitions, tenantEntity }: TenantRowsInput) {
	const byName = new Map(definitions.map((d) => [d.entity.name, d]));
	/** A tenant's: scoped itself or by its base, or the tenant's own row or a part of that. */
	const isATenants = (name: string): boolean => {
		const definition = byName.get(name);
		const base = definition && inheritsOf(definition)?.base;
		return (
			isTenantScoped(definition?.tenant_scoped) ||
			isTenantScoped(byName.get(base ?? '')?.tenant_scoped) ||
			placeInTenant(name, tenantEntity, (other) => byName.get(other)) !== null
		);
	};
	return { byName, isATenants, steps: cascadeSteps(definitions) };
}

/** The entities a delete of `starts` takes a tenant's rows of, each with its way there: `memo through folder`. */
export function tenantsAmong(starts: readonly DeletedRow[], steps: ReadonlyMap<string, readonly CascadeStep[]>, isATenants: (name: string) => boolean): string[] {
	return [...takenWith(starts, steps)].filter(([taken]) => isATenants(taken)).map(([taken, way]) => [taken, ...way.slice(1, -1).reverse()].join(' through '));
}
