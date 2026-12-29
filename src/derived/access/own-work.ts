/**
 * What the app's own work needs from the declarations (ACCESS-2b-1): a role to run as, and to know whose it is.
 *
 * Work nobody asked for (a job, an event's handler, an integration run) runs as `system`, in the tenant its run or its
 * event names. Without the role it may do nothing; without the tenant it can't read an entity that has one.
 */

import { SYSTEM_ROLE } from '../../../runtime/access/names.js';
import { CONSUMER_SETUP_URL } from '../../../runtime/errors.js';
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
	/** The project has its own copy of the events' table (`runtime: vendored`), which an install writes. */
	ownEventsTable: boolean;
}

/** The grant set `project init` writes, and `system` is given. */
export const SCAFFOLD_GRANT_SET = 'do_the_work';

/** The `system` role, each key with its value as YAML: what `project init` writes, and what a project without it is told to add. */
export function systemRole(grantSet: string | null): { about: string; grants: string } {
	return {
		about: 'What jobs, integration runs and event handlers run as. No person has it.',
		grants: `[${grantSet ?? ''}]`,
	};
}

/** Where the problem of an undeclared `system` role is, and so where the role goes. */
export const ROLES_AT = 'access.roles';

/** Where the problem of events that don't say whose they are is. */
export const EVENTS_TENANT_AT = 'events.multi_tenant';

/** What writes the project's own `domain_events` again, by the option as it is then. It keeps the `events:` block. */
export const REWRITE_EVENTS_TABLE = 'codegen subsystem install events --force';

/** What the option also does, which an app whose handlers read no tenant's row would otherwise meet only when it runs. */
const FROM_THEN_ON =
	'From then on, an event published with nobody asking and no tenant named (a webhook, a script) is refused: ' +
	`"To the release where every permission is somebody's" in ${CONSUMER_SETUP_URL}`;

/** Both problems. A project that declares no roles (`null`) is told so once, by the table, and not of this one. */
export function ownWorkIssues(
	input: OwnWorkInput & {
		roles: readonly string[] | null;
		definitions: Iterable<{ entity: { name: string }; tenant_scoped?: TenantScopedDeclaration }>;
	},
): AccessIssue[] {
	const issues: AccessIssue[] = [];
	const starts = OWN_WORK_SUBSYSTEMS.filter((s) => input.installed.has(s)).map((s) => RUNS_AS_SYSTEM[s]);
	if (starts.length > 0 && input.roles !== null && !input.roles.includes(SYSTEM_ROLE)) {
		issues.push(
			accessIssue(
				'coverage',
				ROLES_AT,
				`${and(starts)} run as the role '${SYSTEM_ROLE}', which is not declared, so they hold no permission. ` +
					'Declare it, and grant it what they do.',
			),
		);
	}
	const scoped = [...input.definitions].filter((d) => isTenantScoped(d.tenant_scoped)).map((d) => d.entity.name);
	if (input.installed.has('events') && !input.eventsNameTheirTenant && scoped.length > 0) {
		const table = `, then run \`${REWRITE_EVENTS_TABLE}\`; on the Drizzle backend, migrate too: domain_events gains tenant_id.`;
		issues.push(
			accessIssue(
				'event_tenant',
				EVENTS_TENANT_AT,
				`${and(scoped)} ${scoped.length === 1 ? 'belongs' : 'belong'} to a tenant, and this app's events don't say whose they are, ` +
					'so a handler or a triggered job that reads one fails, and its event is not handled again. ' +
					`Turn it on${input.ownEventsTable ? table : '.'} ${FROM_THEN_ON}`,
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
