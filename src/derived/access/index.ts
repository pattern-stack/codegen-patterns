/**
 * The project's access model, derived once (ADR-049 §4, ADR-046, ACCESS-1, `docs/specs/ACCESS-1.md`): the permission
 * catalog from the API surface, then the role × permission table from the config. Every output that says who can do
 * what prints from this: `codegen project access`, `<generated>/permissions.ts`, `ACCESS.md`, Studio's Access tab.
 * None re-lists a permission or re-resolves a grant.
 *
 * Nothing in a generated app checks a permission yet. The check (`Access`, the role source port, an actor at every
 * way in) is ACCESS-2; identity's `ROLE_RIGHTS` moves onto this catalog in ACCESS-3.
 */

import { ACTIONS, ACTION_NAMES } from '../../access/actions.js';
import type { AccessConfig, ContextsConfig } from '../../schema/codegen-config.schema.js';
import type { ProjectApiSurface } from '../api/types.js';
import { derivePermissionCatalog, type AccessEntityInput } from './catalog.js';
import { resolveAccessTable } from './table.js';
import type { AccessIssue, ProjectAccess } from './types.js';

export * from './types.js';
export { derivePermissionCatalog, permissionName, BASE_GRANTS_CHILDREN_BY_DEFAULT, type AccessEntityInput } from './catalog.js';
export { resolveAccessTable, formatChain, CONTEXT_GRANTS_CHILDREN_BY_DEFAULT } from './table.js';

export interface DeriveProjectAccessInput {
	surface: ProjectApiSurface;
	definitions: Iterable<AccessEntityInput>;
	/** The config's `access:` and `contexts:` blocks, as parsed. */
	config?: { access?: AccessConfig; contexts?: ContextsConfig } | null;
}

export function deriveProjectAccess(input: DeriveProjectAccessInput): ProjectAccess {
	const { catalog, issues: catalogIssues } = derivePermissionCatalog(input.surface, input.definitions);
	const { table, issues: tableIssues } = resolveAccessTable({
		catalog,
		access: input.config?.access,
		contexts: input.config?.contexts,
	});
	return {
		actions: ACTION_NAMES.map((name) => ({ name, about: ACTIONS[name].about, writes: ACTIONS[name].writes })),
		catalog,
		table,
		issues: [...catalogIssues, ...tableIssues],
	};
}

/** The issues of one rule. */
export function issuesOf(access: ProjectAccess, rule: AccessIssue['rule']): AccessIssue[] {
	return access.issues.filter((i) => i.rule === rule);
}

/** Every issue as one message, one per line: what a failed command prints. */
export function formatAccessIssues(issues: readonly AccessIssue[]): string {
	return issues.map((i) => `  ${i.at}: ${i.message}`).join('\n');
}
