/**
 * What an app needs beside its generated files to serve feeds (SYNC-2): the runtime files, in a vendored project, and the
 * packages. Both from the target's row of `SYNC_LAYERS`.
 */
import fs from 'node:fs';
import path from 'node:path';

import { configOrDefaults } from '../../config/project-config.js';
import { targetWiring } from '../../targets/apps.js';
import { patternStackHttpLayer } from '../../targets/http.js';
import type { SyncLayer } from '../../targets/sync.js';
import { writeGeneratedFile } from '../../utils/generated-file.js';
import type { Context } from './context.js';
import { loadRuntimeFile, vendoredRuntimeFiles } from './init-scaffold.js';
import { projectLayout } from './project-layout.js';

/**
 * Writes the runtime files feeds need into a vendored project that doesn't have them, and returns them. `project init` ran
 * before anything synced, so they come with the first entity that does; `project update` refreshes them with the rest.
 */
export function vendorSyncRuntime(ctx: Context, layer: SyncLayer, dryRun: boolean): string[] {
	const { target } = configOrDefaults(ctx.config);
	const { shared } = projectLayout(ctx.cwd, ctx.config);
	const needed = new Set(layer.runtimeFiles);
	return vendoredRuntimeFiles(targetWiring(target), patternStackHttpLayer(target), { sync: layer }).flatMap((v) => {
		const dest = path.join(shared, v.target);
		if (!needed.has(v.runtime) || fs.existsSync(dest)) return [];
		if (!dryRun) writeGeneratedFile(dest, loadRuntimeFile(v.runtime));
		return [dest];
	});
}

/** The packages feeds need that the project's `package.json` doesn't list, as `bun add` takes them. */
export function missingSyncPackages(ctx: Context, layer: SyncLayer): string[] {
	const file = path.join(ctx.cwd, 'package.json');
	const listed = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, string> | undefined>) : {};
	const has = (name: string) => ['dependencies', 'devDependencies', 'peerDependencies'].some((key) => listed[key]?.[name] !== undefined);
	return Object.entries(layer.packages).flatMap(([name, range]) => (has(name) ? [] : [`${name}@${range}`]));
}
