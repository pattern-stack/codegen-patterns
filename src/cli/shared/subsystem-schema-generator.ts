/**
 * Subsystem schema barrel generator — writes `<generated>/subsystems-schema.ts`,
 * a value re-export of every installed subsystem's Drizzle tables AND pgEnums so
 * drizzle-kit discovers them with zero consumer hand-editing.
 *
 * Background (the "#9 footgun"): a subsystem's tables (`domain_events`, the
 * `@pattern-stack/jobs` `job_runs` family, `bridge_delivery`, `integration_*`)
 * and its pgEnums (bridge's 1, integration's 5; events and jobs have none —
 * their enum columns are text) are declared in the subsystem runtime, NOT in the consumer's
 * hand-authored `src/schema.ts`. drizzle-kit only emits `CREATE TABLE` / `CREATE
 * TYPE` for schema objects it can reach from its `schema` entrypoint. Before
 * this generator the consumer had to hand-re-export each table + enum or the
 * migration silently skipped them.
 *
 * The consumer folds this barrel into their drizzle-kit schema entrypoint once:
 *
 *   // src/schema.ts
 *   export * from './generated/schema';            // entity tables
 *   export * from './generated/subsystems-schema'; // subsystem tables + enums
 *
 * Mode-aware (ADR-037):
 *   - `package`  → re-exports from `@pattern-stack/codegen/runtime/subsystems/
 *     <name>/index` (events also resolves there; the single `/subsystems`
 *     barrel re-exports the same symbols but the per-subsystem index is the
 *     uniform choice for schema objects).
 *   - `vendored` → re-exports from `<subsystemsRel>/<name>` (the consumer's
 *     vendored per-subsystem barrel).
 *
 * Pattern mirrors barrel-generator.ts / subsystem-barrel-generator.ts: HEADER
 * constant, pure content-builder, mkdirSync({recursive:true}) + writeFileSync
 * with dry-run `written:false` semantics.
 */

import fs from 'node:fs';
import path from 'node:path';

import { configOrDefaults } from '../../config/project-config.js';
import { targetWiring, type TargetWiring } from '../../targets/apps.js';
import type { Context } from './context.js';
import {
	configuredInstalledSubsystems,
	detectInstalledSubsystems,
	type InstalledSubsystem,
	type SubsystemName,
} from './subsystem-detect.js';
import { GeneratedFileError, generating } from '../../utils/generated-file.js';
import { projectLayout } from './project-layout.js';
import { resolveRuntimeMode, runtimeImport, type RuntimeMode } from './runtime-import.js';

// ---------------------------------------------------------------------------
// Per-subsystem schema-symbol manifest
// ---------------------------------------------------------------------------

/**
 * The exported Drizzle SCHEMA value symbols (tables + pgEnums) per subsystem,
 * exactly as re-exported from each subsystem's public barrel. Confirmed against
 * `runtime/subsystems/{events,jobs,bridge,integration}/*.schema.ts` +
 * their `index.ts` barrels:
 *
 *   - events:      `domainEvents` table only — its status/direction/pool/tier
 *                  columns are TEXT-enums (no `pgEnum`), so NO `CREATE TYPE`.
 *   - jobs:        the seven `@pattern-stack/jobs/postgres` tables (`job_runs`,
 *                  `job_run_steps`, …), re-exported by the jobs index; text
 *                  columns, no pgEnum (JOBS-3).
 *   - bridge:      `bridge_delivery` table + 1 pgEnum.
 *   - integration: `integration_subscriptions` / `integration_runs` /
 *                  `integration_run_items` tables + 5 pgEnums.
 *
 * `cache` / `storage` etc. are intentionally absent — only the subsystems whose
 * tables drizzle-kit must create are listed. auth's `auth_oauth_state` is listed
 * under pattern-stack only (`SCHEMA_ORDER`): under Nest it lands via its own Hygen
 * schema template (#284).
 */
export const SCHEMA_SYMBOLS: Partial<Record<SubsystemName, string[]>> = {
	events: ['domainEvents'],
	jobs: [
		'jobRuns',
		'jobRunSteps',
		'jobRunItems',
		'jobRunChunks',
		'jobRunEvents',
		'jobRunValues',
		'jobItemResults',
		'jobRunCalls',
	],
	bridge: ['bridgeDelivery', 'bridgeDeliveryStatusEnum'],
	integration: [
		'integrationSubscriptions',
		'integrationRuns',
		'integrationRunItems',
		'integrationRunDirectionEnum',
		'integrationRunActionEnum',
		'integrationRunStatusEnum',
		'integrationRunItemOperationEnum',
		'integrationRunItemStatusEnum',
	],
	auth: ['authOAuthState'],
};

/**
 * The subsystems that contribute schema, in a deterministic emit order, by wiring. Under pattern-stack auth's
 * `auth_oauth_state` is listed too (S-2): the `auth` system's state store writes it, and nothing else tells drizzle-kit
 * about it. Nest's barrel leaves it out, as before (#284).
 */
const NEST_SCHEMA_ORDER: readonly SubsystemName[] = ['events', 'jobs', 'bridge', 'integration'];
const SCHEMA_ORDER: Readonly<Record<TargetWiring, readonly SubsystemName[]>> = {
	nest: NEST_SCHEMA_ORDER,
	'pattern-stack': [...NEST_SCHEMA_ORDER, 'auth'],
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SubsystemSchemaBarrelOptions {
	ctx: Context;
	/** Defaults to `projectLayout(ctx.cwd, ctx.config).generated`. */
	generatedDir?: string;
	dryRun?: boolean;
}

export interface SubsystemSchemaBarrelResult {
	/** Absolute path to the written file (or where it would be written). */
	schemaBarrel: string;
	/** Subsystem names whose schema symbols were emitted. */
	emitted: SubsystemName[];
	content: string;
	written: boolean;
}

const HEADER = `// AUTO-GENERATED by @pattern-stack/codegen. Do not edit.
// Subsystem Drizzle schema barrel — re-exports the tables + pgEnums of every
// installed subsystem so drizzle-kit emits their CREATE TABLE / CREATE TYPE.
//
// Fold into your drizzle-kit schema entrypoint once, alongside the entity
// schema barrel:
//
//   // src/schema.ts
//   export * from './generated/schema';            // entity tables
//   export * from './generated/subsystems-schema'; // subsystem tables + enums
//
// Regenerated by every \`codegen entity new\` / \`codegen subsystem install\`.

`;

// ---------------------------------------------------------------------------
// Import-specifier resolution (mode-aware, ADR-037)
// ---------------------------------------------------------------------------

/**
 * Where a subsystem's schema barrel symbols are re-exported FROM, per mode.
 *
 *   - `package`  → `@pattern-stack/codegen/runtime/subsystems/<name>/index`
 *   - `vendored` → `<subsystemsRel>/<name>`
 */
/** A subsystem schema's entry, by wiring: under pattern-stack (S-1) the Nest-free `core` (the `index` re-exports the Nest module). */
const SCHEMA_ENTRY: Record<TargetWiring, { vendoredSuffix: string; packageEntry: string }> = {
	nest: { vendoredSuffix: '', packageEntry: 'index' },
	'pattern-stack': { vendoredSuffix: '/core', packageEntry: 'core' },
};

function schemaImportFor(
	mode: RuntimeMode,
	subsystem: SubsystemName,
	subsystemsRel: string,
	wiring: TargetWiring,
): string {
	const entry = SCHEMA_ENTRY[wiring];
	return mode === 'vendored'
		? `${subsystemsRel}/${subsystem}${entry.vendoredSuffix}`
		: runtimeImport('package', `subsystems/${subsystem}/${entry.packageEntry}`);
}

// ---------------------------------------------------------------------------
// Pure content builder
// ---------------------------------------------------------------------------

/**
 * Build the subsystem schema barrel content. Pure — no fs / DI. Emits one
 * `export { tableA, enumB, ... } from '<import>';` line per installed subsystem
 * that contributes schema. Empty installed set → `export {};` (valid empty
 * module; mirrors the entity schema barrel's empty case).
 */
export function buildSubsystemSchemaBarrel(
	installed: InstalledSubsystem[],
	subsystemsRel: string,
	mode: RuntimeMode,
	wiring: TargetWiring = 'nest',
): { content: string; emitted: SubsystemName[] } {
	const actable = installed.filter((i) => i.status !== 'incomplete');
	const installedNames = new Set(actable.map((i) => i.name));
	const emitted: SubsystemName[] = [];
	const lines: string[] = [];

	for (const name of SCHEMA_ORDER[wiring]) {
		if (!installedNames.has(name)) continue;
		const symbols = SCHEMA_SYMBOLS[name];
		if (!symbols || symbols.length === 0) continue;
		const importSpec = schemaImportFor(mode, name, subsystemsRel, wiring);
		lines.push(`export { ${symbols.join(', ')} } from '${importSpec}';`);
		emitted.push(name);
	}

	const body = lines.length === 0 ? 'export {};\n' : lines.join('\n') + '\n';
	return { content: HEADER + body, emitted };
}

// ---------------------------------------------------------------------------
// Public entrypoint
// ---------------------------------------------------------------------------

/**
 * Resolve the installed set + mode, then write
 * `<generated>/subsystems-schema.ts`. Same mode-aware install resolution as the
 * subsystem composition barrel (config-driven in package mode, vendored-scan in
 * vendored mode).
 */
export async function regenerateSubsystemSchemaBarrel(
	opts: SubsystemSchemaBarrelOptions,
): Promise<SubsystemSchemaBarrelResult> {
	const { ctx, dryRun = false } = opts;
	const generatedDir = opts.generatedDir ?? projectLayout(ctx.cwd, ctx.config).generated;

	const mode = resolveRuntimeMode(ctx.config);
	const subsystemsAbs = projectLayout(ctx.cwd, ctx.config).subsystems;
	const barrelAbs = path.resolve(generatedDir, 'subsystems-schema.ts');
	let subsystemsRel = path
		.relative(path.dirname(barrelAbs), subsystemsAbs)
		.split(path.sep)
		.join('/');
	if (!subsystemsRel.startsWith('.')) subsystemsRel = './' + subsystemsRel;

	// JOBS-0 (#655): the Drizzle schema wiring imports this barrel — a failure
	// throws a `GeneratedFileError` naming it, and the command fails.
	let installed: InstalledSubsystem[];
	try {
		installed =
			mode === 'package'
				? configuredInstalledSubsystems(
						ctx.config as Record<string, unknown> | null | undefined,
					)
				: await detectInstalledSubsystems(ctx);
	} catch (err: unknown) {
		throw new GeneratedFileError(barrelAbs, err);
	}

	const { content, emitted } = generating(barrelAbs, () =>
		buildSubsystemSchemaBarrel(
			installed,
			subsystemsRel,
			mode,
			targetWiring(configOrDefaults(ctx.config).target),
		),
	);

	let written = false;
	if (!dryRun) {
		generating(barrelAbs, () => {
			fs.mkdirSync(path.dirname(barrelAbs), { recursive: true });
			fs.writeFileSync(barrelAbs, content);
		});
		written = true;
	}

	return { schemaBarrel: barrelAbs, emitted, content, written };
}
