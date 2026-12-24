/**
 * What the app's own work needs from the declarations (ACCESS-2b-1): a role to run as, and to know whose it is.
 *
 * Work nobody asked for (a job, an event's handler, an integration run) runs as `system`, in the tenant its run or its
 * event names. Without the role it may do nothing; without the tenant it can't read an entity that has one.
 */

import { SYSTEM_ROLE } from '../../../runtime/access/names.js';
import { isTenantScoped, type TenantScopedDeclaration } from '../../schema/tenancy.js';
import { accessIssue } from './issues.js';
import type { AccessIssue } from './types.js';

/** What each subsystem starts by itself. The bridge has no row: what it starts is a job. */
export const RUNS_AS_SYSTEM = {
	jobs: 'jobs',
	events: 'event handlers',
	integration: 'integration runs',
} as const;

export type OwnWorkSubsystem = keyof typeof RUNS_AS_SYSTEM;

export const OWN_WORK_SUBSYSTEMS = Object.keys(RUNS_AS_SYSTEM) as OwnWorkSubsystem[];

export interface OwnWorkInput {
	/** Which of them the project has installed. */
	installed: ReadonlySet<OwnWorkSubsystem>;
	/** `events.multi_tenant`: whether an event says whose it is. */
	eventsNameTheirTenant: boolean;
}

/** The grant set `project init` writes, and `system` is given. */
export const SCAFFOLD_GRANT_SET = 'do_the_work';

/** The `system` role as it stands under `access.roles`: what `project init` writes, and what a project without it is told to add. */
export function systemRoleYaml(grantSet: string | null): string {
	return [
		`    ${SYSTEM_ROLE}:`,
		'      about: What jobs, integration runs and event handlers run as. No person has it.',
		`      grants: [${grantSet ?? ''}]`,
	].join('\n');
}

/** Both problems, for a project that declares roles (one that doesn't is told so once, by the table). */
export function ownWorkIssues(
	input: OwnWorkInput & {
		roles: readonly string[];
		grantSets: readonly string[];
		definitions: Iterable<{ entity: { name: string }; tenant_scoped?: TenantScopedDeclaration }>;
	},
): AccessIssue[] {
	const issues: AccessIssue[] = [];
	const starts = OWN_WORK_SUBSYSTEMS.filter((s) => input.installed.has(s)).map((s) => RUNS_AS_SYSTEM[s]);
	if (starts.length > 0 && !input.roles.includes(SYSTEM_ROLE)) {
		const grantSet = input.grantSets.includes(SCAFFOLD_GRANT_SET) ? SCAFFOLD_GRANT_SET : null;
		const grant = grantSet === null ? ', and grant it what they do' : '';
		issues.push(
			accessIssue(
				'coverage',
				'access.roles',
				`${and(starts)} run as the role '${SYSTEM_ROLE}', which is not declared, so they hold no permission. ` +
					`Add it under access.roles${grant}:\n${systemRoleYaml(grantSet)}`,
			),
		);
	}
	const scoped = [...input.definitions].filter((d) => isTenantScoped(d.tenant_scoped)).map((d) => d.entity.name);
	if (input.installed.has('events') && !input.eventsNameTheirTenant && scoped.length > 0) {
		issues.push(
			accessIssue(
				'coverage',
				'events.multi_tenant',
				`${and(scoped)} ${scoped.length === 1 ? 'belongs' : 'belong'} to a tenant, and this app's events don't say whose they are, ` +
					'so a handler or a triggered job that reads one fails, and its event is not handled again. Set `events: { multi_tenant: true }` ' +
					'and re-run `codegen subsystem install events --force`; on the Drizzle backend, migrate too: domain_events gains tenant_id.',
			),
		);
	}
	return issues;
}

/** How many names a list says before "and N more". */
const NAMED = 4;

function and(names: readonly string[]): string {
	const said = names.length > NAMED + 1 ? [...names.slice(0, NAMED), `${names.length - NAMED} more`] : names;
	return said.length < 2 ? said.join('') : `${said.slice(0, -1).join(', ')} and ${said.at(-1)}`;
}
