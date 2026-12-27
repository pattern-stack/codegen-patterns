/**
 * The project's access model, derived once (ADR-049 §4, ADR-046, ACCESS-1, `docs/specs/ACCESS-1.md`): the permission
 * catalog from the API surface, then the role × permission table from the config. Every output that says who can do
 * what prints from this: `codegen project access`, `<generated>/permissions.ts`, `ACCESS.md`, Studio's Access tab.
 * None re-lists a permission or re-resolves a grant.
 *
 * A running app answers from the same table: `permissions.ts` carries it to the runtime's role source, and a requester
 * carries what its roles hold (`runtime/access/`, ACCESS-2a). No generated code asks yet (ACCESS-2c); identity's
 * `ROLE_RIGHTS` moves onto this catalog in ACCESS-3.
 */

import { ACTIONS, ACTION_NAMES } from '../../access/actions.js';
import type { AccessConfig, ContextsConfig } from '../../schema/codegen-config.schema.js';
import type { ProjectApiSurface } from '../api/types.js';
import type { TenantScopedDeclaration } from '../../schema/tenancy.js';
import { derivePermissionCatalog, type AccessEntityInput } from './catalog.js';
import { ownWorkIssues, type OwnWorkInput } from './own-work.js';
import { resolveAccessTable } from './table.js';
import type { AccessIssue, ProjectAccess } from './types.js';

export * from './types.js';
export { derivePermissionCatalog, permissionName, readPermissionOf, type AccessEntityInput } from './catalog.js';
export { resolveAccessTable, formatChain, roleSourceOf } from './table.js';
export { ISSUE_RULES, accessIssue } from './issues.js';
export { OWN_WORK_SUBSYSTEMS, RUNS_AS_SYSTEM, SCAFFOLD_GRANT_SET, systemRoleYaml, type OwnWorkInput, type OwnWorkSubsystem } from './own-work.js';

export interface DeriveProjectAccessInput {
	surface: ProjectApiSurface;
	definitions: Iterable<AccessEntityInput & { tenant_scoped?: TenantScopedDeclaration }>;
	/** What the project starts by itself. Required: a reader that left it out would report no problem with it. */
	ownWork: OwnWorkInput;
	/** The config's `access:` and `contexts:` blocks, as parsed. */
	config?: { access?: AccessConfig; contexts?: ContextsConfig } | null;
}

export function deriveProjectAccess(input: DeriveProjectAccessInput): ProjectAccess {
	const definitions = [...input.definitions];
	const { catalog, issues: catalogIssues } = derivePermissionCatalog(input.surface, definitions);
	const { table, issues: tableIssues } = resolveAccessTable({
		catalog,
		access: input.config?.access,
		contexts: input.config?.contexts,
	});
	const own = input.config?.access
		? ownWorkIssues({
				...input.ownWork,
				roles: Object.keys(input.config.access.roles),
				grantSets: Object.keys(input.config.access.grant_sets),
				definitions,
			})
		: [];
	return {
		actions: ACTION_NAMES.map((name) => ({ name, about: ACTIONS[name].about, writes: ACTIONS[name].writes })),
		catalog,
		table,
		issues: [...catalogIssues, ...tableIssues, ...own],
		notices: table.configured
			? []
			: ['No `access:` block in codegen.config.yaml: no roles are declared, so no permission is granted to anyone.'],
	};
}

/** The issues of one severity: what generation stops on (`error`) or prints and goes past (`warning`). */
export function issuesOfSeverity(access: ProjectAccess, severity: AccessIssue['severity']): AccessIssue[] {
	return access.issues.filter((i) => i.severity === severity);
}

/** Every issue as one message, one per line: what a failed command prints. */
export function formatAccessIssues(issues: readonly AccessIssue[]): string {
	return issues.map((i) => `  ${i.at}: ${i.message}`).join('\n');
}
