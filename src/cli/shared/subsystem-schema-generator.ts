/**
 * `<generated>/subsystems-schema.ts`: every installed subsystem's Drizzle tables and enums, re-exported from the files
 * that declare them (`SUBSYSTEM_TABLES`), so `<generated>/schema.ts`, the one module drizzle-kit reads, holds them
 * beside the entities' (SCHEMA-1, #348). Nothing in the app points at this file.
 *
 * **Every installed subsystem is listed, whatever its backend**, and so is each one its tables reference: the bridge's
 * `bridge_delivery` has a foreign key to `domain_events`, so a barrel naming one without the other gives a migration
 * that can't apply. One is left out only when a vendored memory install has no such file (cache's, the bridge's). A
 * storage-only target has no subsystems.
 */

import fs from 'node:fs';
import path from 'node:path';

import { configOrDefaults } from '../../config/project-config.js';
import { SUBSYSTEMS_SCHEMA_MODULE } from '../../config/schema-modules.js';
import { targetPairRow } from '../../targets/pairs.js';
import { CODEGEN_BANNER, generating, writeGeneratedFile } from '../../utils/generated-file.js';
import { relativeImport } from '../../utils/import-path.js';
import { rowFor } from '../../utils/keyed-row.js';
import type { Context } from './context.js';
import { projectLayout } from './project-layout.js';
import { resolveRuntimeMode, runtimeImport, type RuntimeMode } from './runtime-import.js';
import { resolveInstalledSubsystemsSync, type SubsystemName } from './subsystem-detect.js';
import { SUBSYSTEM_TABLES, SUBSYSTEMS_WITH_TABLES, vendoredLeafFile } from './subsystem-tables.js';

const HEADER = `${CODEGEN_BANNER}
// Every installed subsystem's tables and enums, from the files that declare them. \`./schema\` exports them beside the
// entities', so drizzle-kit sees both.

`;

/** The barrel's content: an \`export *\` from each module. */
export function buildSubsystemSchemaBarrel(modules: readonly string[]): string {
	return `${HEADER}${modules.length === 0 ? 'export {};' : modules.map((m) => `export * from '${m}';`).join('\n')}\n`;
}

/** Per runtime mode: whether this project has an installed subsystem's leaf file, and the module the barrel names for it. */
const LEAVES: Readonly<
	Record<
		RuntimeMode,
		{ has(ctx: Context, name: SubsystemName): boolean; module(ctx: Context, runtime: string, barrelFile: string): string }
	>
> = {
	package: { has: () => true, module: (_ctx, runtime) => runtimeImport('package', runtime) },
	vendored: {
		has: (ctx, name) => {
			const leaf = vendoredLeafFile(name);
			return leaf === null || fs.existsSync(path.join(projectLayout(ctx.cwd, ctx.config).subsystems, leaf));
		},
		module: (ctx, runtime, barrelFile) =>
			relativeImport(barrelFile, path.join(projectLayout(ctx.cwd, ctx.config).shared, runtime)),
	},
};

/** The subsystems whose tables this project has, in the registry's order: what the barrel lists. */
export function subsystemsWithTables(ctx: Context): SubsystemName[] {
	if (targetPairRow(configOrDefaults(ctx.config).target).layers === 'storage') return [];
	const leaves = rowFor('runtime mode', LEAVES, resolveRuntimeMode(ctx.config));
	const listed = new Set<SubsystemName>();
	for (const { name } of resolveInstalledSubsystemsSync(ctx)) {
		const row = SUBSYSTEM_TABLES[name];
		if (!row || !leaves.has(ctx, name)) continue;
		for (const n of [name, ...(row.references ?? [])]) listed.add(n);
	}
	return SUBSYSTEMS_WITH_TABLES.filter((name) => listed.has(name));
}

/** The module the barrel (at `barrelFile`) re-exports for a subsystem. */
function leafModule(ctx: Context, name: SubsystemName, barrelFile: string): string {
	const { leaf } = SUBSYSTEM_TABLES[name]!;
	return 'package' in leaf
		? leaf.package
		: rowFor('runtime mode', LEAVES, resolveRuntimeMode(ctx.config)).module(ctx, leaf.runtime, barrelFile);
}

export interface SubsystemSchemaBarrelResult {
	/** Absolute path to the written file (or where it would be written). */
	schemaBarrel: string;
	/** The subsystems whose tables it lists. */
	emitted: SubsystemName[];
	content: string;
}

/**
 * Write `<generated>/subsystems-schema.ts` (JOBS-0, #655: `schema.ts` imports it, so a failure throws a
 * `GeneratedFileError` naming it and the command fails). `regenerateBarrels` calls it, and so do `subsystem install`
 * and `remove`, in every runtime mode.
 */
export function regenerateSubsystemSchemaBarrel(opts: {
	ctx: Context;
	generatedDir?: string;
	dryRun?: boolean;
}): SubsystemSchemaBarrelResult {
	const { ctx, dryRun = false } = opts;
	const schemaBarrel = path.resolve(
		opts.generatedDir ?? projectLayout(ctx.cwd, ctx.config).generated,
		`${SUBSYSTEMS_SCHEMA_MODULE}.ts`,
	);
	return generating(schemaBarrel, () => {
		const emitted = subsystemsWithTables(ctx);
		const content = buildSubsystemSchemaBarrel(emitted.map((name) => leafModule(ctx, name, schemaBarrel)));
		if (!dryRun) writeGeneratedFile(schemaBarrel, content);
		return { schemaBarrel, emitted, content };
	});
}
