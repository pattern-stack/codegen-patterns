/**
 * `codegen update` over a definition the installed version refuses: it names the file, the key and the reason and
 * writes nothing, as `entity new` does. It used to end in a stack trace from a whole-set step.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';

import { ProjectSettingsCommand } from '../../cli/commands/project-settings.js';
import { ProjectUpdateCommand } from '../../cli/commands/project-update.js';
import { setJsonMode } from '../../cli/ui/json.js';

const tempDirs: string[] = [];

afterEach(() => {
	setJsonMode(false);
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

const SOUND = 'entity:\n  name: note\n  plural: notes\n  table: notes\nfields:\n  title:\n    type: string\n';
const REFUSED = SOUND.replace('  table: notes\n', '  table: notes\n  expose: [repository]\n');

function mkProject(entity?: string, runtime: 'package' | 'vendored' = 'package'): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-update-'));
	tempDirs.push(root);
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: ${runtime}\npaths:\n  entities: entities\n`);
	if (entity !== undefined) {
		fs.mkdirSync(path.join(root, 'entities'));
		fs.writeFileSync(path.join(root, 'entities', 'note.yaml'), entity);
	}
	return root;
}

/** Every file of the project and what it holds. */
function tree(root: string): Record<string, string> {
	const files = fs.readdirSync(root, { recursive: true, encoding: 'utf-8' }).sort();
	return Object.fromEntries(
		files
			.filter((f) => fs.statSync(path.join(root, f)).isFile())
			.map((f) => [f, fs.readFileSync(path.join(root, f), 'utf-8')]),
	);
}

async function run(argv: string[]): Promise<{ code: number; out: string }> {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	cli.register(ProjectUpdateCommand);
	cli.register(ProjectSettingsCommand);
	const chunks: string[] = [];
	const push = (...args: unknown[]) => {
		chunks.push(args.map((a) => String(a)).join(' ') + '\n');
	};
	const orig = {
		write: process.stdout.write.bind(process.stdout),
		log: console.log,
		warn: console.warn,
		error: console.error,
	};
	process.stdout.write = ((data: string | Uint8Array) => {
		chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}) as typeof process.stdout.write;
	console.log = push;
	console.warn = push;
	console.error = push;
	try {
		const code = await cli.run(argv);
		return { code, out: chunks.join('') };
	} finally {
		process.stdout.write = orig.write;
		console.log = orig.log;
		console.warn = orig.warn;
		console.error = orig.error;
	}
}

describe('codegen update — a refused definition', () => {
	for (const [runtime, flags] of [
		['package', []],
		['package', ['--dry-run']],
		['vendored', []],
		['vendored', ['--dry-run']],
	] as const) {
		test(`${runtime}: names the file, the key and the reason, and writes nothing ${flags.join(' ')}`, async () => {
			const root = mkProject(REFUSED, runtime);
			const before = tree(root);

			const { code, out } = await run(['project', 'update', '--cwd', root, ...flags]);

			expect(code).toBe(1);
			expect(out).toContain('note.yaml');
			expect(out).toContain('entity.expose.0');
			expect(out).toContain("'repository' is not a way in");
			expect(out).not.toContain('pre-flight should have stopped it');
			expect(out).not.toContain('    at ');
			expect(tree(root)).toEqual(before);
		});

		test(`${runtime}: --json prints one document with failed[] ${flags.join(' ')}`, async () => {
			const root = mkProject(REFUSED, runtime);
			const before = tree(root);

			const { code, out } = await run(['project', 'update', '--json', '--cwd', root, ...flags]);

			expect(code).toBe(1);
			const payload = JSON.parse(out) as { command: string; status: string; failed: unknown };
			expect(payload.command).toBe('project update');
			expect(payload.status).toBe('error');
			expect(JSON.stringify(payload.failed)).toContain('note.yaml');
			expect(JSON.stringify(payload.failed)).toContain('entity.expose.0');
			expect(tree(root)).toEqual(before);
		});
	}
});

describe('codegen project settings — a refused definition', () => {
	test('names the file and the key', async () => {
		const { code, out } = await run(['project', 'settings', '--cwd', mkProject(REFUSED)]);

		expect(code).toBe(1);
		expect(out).toContain('note.yaml');
		expect(out).toContain('entity.expose.0');
		expect(out).not.toContain('pre-flight should have stopped it');
	});

	test('--json prints one document with failed[]', async () => {
		const { code, out } = await run(['project', 'settings', '--json', '--cwd', mkProject(REFUSED)]);

		expect(code).toBe(1);
		const payload = JSON.parse(out) as { command: string; failed: unknown };
		expect(payload.command).toBe('project settings');
		expect(JSON.stringify(payload.failed)).toContain('entity.expose.0');
	});

	test('a project with no entities lists its settings', async () => {
		const { code } = await run(['project', 'settings', '--cwd', mkProject()]);

		expect(code).toBe(0);
	});
});

describe('codegen update — nothing to refuse', () => {
	for (const [name, entity] of [
		['a sound project', SOUND],
		['a project with no entities', undefined],
	] as const) {
		test(`${name} updates`, async () => {
			const root = mkProject(entity, 'vendored');

			const { code, out } = await run(['project', 'update', '--json', '--cwd', root]);

			expect(code).toBe(0);
			const payload = JSON.parse(out) as { runtime: Array<{ action: string }> };
			expect(payload.runtime.length).toBeGreaterThan(0);
			expect(Object.keys(tree(root)).length).toBeGreaterThan(entity === undefined ? 1 : 2);
		});
	}
});
