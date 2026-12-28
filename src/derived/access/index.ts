/**
 * The project's access model, derived once (ADR-049 §4, ADR-046, ACCESS-1, `docs/specs/ACCESS-1.md`): the permission
 * catalog from the API surface, then the role × permission table from the config. Every output that says who can do
 * what prints from this: `codegen project access`, `<generated>/permissions.ts`, `ACCESS.md`, Studio's Access tab.
 * None re-lists a permission or re-resolves a grant.
 *
 * A running app answers from the same table: `permissions.ts` carries it to the runtime's role source, and a requester
 * carries what its roles hold (`runtime/access/`, ACCESS-2a), which every generated service asks (ACCESS-2c-2). Identity's `ROLE_RIGHTS` moves onto
 * this catalog in ACCESS-3.
 */

import { ACTIONS, ACTION_NAMES } from '../../access/actions.js';
import type { AccessConfig, ContextsConfig } from '../../schema/codegen-config.schema.js';
import type { ProjectApiSurface } from '../api/types.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import { deriveAlsoShown } from './also-shown.js';
import { derivePermissionCatalog } from './catalog.js';
import { deriveLinks, waysOf } from './links.js';
import { accessIssue } from './issues.js';
import { ownWorkIssues, ROLES_AT, type OwnWorkInput } from './own-work.js';
import { requirementsFor, type LinkAsk } from './requirements.js';
import { deriveShownByWriting } from './shown-by-writing.js';
import { SYSTEM_ROLE } from '../../../runtime/access/names.js';
import { EAV_FIELD_VALUE_ENTITY } from '../wiring/classes.js';
import { resolveAccessTable } from './table.js';
import { deriveAccessTenant } from './tenant.js';
import type { AccessIssue, OutsideActions, ProjectAccess } from './types.js';

export * from './types.js';
export { derivePermissionCatalog, readPermissionsOf } from './catalog.js';
export { permissionName, requirementsFor, type AccessEntityInput, type LinkAsk, type Requirements } from './requirements.js';
export { resolveAccessTable, formatChain, roleSourceOf } from './table.js';
export { ISSUE_RULES, accessIssue } from './issues.js';
export { SCAFFOLD_CONTEXT, accessBlockYaml, grantLine } from './block.js';
export { grantPlaceFor, type Gains, type GrantPlace } from './grant-place.js';
export { ENTITY_INSTALLS, INSTALLED_ENTITIES, grantedByInstall, type EntityInstall, type InstallGrant, type InstalledEntities } from './installed-entities.js';
export {
	TENANT_NAMERS,
	TENANT_NAMING,
	tenantOptionAt,
	type TenantNaming,
	OWN_WORK_SUBSYSTEMS,
	REWRITE_EVENTS_TABLE,
	ROLES_AT,
	RUNS_AS_SYSTEM,
	SCAFFOLD_GRANT_SET,
	systemRole,
	type OwnWorkInput,
	type OwnWorkSubsystem,
} from './own-work.js';

export interface DeriveProjectAccessInput {
	surface: ProjectApiSurface;
	/** The definitions, and how they relate: what the surface was derived from. */
	relations: RelationsEmitContext;
	/** The project's live feeds (`src/derived/sync/`), each with what opens it. */
	feeds: readonly { id: string; readPermissions: readonly LinkAsk[] }[];
	/** What can be called and has no permission (`outsideActionsOf`). Required, as the next is. */
	outside: readonly OutsideActions[];
	/** What the project starts by itself. Required: a reader that left it out would report no problem with it. */
	ownWork: OwnWorkInput;
	/** The config's `access:` and `contexts:` blocks, as parsed. */
	config?: { access?: AccessConfig; contexts?: ContextsConfig } | null;
}

export function deriveProjectAccess(input: DeriveProjectAccessInput): ProjectAccess {
	const definitions = [...input.relations.definitions.values()];
	const { catalog, issues: catalogIssues } = derivePermissionCatalog(input.surface, definitions);
	const { table, issues: tableIssues } = resolveAccessTable({
		catalog,
		access: input.config?.access,
		contexts: input.config?.contexts,
	});
	// A sync saves a record's custom fields through their own service, as the app itself (LAYER-4 or FIELDS-1 changes who saves
	// them), so `system` needs what that service asks for, or every such record fails.
	const requirements = requirementsFor(definitions);
	const held = new Set(table.ticks.filter((t) => t.role === SYSTEM_ROLE).map((t) => t.permission));
	const lacks = definitions.some((d) => d.entity.name === EAV_FIELD_VALUE_ENTITY)
		? [...new Set([...requirements.of(EAV_FIELD_VALUE_ENTITY, 'create'), ...requirements.of(EAV_FIELD_VALUE_ENTITY, 'update')])].filter((p) => !held.has(p))
		: [];
	const synced = definitions.filter((d) => d.eav === true && input.surface.entities[d.entity.name]!.repository.methods.some((m) => m.name === 'integrationUpsertOne')).map((d) => d.entity.name);
	const syncedFields =
		input.config?.access && input.ownWork.installed.has('integration') && synced.length > 0 && lacks.length > 0
			? [
					accessIssue(
						'synced_fields',
						ROLES_AT,
						`a sync saves the custom fields of ${synced.join(', ')} as the role '${SYSTEM_ROLE}', which doesn't hold ${lacks.join(' and ')}, so every ` +
							`synced record that has some fails. Grant ${lacks.length === 1 ? 'it' : 'them'} to '${SYSTEM_ROLE}'.`,
					),
				]
			: [];
	const { tenant, issues: tenantIssues } = deriveAccessTenant(input.relations);
	const own = ownWorkIssues({ ...input.ownWork, roles: input.config?.access ? Object.keys(input.config.access.roles) : null, definitions });
	return {
		tenant,
		actions: ACTION_NAMES.map((name) => ({ name, about: ACTIONS[name].about, writes: ACTIONS[name].writes })),
		catalog,
		table,
		links: deriveLinks(input.relations),
		alsoShown: deriveAlsoShown({ relations: input.relations, surface: input.surface, catalog, table }),
		shownByWriting: deriveShownByWriting(input.surface, catalog, table),
		outside: [...input.outside],
		feeds: input.feeds.map(({ id, readPermissions }) => ({ id, read: waysOf(readPermissions) })),
		issues: [...catalogIssues, ...tableIssues, ...tenantIssues, ...own, ...syncedFields],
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
