/**
 * A provider YAML the author has to fix, met by a command with no pre-flight of its own: the composition's refusal
 * prints as one message with exit 1 and no stack, and under `--json` as the one error document. A bug keeps its stack.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli, Command, Option } from 'clipanion';

import { runCli } from '../../cli/run-cli.js';
import { loadContext } from '../../cli/shared/context.js';
import { writePatternStackComposition } from '../../cli/shared/pattern-stack-composition.js';
import { setJsonMode } from '../../cli/ui/json.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-refusal-'));
fs.writeFileSync(path.join(root, 'codegen.config.yaml'), 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n');
fs.mkdirSync(path.join(root, 'definitions/providers'), { recursive: true });
fs.writeFileSync(path.join(root, 'definitions/providers/hubspot.yaml'), 'slug: hubspot\nsurfacez: [crm]\n');

afterEach(() => setJsonMode(false));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

class Compose extends Command {
	static override paths = [['compose']];
	json = Option.Boolean('--json', false);
	async execute(): Promise<number> {
		writePatternStackComposition(await loadContext({ cwd: root, json: false }), { dryRun: true });
		return 0;
	}
}

class Crash extends Command {
	static override paths = [['crash']];
	async execute(): Promise<number> {
		throw new TypeError('a bug');
	}
}

async function run(argv: string[]): Promise<{ code: number; out: string }> {
	const cli = new Cli({ binaryName: 'codegen' });
	cli.register(Compose);
	cli.register(Crash);
	const chunks: string[] = [];
	const orig = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((data: string | Uint8Array) => {
		chunks.push(String(data));
		return true;
	}) as typeof process.stdout.write;
	try {
		const code = await runCli(cli, argv);
		return { code, out: chunks.join('') };
	} finally {
		process.stdout.write = orig;
	}
}

describe('a refused provider YAML, from a command with no pre-flight', () => {
	test('one message naming the file, exit 1, no stack', async () => {
		const { code, out } = await run(['compose']);
		expect(code).toBe(1);
		expect(out).toContain('definitions/providers: ');
		expect(out).toContain('hubspot.yaml');
		expect(out).not.toContain('Internal Error');
		expect(out).not.toMatch(/\n\s+at /);
	});

	test('--json: one document with status error', async () => {
		const { code, out } = await run(['compose', '--json']);
		expect(code).toBe(1);
		expect(JSON.parse(out)).toMatchObject({ command: 'compose', status: 'error', error: expect.stringContaining('definitions/providers: ') });
	});

	test('a bug still shows its stack', async () => {
		const { out } = await run(['crash']);
		expect(out).toMatch(/\n\s+at /);
	});
});
