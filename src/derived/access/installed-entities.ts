/**
 * The entities an install adds, and what to tell the author about their permissions (ACCESS-2c-1). One table: the
 * installs put these permissions under `access.nobody`, and the block an app with none is given to paste does too. The
 * permissions' names are derived; only the entities are listed.
 */

import { IDENTITY_ENTITIES } from '../../../runtime/subsystems/identity/names.js';

export interface InstalledEntities {
	entities: readonly string[];
	/** The comment above the list, a line each. */
	note: readonly string[];
}

export const INSTALLED_ENTITIES = {
	identity: {
		entities: IDENTITY_ENTITIES,
		note: [
			"Identity's own operations don't need these. A sign-in that adds people through UserService needs user.read (it",
			'looks them up first) and user.create: take those two out of this list, and grant them to the role system.',
		],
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
