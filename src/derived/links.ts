/**
 * Whose rows an entity's are: a tenant's, one user's, both or everyone's (PART-3). A link says which rows of its ends
 * belong together, so it has to be read by no more people than they are; Studio's form writes that and `validateLinks`
 * checks it, both from here.
 *
 * Read from the entity's own scope (`scopeOfEntity`, the one every repository, hop and feed carries), so a family child
 * counts by its base, a part by its owner and a base by its children's owners, and a new axis there is seen here.
 */

import { hasTenantAxis, hasUserAxis, scopeOfEntity } from '../emitters/relations/scope.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import type { TenancyProject } from '../schema/tenant-entity.js';
import { ownTenantColumn } from './tables/entity.js';

export interface WhoseRows {
	/**
	 * The column that carries each row's tenant: its own, or the project's for a part of the tenant itself that declares none (TEN-2: it is
	 * read only with its tenant). Null when the rows are no tenant's, or each is a tenant.
	 */
	readonly tenantColumn: string | null;
	/** Each row is one user's: its own `user_tracking`, or that of a row it is read with. */
	readonly oneUsers: boolean;
}

/** `definitions` is the whole set, by name, and may hold raw YAML, as `scopeOfEntity` allows. */
export function whoseRows(
	name: string,
	set: { definitions: ReadonlyMap<string, EntityDefinition> } & TenancyProject,
): WhoseRows {
	const { definitions, tenancyColumn, tablePrefix } = set;
	const scope = scopeOfEntity(name, {
		definitions: () => definitions.values(),
		definitionOf: (n) => definitions.get(n),
		pluralOf: (n) => definitions.get(n)?.entity.plural,
		tenancyColumn,
		tablePrefix,
	});
	return {
		tenantColumn: scope?.tenantScoped
			? ownTenantColumn({ definition: definitions.get(name)!, definitionOf: (n) => definitions.get(n)!, tenancyColumn })
			: hasTenantAxis(scope)
				? tenancyColumn
				: null,
		oneUsers: hasUserAxis(scope),
	};
}
