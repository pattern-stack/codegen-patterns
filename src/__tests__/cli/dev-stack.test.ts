/**
 * `codegen dev` runs everything against its own stack, and the app from the project's own path (CLI-2 §5, #693, #527). The
 * real CLI with stand-ins for `docker`, `bunx`, `bun` and `curl` first on `PATH`: each writes down how it was called, and
 * no container, database or app is ever started.
 */
import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DRIZZLE_VERSION } from '../../config/drizzle-version';
import { OLD_MIGRATIONS_FOLDER } from '../../cli/shared/migrations-folder';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dev-stack-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const STACK_URL = 'postgres://postgres:postgres@localhost:5999/codegen_dev';

let made = 0;
const version = (v: string) => JSON.stringify({ version: v });
/**
 * A project whose backend is in `apps/api/src`, and the stand-ins; `push` is what the schema push exits with. `oldFolder`: its
 * drizzle-kit finds the migrations folder an older one's. `installed`: what else is in its
 * folders, a `package.json` by its path; codegen's own drizzle-orm is at the root. `needsUrl`: its drizzle.config.ts throws with
 * no DATABASE_URL but the stack's.
 */
function project({ push = 0, drizzleConfig = true, bun = true, oldFolder = false, needsUrl = false, installed = {} as Record<string, string> } = {}) {
	const dir = path.join(temp, `app-${++made}`);
	const bin = path.join(dir, 'bin');
	const log = path.join(dir, 'calls.jsonl');
	const write = (rel: string, text: string, mode = 0o644) => {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), text, { mode });
	};
	write('codegen.config.yaml', 'runtime: package\npaths:\n  backend_src: apps/api/src\ndev:\n  port: 5998\n');
	write('apps/api/src/main.ts', 'export {};\n');
	for (const [rel, text] of Object.entries({ 'node_modules/drizzle-orm': version(DRIZZLE_VERSION), ...installed })) write(`${rel}/package.json`, text);
	if (drizzleConfig) write('drizzle.config.ts', 'export default {};\n');
	const standIn = (name: string, body: string) =>
		write(`bin/${name}`, `#!/bin/sh\nprintf '{"name":"${name}","args":"%s","db":"%s","port":"%s"}\\n' "$*" "$DATABASE_URL" "$PORT" >> '${log}'\n${body}\n`, 0o755);
	standIn('docker', 'case "$*" in *redis-cli*) echo PONG;; esac');
	const url = needsUrl ? `[ "$DATABASE_URL" = '${STACK_URL}' ] || { echo 'DATABASE_URL is not set' >&2; exit 1; }; ` : '';
	const check = url + (oldFolder ? `echo 'drizzle/1_first/snapshot.json is not of the latest version, please run "drizzle-kit up"' >&2; exit 1` : 'exit 0');
	standIn('bunx', `case "$*" in *' check '*) ${check};; esac\n${push === 0 ? 'exit 0' : `echo 'no such kit' >&2\nexit ${push}`}`);
	if (bun) standIn('bun', 'exit 0');
	standIn('curl', 'printf 200');
	const codegen = (...args: string[]) => {
		const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], {
			cwd: dir,
			encoding: 'utf8',
			env: {
				...process.env,
				NO_COLOR: '1',
				// With no stand-in for bun there is none at all: the machine's own is never reached.
				PATH: bun ? `${bin}:${process.env.PATH}` : `${bin}:/usr/bin:/bin`,
				DATABASE_URL: 'postgres://the-shell-has-another/production',
				DEV_PG_PORT: '5999',
			},
		});
		return { code: status, stdout, out: stdout + stderr };
	};
	const calls = (name: string) =>
		(fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [])
			.map((line) => JSON.parse(line) as { name: string; args: string; db: string; port: string })
			.filter((c) => c.name === name);
	return { codegen, calls };
}

test("dev up: the push and the app get the stack's database, whatever the shell has; the app is the project's own main.ts", () => {
	const { codegen, calls } = project();
	const { code, stdout } = codegen('dev', 'up', '--json');
	expect(calls('bunx')).toEqual([
		expect.objectContaining({ args: '--no-install drizzle-kit push --config drizzle.config.ts', db: STACK_URL }),
		expect.objectContaining({ args: '--no-install drizzle-kit check --config drizzle.config.ts' }),
	]);
	expect(calls('bun')).toEqual([{ name: 'bun', args: 'apps/api/src/main.ts', db: STACK_URL, port: '5998' }]);
	expect(JSON.parse(stdout)).toMatchObject({ command: 'dev up', schema: { pushed: true, error: null }, warnings: [] });
	expect(code).toBe(0);
}, 30_000);

test('dev restart: the same start', () => {
	const { codegen, calls } = project();
	expect(codegen('dev', 'restart').code).toBe(0);
	expect(calls('bun')).toEqual([{ name: 'bun', args: 'apps/api/src/main.ts', db: STACK_URL, port: '5998' }]);
	expect(calls('bunx')).toEqual([]);
}, 30_000);

test('a push that fails is an error: said in both modes, exit 1, and the app still starts', () => {
	for (const flags of [[], ['--json']]) {
		const { codegen, calls } = project({ push: 1 });
		const { code, stdout, out } = codegen('dev', 'up', ...flags);
		expect(code).toBe(1);
		expect(out).toContain('no such kit');
		expect(out).toContain('drizzle-kit');
		expect(calls('bun')).toHaveLength(1);
		if (flags.length > 0) {
			expect(JSON.parse(stdout)).toMatchObject({ command: 'dev up', schema: { pushed: false, error: expect.stringContaining('no such kit') } });
		}
	}
}, 60_000);

// A push doesn't read the folder, so nothing fails here; the next `migrate` would.
test("a migrations folder of an older drizzle-kit is said, in both modes, and the push and the app go on", () => {
	for (const flags of [[], ['--json']]) {
		const { codegen, calls } = project({ oldFolder: true });
		const { code, stdout, out } = codegen('dev', 'up', ...flags);
		expect(code).toBe(0);
		expect(calls('bun')).toHaveLength(1);
		if (flags.length === 0) {
			expect(out).toContain(OLD_MIGRATIONS_FOLDER);
			expect(out).not.toContain('not of the latest version');
		} else expect(JSON.parse(stdout)).toMatchObject({ schema: { pushed: true, error: null }, warnings: [OLD_MIGRATIONS_FOLDER] });
	}
}, 60_000);

test("the folder is looked at with the stack's DATABASE_URL, as the push is", () => {
	const { stdout } = project({ oldFolder: true, needsUrl: true }).codegen('dev', 'up', '--no-app', '--json');
	expect(JSON.parse(stdout)).toMatchObject({ warnings: [OLD_MIGRATIONS_FOLDER] });
}, 30_000);

/** What `dev up` says of what is installed, with the project's backend in `apps/api/src`. */
const said = (installed: Record<string, string>) => {
	const { code, stdout } = project({ installed }).codegen('dev', 'up', '--no-app', '--json');
	expect(code).toBe(0);
	return (JSON.parse(stdout) as { warnings: string[] }).warnings.join('\n');
};

test("another drizzle than codegen's is said, with what to write: hoisted, beside the backend, or the kit alone", () => {
	const hoisted = said({ 'node_modules/drizzle-orm': version('1.0.0-rc.6') });
	expect(hoisted).toStartWith('drizzle-orm 1.0.0-rc.6 installed');
	expect(hoisted).toContain(`Write "drizzle-orm": "${DRIZZLE_VERSION}" and "drizzle-kit": "${DRIZZLE_VERSION}"`);
	expect(said({ 'apps/api/node_modules/drizzle-orm': version('1.0.0-rc.4') })).toStartWith('drizzle-orm 1.0.0-rc.4 installed');
	expect(said({ 'node_modules/drizzle-kit': version('1.0.0-rc.4') })).toStartWith('drizzle-kit 1.0.0-rc.4 installed');
}, 60_000);

test('a package.json that an install left cut off, or without a version, is no reason to stop', () => {
	for (const text of ['', '{"name": "drizz', '{}', 'null']) expect(said({ 'node_modules/drizzle-orm': text })).toBe('');
}, 90_000);

test('with no drizzle config there is nothing to push, and that is no failure', () => {
	const { codegen, calls } = project({ drizzleConfig: false });
	const { code, stdout } = codegen('dev', 'up', '--no-app', '--json');
	expect(calls('bunx')).toEqual([]);
	expect(calls('bun')).toEqual([]);
	expect(JSON.parse(stdout)).toMatchObject({ schema: null, app: null });
	expect(code).toBe(0);
}, 30_000);

test('with no bun on the PATH the app never starts, and that is said: no crash, no "PID undefined"', () => {
	const why = "the app was not started: 'bun' could not be run (is it on your PATH?)";
	const text = project({ bun: false }).codegen('dev', 'up');
	expect(text.code).toBe(1);
	expect(text.out).toContain(why);
	expect(text.out).not.toMatch(/undefined|ENOENT|\n\s+at /);

	const up = project({ bun: false }).codegen('dev', 'up', '--json');
	expect(up.code).toBe(1);
	expect(JSON.parse(up.stdout)).toMatchObject({ command: 'dev up', schema: { pushed: true }, app: { pid: null, error: why } });

	const restart = project({ bun: false }).codegen('dev', 'restart', '--json');
	expect(restart.code).toBe(1);
	expect(JSON.parse(restart.stdout)).toEqual({ command: 'dev restart', status: 'error', error: why });
}, 60_000);

test("project init's next steps start the project's own main.ts (#527)", () => {
	const dir = path.join(temp, `app-${++made}`);
	fs.mkdirSync(dir);
	fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), 'runtime: package\npaths:\n  backend_src: apps/api/src\n');
	const { status, stdout } = spawnSync(process.execPath, [CLI, 'project', 'init', '--yes'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
	expect(status).toBe(0);
	expect(stdout).toContain('bun apps/api/src/main.ts to run');
	expect(fs.existsSync(path.join(dir, 'src'))).toBe(false);
}, 30_000);
