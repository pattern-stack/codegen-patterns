import { execSync, type ExecSyncOptions } from 'node:child_process';

/** An install takes seconds; on a busy laptop a minute. */
const INSTALL_LIMIT_MS = 180_000;

/**
 * One command of a smoke's set-up. `bun add` can hang without a word: in CI one stood at "Resolving dependencies" until the
 * job's own limit, 15 minutes later, and the log named no reason. So an install that takes too long is stopped, said, and
 * tried once more. One that fails isn't: a version that doesn't exist, or a package that can't be read, is what a smoke is for.
 */
export function runCommand(cmd: string, options: ExecSyncOptions, limitMs = INSTALL_LIMIT_MS): void {
	if (!cmd.startsWith('bun add ')) return void execSync(cmd, options);
	// `exec`: the limit stops the shell's own process, which has to be the install's, or that one would go on beside the second.
	const install = () => execSync(`exec ${cmd}`, { ...options, timeout: limitMs, killSignal: 'SIGKILL' });
	try {
		install();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ETIMEDOUT') throw error;
		console.log(`stopped after ${limitMs / 1000} s, and tried once more: ${cmd}`);
		install();
	}
}
