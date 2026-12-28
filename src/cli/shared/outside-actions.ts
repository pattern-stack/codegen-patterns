/**
 * What somebody can call over the network that no row of `ACTIONS` covers, and what decides about it instead
 * (ACCESS-2c-1). The catalog lists the operations of entities; these are not on one. They are named with the table, so a
 * reader isn't left to think the table is everything.
 *
 * Every subsystem and every way in has a row, `null` when it adds nothing of its own: `tsc` refuses a new one that
 * doesn't say. The live feeds are not here: a feed has its entity's permission (`ProjectAccess.feeds`).
 */

import { WORKSPACE_COMMAND_PERMISSIONS, WORKSPACE_ROUTES } from '../../../runtime/subsystems/identity/names.js';
import type { OutsideActions } from '../../derived/access/types.js';
import type { WayIn } from '../../schema/expose.js';
import { configOrDefaults } from '../../config/project-config.js';
import { projectWaysIn } from '../../targets/ways-in.js';
import type { Context } from './context.js';
import { resolveInstalledSubsystemsSync, type SubsystemName } from './subsystem-detect.js';

export const OUTSIDE_ACTIONS: Readonly<Record<SubsystemName | WayIn, OutsideActions | null>> = {
	events: null,
	jobs: null,
	cache: null,
	storage: null,
	integration: null,
	bridge: null,
	observability: null,
	// Its docs routes say what the API takes and answers, and hold no row.
	'openapi-config': null,
	auth: { operations: ['connect an account', 'its callback'], decides: 'whoever is signed in connects their own' },
	// The app reads and disconnects through its own routes, over the starter's facade.
	'auth-integrations': null,
	// The ones that ask for a permission are in the table already.
	identity: {
		operations: Object.keys(WORKSPACE_ROUTES).filter((name) => !(name in WORKSPACE_COMMAND_PERMISSIONS)),
		decides: "the caller's role in that workspace (ROLE_RIGHTS); `user me` answers whoever is signed in, with their own row",
	},
	// The entities' own operations: each asks its service, which has the entity's permission.
	rest: null,
	trpc: null,
	mcp: { operations: ['describe_entities'], decides: 'whoever is signed in; it names entities and fields, and no row' },
};

/** This project's, in the table's order. */
export function outsideActionsOf(ctx: Context): OutsideActions[] {
	const has = new Set<string>([...resolveInstalledSubsystemsSync(ctx).map((s) => s.name), ...projectWaysIn(configOrDefaults(ctx.config))]);
	return Object.entries(OUTSIDE_ACTIONS).flatMap(([name, row]) => (row !== null && has.has(name) ? [row] : []));
}
