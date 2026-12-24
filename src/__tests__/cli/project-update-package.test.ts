/**
 * `codegen update` with `runtime: package`: the runtime comes from the package, so nothing under `<shared>` is written,
 * changed or deleted. Copies an earlier update left, or the app's vendored days, are named. It used to vendor the whole
 * runtime into such an app.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';

import { ProjectUpdateCommand } from '../../cli/commands/project-update.js';
import subsystemNoun from '../../cli/commands/subsystem.js';
import { setJsonMode } from '../../cli/ui/json.js';

setDefaultTimeout(180_000);

const PATTERN_STACK = 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n';
const tempDirs: string[] = [];

afterEach(() => {
	setJsonMode(false);
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

function mkProject(runtime: 'vendored' | 'package', extra = ''): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-package-'));
	tempDirs.push(root);
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: ${runtime}\npaths:\n  backend_src: src\n${extra}`);
	return root;
}

async function run(argv: string[]): Promise<{ code: number; out: string }> {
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
	console.warn = push;
	console.error = push;
	try {
		const code = await cli.run(argv);
		return { code, out: chunks.join('') };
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
		const { code } = await run(['subsystem', 'install', name, '--force', '--json', '--cwd', root]);
		expect({ name, code }).toEqual({ name, code: 0 });
	}
}

/** An app that vendored the runtime with these subsystems, then moved to the package. */
async function movedApp(extra = '', names: string[] = ['events']): Promise<string> {
	const root = mkProject('vendored');
	await install(root, ...names);
	await update(root);
	const config = path.join(root, 'codegen.config.yaml');
	fs.writeFileSync(config, fs.readFileSync(config, 'utf-8').replace('runtime: vendored', 'runtime: package') + extra);
	return root;
}

type Report = {
	mode?: string;
	unused?: string[];
	notInstalled?: string[];
	runtime: unknown[];
	subsystems: unknown[];
	skills: { created: number } | null;
};

async function update(root: string, ...flags: string[]): Promise<Report> {
	const { code, out } = await run(['project', 'update', '--force', '--skip-skills', '--json', '--cwd', root, ...flags]);
	expect(code).toBe(0);
	return JSON.parse(out) as Report;
}

async function text(root: string, ...flags: string[]): Promise<string> {
	const { code, out } = await run(['project', 'update', '--skip-skills', '--cwd', root, ...flags]);
	expect(code).toBe(0);
	return out;
}

/** Every file under `<shared>` and what it holds. */
function shared(root: string): Record<string, string> {
	const dir = path.join(root, 'src/shared');
	if (!fs.existsSync(dir)) return {};
	return Object.fromEntries(
		fs
			.readdirSync(dir, { recursive: true, encoding: 'utf-8' })
			.filter((f) => fs.statSync(path.join(dir, f)).isFile())
			.sort()
			.map((f) => [`src/shared/${f}`, fs.readFileSync(path.join(dir, f), 'utf-8')]),
	);
}

function write(root: string, file: string, content = '// the app wrote this\n'): void {
	fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
	fs.writeFileSync(path.join(root, file), content);
}

describe('codegen update — runtime: package', () => {
	for (const [wiring, extra] of [
		['Nest', ''],
		['pattern-stack', PATTERN_STACK],
	] as const) {
		test(`a ${wiring} app gets nothing under src/shared, and is told why`, async () => {
			const root = mkProject('package', extra);
			await install(root, 'events');
			write(root, 'src/shared/mine.ts');
			const before = shared(root);

			const report = await update(root);
			const out = await text(root);

			expect(shared(root)).toEqual(before);
			expect(report).toMatchObject({ mode: 'package', runtime: [], subsystems: [], unused: [] });
			expect(out).toContain('nothing to update under src/shared');
			expect(out).not.toContain('tsc --noEmit');
			expect(out).not.toContain('Schema shape changes');
		});
	}

	test('names every copy of the runtime the app has, no file of its own, and changes none', async () => {
		const root = await movedApp();
		const copies = Object.keys(shared(root)).filter((f) => !f.includes('/generated/'));
		write(root, 'src/shared/mine.ts');
		write(root, 'src/shared/subsystems/events/my-handler.ts');
		// The package ships a `subsystems/index.ts`; no app is given it as vendored runtime.
		write(root, 'src/shared/subsystems/index.ts');
		write(root, 'src/shared/base-classes/base-repository.ts', '// stale\n');
		const before = shared(root);

		const dry = await update(root, '--dry-run');
		const real = await update(root);

		expect(real.unused).toEqual(copies);
		expect(dry.unused).toEqual(copies);
		expect(shared(root)).toEqual(before);
	});

	test('deletes nothing, another wiring’s files included', async () => {
		const root = await movedApp(PATTERN_STACK);
		const before = shared(root);
		expect(Object.keys(before)).toContain('src/shared/nest-logger.ts');

		await update(root);

		expect(shared(root)).toEqual(before);
	});

	test('more than ten: the count, the first ten and the folder', async () => {
		const root = await movedApp();
		const { unused = [] } = await update(root);
		expect(unused.length).toBeGreaterThan(10);

		const out = await text(root);

		expect(out).toContain(`${unused.length} files under src/shared, the first ten:`);
		for (const file of unused.slice(0, 10)) expect(out).toContain(file);
		expect(out).not.toContain(unused[10]!);
		expect(out).toContain('Delete them once nothing imports them');
		expect(out).toContain('tsc --noEmit');
		expect(out).toContain('who is asking');
		expect(out).toContain('@pattern-stack/codegen/runtime/');
		expect(out).toContain('codegen entity new --all');
		expect(out).toContain('src/shared/subsystems/events/generated');
	});

	test('ten or fewer: each of them', async () => {
		const root = mkProject('package');
		write(root, 'src/shared/logger.ts');
		write(root, 'src/shared/openapi/index.ts');
		// A subsystem folder with no `generated/` set.
		write(root, 'src/shared/subsystems/events/core.ts');

		const out = await text(root);

		expect(out).toContain('src/shared/logger.ts');
		expect(out).toContain('src/shared/openapi/index.ts');
		expect(out).toContain('Delete them once nothing imports them');
		expect(out).not.toContain('the first ten');
		expect(out).not.toContain('/generated');
	});

	test('a file under src/shared with uncommitted changes does not stop it', async () => {
		const root = await movedApp();
		const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
		git('init');
		git('add', '-A');
		git('commit', '-m', 'app');
		write(root, 'src/shared/logger.ts', '// mine\n');
		write(root, 'src/shared/subsystems/events/core.ts', '// mine\n');

		const { code } = await run(['project', 'update', '--skip-skills', '--cwd', root]);

		expect(code).toBe(0);
	});

	test('the skills still refresh', async () => {
		const root = mkProject('package');

		const { code, out } = await run(['project', 'update', '--json', '--cwd', root]);

		expect(code).toBe(0);
		expect((JSON.parse(out) as Report).skills?.created).toBeGreaterThan(0);
	});

	test('a moved app is told to install its subsystems before it deletes anything', async () => {
		// An `openapi:` block reads as an installed subsystem with no folder: not one to name.
		const root = await movedApp('openapi:\n  title: t\n', ['events', 'jobs']);

		const dry = await update(root, '--dry-run');
		const real = await update(root);
		const out = await text(root);

		expect(real.notInstalled).toEqual(['events', 'jobs']);
		expect(dry.notInstalled).toEqual(['events', 'jobs']);
		const deleting = out.indexOf('Delete them');
		for (const name of ['events', 'jobs']) {
			expect(out.indexOf(`codegen subsystem install ${name}`)).toBeGreaterThan(-1);
			expect(out.indexOf(`codegen subsystem install ${name}`)).toBeLessThan(deleting);
		}
		expect(out).toContain('Before you delete anything');
	});

	test('a subsystem that is listed is not named', async () => {
		const root = await movedApp('', ['events', 'jobs']);
		await install(root, 'events');

		const report = await update(root);
		const out = await text(root);

		expect(report.notInstalled).toEqual(['jobs']);
		expect(out).not.toContain('codegen subsystem install events');
	});

	test('a package app that never vendored names no subsystem', async () => {
		const root = mkProject('package');
		await install(root, 'events', 'jobs');
		write(root, 'src/shared/logger.ts');

		const report = await update(root);

		expect(report.notInstalled).toEqual([]);
		const out = await text(root);
		expect(out).not.toContain('codegen subsystem install');
		expect(out).not.toContain('Before you delete anything');
	});

	test('the advice on imports covers a folder import, the starter and openapi', async () => {
		const root = await movedApp();

		const out = await text(root);

		expect(out).toContain("a subsystem's folder is `@pattern-stack/codegen/runtime/subsystems/<name>/index`");
		expect(out).toContain('codegen project upgrade-openapi');
		expect(out).not.toContain('auth-integrations');
		// A starter already on the package is not to be written over.
		write(root, 'src/modules/connections/connections-auth.module.ts', "import '@pattern-stack/codegen/subsystems';\n");
		expect(await text(root)).not.toContain('auth-integrations');
		write(root, 'src/modules/connections/connections-auth.module.ts', "import '../../shared/subsystems/auth';\n");
		const told = await text(root);
		// The starter writes `connection.yaml`, so it comes before the generation, and the commit before that.
		const starter = told.indexOf('codegen subsystem install auth-integrations --force');
		expect(starter).toBeGreaterThan(-1);
		expect(told.indexOf('Then commit')).toBeGreaterThan(starter);
	});

	test('a vendored app’s report has no new key', async () => {
		const root = mkProject('vendored');
		await install(root, 'events');

		const report = await update(root);

		expect(Object.keys(report)).toEqual(['command', 'dryRun', 'runtime', 'subsystems', 'skills']);
		expect(report.runtime.length).toBeGreaterThan(0);
		expect(report.subsystems).toHaveLength(1);
	});
});
