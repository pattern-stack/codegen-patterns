/** The files a run deletes, with the reason: the one line for it. A dry run says the same, before they are gone. */
import path from 'node:path';

import { printInfo } from '../ui/output.js';
import type { Context } from './context.js';

export function printRemoved(ctx: Context, why: string, files: readonly string[], { dryRun = false }: { dryRun?: boolean } = {}): void {
	for (const f of files) printInfo(`${dryRun ? '[dry run] ' : ''}removed (${why}): ${path.relative(ctx.cwd, f)}`);
}
