/**
 * The tables each subsystem declares (SCHEMA-1, #348): one row per subsystem, the only list of them. What reads it:
 *
 *   - the schema barrel, `<generated>/subsystems-schema.ts`: an `export *` from each installed row's leaf;
 *   - the detection: a vendored install with no leaf file is not a whole install;
 *   - `subsystem remove`: a subsystem whose tables an installed one's reference is not removed first;
 *   - the one-table-one-owner check (TABLE-0), in the pre-flight and in the install: an entity can't take a subsystem's
 *     table;
 *   - the reading of `drizzle.config.ts`, and the tarball smoke, which opens each leaf in the published package.
 *
 * Types only are imported, so the detection can read it.
 */
import type { SqlTableOwner } from '../../config/table-naming.js';
import type { SubsystemName } from './subsystem-detect.js';

export interface SubsystemTables {
	/**
	 * The leaf: the module that declares the tables and loads nothing else, no Nest code included, so the barrel is the
	 * same under every wiring. A runtime module (under `runtime/`: vendored, or the published package's), or a package's.
	 */
	readonly leaf: { readonly runtime: string } | { readonly package: string };
	/** The tables' SQL names, as the leaf declares them (`subsystem-schema-generator.test.ts` holds the two equal). */
	readonly tables: readonly string[];
	/** The subsystems whose tables these have a foreign key to: their leaf is listed with this one. */
	readonly references?: readonly SubsystemName[];
}

export const SUBSYSTEM_TABLES: Readonly<Record<SubsystemName, SubsystemTables | null>> = {
	events: { leaf: { runtime: 'subsystems/events/domain-events.schema' }, tables: ['domain_events'] },
	jobs: {
		leaf: { package: '@pattern-stack/jobs/schema' },
		tables: [
			'job_runs',
			'job_run_steps',
			'job_run_items',
			'job_run_chunks',
			'job_run_events',
			'job_run_values',
			'job_item_results',
			'job_run_calls',
		],
	},
	bridge: {
		leaf: { runtime: 'subsystems/bridge/bridge-delivery.schema' },
		tables: ['bridge_delivery'],
		references: ['events'],
	},
	integration: {
		leaf: { runtime: 'subsystems/integration/integration-audit.schema' },
		tables: ['integration_subscriptions', 'integration_runs', 'integration_run_items'],
	},
	auth: { leaf: { runtime: 'subsystems/auth/auth-oauth-state.schema' }, tables: ['auth_oauth_state'] },
	cache: { leaf: { runtime: 'subsystems/cache/cache.schema' }, tables: ['cache_entries'] },
	// Files or object storage, a config block, a read-only facade: no table of their own.
	storage: null,
	'openapi-config': null,
	observability: null,
	// Their tables are entities' (`connection`; `user`, `workspace`, `membership`): the entity barrel has them.
	'auth-integrations': null,
	identity: null,
};

/** The subsystems with a row, in the table's order: the order the barrel prints. */
export const SUBSYSTEMS_WITH_TABLES = (Object.keys(SUBSYSTEM_TABLES) as SubsystemName[]).filter(
	(name) => SUBSYSTEM_TABLES[name] !== null,
);

/** The vendored leaf's path under the subsystems root (`events/domain-events.schema.ts`), or null when none is vendored. */
export function vendoredLeafFile(name: SubsystemName): string | null {
	const leaf = SUBSYSTEM_TABLES[name]?.leaf;
	return leaf && 'runtime' in leaf ? `${leaf.runtime.replace(/^subsystems\//, '')}.ts` : null;
}

/** These subsystems' tables, for the one-table-one-owner check: no YAML declares them. */
export function subsystemTableOwners(names: readonly SubsystemName[]): SqlTableOwner[] {
	return names.flatMap((name) =>
		(SUBSYSTEM_TABLES[name]?.tables ?? []).map((table) => ({ table, owner: `subsystem '${name}'`, file: null })),
	);
}

/** The installed subsystems whose tables reference `name`'s. */
export function referencedBy(name: SubsystemName, installed: readonly SubsystemName[]): SubsystemName[] {
	return installed.filter((other) => SUBSYSTEM_TABLES[other]?.references?.includes(name));
}
