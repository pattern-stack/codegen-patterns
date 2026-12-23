/**
 * One request to the CLI, answered or refused: every endpoint that shells a `--json` command reads it here.
 *
 * A command that fails prints `{ command, status: 'error', error }` (CLI-2 §3), and `error` is the generator's own
 * reason: an entities folder that isn't there, a config that doesn't parse. It becomes the 502's detail, so the page
 * shows what the CLI said rather than the envelope it said it in, or that it "failed". Anything else without the key the
 * endpoint returns is a failure too, never an empty answer.
 */
import { runCliJson } from './cli-runner.js';

export class CliFailureError extends Error {
	readonly detail: string;
	constructor(what: string, detail: string) {
		super(`${what} failed`);
		this.name = 'CliFailureError';
		this.detail = detail;
	}
}

/**
 * Run `codegen <args> --json` in the project and return its payload, which has `key`. The exit code is not read: a
 * command that answers with problems (`entity validate`, a graph over a broken file) exits 1, and that is an answer.
 */
export async function cliAnswer<T extends object>(args: string[], projectDir: string, key: keyof T & string): Promise<T> {
	const { payload, stderr, stdout } = await runCliJson<T | { status?: unknown; error?: unknown }>(args, { cwd: projectDir });
	const what = args.join(' ');
	if (payload && 'status' in payload && payload.status === 'error' && typeof payload.error === 'string' && payload.error !== '') {
		throw new CliFailureError(what, payload.error);
	}
	if (!payload || !(key in payload)) throw new CliFailureError(what, stderr || stdout);
	return payload as T;
}
