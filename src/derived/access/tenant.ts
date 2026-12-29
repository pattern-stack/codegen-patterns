/**
 * What the access model says of the tenant (TEN-2): which entity it is, whose rows are then each their own tenant's, or that it is
 * outside the app; and the entities that name it without saying whose their own rows are. A permission can't close either: a
 * grant is per entity, not per row.
 */

import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import { silentAboutTheirTenant, tenantEntityOf } from '../../schema/tenant-entity.js';
import { accessIssue } from './issues.js';
import type { AccessIssue, AccessTenant } from './types.js';

export function deriveAccessTenant(relations: RelationsEmitContext): { tenant: AccessTenant; issues: AccessIssue[] } {
	const definitions = [...relations.definitions.values()];
	const tenant = tenantEntityOf(definitions, relations);
	if (tenant.kind === 'refused') throw new Error(`[codegen] access: ${tenant.problems.map((p) => p.message).join(' ')}`);
	return {
		tenant: { entity: tenant.kind === 'entity' ? tenant.name : null, because: tenant.because },
		issues: silentAboutTheirTenant(definitions, relations).map(({ entity, message }) => accessIssue('tenant_unsaid', `entity ${entity}: tenant_scoped`, message)),
	};
}
