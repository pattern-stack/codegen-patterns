/**
 * Whether this project's events and sync runs say whose they are (`<subsystem>.multi_tenant`), and what an install does
 * about it (ACCESS-2c-1): generation refuses an app with tenants where one doesn't (`ownWorkIssues`), so no install may
 * leave one that way.
 */

import fs from 'node:fs';
import path from 'node:path';

import { TENANT_NAMERS, TENANT_NAMING, tenantOptionAt, type TenantNaming } from '../../derived/access/index.js';
import { isTenantScoped } from '../../schema/tenancy.js';
import { listEntityYamls } from '../../utils/find-yaml-files.js';
import { writeRecorded } from '../../utils/written-files.js';
import { loadEntitiesFromYaml } from '../../utils/yaml-loader.js';
import { applyAccessEdits, setInBlock } from './access-edit.js';
import type { Context } from './context.js';
import { projectLayout } from './project-layout.js';
import { resolveRuntimeMode, type RuntimeMode } from './runtime-import.js';
import { isSubsystemInstalled } from './subsystem-detect.js';

/** Whether the project has its own copy of the events' table, which `subsystem install events` writes. The packaged one always has the column. */
const OWN_EVENTS_TABLE: Readonly<Record<RuntimeMode, boolean>> = { package: false, vendored: true };

export const ownEventsTable = (ctx: Context): boolean => OWN_EVENTS_TABLE[resolveRuntimeMode(ctx.config)];

/** Each `<subsystem>.multi_tenant`. */
export function namesItsTenant(ctx: Pick<Context, 'config'>): Record<TenantNaming, boolean> {
	return Object.fromEntries(TENANT_NAMING.map((name) => [name, ctx.config?.[name]?.multi_tenant === true])) as Record<TenantNaming, boolean>;
}

/** Whether anything here belongs to a tenant: an entity does, or identity's workspaces are there for one to. */
export function hasTenants(ctx: Pick<Context, 'cwd' | 'config'>): boolean {
	if (isSubsystemInstalled(ctx, 'identity')) return true;
	const { entities, nonEntityDirs } = projectLayout(ctx.cwd, ctx.config);
	if (!fs.existsSync(entities)) return false;
	return loadEntitiesFromYaml(listEntityYamls(entities, nonEntityDirs)).successes.some((s) => isTenantScoped(s.definition.tenant_scoped));
}

export interface TurnedOn {
	name: TenantNaming;
	/** What was done, or is left to do, as `subsystem install` says it; null when there was nothing to do. */
	message: string | null;
	/** The project's own table has to be written again. */
	rewriteTable: boolean;
}

/** What turning each one on does, beyond the line in the config. Only the events' table has a column the option decides. */
const TURNING_ON: Readonly<Record<TenantNaming, { rewritesTable(ctx: Context): boolean; says: string; table: string }>> = {
	events: { rewritesTable: ownEventsTable, says: 'so an event says which workspace it belongs to', table: ', and domain_events written again with tenant_id: migrate before you deploy' },
	integration: { rewritesTable: () => false, says: "so a sync run says which workspace it works in: set tenant_id on the integration_subscriptions rows you have, because a run reads only its own tenant's cursor", table: '' },
};

/** Turn one `multi_tenant` on, for an install that brings tenants to an app that has the subsystem already. */
function turnOn(ctx: Context, name: TenantNaming, { dryRun }: { dryRun: boolean }): TurnedOn {
	const nothing = { name, message: null, rewriteTable: false };
	if (ctx.configPath === null || !isSubsystemInstalled(ctx, name) || namesItsTenant(ctx)[name]) return nothing;
	const at = tenantOptionAt(name);
	const file = path.relative(ctx.cwd, ctx.configPath);
	const row = TURNING_ON[name];
	const rewriteTable = row.rewritesTable(ctx);
	const say = (what: string) => `${name}: ${what} (${at} in ${file}), ${row.says}${rewriteTable ? row.table : ''}.`;
	if (dryRun) return { name, message: say('would be turned on'), rewriteTable: false };
	const source = fs.readFileSync(ctx.configPath, 'utf8');
	const edit = setInBlock(source, name, 'multi_tenant', 'true');
	if (edit === null) {
		const then = TENANT_NAMERS[name].then({ ownEventsTable: ownEventsTable(ctx) }).map((c) => `, then run \`${c}\``).join('');
		return { name, message: `${name}: set ${at} to true in ${file}${then}.`, rewriteTable: false };
	}
	writeRecorded(ctx.configPath, applyAccessEdits(source, [edit]));
	return { name, message: say('turned on'), rewriteTable };
}

/** Every one of them, one after the other: each reads the config as the one before left it. */
export function turnTenantsOn(ctx: Context, options: { dryRun: boolean }): TurnedOn[] {
	return TENANT_NAMING.map((name) => turnOn(ctx, name, options));
}
