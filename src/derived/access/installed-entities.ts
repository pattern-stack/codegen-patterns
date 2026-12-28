/**
 * The entities an install adds, and what to tell the author about their permissions (ACCESS-2c-1). One table: the
 * installs put these permissions under `access.nobody`, and the block an app with none is given to paste does too. The
 * permissions' names are derived; only the entities are listed. A permission that an install's own operation asks for is
 * its `grant`: given to the roles named, in a grant set of its own, instead of being kept from everyone.
 */

import { IDENTITY_ENTITIES, ROLES, WORKSPACE_COMMAND_PERMISSIONS } from '../../../runtime/subsystems/identity/names.js';

export interface InstallGrant {
	/** The grant set's name in `access.grant_sets`. */
	set: string;
	about: string;
	entity: string;
	actions: readonly string[];
	/** Every one of these has to be a role of the app's, or nothing is granted. */
	roles: readonly string[];
	/** The comment above the permission where it is kept from everyone instead, a line each. */
	note: readonly string[];
}

/** The permissions a grant gives, by name; none for an install that grants nothing. */
export const grantedByInstall = (grant: InstallGrant | undefined): string[] => (grant?.actions ?? []).map((action) => `${grant!.entity}.${action}`);

export interface InstalledEntities {
	entities: readonly string[];
	/** The comment above the list, a line each. */
	note: readonly string[];
	grant?: InstallGrant;
}

/** `membership.list_members`, as the grant's entity and action. */
const [LIST_ENTITY, LIST_ACTION] = WORKSPACE_COMMAND_PERMISSIONS['membership list'].split('.') as [string, string];

export const INSTALLED_ENTITIES = {
	identity: {
		entities: IDENTITY_ENTITIES,
		note: [
			"Identity's own operations don't need these. A sign-in that adds people through UserService needs user.read (it",
			'looks them up first) and user.create: take those two out of this list, and grant them to the role system.',
		],
		grant: {
			set: 'see_members',
			about: 'See who is in the workspace, by name, with their roles.',
			entity: LIST_ENTITY,
			actions: [LIST_ACTION],
			roles: ROLES,
			note: ['Nobody can list who is in a workspace until some role is granted this.'],
		},
	},
	'auth-integrations': {
		entities: ['connection'],
		note: [
			"The connection store doesn't need these. A page of connected accounts does: connection.read to list them and",
			'connection.disconnect to end one. Take them out of this list, and grant them to whoever uses that page. Each reaches',
			"that person's own accounts, and anybody's whose rows your app lets them read ('org' or 'superuser' scope).",
		],
	},
} as const satisfies Readonly<Record<string, InstalledEntities>>;

export type EntityInstall = keyof typeof INSTALLED_ENTITIES;

export const ENTITY_INSTALLS = Object.keys(INSTALLED_ENTITIES) as EntityInstall[];
