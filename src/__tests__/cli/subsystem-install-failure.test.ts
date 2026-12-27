/**
 * A failed install isn't an install (SCHEMA-1). A template step that fails exits 1 and prints no `[OK]`, and once the
 * cause is fixed a plain re-run finishes it: before, the runtime files were already copied, so the re-run the message
 * asked for answered "already installed" and the schema file was never written. The failure is a real one: a directory
 * sits where the template writes its file.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const tempDirs: string[] = [];
afterEach(() => {
	for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function project(runtime: 'vendored' | 'package'): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-fail-'));
	tempDirs.push(dir);
	fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), `runtime: ${runtime}\npaths:\n  backend_src: src\n`);
	return dir;
}

function install(dir: string, ...args: string[]): { code: number | null; stdout: string; out: string } {
	const r = spawnSync('bun', [CLI, 'subsystem', 'install', ...args], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, NO_COLOR: '1' },
	});
	return { code: r.status, stdout: r.stdout ?? '', out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** Occupy `rel` with a directory, so the template that writes the file there fails. */
function block(dir: string, rel: string): string {
	const abs = path.join(dir, rel);
	fs.mkdirSync(abs, { recursive: true });
	return abs;
}

/** Every file in the project, by its path in it. */
const files = (dir: string) =>
	fs
		.readdirSync(dir, { recursive: true, encoding: 'utf8' })
		.filter((f) => fs.statSync(path.join(dir, f)).isFile())
		.sort();

const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');

describe('a failed template step fails the install, and a plain re-run finishes it', () => {
	const LEAF = 'src/shared/subsystems/events/domain-events.schema.ts';

	test('vendored: events — in a git repo, so nothing it left behind stops the re-run', () => {
		const dir = project('vendored');
		for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']]) {
			expect(spawnSync('git', args, { cwd: dir }).status).toBe(0);
		}
		const blocked = block(dir, LEAF);
		const failed = install(dir, 'events');
		expect(failed.out).toContain('events');
		expect(failed.out).not.toContain('[OK]');
		expect(failed.code).toBe(1);

		fs.rmSync(blocked, { recursive: true });
		expect(spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).stdout).toBe('');
		const again = install(dir, 'events');
		expect(again.out).toContain('events subsystem installed');
		expect(again.code).toBe(0);
		expect(read(dir, LEAF)).toContain("pgTable(\n  'domain_events'");
		expect(read(dir, 'src/generated/subsystems-schema.ts')).toContain('events/domain-events.schema');
		expect(read(dir, 'codegen.config.yaml')).toMatch(/^events:/m);
	}, 60_000);

	test('package: jobs — codegen.config.yaml is put back', () => {
		const dir = project('package');
		const before = read(dir, 'codegen.config.yaml');
		// The jobs templates add a hook to main.ts.
		const blocked = block(dir, 'src/main.ts');
		const failed = install(dir, 'jobs');
		expect(failed.out).not.toContain('[OK]');
		expect(failed.code).toBe(1);
		expect(read(dir, 'codegen.config.yaml')).toBe(before);

		fs.rmSync(blocked, { recursive: true });
		fs.writeFileSync(blocked, 'export {};\n');
		const again = install(dir, 'jobs');
		expect(again.code).toBe(0);
		expect(read(dir, 'codegen.config.yaml')).toMatch(/^jobs:/m);
		expect(read(dir, 'src/generated/subsystems-schema.ts')).toContain('@pattern-stack/jobs/schema');
	}, 60_000);

	test('an install an older version left without its schema file is finished by a plain re-run', () => {
		const dir = project('vendored');
		expect(install(dir, 'events').code).toBe(0);
		fs.rmSync(path.join(dir, LEAF));
		const list = spawnSync('bun', [CLI, 'subsystem', 'list', '--json'], { cwd: dir, encoding: 'utf8' });
		const events = JSON.parse(list.stdout).subsystems.find((s: { name: string }) => s.name === 'events');
		expect(events.status).toBe('incomplete');
		expect(install(dir, 'events').code).toBe(0);
		expect(fs.existsSync(path.join(dir, LEAF))).toBe(true);
	}, 60_000);
});

describe('an install that failed later is finished by a plain re-run too', () => {
	test('vendored: the runtime is copied, then a generated file cannot be written', () => {
		const dir = project('vendored');
		const blocked = block(dir, 'src/generated/subsystems.ts');
		const failed = install(dir, 'events');
		expect(failed.out).toContain('could not regenerate');
		expect(failed.code).toBe(1);

		fs.rmSync(blocked, { recursive: true });
		const again = install(dir, 'events');
		expect(again.out).toContain('already installed');
		expect(again.out).toContain('migration');
		expect(again.code).toBe(0);
		// Without this the next migration has no `domain_events`, and nothing says so (#348).
		expect(read(dir, 'src/generated/subsystems-schema.ts')).toContain('events/domain-events.schema');
		expect(read(dir, 'src/generated/subsystems.ts')).toContain('EventsModule.forRoot(');
	}, 60_000);

	test('vendored: a re-run that still cannot write them fails, and says so', () => {
		const dir = project('vendored');
		block(dir, 'src/generated/subsystems.ts');
		expect(install(dir, 'events').code).toBe(1);
		const again = install(dir, 'events');
		expect(again.code).toBe(1);
		expect(again.out).toContain('could not regenerate');
		expect(again.out).not.toContain('already installed');
	}, 60_000);

	test('vendored: a runtime file cannot be copied — what was copied goes, and the re-run finishes', () => {
		const dir = project('vendored');
		const before = read(dir, 'codegen.config.yaml');
		const blocked = block(dir, 'src/shared/subsystems/events/events.tokens.ts');
		const failed = install(dir, 'events');
		expect(failed.code).toBe(1);
		expect(failed.out).toContain('its runtime was not copied');
		expect(files(dir)).toEqual(['codegen.config.yaml']);
		expect(read(dir, 'codegen.config.yaml')).toBe(before);

		fs.rmSync(blocked, { recursive: true });
		expect(install(dir, 'events').code).toBe(0);
		expect(read(dir, 'src/generated/subsystems-schema.ts')).toContain('events/domain-events.schema');
	}, 60_000);
});

test('vendored: a template that fails after another has written leaves no file of either', () => {
	const dir = project('vendored');
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src/app.module.ts'), 'export class AppModule {}\n');
	// Auth's templates write a line in app.module.ts and the schema file before `.env.config`.
	block(dir, '.env.config');
	expect(install(dir, 'auth').code).toBe(1);
	expect(files(dir)).toEqual(['codegen.config.yaml', 'src/app.module.ts']);
	expect(read(dir, 'src/app.module.ts')).toBe('export class AppModule {}\n');
}, 60_000);

describe('under --json a failed install prints the reason', () => {
	for (const [runtime, name, at] of [
		['vendored', 'events', 'src/shared/subsystems/events/domain-events.schema.ts'],
		['package', 'jobs', 'src/main.ts'],
	] as const) {
		test(`${runtime}: ${name}`, () => {
			const dir = project(runtime);
			block(dir, at);
			const failed = install(dir, name, '--json');
			expect(failed.code).toBe(1);
			const { command, status, error } = JSON.parse(failed.stdout);
			expect([command, status]).toEqual(['subsystem install', 'error']);
			expect(error).toContain(`the ${name} subsystem was not installed`);
			// The cause: what the template tool said, not the package runner's progress lines before it.
			expect(error).toContain('EISDIR');
			expect(error).not.toContain('Resolving dependencies');
		}, 60_000);
	}
});

test('a memory install with no schema file is a whole install, and its table is not listed', () => {
	const dir = project('vendored');
	expect(install(dir, 'cache', '--backend', 'memory').code).toBe(0);
	expect(fs.existsSync(path.join(dir, 'src/shared/subsystems/cache/cache.schema.ts'))).toBe(false);
	expect(install(dir, 'cache').out).toContain('already installed');
	expect(read(dir, 'src/generated/subsystems-schema.ts')).not.toContain('cache');
}, 60_000);
