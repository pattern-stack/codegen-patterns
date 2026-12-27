/**
 * The repo's own tools, for a test that runs one from a temp folder (CLI-2 §6, #885).
 *
 * `bunx tsc` there finds no local TypeScript, so it fetches the newest release into a cache every process on the machine
 * shares: another compiler than the one the repo and its apps pin, and a failure while another run refills the cache.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '../..');

const TOOLS = { tsc: 'typescript/bin/tsc', hygen: 'hygen/dist/bin.js' } as const;

/** The installed tool's own entry file. */
export const findPinned = (tool: keyof typeof TOOLS): string => path.join(REPO_ROOT, 'node_modules', TOOLS[tool]);

/** One run: what `tscGateErrors` judges. `code` is null when it was killed or never started, which is no pass. */
export interface PinnedRun {
	code: number | null;
	output: string;
}

export function runPinned(tool: keyof typeof TOOLS, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeout?: number }): PinnedRun {
	const { status, stdout, stderr, error } = spawnSync(process.execPath, [findPinned(tool), ...args], { encoding: 'utf8', ...opts });
	return { code: status, output: `${stdout ?? ''}${stderr ?? ''}${error?.message ?? ''}` };
}
