/**
 * `codegen update` writes the runtime files this app has: the ones `subsystem install` writes, by `target.wiring`. It
 * used to filter by backend only, and added the Nest half to a pattern-stack app. What an earlier update wrote there is
 * named and left.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';
import ts from 'typescript';

import { ProjectUpdateCommand } from '../../cli/commands/project-update.js';
import subsystemNoun from '../../cli/commands/subsystem.js';
import { setJsonMode } from '../../cli/ui/json.js';

const RUNTIME = path.resolve(import.meta.dirname, '..', '..', '..', 'runtime', 'subsystems');
const SUBSYSTEMS = 'src/shared/subsystems';
const PATTERN_STACK = 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n';

// Installs and updates over several subsystems take longer than bun's 5 s.
setDefaultTimeout(180_000);

const tempDirs: string[] = [];

afterEach(() => {
	setJsonMode(false);
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

function mkProject(extra = PATTERN_STACK, runtime = 'vendored'): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-wiring-'));
	tempDirs.push(root);
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: ${runtime}\npaths:\n  backend_src: src\n${extra}`);
	return root;
}

async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const Cls of subsystemNoun.commandClasses) cli.register(Cls);
	cli.register(ProjectUpdateCommand);
	const chunks: string[] = [];
	const push = (...args: unknown[]) => {
		chunks.push(args.map((a) => String(a)).join(' ') + '\n');
	};
	const orig = { write: process.stdout.write.bind(process.stdout), log: console.log, warn: console.warn, error: console.error };
	process.stdout.write = ((data: string | Uint8Array) => {
		chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}) as typeof process.stdout.write;
	console.log = push;
	const errors: string[] = [];
	const pushError = (...args: unknown[]) => {
		push(...args);
		errors.push(args.map((a) => String(a)).join(' ') + '\n');
	};
	console.warn = pushError;
	console.error = pushError;
	try {
		const code = await cli.run(argv);
		return { code, out: chunks.join(''), err: errors.join('') };
	} finally {
		setJsonMode(false);
		process.stdout.write = orig.write;
		console.log = orig.log;
		console.warn = orig.warn;
		console.error = orig.error;
	}
}

async function install(root: string, ...names: string[]): Promise<void> {
	for (const name of names) {
		const { code, out } = await run(['subsystem', 'install', ...name.split(' '), '--force', '--json', '--cwd', root]);
		expect({ name, code, out: code === 0 ? '' : out }).toEqual({ name, code: 0, out: '' });
	}
}

type Entry = { name: string; unused: string[] };

async function update(root: string, ...flags: string[]): Promise<Entry[]> {
	const { code, out } = await run(['project', 'update', '--force', '--skip-skills', '--json', '--cwd', root, ...flags]);
	expect(code).toBe(0);
	return (JSON.parse(out) as { subsystems: Entry[] }).subsystems;
}

function files(root: string): string[] {
	const dir = path.join(root, SUBSYSTEMS);
	if (!fs.existsSync(dir)) return [];
	return fs
		.readdirSync(dir, { recursive: true, encoding: 'utf-8' })
		.filter((f) => fs.statSync(path.join(dir, f)).isFile())
		.sort();
}

/**
 * The subsystem files after an update of the shared runtime alone, which writes a few under `subsystems/` in any app
 * (the events protocol and what it imports): what the subsystem sync is measured from.
 */
async function withSharedRuntime(root: string): Promise<string[]> {
	await update(root, '--skip-subsystems');
	return files(root);
}

/** Every file under `src/shared` that loads Nest. */
function nestFiles(root: string): string[] {
	const dir = path.join(root, 'src/shared');
	return fs
		.readdirSync(dir, { recursive: true, encoding: 'utf-8' })
		.filter((f) => f.endsWith('.ts') && /from '@nestjs\//.test(fs.readFileSync(path.join(dir, f), 'utf-8')))
		.sort();
}

/** What an earlier update wrote into an app that doesn't use it. */
function leaveBehind(root: string, ...names: string[]): string[] {
	return names.map((name) => {
		fs.copyFileSync(path.join(RUNTIME, name), path.join(root, SUBSYSTEMS, name));
		return path.join(SUBSYSTEMS, name);
	});
}

describe('codegen update — a pattern-stack app keeps the files its install wrote', () => {
	const INSTALLS: Record<string, string[]> = {
		events: ['events'],
		'events on memory': ['events --backend memory'],
		auth: ['auth'],
		integration: ['integration'],
		jobs: ['jobs'],
		bridge: ['events', 'jobs', 'bridge'],
		identity: ['identity'],
		'all of them': ['events', 'jobs', 'bridge', 'auth', 'integration', 'identity'],
	};
	for (const [what, names] of Object.entries(INSTALLS)) {
		test(what, async () => {
			const root = mkProject();
			await install(root, ...names);
			const before = await withSharedRuntime(root);
			expect(before.length).toBeGreaterThan(0);

			const entries = await update(root);

			expect(files(root)).toEqual(before);
			expect(entries.flatMap((e) => e.unused ?? [])).toEqual([]);
			expect(nestFiles(root)).toEqual([]);
		});
	}
});

describe('codegen update — what an earlier update left in a pattern-stack app', () => {
	async function leftApp(): Promise<{ root: string; left: string[] }> {
		const root = mkProject();
		await install(root, 'events');
		const left = leaveBehind(root, 'events/events.module.ts', 'events/index.ts');
		fs.writeFileSync(path.join(root, SUBSYSTEMS, 'events/my-handler.ts'), '// the app wrote this\n');
		return { root, left };
	}

	test('names those files and no file of the app, and leaves them', async () => {
		const { root, left } = await leftApp();
		const before = await withSharedRuntime(root);

		const entries = await update(root);

		expect(entries.find((e) => e.name === 'events')?.unused).toEqual(left);
		expect(files(root)).toEqual(before);
	});

	test('says it once in text, and --dry-run says the same', async () => {
		const { root, left } = await leftApp();
		const lines = async (...flags: string[]) => {
			const { out } = await run(['project', 'update', '--force', '--skip-skills', '--cwd', root, ...flags]);
			return out.split('\n').filter((line) => line.includes('events.module.ts') || line.includes('Delete them'));
		};

		const dry = await lines('--dry-run');
		const real = await lines();

		expect(real.filter((line) => line.includes('Delete them once nothing imports them'))).toHaveLength(1);
		expect(real.filter((line) => line.includes(left[0]!))).toHaveLength(1);
		expect(dry).toEqual(real);
		expect((await update(root, '--dry-run'))[0]!.unused).toEqual(left);
	});

	test('stops naming them once they are deleted', async () => {
		const { root, left } = await leftApp();
		for (const file of left) fs.rmSync(path.join(root, file));

		const entries = await update(root);

		expect(entries.find((e) => e.name === 'events')?.unused).toEqual([]);
		for (const file of left) expect(fs.existsSync(path.join(root, file))).toBe(false);
	});
});

describe('codegen update — an app moved from Nest to pattern-stack', () => {
	/** The relative imports under `dirs` that resolve to no file. */
	function broken(root: string, ...dirs: string[]): string[] {
		const out: string[] = [];
		for (const dir of dirs.map((d) => path.join(root, d))) {
			for (const file of fs.readdirSync(dir, { recursive: true, encoding: 'utf-8' }).filter((f) => f.endsWith('.ts'))) {
				const source = fs.readFileSync(path.join(dir, file), 'utf-8');
				for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
					if (!fileName.startsWith('.')) continue;
					const target = path.resolve(dir, path.dirname(file), fileName.replace(/\.js$/, ''));
					// `entity new`'s to write, not the install's: a `generated/` set and the connection entity.
					if (target.includes('/generated/') || /\/connection\.(entity|service)$/.test(target)) continue;
					if (!fs.existsSync(`${target}.ts`) && !fs.existsSync(path.join(target, 'index.ts'))) out.push(`${file}: ${fileName}`);
				}
			}
		}
		return out;
	}

	async function movedApp(...names: string[]): Promise<string> {
		const root = mkProject('');
		await install(root, ...names);
		fs.appendFileSync(path.join(root, 'codegen.config.yaml'), PATTERN_STACK);
		return root;
	}

	test('deleting what it names leaves every import under src/shared resolving', async () => {
		// Observability's service imports a file of the bridge that pattern-stack leaves out: that one is not named.
		const root = await movedApp('events', 'jobs', 'bridge', 'auth', 'integration', 'observability');

		const unused = (await update(root)).flatMap((e) => e.unused);
		expect(unused).toContain('src/shared/subsystems/events/events.module.ts');
		for (const file of unused) fs.rmSync(path.join(root, file));

		expect(broken(root, 'src/shared')).toEqual([]);
		expect((await update(root)).flatMap((e) => e.unused)).toEqual([]);
	});

	test('doing what it says leaves the connections starter and src/shared resolving', async () => {
		const root = await movedApp('events', 'auth', 'auth-integrations');

		const { out, err } = await run(['project', 'update', '--force', '--skip-skills', '--cwd', root]);

		// The sentence, its list and what follows it are on one stream.
		expect(err).toContain('src/shared/subsystems/auth/index.ts');
		expect(err).toContain('src/generated/subsystems.ts');
		expect(err).toContain('Then commit');
		expect(err).toContain('codegen entity new --all');
		expect(out).toContain('src/generated/subsystems.ts');
		expect(out).toContain('codegen subsystem install auth-integrations --force');
		expect(out).toContain('src/modules/connections/connections-auth.module.ts');
		const named = (await update(root)).flatMap((e) => e.unused);
		expect(named).toContain('src/shared/subsystems/auth/index.ts');
		for (const file of named) {
			expect(out).toContain(file);
			fs.rmSync(path.join(root, file));
		}
		await install(root, 'auth-integrations');
		fs.rmSync(path.join(root, 'src/modules/connections/connections-auth.module.ts'));
		fs.rmSync(path.join(root, 'src/generated/subsystems.ts'));

		expect(broken(root, 'src')).toEqual([]);
	});

	test('says nothing of the Nest starter or barrel to an app that has neither', async () => {
		const root = mkProject();
		await install(root, 'events');
		leaveBehind(root, 'events/events.module.ts');

		const { out } = await run(['project', 'update', '--force', '--skip-skills', '--cwd', root]);

		expect(out).toContain('Delete them once nothing imports them');
		expect(out).not.toContain('auth-integrations');
		expect(out).not.toContain('subsystems.ts is');
		expect(out).not.toContain('entity new');
	});
});

describe('codegen update — the other apps', () => {
	test('a Nest app gets a missing file back, its Nest ones kept, and nothing is unused', async () => {
		const root = mkProject('');
		await install(root, 'events');
		const before = await withSharedRuntime(root);
		expect(before).toContain('events/events.module.ts');
		expect(before).toContain('events/index.ts');
		fs.rmSync(path.join(root, SUBSYSTEMS, 'events/core.ts'));

		const entries = await update(root);

		expect(files(root)).toEqual(before);
		expect(entries.find((e) => e.name === 'events')?.unused).toEqual([]);
	});

	test('a package-mode app has no subsystem files to write', async () => {
		const root = mkProject(PATTERN_STACK, 'package');
		await install(root, 'events');
		const before = await withSharedRuntime(root);

		const entries = await update(root);

		expect(entries).toEqual([]);
		expect(files(root)).toEqual(before);
	});
});
