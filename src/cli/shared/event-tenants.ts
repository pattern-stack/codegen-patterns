/**
 * Whether this project's events say whose they are (`events.multi_tenant`), and what an install does about it
 * (ACCESS-2c-1): generation refuses an app with tenants whose events don't (`ownWorkIssues`), so no install may leave one
 * that way.
 */

import fs from 'node:fs';
import path from 'node:path';

import { REWRITE_EVENTS_TABLE } from '../../derived/access/index.js';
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

/** `events.multi_tenant`. */
export function eventsNameTheirTenant(ctx: Pick<Context, 'config'>): boolean {
	return ctx.config?.events?.multi_tenant === true;
}

/** Whether anything here belongs to a tenant: an entity does, or identity's workspaces are there for one to. */
export function hasTenants(ctx: Pick<Context, 'cwd' | 'config'>): boolean {
	if (isSubsystemInstalled(ctx, 'identity')) return true;
	const { entities, nonEntityDirs } = projectLayout(ctx.cwd, ctx.config);
	if (!fs.existsSync(entities)) return false;
	return loadEntitiesFromYaml(listEntityYamls(entities, nonEntityDirs)).successes.some((s) => isTenantScoped(s.definition.tenant_scoped));
}

export interface TurnedOn {
	/** What was done, or is left to do, as `subsystem install` says it; null when there was nothing to do. */
	message: string | null;
	/** The project's own table has to be written again. */
	rewriteTable: boolean;
}

/** Turn `events.multi_tenant` on, for an install that brings tenants to an app that has events already. */
export function turnEventsTenantOn(ctx: Context, { dryRun }: { dryRun: boolean }): TurnedOn {
	if (ctx.configPath === null || !isSubsystemInstalled(ctx, 'events') || eventsNameTheirTenant(ctx)) return { message: null, rewriteTable: false };
	const file = path.relative(ctx.cwd, ctx.configPath);
	const rewriteTable = ownEventsTable(ctx);
	const table = rewriteTable ? ', and domain_events written again with tenant_id: migrate before you deploy' : '';
	const say = (what: string) => `events: ${what} (events.multi_tenant in ${file}), so an event says which workspace it belongs to${table}.`;
	if (dryRun) return { message: say('would be turned on'), rewriteTable: false };
	const source = fs.readFileSync(ctx.configPath, 'utf8');
	const edit = setInBlock(source, 'events', 'multi_tenant', 'true');
	if (edit === null) return { message: `events: set events.multi_tenant to true in ${file}, then run \`${REWRITE_EVENTS_TABLE}\`.`, rewriteTable: false };
	writeRecorded(ctx.configPath, applyAccessEdits(source, [edit]));
	return { message: say('turned on'), rewriteTable };
}
