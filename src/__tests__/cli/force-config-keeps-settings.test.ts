/**
 * The advice `codegen update` prints keeps a subsystem's settings, and `--force-config` names the settings it would
 * replace and stops. Following the old advice (`--force --force-config`) reset a multi-tenant app to the default block,
 * and the next re-emit dropped `tenant_id` from its schema. Run through the real CLI.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

setDefaultTimeout(180_000);

const CLI = path.resolve(import.meta.dirname, '..', '..', 'cli', 'index.ts');
const tempDirs: string[] = [];

afterEach(() => {
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

function codegen(root: string, ...args: string[]): { code: number | null; out: string; stdout: string } {
	const r = spawnSync('bun', [CLI, ...args, '--cwd', root], { encoding: 'utf-8' });
	return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
}

function ok(root: string, ...args: string[]): string {
	const { code, out } = codegen(root, ...args);
	expect({ args, code, out: code === 0 ? '' : out }).toEqual({ args, code: 0, out: '' });
	return out;
}

const config = (root: string) => path.join(root, 'codegen.config.yaml');
const events = (root: string) => parse(fs.readFileSync(config(root), 'utf-8')).events;
const schema = (root: string) => fs.readFileSync(path.join(root, 'src/shared/subsystems/events/domain-events.schema.ts'), 'utf-8');
const hasTenantColumn = (root: string) => /tenantId: text\('tenant_id'\)/.test(schema(root));

function setMultiTenant(root: string): void {
	const source = fs.readFileSync(config(root), 'utf-8');
	expect(source).toContain('multi_tenant: false');
	fs.writeFileSync(
		config(root),
		source.replace('multi_tenant: false', 'multi_tenant: true\n  extensions:\n    drizzle:\n      listen_notify: true'),
	);
}

function mkApp(runtime = 'vendored'): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'force-config-'));
	tempDirs.push(root);
	fs.writeFileSync(config(root), `runtime: ${runtime}\npaths:\n  backend_src: src\n`);
	ok(root, 'subsystem', 'install', 'events', '--force');
	return root;
}

function multiTenantApp(runtime = 'vendored'): string {
	const root = mkApp(runtime);
	setMultiTenant(root);
	ok(root, 'subsystem', 'install', 'events', '--force');
	return root;
}

describe('the advice codegen update prints', () => {
	test('followed by a multi-tenant app, twice, keeps its settings and its tenant column', () => {
		const root = multiTenantApp();
		expect(hasTenantColumn(root)).toBe(true);
		const before = events(root);

		for (let upgrade = 0; upgrade < 2; upgrade++) {
			const out = ok(root, 'update', '--force', '--skip-skills');
			const advice = /`codegen (subsystem install <name>[^`]*)`/.exec(out)?.[1];
			expect(advice).toBeDefined();
			ok(root, ...advice!.replace('<name>', 'events').split(' '));
		}

		expect(events(root)).toEqual(before);
		expect(hasTenantColumn(root)).toBe(true);
	});
});

describe('--force-config over a block that is not the default one', () => {
	for (const runtime of ['vendored', 'package']) {
		for (const flags of [[], ['--dry-run'], ['--json']]) {
			test(`${runtime} ${flags.join(' ')}: names what would go, and writes nothing`, () => {
				const root = mkApp(runtime);
				setMultiTenant(root);
				const before = fs.readFileSync(config(root), 'utf-8');

				const { code, out, stdout } = codegen(root, 'subsystem', 'install', 'events', '--force', '--force-config', ...flags);

				expect(code).toBe(1);
				const said = flags.includes('--json') ? (JSON.parse(stdout) as { error: string }).error : out;
				expect(said).toContain('events.multi_tenant: true -> false');
				expect(said).toContain('events.extensions.drizzle.listen_notify: true -> (removed)');
				expect(said).toContain('--yes');
				expect(fs.readFileSync(config(root), 'utf-8')).toBe(before);
			});
		}
	}

	test('with --yes it names them and replaces the block', () => {
		const root = multiTenantApp();

		const out = ok(root, 'subsystem', 'install', 'events', '--force', '--force-config', '--yes');

		expect(out).toContain('events.multi_tenant: true -> false');
		expect(events(root).multi_tenant).toBe(false);
		// The schema of the same run is the new block's.
		expect(hasTenantColumn(root)).toBe(false);
	});

	for (const flags of [[], ['--dry-run']]) {
		test(`--json --yes ${flags.join(' ')} lists what it replaces`, () => {
			const root = multiTenantApp();

			const { code, stdout } = codegen(root, 'subsystem', 'install', 'events', '--force', '--force-config', '--yes', '--json', ...flags);

			expect(code).toBe(0);
			expect((JSON.parse(stdout) as { replaced?: unknown }).replaced).toEqual([
				{ key: 'events.multi_tenant', old: true, new: false },
				{ key: 'events.extensions.drizzle.listen_notify', old: true },
			]);
		});
	}

	test('a default block is replaced without asking', () => {
		const root = mkApp();

		const out = ok(root, 'subsystem', 'install', 'events', '--force', '--force-config');

		expect(out).not.toContain('->');
		expect(events(root).multi_tenant).toBe(false);
	});

	test('an explicit --backend that differs from the block is one of the settings', () => {
		const root = mkApp();
		fs.writeFileSync(config(root), fs.readFileSync(config(root), 'utf-8').replace('backend: drizzle', 'backend: memory'));

		const { code, out } = codegen(root, 'subsystem', 'install', 'events', '--backend', 'drizzle', '--force', '--force-config');

		expect(code).toBe(1);
		expect(out).toContain('events.backend: "memory" -> "drizzle"');
	});

	test('openapi-config is held to the same rule', () => {
		const root = mkApp();
		ok(root, 'subsystem', 'install', 'openapi-config');
		const source = fs.readFileSync(config(root), 'utf-8');
		const edited = source.replace(/(\nopenapi:[\s\S]*?title:)[^\n]*/, '$1 Mine');
		expect(edited).not.toBe(source);
		fs.writeFileSync(config(root), edited);

		const { code, out } = codegen(root, 'subsystem', 'install', 'openapi-config', '--force-config');

		expect(code).toBe(1);
		expect(out).toContain('openapi.title: "Mine"');
		expect(fs.readFileSync(config(root), 'utf-8')).toBe(edited);
	});
});

describe('--force without --backend reinstalls the backend the app has', () => {
	const files = (root: string, name: string) =>
		fs
			.readdirSync(path.join(root, 'src/shared/subsystems', name), { recursive: true, encoding: 'utf-8' })
			.filter((f) => /backend|schema/.test(f))
			.sort();

	// `events` and `integration` name it in their block; `cache` and `auth` have it in their files only.
	for (const name of ['events', 'integration', 'cache', 'auth']) {
		test(`a memory ${name} app`, () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), 'force-config-'));
			tempDirs.push(root);
			fs.writeFileSync(config(root), 'runtime: vendored\npaths:\n  backend_src: src\n');
			ok(root, 'subsystem', 'install', name, '--backend', 'memory', '--force');
			const before = files(root, name);
			const written = fs.readFileSync(config(root), 'utf-8');

			const out = ok(root, 'subsystem', 'install', name, '--force');

			expect(out).toContain('backend = memory');
			expect(files(root, name)).toEqual(before);
			expect(fs.readFileSync(config(root), 'utf-8')).toBe(written);
		});
	}

	test('a memory app in package mode keeps its block over --force-config', () => {
		const root = mkApp('package');
		fs.writeFileSync(config(root), fs.readFileSync(config(root), 'utf-8').replace('backend: drizzle', 'backend: memory'));

		ok(root, 'subsystem', 'install', 'events', '--force', '--force-config');

		expect(events(root).backend).toBe('memory');
	});
});

describe('identity', () => {
	test('says that --force replaces the identity YAMLs, edits included', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'force-config-'));
		tempDirs.push(root);
		fs.writeFileSync(
			config(root),
			'runtime: vendored\npaths:\n  backend_src: src\ntarget:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n',
		);
		ok(root, 'subsystem', 'install', 'identity');

		const out = ok(root, 'subsystem', 'install', 'identity');

		expect(out).toContain('--force replaces them, your edits included');
	});
});

const generatedBarrel = (root: string) => fs.readFileSync(path.join(root, 'src/generated/subsystems.ts'), 'utf-8');

describe('--force-config on an installed subsystem without --force', () => {
	for (const runtime of ['vendored', 'package']) {
		for (const flags of [[], ['--yes'], ['--json'], ['--yes', '--json']]) {
			test(`${runtime} ${flags.join(' ')}: refuses and changes nothing`, () => {
				const root = mkApp(runtime);
				setMultiTenant(root);
				ok(root, 'subsystem', 'install', 'events', '--force');
				const before = [fs.readFileSync(config(root), 'utf-8'), generatedBarrel(root)];

				const { code, out, stdout } = codegen(root, 'subsystem', 'install', 'events', '--force-config', ...flags);

				expect(code).toBe(1);
				const said = flags.includes('--json') ? (JSON.parse(stdout) as { error: string }).error : out;
				expect(said).toContain('Add --force');
				expect(said).not.toContain('->');
				expect([fs.readFileSync(config(root), 'utf-8'), generatedBarrel(root)]).toEqual(before);
			});
		}
	}
});

describe('comments of the app’s own in a block', () => {
	const commented = (root: string) => {
		const source = fs.readFileSync(config(root), 'utf-8');
		const edited = source.replace('\nevents:\n', '\n# why we run it so\nevents:\n  # ours: keep polling on\n');
		expect(edited).not.toBe(source);
		fs.writeFileSync(config(root), edited);
		return edited;
	};

	test('stop --force-config as a setting does, and --yes names them', () => {
		const root = mkApp();
		const edited = commented(root);

		const stopped = codegen(root, 'subsystem', 'install', 'events', '--force', '--force-config', '--json');

		expect(stopped.code).toBe(1);
		expect((JSON.parse(stopped.stdout) as { error: string }).error).toContain('the comments in it');
		expect(fs.readFileSync(config(root), 'utf-8')).toBe(edited);
		const out = ok(root, 'subsystem', 'install', 'events', '--force', '--force-config', '--yes', '--json');
		expect(out).toContain('"commentsReplaced": true');
	});

	test('are named beside the settings', () => {
		const root = mkApp();
		setMultiTenant(root);
		commented(root);

		const { out } = codegen(root, 'subsystem', 'install', 'events', '--force', '--force-config');

		expect(out).toContain('events.multi_tenant: true -> false');
		expect(out).toContain('and the comments in it');
	});
});

describe('a schema a template wrote stays as the template wrote it', () => {
	test('events and bridge: update, then each one’s reinstall, leave it the same bytes', () => {
		const root = mkApp();
		ok(root, 'subsystem', 'install', 'bridge', '--force');
		ok(root, 'subsystem', 'install', 'events', '--force');
		const written = schema(root);
		expect(hasTenantColumn(root)).toBe(false);

		for (const step of [
			['update', '--force', '--skip-skills'],
			['subsystem', 'install', 'events', '--force'],
			['subsystem', 'install', 'bridge', '--force'],
		]) {
			ok(root, ...step);
			expect({ step, schema: schema(root) }).toEqual({ step, schema: written });
		}
	});

	test('a bridge without events still gets the schema it imports', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'force-config-'));
		tempDirs.push(root);
		fs.writeFileSync(config(root), 'runtime: vendored\npaths:\n  backend_src: src\n');

		ok(root, 'subsystem', 'install', 'bridge', '--force');

		expect(schema(root)).toBe(
			fs.readFileSync(path.resolve(import.meta.dirname, '../../../runtime/subsystems/events/domain-events.schema.ts'), 'utf-8'),
		);
	});
});

describe('identity and --force-config', () => {
	test('says it does nothing, and names --force only when a file it replaces was kept', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'force-config-'));
		tempDirs.push(root);
		fs.writeFileSync(
			config(root),
			'runtime: vendored\npaths:\n  backend_src: src\ntarget:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n',
		);
		ok(root, 'subsystem', 'install', 'identity');

		const out = ok(root, 'subsystem', 'install', 'identity', '--force-config');
		expect(out).toContain('--force-config does nothing for identity');

		const forced = ok(root, 'subsystem', 'install', 'identity', '--force');
		expect(forced).toContain('principal-source.ts');
		expect(forced).not.toContain('--force replaces them');
	});
});
