/**
 * The runtime files a layer of the app needs beside its generated ones, in a vendored project: the feeds' (SYNC-2,
 * `SYNC_LAYERS`) and the connect routes' (AUTH-2, the `connect` of an `HTTP_LAYERS` row).
 */
import fs from 'node:fs';
import path from 'node:path';

import { writeGeneratedFile } from '../../utils/generated-file.js';
import type { Context } from './context.js';
import { loadRuntimeFile, VENDORED_RUNTIME_FILES } from './init-scaffold.js';
import { projectLayout } from './project-layout.js';

/**
 * Writes the files of `runtimeFiles` a vendored project doesn't have, and returns them with their text. `project init` ran before the app
 * had the layer, so they come with the first generation that needs them; `project update` refreshes them with the rest,
 * and removes them when the app no longer has the layer.
 */
export function vendorLayerRuntime(ctx: Context, { runtimeFiles }: { readonly runtimeFiles: readonly string[] }, dryRun: boolean): Array<{ path: string; content: string }> {
	const { shared } = projectLayout(ctx.cwd, ctx.config);
	const needed = new Set(runtimeFiles);
	return VENDORED_RUNTIME_FILES.flatMap((v) => {
		const dest = path.join(shared, v.target);
		if (!needed.has(v.runtime) || fs.existsSync(dest)) return [];
		const content = loadRuntimeFile(v.runtime);
		if (!dryRun) writeGeneratedFile(dest, content);
		return [{ path: dest, content }];
	});
}
