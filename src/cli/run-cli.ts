/**
 * One run of the CLI, and the one owner of "a command that fails says so under `--json`" (CLI-2 §3, #889).
 *
 * A command reports a failure with `printError` and its exit code, in either mode. In JSON mode `printError` prints
 * nothing, so a caller parsing stdout would get an empty string and a 1: here such a run ends with #669's envelope,
 * `{ command, status: 'error', error }`, made of the messages text mode would have shown, or of what stopped the command
 * before it began (a config that doesn't parse, an unknown command or option). A command that printed a payload of its
 * own gets no second document: whatever it kept with `printError` goes to stderr, where text mode puts it, so no reason
 * is dropped because a payload left it out.
 */
import { Writable } from 'node:stream';

import type { Cli, Command } from 'clipanion';

import { isJsonMode, printJson, runSaid, startRun } from './ui/json.js';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** What was typed, up to the first option: a command that doesn't exist has no other name. */
function typed(argv: readonly string[]): string {
	const option = argv.findIndex((a) => a.startsWith('-'));
	return (option === -1 ? argv : argv.slice(0, option)).join(' ');
}

function failure(command: string, error: string): void {
	printJson({ command, status: 'error', error });
}

export async function runCli(cli: Cli, argv: string[]): Promise<number> {
	startRun({ json: argv.includes('--json') });

	let command: Command;
	try {
		command = cli.process(argv);
	} catch (err: unknown) {
		// Text mode keeps Clipanion's own words, with the usage it adds.
		if (!isJsonMode()) return cli.run(argv);
		failure(typed(argv), messageOf(err));
		return 1;
	}

	// What Clipanion writes: help, or a thrown error with its stack. Held until the mode is known, since a command can
	// turn JSON mode on itself (`--format json`).
	const written: string[] = [];
	const held = new Writable({
		write(chunk, _encoding, done) {
			written.push(String(chunk));
			done();
		},
	});
	const thrown: unknown[] = [];
	const own = command.catch.bind(command);
	command.catch = async (err) => {
		thrown.push(err);
		return own(err);
	};

	const code = await cli.run(command, { stdout: held });

	const { payload, errors } = runSaid();
	const reasons = [...errors, ...thrown.map(messageOf)];
	if (isJsonMode() && code !== 0 && !payload) {
		failure((command.path ?? []).join(' ') || typed(argv), reasons.join('\n') || `exited ${code} without a reason`);
		return code;
	}
	if (isJsonMode() && reasons.length > 0) process.stderr.write(`${reasons.join('\n')}\n`);
	// Clipanion's own words: help. A failed JSON run's are the thrown error's stack, whose message is already said.
	if (written.length > 0 && !(isJsonMode() && code !== 0)) process.stdout.write(written.join(''));
	return code;
}
