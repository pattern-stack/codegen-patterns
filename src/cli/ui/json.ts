/**
 * JSON mode state + structured output helper.
 *
 * When enabled, the UI helpers (printSuccess, withStatus, renderPane, renderHints)
 * short-circuit so commands can emit pure JSON without visual noise.
 *
 * What a run has said is kept beside it, so that `runCli` (`../run-cli.ts`) can tell a failure that printed its own
 * payload from one that said nothing, and say it (CLI-2 §3, #889).
 */

let jsonMode = false;
let payloadPrinted = false;
let unsaidErrors: string[] = [];

export function setJsonMode(enabled: boolean): void {
	jsonMode = enabled;
}

export function isJsonMode(): boolean {
	return jsonMode;
}

/** The one way a payload is printed. A command prints at most one. */
export function printJson(data: unknown): void {
	payloadPrinted = true;
	process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

/** An error text mode would have printed (`printError`), which JSON mode keeps for the envelope, or for stderr. */
export function keepError(message: string): void {
	unsaidErrors.push(message);
}

/** Start a run: nothing said yet. */
export function startRun(opts: { json: boolean }): void {
	jsonMode = opts.json;
	payloadPrinted = false;
	unsaidErrors = [];
}

export function runSaid(): { payload: boolean; errors: readonly string[] } {
	return { payload: payloadPrinted, errors: unsaidErrors };
}
