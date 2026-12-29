/**
 * Tenancy over the whole set, in the two questions it has: each entity's tenant column, and which entity is the tenant itself.
 *
 *   tenant_column             error: a column that can't be resolved (#791, #868): one that collides with a behavior's, a tenant
 *                             field that is not a uuid, one that says neither `required: true` nor `nullable: true`, and
 *                             `tenant_scoped: { nullable: true }` beside a declared column. The rules and their words are
 *                             `resolveTenancy`'s, which generation throws; this reports them for the whole set at once.
 *   tenant_entity_*           error: the tenant's own entity can't be told, or can't be one (TEN-2, `tenantEntityOf` says why).
 *                             Nothing may be generated then: that table would be written open to every tenant.
 *   tenant_unsaid             warning: an entity of an app with tenants says nothing of whose its own rows are, so every tenant
 *                             reads them. Both answers end it: `tenant_scoped: true`, and `tenant_scoped: false`, which says it
 *                             is meant so. `entity new` and `project access` say the same through the access model (`tenant_unsaid`).
 *
 * Raw definitions, for the keys a `ParsedEntity` carries none of. Pure: it never throws and returns issues; the CLI surfaces them.
 */

import type { AnalysisIssue } from '../analyzer/types.js';
import { keyRelationships } from '../derived/constraints/keys.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { resolveTenancy, type TenancyEntityInput } from '../schema/tenancy.js';
import { silentAboutTheirTenant, tenantEntityOf, type ProjectTenant, type TenancyProject, type TenantEntity } from '../schema/tenant-entity.js';

export interface TenancySource {
	definition: EntityDefinition;
	filePath?: string;
}

/** The answer beside its issues: what checks a part, a reference or a render's counterparts asks which entity it is too. */
export interface TenancyCheck {
	readonly tenant: TenantEntity;
	/** The same answer for them: `tenantEntity` is `null` while it is refused, too. */
	readonly tenancy: ProjectTenant;
	readonly issues: AnalysisIssue[];
}

export function validateTenancy(sources: readonly TenancySource[], project: TenancyProject): TenancyCheck {
	const definitions = sources.map(({ definition }) => definition);
	const fileOf = (entity: string) => sources.find(({ definition }) => definition.entity.name === entity)?.filePath;
	const tenant = tenantEntityOf(definitions, project);
	const own: AnalysisIssue[] =
		tenant.kind === 'refused'
			? tenant.problems.map(({ entity, type, message }) => ({ severity: 'error', type, entity, message, path: fileOf(entity) }))
			: silentAboutTheirTenant(definitions, project).map(({ entity, message }) => ({
					severity: 'warning',
					type: 'tenant_unsaid',
					entity,
					message: `'${entity}' doesn't say 'tenant_scoped': ${message}`,
					path: fileOf(entity),
				}));
	return {
		tenant,
		tenancy: { tenancyColumn: project.tenancyColumn, tenantEntity: tenant.kind === 'entity' ? tenant.name : null },
		issues: [...sources.flatMap((source) => columnIssues(source, project.tenancyColumn)), ...own],
	};
}

/** What keeps one entity's tenant column from being resolved. Its to-one roles count: one of them may be what carries the tenant. */
function columnIssues({ definition, filePath }: TenancySource, tenancyColumn: string): AnalysisIssue[] {
	const { name } = definition.entity;
	try {
		const relationships = Object.fromEntries(keyRelationships(definition));
		resolveTenancy(name, { ...definition, relationships } as TenancyEntityInput, tenancyColumn);
		return [];
	} catch (err) {
		return [{ severity: 'error', type: 'tenant_column', entity: name, message: err instanceof Error ? err.message : String(err), path: filePath }];
	}
}
