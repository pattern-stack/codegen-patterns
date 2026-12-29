/**
 * Tests for the subsystem noun — summary, install (dry-run + real), list,
 * remove stub. Uses a temp fixture project as the install target so we
 * never touch the user's actual cwd.
 */

import { describe, test, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Cli } from 'clipanion';

import subsystemNoun from '../../cli/commands/subsystem.js';
import { buildNounSummaryCommand } from '../../cli/noun-module.js';
import { setJsonMode } from '../../cli/ui/json.js';
import {
	detectInstalledSubsystems,
	detectSubsystemStates,
	isSubsystemInstalled,
	SUBSYSTEMS,
} from '../../cli/shared/subsystem-detect.js';
import { copyRuntime } from '../../cli/shared/runtime-copier.js';
import { runtimeImport, subsystemsImport } from '../../cli/shared/runtime-import.js';
import { ProjectUpdateCommand } from '../../cli/commands/project-update.js';
import { loadContext } from '../../cli/shared/context.js';
import { SCHEMA_BARREL_CONTENT } from '../../cli/shared/barrel-generator.js';
import { patternStackEventsInput } from '../../cli/shared/pattern-stack-composition.js';
import { parse as parseYaml } from 'yaml';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const RUNTIME_ROOT = path.join(REPO_ROOT, 'runtime');

function mkTempProject(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subsystem-cli-'));
	fs.writeFileSync(
		path.join(dir, 'codegen.config.yaml'),
		// ADR-037: these tests exercise the legacy VENDORED install path (files
		// copied into src/shared/subsystems). The default runtime mode is now
		// `package`, which vendors nothing — so the fixture must opt into
		// `vendored` explicitly. Package-mode install has its own test block.
		'runtime: vendored\npaths:\n  backend_src: src\n'
	);
	return dir;
}

const tempDirs: string[] = [];

afterEach(() => {
	setJsonMode(false);
	for (const d of tempDirs) {
		try {
			fs.rmSync(d, { recursive: true, force: true });
		} catch {}
	}
	tempDirs.length = 0;
});

function buildCli() {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const Cls of subsystemNoun.commandClasses) cli.register(Cls);
	cli.register(buildNounSummaryCommand(subsystemNoun));
	return cli;
}

function capture<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
	const chunks: string[] = [];
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((data: string | Uint8Array) => {
		chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}) as typeof process.stdout.write;

	const origLog = console.log;
	const origWarn = console.warn;
	const origErr = console.error;
	console.log = (...args: unknown[]) => {
		chunks.push(args.map((a) => String(a)).join(' ') + '\n');
	};
	console.warn = (...args: unknown[]) => {
		chunks.push(args.map((a) => String(a)).join(' ') + '\n');
	};
	console.error = (...args: unknown[]) => {
		chunks.push(args.map((a) => String(a)).join(' ') + '\n');
	};

	return (async () => {
		try {
			const result = await fn();
			return { result, out: chunks.join('') };
		} finally {
			process.stdout.write = original;
			console.log = origLog;
			console.warn = origWarn;
			console.error = origErr;
		}
	})();
}

// ---------------------------------------------------------------------------

describe('subsystem — descriptor', () => {
	test('knows all subsystems (six + openapi-config + observability + auth + auth-integrations + identity)', () => {
		// OPENAPI-4: `openapi-config` is a config-only pseudo-subsystem.
		// OBS-7: `observability` is a combiner pseudo-subsystem (ADR-025) —
		// composes sibling read ports via @Optional() DI. Listed here so
		// `codegen subsystem list` / `codegen subsystem` summary surface
		// them alongside the real subsystems.
		// #287: `auth` (runtime subsystem from PR #289) and `auth-integrations`
		// (vendored starter from PR #290) are listed here too.
		expect(SUBSYSTEMS.map((s) => s.name).sort()).toEqual(
			[
				'auth',
				'auth-integrations',
				'bridge',
				'cache',
				'identity',
				'events',
				'jobs',
				'observability',
				'openapi-config',
				'storage',
				'integration',
			].sort()
		);
	});
});

describe('subsystem — summary + list', () => {
	test('summary on a fresh project reports 0 installed', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result, out } = await capture(() => cli.run(['subsystem', '--cwd', root]));
		expect(result).toBe(0);
		expect(out).toContain('subsystems');
		expect(out).toContain('No subsystems installed yet.');
	});

	test('list --format json emits structured rows', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { out } = await capture(() =>
			cli.run(['subsystem', 'list', '--format', 'json', '--cwd', root])
		);
		const parsed = JSON.parse(out);
		expect(parsed.command).toBe('subsystem list');
		expect(parsed.subsystems).toHaveLength(11); // +openapi-config (OPENAPI-4), +observability (OBS-7), +auth +auth-integrations (#287), +identity (ID-1)
		for (const row of parsed.subsystems) {
			expect(row.status).toBe('available');
		}
	});

	// #2: after an events-only install, `subsystem list` must report bridge as
	// `incomplete` (the dir holds protocol/token/schema stubs but no module),
	// and events as `installed`.
	test('list reports a stub-only subsystem as incomplete', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);
		const { out } = await capture(() =>
			cli.run(['subsystem', 'list', '--format', 'json', '--cwd', root]),
		);
		const parsed = JSON.parse(out);
		const rowFor = (name: string) =>
			parsed.subsystems.find((r: { name: string }) => r.name === name);
		expect(rowFor('events').status).toBe('installed');
		expect(rowFor('bridge').status).toBe('incomplete');
	});
});

describe('subsystem — install (dry-run)', () => {
	test('reports planned files without touching disk', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result, out } = await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'events',
				'--dry-run',
				'--force',
				'--json',
				'--cwd',
				root,
			])
		);
		expect(result).toBe(0);
		const parsed = JSON.parse(out);
		expect(parsed.subsystem).toBe('events');
		expect(parsed.dryRun).toBe(true);
		expect(parsed.files.planned.length).toBeGreaterThan(0);
		// nothing should have been written
		expect(fs.existsSync(path.join(root, 'src/shared/subsystems/events'))).toBe(false);
	});

	test('rejects unknown subsystem name', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run(['subsystem', 'install', 'unknown-thing', '--cwd', root])
		);
		expect(result).toBe(2);
	});

	test('rejects invalid --backend for subsystem', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--backend', 'local', '--cwd', root])
		);
		expect(result).toBe(2);
	});
});

// #6: drizzle install must not vendor the alternate-backend source files —
// they import peer deps the consumer never installed (ioredis, bullmq) and
// would otherwise drag those into the consumer's tsc graph.
describe('subsystem — install backend pruning (#6)', () => {
	test('drizzle events install does NOT vendor event-bus.redis-backend.ts', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);
		expect(result).toBe(0);
		const installDir = path.join(root, 'src/shared/subsystems/events');
		// Drizzle + memory backends ship.
		expect(fs.existsSync(path.join(installDir, 'event-bus.drizzle-backend.ts'))).toBe(true);
		expect(fs.existsSync(path.join(installDir, 'event-bus.memory-backend.ts'))).toBe(true);
		// Redis backend is filtered out.
		expect(fs.existsSync(path.join(installDir, 'event-bus.redis-backend.ts'))).toBe(false);
	});

	test('drizzle install leaves no `bullmq` / `ioredis` static-import lines in the vendored tree', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);
		await capture(() =>
			cli.run(['subsystem', 'install', 'jobs', '--force', '--cwd', root]),
		);

		// Walk every vendored .ts file under the subsystems root and assert
		// no static `from 'bullmq'` / `from 'ioredis'` import remains. (Dynamic
		// `await import('bullmq')` strings are fine — they're behind a runtime
		// branch the drizzle path never enters; the consumer's tsc treats them
		// as `any`.)
		const subsystemsRoot = path.join(root, 'src/shared/subsystems');
		const offenders: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					walk(full);
					continue;
				}
				if (!entry.name.endsWith('.ts')) continue;
				const src = fs.readFileSync(full, 'utf-8');
				// Match `from 'bullmq'` / `from "bullmq"` (static import line),
				// excluding `await import('bullmq')` runtime expressions.
				if (/^\s*import[^;]*\sfrom\s+['"]bullmq['"]/m.test(src)) {
					offenders.push(`${full}: static 'bullmq' import`);
				}
				if (/^\s*import[^;]*\sfrom\s+['"]ioredis['"]/m.test(src)) {
					offenders.push(`${full}: static 'ioredis' import`);
				}
			}
		};
		walk(subsystemsRoot);
		expect(offenders).toEqual([]);
	});

});

describe('subsystem — install (real)', () => {
	test('copies runtime/subsystems/events into target + follows deps', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'events',
				'--force',
				'--json',
				'--cwd',
				root,
			])
		);
		expect(result).toBe(0);
		const installDir = path.join(root, 'src/shared/subsystems/events');
		expect(fs.existsSync(installDir)).toBe(true);
		// Core files present
		expect(fs.existsSync(path.join(installDir, 'events.module.ts'))).toBe(true);
		expect(fs.existsSync(path.join(installDir, 'event-bus.protocol.ts'))).toBe(true);
		// Dependencies (runtime/types/drizzle.ts) copied to parallel tree
		expect(fs.existsSync(path.join(root, 'src/shared/types/drizzle.ts'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'src/shared/constants/tokens.ts'))).toBe(true);
	});

	test('memory backend skips .drizzle-backend.ts; schema is still emitted via Hygen', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'events',
				'--backend',
				'memory',
				'--force',
				'--json',
				'--cwd',
				root,
			])
		);
		expect(result).toBe(0);
		const installDir = path.join(root, 'src/shared/subsystems/events');
		expect(fs.existsSync(path.join(installDir, 'event-bus.memory-backend.ts'))).toBe(true);
		expect(fs.existsSync(path.join(installDir, 'event-bus.drizzle-backend.ts'))).toBe(false);
		// EVT-8: copyRuntime skips `domain-events.schema.ts` so the Hygen
		// template (which gates the tenancy column on `events.multi_tenant`)
		// is the sole emitter. It uses `force: true` regardless of backend —
		// switching to the drizzle backend later must not require a
		// follow-up scaffold step.
		expect(fs.existsSync(path.join(installDir, 'domain-events.schema.ts'))).toBe(true);
		// The config block says what was installed: the module (and a pattern-stack system) build from it.
		const config = parseYaml(fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf8')) as { events?: { backend?: string } };
		expect(config.events?.backend).toBe('memory');
	});

	test('a pattern-stack memory install writes backend: memory, so the events system builds the memory bus (S-1)', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		fs.appendFileSync(path.join(root, 'codegen.config.yaml'), 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n');
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--backend', 'memory', '--force', '--json', '--cwd', root]),
		);
		expect(result).toBe(0);
		const installDir = path.join(root, 'src/shared/subsystems/events');
		expect(fs.existsSync(path.join(installDir, 'event-bus.drizzle-backend.ts'))).toBe(false);
		const ctx = await loadContext({ cwd: root, skipDetection: true });
		const input = patternStackEventsInput(ctx, path.join(root, 'src/generated'));
		expect(input?.backend).toBe('memory');
		expect(input?.backendImport).toBe('@shared/subsystems/events/event-bus.memory-backend');
	});

	test('project update writes a file the runtime added to an installed subsystem, but no new outside dependency', async () => {
		// PW-0 added events/core.ts, which the refreshed index.ts imports. A project
		// that installed events on an older version has no core.ts; update must
		// write it, or every `@shared/subsystems/events` import stops resolving.
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		cli.register(ProjectUpdateCommand);
		await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--json', '--cwd', root])
		);
		const installDir = path.join(root, 'src/shared/subsystems/events');
		const core = path.join(installDir, 'core.ts');
		// A dependency outside events' folder that VENDORED_RUNTIME_FILES does not list.
		// (pg-notify.ts lived under jobs/ before #969 moved it into events/; the bridge's protocol is one now.)
		const outsideDep = path.join(root, 'src/shared/subsystems/bridge/bridge.protocol.ts');
		fs.rmSync(core);
		fs.rmSync(outsideDep);

		const { result } = await capture(() =>
			cli.run(['project', 'update', '--force', '--skip-skills', '--json', '--cwd', root])
		);
		expect(result).toBe(0);
		expect(fs.readFileSync(core, 'utf-8')).toBe(
			fs.readFileSync(path.join(RUNTIME_ROOT, 'subsystems/events/core.ts'), 'utf-8')
		);
		expect(fs.existsSync(outsideDep)).toBe(false);
	});

	test('an install and an update both write the file the event bus reads thrown values with', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		cli.register(ProjectUpdateCommand);
		await capture(() => cli.run(['subsystem', 'install', 'events', '--force', '--json', '--cwd', root]));
		const file = path.join(root, 'src/shared/failure-reason.ts');
		expect(fs.existsSync(file)).toBe(true);
		// An app that installed events before the file existed.
		fs.rmSync(file);

		const { result } = await capture(() =>
			cli.run(['project', 'update', '--force', '--skip-skills', '--json', '--cwd', root])
		);

		expect(result).toBe(0);
		expect(fs.existsSync(file)).toBe(true);
	});

	test('second install is idempotent without --force', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root])
		);
		// Second run
		const { result, out } = await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--json', '--cwd', root])
		);
		expect(result).toBe(0);
		const parsed = JSON.parse(out);
		expect(parsed.status).toBe('already-installed');
	});

	// #294: mirror the events idempotency check for `auth` and
	// `auth-integrations`. Confirms second-run no-op behaviour survives
	// future template changes — no duplicate config blocks, no duplicate
	// env vars, no duplicate app.module.ts imports.
	test('second auth install is idempotent without --force', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'auth', '--force', '--cwd', root]),
		);

		const configPath = path.join(root, 'codegen.config.yaml');
		const envConfigPath = path.join(root, '.env.config');
		const appModulePath = path.join(root, 'src/app.module.ts');
		const configBefore = fs.readFileSync(configPath, 'utf-8');
		const envBefore = fs.readFileSync(envConfigPath, 'utf-8');
		const appModuleBefore = fs.existsSync(appModulePath)
			? fs.readFileSync(appModulePath, 'utf-8')
			: '';

		// Second run — no --force.
		const { result, out } = await capture(() =>
			cli.run(['subsystem', 'install', 'auth', '--json', '--cwd', root]),
		);
		expect(result).toBe(0);
		const parsed = JSON.parse(out);
		expect(parsed.status).toBe('already-installed');

		// Files unchanged — no duplicate auth: block, INTEGRATION_TOKEN_ENCRYPTION_KEY
		// not regenerated, no duplicate AuthModule TODO.
		expect(fs.readFileSync(configPath, 'utf-8')).toBe(configBefore);
		expect(fs.readFileSync(envConfigPath, 'utf-8')).toBe(envBefore);
		const tokenLines = envBefore.match(/^INTEGRATION_TOKEN_ENCRYPTION_KEY=/gm) ?? [];
		expect(tokenLines.length).toBe(1);
		if (fs.existsSync(appModulePath)) {
			expect(fs.readFileSync(appModulePath, 'utf-8')).toBe(appModuleBefore);
		}
	});

	test('second auth-integrations install is idempotent without --force', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'auth-integrations',
				'--force',
				'--cwd',
				root,
			]),
		);

		const appModulePath = path.join(root, 'src/app.module.ts');
		const integrationYamlPath = path.join(
			root,
			'definitions/entities/integration.yaml',
		);
		const appModuleBefore = fs.existsSync(appModulePath)
			? fs.readFileSync(appModulePath, 'utf-8')
			: '';
		const yamlBefore = fs.existsSync(integrationYamlPath)
			? fs.readFileSync(integrationYamlPath, 'utf-8')
			: '';

		const { result, out } = await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'auth-integrations',
				'--json',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(0);
		const parsed = JSON.parse(out);
		expect(parsed.status).toBe('already-installed');

		// Vendored YAML + app.module.ts unchanged on second run; no duplicate
		// ConnectionsAuthModule TODO appended.
		if (fs.existsSync(integrationYamlPath)) {
			expect(fs.readFileSync(integrationYamlPath, 'utf-8')).toBe(yamlBefore);
		}
		if (fs.existsSync(appModulePath)) {
			const after = fs.readFileSync(appModulePath, 'utf-8');
			expect(after).toBe(appModuleBefore);
			const matches = after.match(/ConnectionsAuthModule/g) ?? [];
			// At most one occurrence (the TODO from first install).
			expect(matches.length).toBeLessThanOrEqual(1);
		}
	});
	// #303: the starter's sources name the auth subsystem by a folder of the
	// package, which its `exports` map refuses. The install points each import at
	// the app's own auth subsystem: the vendored copy here, the package below.
	test('auth-integrations install rewrites bare auth imports to relative paths', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'auth-integrations',
				'--force',
				'--cwd',
				root,
			]),
		);

		const connectionsDir = path.join(root, 'src/modules/connections');
		const files = fs
			.readdirSync(connectionsDir, { withFileTypes: true, recursive: true })
			.filter((d) => d.isFile() && d.name.endsWith('.ts'))
			.map((d) =>
				path.join(
					(d as fs.Dirent & { parentPath?: string }).parentPath ??
						connectionsDir,
					d.name,
				),
			);
		expect(files.length).toBeGreaterThan(0);
		for (const file of files) {
			const src = fs.readFileSync(file, 'utf-8');
			expect(src).not.toContain('@pattern-stack/codegen/runtime/subsystems/auth');
			// A second copy of `Access` would know no requester.
			expect(src).not.toContain('@pattern-stack/codegen/runtime/access');
		}

		// And at least one file should now import from a relative
		// `…/subsystems/auth` path.
		const moduleSrc = fs.readFileSync(
			path.join(connectionsDir, 'connections-auth.module.ts'),
			'utf-8',
		);
		expect(moduleSrc).toMatch(/from\s+['"]\.\.[^'"]*subsystems\/auth['"]/);
	});

	// Package mode vendors no `shared/subsystems/auth` and no `shared/access`. `test-smoke-subsystems` compiles and boots the result.
	test('runtime: package — the starter imports auth from the entry the app takes AuthModule from, and Access from the package', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		fs.writeFileSync(path.join(root, 'codegen.config.yaml'), 'runtime: package\npaths:\n  backend_src: src\n');
		await capture(() => buildCli().run(['subsystem', 'install', 'auth-integrations', '--force', '--cwd', root]));

		const dir = path.join(root, 'src/modules/connections');
		const imports = (fs.readdirSync(dir, { recursive: true }) as string[])
			.filter((f) => f.endsWith('.ts'))
			.flatMap((f) => [...fs.readFileSync(path.join(dir, f), 'utf-8').matchAll(/from '([^']*(?:subsystems|codegen)[^']*)'/g)])
			.map((m) => m[1])
			.sort();
		expect(imports).toEqual([runtimeImport('package', 'access/index'), ...Array(7).fill(subsystemsImport('package', 'auth'))]);
		// Its files say it is there: nothing lists it in this mode (`subsystems.install`).
		expect(isSubsystemInstalled(await loadContext({ cwd: root, skipDetection: true }), 'auth-integrations')).toBe(true);
	});

	// #303 fix #5: vendor target lives under <modules>/integrations/, with
	// adapters/, facade/, and oauth/use-cases/ subfolders, alongside the
	// codegen-emitted integration entity module.
	test('auth-integrations install vendors under <modules>/integrations with subfolder layout', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'auth-integrations',
				'--force',
				'--cwd',
				root,
			]),
		);

		const base = path.join(root, 'src/modules/connections');
		expect(
			fs.existsSync(
				path.join(base, 'adapters/connection-reader.adapter.ts'),
			),
		).toBe(true);
		expect(
			fs.existsSync(
				path.join(base, 'adapters/connection-token-writer.adapter.ts'),
			),
		).toBe(true);
		expect(
			fs.existsSync(
				path.join(base, 'adapters/connection-grant-sink.adapter.ts'),
			),
		).toBe(true);
		expect(fs.existsSync(path.join(base, 'facade/connections.service.ts'))).toBe(
			true,
		);
		expect(
			fs.existsSync(
				path.join(
					base,
					'oauth/use-cases/create-or-update-from-oauth-grant.use-case.ts',
				),
			),
		).toBe(true);
		expect(fs.existsSync(path.join(base, 'connections-auth.module.ts'))).toBe(
			true,
		);

		// The legacy <shared>/integrations/ vendor target must be empty —
		// the new layout replaces it.
		expect(
			fs.existsSync(path.join(root, 'src/shared/integrations')),
		).toBe(false);
	});

	test('auth-integrations install honors paths.modules_dir override', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		// Override modules_dir.
		const configPath = path.join(root, 'codegen.config.yaml');
		fs.writeFileSync(
			configPath,
			'runtime: vendored\npaths:\n  modules_dir: src/features\n',
		);
		const cli = buildCli();
		await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'auth-integrations',
				'--force',
				'--cwd',
				root,
			]),
		);
		expect(
			fs.existsSync(
				path.join(
					root,
					'src/features/connections/connections-auth.module.ts',
				),
			),
		).toBe(true);
	});
});

describe('subsystem — detection', () => {
	test('detectInstalledSubsystems finds events after install', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root])
		);
		const ctx = await loadContext({ cwd: root, skipDetection: true });
		const installed = await detectInstalledSubsystems(ctx);
		expect(installed.map((i) => i.name)).toContain('events');
	});

	// #4: an events install vendors `bridge/` protocol + token + schema stubs
	// (the events drizzle backend imports them) but NOT `bridge.module.ts`.
	// `detectInstalledSubsystems` (module-file keyed) must NOT report bridge as
	// installed, so the barrel never emits a phantom `BridgeModule` import.
	test('events-only install does not report bridge as installed', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);
		// The bridge stubs landed (proving the precondition of the bug)…
		const bridgeDir = path.join(root, 'src/shared/subsystems/bridge');
		expect(fs.existsSync(path.join(bridgeDir, 'bridge.protocol.ts'))).toBe(true);
		expect(fs.existsSync(path.join(bridgeDir, 'bridge.module.ts'))).toBe(false);

		const ctx = await loadContext({ cwd: root, skipDetection: true });
		const installed = await detectInstalledSubsystems(ctx);
		expect(installed.map((i) => i.name)).toContain('events');
		expect(installed.map((i) => i.name)).not.toContain('bridge');

		// …and `detectSubsystemStates` surfaces bridge as `incomplete`.
		const states = await detectSubsystemStates(ctx);
		const bridge = states.find((s) => s.name === 'bridge');
		expect(bridge?.status).toBe('incomplete');
		const events = states.find((s) => s.name === 'events');
		expect(events?.status).toBe('installed');
	});

	// #4: the regenerated barrel must NOT import BridgeModule from a module file
	// that was never vendored (would break the consumer's `tsc`).
	test('events-only install: generated barrel has no phantom BridgeModule import', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);
		const barrelPath = path.join(root, 'src/generated/subsystems.ts');
		expect(fs.existsSync(barrelPath)).toBe(true);
		const barrel = fs.readFileSync(barrelPath, 'utf-8');
		expect(barrel).toContain('EventsModule');
		expect(barrel).not.toContain('BridgeModule');
		expect(barrel).not.toContain('bridge/bridge.module');
	});
});

describe('subsystem — remove (#5 + #7)', () => {
	// #5: removing a not-installed subsystem must error loudly, not silently
	// no-op (the previous stub's failure mode).
	test('errors loudly when the subsystem is not installed', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result, out } = await capture(() =>
			cli.run(['subsystem', 'remove', 'events', '--cwd', root]),
		);
		expect(result).toBe(1);
		expect(out.toLowerCase()).toContain('not installed');
	});

	test('install → remove deletes the vendored dir and regenerates the barrel', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		// Install two subsystems so the barrel has another entry the remove
		// must preserve.
		await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);
		await capture(() =>
			cli.run(['subsystem', 'install', 'jobs', '--force', '--cwd', root]),
		);

		const jobsDir = path.join(root, 'src/shared/subsystems/jobs');
		const barrelPath = path.join(root, 'src/generated/subsystems.ts');
		expect(fs.existsSync(jobsDir)).toBe(true);
		expect(fs.readFileSync(barrelPath, 'utf-8')).toContain('JobsEngineModule');

		// --force here only bypasses the git-safety check (the temp project
		// isn't a repo so it would pass anyway, but pass it for explicitness).
		const { result, out } = await capture(() =>
			cli.run([
				'subsystem',
				'remove',
				'jobs',
				'--force',
				'--json',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(0);
		const parsed = JSON.parse(out);
		expect(parsed.status).toBe('removed');
		expect(parsed.subsystem).toBe('jobs');

		// Dir is gone.
		expect(fs.existsSync(jobsDir)).toBe(false);
		// Barrel no longer imports JobsEngineModule, but still imports EventsModule.
		const barrel = fs.readFileSync(barrelPath, 'utf-8');
		expect(barrel).not.toContain('JobsEngineModule');
		expect(barrel).not.toContain('jobs/jobs-engine.module');
		expect(barrel).toContain('EventsModule');
	});

	test('detection returns no jobs entry after remove', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'jobs', '--force', '--cwd', root]),
		);
		await capture(() =>
			cli.run(['subsystem', 'remove', 'jobs', '--force', '--cwd', root]),
		);
		const ctx = await loadContext({ cwd: root, skipDetection: true });
		const installed = await detectInstalledSubsystems(ctx);
		expect(installed.map((i) => i.name)).not.toContain('jobs');
	});

	// #7: install accepts --yes; remove must too (flag-parity across the noun).
	test('accepts --yes/-y for flag parity with install', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'cache', '--force', '--cwd', root]),
		);
		const { result } = await capture(() =>
			cli.run(['subsystem', 'remove', 'cache', '--yes', '--force', '--cwd', root]),
		);
		expect(result).toBe(0);
		expect(fs.existsSync(path.join(root, 'src/shared/subsystems/cache'))).toBe(false);
	});

	test('rejects unknown subsystem name (exit 2)', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run(['subsystem', 'remove', 'unknown-thing', '--cwd', root]),
		);
		expect(result).toBe(2);
	});

	test('refuses removal of openapi-config (no runtime dir)', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result, out } = await capture(() =>
			cli.run(['subsystem', 'remove', 'openapi-config', '--cwd', root]),
		);
		expect(result).toBe(1);
		expect(out).toContain('config-only');
	});
});

describe('subsystem — an event says whose it is in a project that has tenants (ACCESS-2c-1)', () => {
	const install = async (root: string, ...args: string[]) => (await capture(() => buildCli().run(['subsystem', 'install', 'events', '--force', ...args, '--cwd', root]))).result;
	const written = (root: string) => ({
		config: /^ {2}multi_tenant: (\w+)$/m.exec(fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf-8'))![1],
		column: fs.readFileSync(path.join(root, 'src/shared/subsystems/events/domain-events.schema.ts'), 'utf-8').includes("text('tenant_id')"),
	});
	const scopeAnEntity = (root: string) => {
		fs.mkdirSync(path.join(root, 'entities'), { recursive: true });
		fs.writeFileSync(path.join(root, 'entities', 'task.yaml'), 'entity:\n  name: task\n  plural: tasks\ntenant_scoped: true\nfields:\n  title: { type: string, required: true }\n');
	};

	test('the install writes the option on, and the column with it', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		scopeAnEntity(root);
		expect(await install(root)).toBe(0);
		expect(written(root)).toEqual({ config: 'true', column: true });
	});

	test('without tenants it is off; a block that is there is kept, and --force-config asks the project again', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		expect(await install(root)).toBe(0);
		expect(written(root)).toEqual({ config: 'false', column: false });
		scopeAnEntity(root);
		expect(await install(root)).toBe(0);
		expect(written(root)).toEqual({ config: 'false', column: false });
		expect(await install(root, '--force-config')).toBe(0);
		expect(written(root)).toEqual({ config: 'true', column: true });
	});
});

// `integration.multi_tenant` is asked of the project the same way, by both installs. Its tables have `tenant_id` either way.
describe('subsystem — a sync run says whose it is in a project that has tenants', () => {
	const install = async (root: string, name: string, ...args: string[]) => capture(() => buildCli().run(['subsystem', 'install', name, '--force', ...args, '--cwd', root]));
	const configOf = (root: string) => fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf-8');
	const option = (root: string) => /^integration:\n(?:(?: .*)?\n)*? {2}multi_tenant: (\w+)$/m.exec(configOf(root))![1];
	const project = () => {
		const root = mkTempProject();
		tempDirs.push(root);
		return root;
	};
	const scopeAnEntity = (root: string) => {
		fs.mkdirSync(path.join(root, 'entities'), { recursive: true });
		fs.writeFileSync(path.join(root, 'entities', 'task.yaml'), 'entity:\n  name: task\n  plural: tasks\ntenant_scoped: true\nfields:\n  title: { type: string, required: true }\n');
	};

	test('the install writes the option on', async () => {
		const root = project();
		scopeAnEntity(root);
		expect((await install(root, 'integration')).result).toBe(0);
		expect(option(root)).toBe('true');
	});

	test('without tenants it is off; a block that is there is kept, and --force-config asks the project again', async () => {
		const root = project();
		expect((await install(root, 'integration')).result).toBe(0);
		expect(option(root)).toBe('false');
		scopeAnEntity(root);
		expect((await install(root, 'integration')).result).toBe(0);
		expect(option(root)).toBe('false');
		expect((await install(root, 'integration', '--force-config')).result).toBe(0);
		expect(option(root)).toBe('true');
	});

	test('install identity turns it on, and says to fill in the rows that are there', async () => {
		const root = project();
		fs.writeFileSync(path.join(root, 'codegen.config.yaml'), 'runtime: package\npaths:\n  backend_src: src\ntarget:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n');
		expect((await install(root, 'integration')).result).toBe(0);
		expect(option(root)).toBe('false');
		const { result, out } = await install(root, 'identity');
		expect(result).toBe(0);
		expect(out).toContain('integration: turned on (integration.multi_tenant in codegen.config.yaml)');
		expect(out).toContain('set tenant_id on the integration_subscriptions rows you have');
		expect(option(root)).toBe('true');
	});
});

describe('subsystem — install identity turns events.multi_tenant on (ACCESS-2c-1)', () => {
	const TARGET = 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n';
	const project = (runtime: 'vendored' | 'package') => {
		const root = mkTempProject();
		tempDirs.push(root);
		fs.writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: ${runtime}\npaths:\n  backend_src: src\n${TARGET}`);
		return root;
	};
	const install = async (root: string, name: string, ...args: string[]) => capture(() => buildCli().run(['subsystem', 'install', name, '--force', ...args, '--cwd', root]));
	const configOf = (root: string) => fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf-8');

	test('in an app with events of its own: the option, and the table with the column', async () => {
		const root = project('vendored');
		expect((await install(root, 'events')).result).toBe(0);
		expect(configOf(root)).toContain('  multi_tenant: false\n');
		const table = path.join(root, 'src/shared/subsystems/events/domain-events.schema.ts');

		const before = [configOf(root), fs.readFileSync(table, 'utf-8')];
		const planned = await install(root, 'identity', '--dry-run');
		expect(planned.out).toContain('events: would be turned on (events.multi_tenant in codegen.config.yaml)');
		expect([configOf(root), fs.readFileSync(table, 'utf-8')]).toEqual(before);

		const { result, out } = await install(root, 'identity');
		expect(result).toBe(0);
		expect(out).toContain('domain_events written again with tenant_id: migrate before you deploy');
		expect(configOf(root)).toContain('  multi_tenant: true\n');
		expect(configOf(root)).not.toContain('multi_tenant: false');
		expect(fs.readFileSync(table, 'utf-8')).toContain("text('tenant_id')");
		// Once is enough.
		expect((await install(root, 'identity')).out).not.toContain('events:');
	});

	test('with the packaged table, which has the column, the option alone; events after identity have it from the start', async () => {
		const root = project('package');
		expect((await install(root, 'events')).result).toBe(0);
		const { out } = await install(root, 'identity');
		expect(out).toContain('events: turned on');
		expect(out).not.toContain('written again');
		expect(configOf(root)).toContain('  multi_tenant: true\n');

		const other = project('package');
		expect((await install(other, 'identity')).out).not.toContain('events:');
		expect((await install(other, 'events')).result).toBe(0);
		expect(configOf(other)).toContain('  multi_tenant: true\n');
	});
});

describe('subsystem — install F13 (config-block preservation)', () => {
	test('--force alone preserves an existing events block (multi_tenant user setting)', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();

		// First install emits default events block (multi_tenant: false).
		await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);

		// Simulate a user edit: nothing fancy — append a sentinel comment so we
		// can detect clobber/preservation without depending on YAML formatting.
		const configPath = path.join(root, 'codegen.config.yaml');
		const original = fs.readFileSync(configPath, 'utf-8');
		const edited =
			original + '\n  # USER-SENTINEL: preserved across --force re-install\n';
		fs.writeFileSync(configPath, edited, 'utf-8');

		// Second install with --force alone — should NOT clobber.
		const { result, out } = await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);
		expect(result).toBe(0);

		const after = fs.readFileSync(configPath, 'utf-8');
		expect(after).toContain('USER-SENTINEL');
		expect(out).toContain('already exists');
		expect(out).toContain('--force-config');
	});

	test('--force --force-config overwrites the existing block back to defaults', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();

		await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);

		const configPath = path.join(root, 'codegen.config.yaml');
		const original = fs.readFileSync(configPath, 'utf-8');
		fs.writeFileSync(
			configPath,
			original + '\n  # USER-SENTINEL: should NOT survive --force-config\n',
			'utf-8',
		);

		const { result, out } = await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'events',
				'--force',
				'--force-config',
				// The sentinel is a comment in the block, which stops the flag without this.
				'--yes',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(0);

		const after = fs.readFileSync(configPath, 'utf-8');
		expect(after).not.toContain('USER-SENTINEL');
		// Default block must be back.
		expect(after).toContain('events:');
		expect(after).toContain('multi_tenant: false');
		expect(out).toContain('overwriting existing');
	});

	test('parse-error in codegen.config.yaml bails with non-zero exit', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();

		// Corrupt the YAML before the first install. The CLI context parses the
		// config before any command runs (CFG-0), so the install refuses before
		// it copies or injects anything.
		const configPath = path.join(root, 'codegen.config.yaml');
		fs.writeFileSync(
			configPath,
			'paths:\n  backend_src: "unterminated\n',
			'utf-8',
		);

		const { result, out } = await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);
		expect(result).toBe(1);
		expect(out).toContain('Codegen Config Error');
		expect(out).toContain('not valid YAML');
		expect(fs.existsSync(path.join(root, 'src/shared/subsystems/events'))).toBe(false);
	});

	test('first install (no block yet) injects defaults — baseline path still works', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();

		const { result } = await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--force', '--cwd', root]),
		);
		expect(result).toBe(0);

		const after = fs.readFileSync(
			path.join(root, 'codegen.config.yaml'),
			'utf-8',
		);
		expect(after).toContain('events:');
		expect(after).toContain('backend: drizzle');
	});
});

describe('subsystem — install integration (SYNC-7)', () => {
	test('copies runtime/subsystems/integration into target + follows deps', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run(['subsystem', 'install', 'integration', '--force', '--json', '--cwd', root])
		);
		expect(result).toBe(0);
		const installDir = path.join(root, 'src/shared/subsystems/integration');
		expect(fs.existsSync(installDir)).toBe(true);
		// Core files present.
		expect(fs.existsSync(path.join(installDir, 'integration.module.ts'))).toBe(true);
		expect(fs.existsSync(path.join(installDir, 'integration-change-source.protocol.ts'))).toBe(true);
		expect(fs.existsSync(path.join(installDir, 'execute-integration.use-case.ts'))).toBe(true);
		expect(fs.existsSync(path.join(installDir, 'deep-equal.differ.ts'))).toBe(true);
		// Drizzle backends present (default backend).
		expect(fs.existsSync(path.join(installDir, 'integration-cursor-store.drizzle-backend.ts'))).toBe(true);
		expect(fs.existsSync(path.join(installDir, 'integration-run-recorder.drizzle-backend.ts'))).toBe(true);
		// Memory backends present too — always copied for tests.
		expect(fs.existsSync(path.join(installDir, 'integration-cursor-store.memory-backend.ts'))).toBe(true);
		expect(fs.existsSync(path.join(installDir, 'integration-run-recorder.memory-backend.ts'))).toBe(true);
		// Shared deps copied to parallel tree.
		expect(fs.existsSync(path.join(root, 'src/shared/types/drizzle.ts'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'src/shared/constants/tokens.ts'))).toBe(true);
	});

	test('schema is emitted via Hygen (not copyRuntime), with tenant_id always present', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run(['subsystem', 'install', 'integration', '--force', '--json', '--cwd', root])
		);
		expect(result).toBe(0);
		const schemaPath = path.join(
			root,
			'src/shared/subsystems/integration/integration-audit.schema.ts',
		);
		expect(fs.existsSync(schemaPath)).toBe(true);
		const schema = fs.readFileSync(schemaPath, 'utf8');
		// Hygen-templated (not copyRuntime): the generator banner is present.
		expect(schema).toContain('subsystem integration generator');
		// tenant_id is ALWAYS emitted now (even under multi_tenant: false): the
		// runtime integration code references it unconditionally, so the previously-gated
		// form broke multi_tenant:false consumers' typecheck. INTEGRATION_MULTI_TENANT
		// gates enforcement, not the column's existence.
		expect(schema).toContain("text('tenant_id')");
	});

	test('config block appended to codegen.config.yaml', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'integration', '--force', '--cwd', root]),
		);
		const after = fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf8');
		expect(after).toContain('integration:');
		expect(after).toContain('backend: drizzle');
		expect(after).toContain('multi_tenant: false');
	});

	test('memory backend skips .drizzle-backend.ts; schema still emitted via Hygen', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'integration',
				'--backend',
				'memory',
				'--force',
				'--json',
				'--cwd',
				root,
			])
		);
		expect(result).toBe(0);
		const installDir = path.join(root, 'src/shared/subsystems/integration');
		expect(
			fs.existsSync(path.join(installDir, 'integration-cursor-store.drizzle-backend.ts')),
		).toBe(false);
		expect(
			fs.existsSync(path.join(installDir, 'integration-run-recorder.drizzle-backend.ts')),
		).toBe(false);
		// Memory backends are always present.
		expect(
			fs.existsSync(path.join(installDir, 'integration-cursor-store.memory-backend.ts')),
		).toBe(true);
		// Schema still emitted (Hygen-driven, backend-independent).
		expect(
			fs.existsSync(path.join(installDir, 'integration-audit.schema.ts')),
		).toBe(true);
		// The config block says what was installed: the module (and a pattern-stack system) build from it.
		const config = parseYaml(fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf8')) as {
			integration?: { backend?: string };
		};
		expect(config.integration?.backend).toBe('memory');
	});

	test('detectInstalledSubsystems finds integration after install', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		await capture(() =>
			cli.run(['subsystem', 'install', 'integration', '--force', '--cwd', root]),
		);
		const ctx = await loadContext({ cwd: root, skipDetection: true });
		const installed = await detectInstalledSubsystems(ctx);
		expect(installed.map((i) => i.name)).toContain('integration');
	});

	test('multi_tenant: true in config emits tenant_id columns in schema', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		// Hand-write a config with integration.multi_tenant: true.
		fs.writeFileSync(
			path.join(root, 'codegen.config.yaml'),
			'runtime: vendored\npaths:\n  backend_src: src\nintegration:\n  backend: drizzle\n  multi_tenant: true\n',
		);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run(['subsystem', 'install', 'integration', '--force', '--cwd', root]),
		);
		expect(result).toBe(0);
		const schema = fs.readFileSync(
			path.join(root, 'src/shared/subsystems/integration/integration-audit.schema.ts'),
			'utf8',
		);
		expect(schema).toContain("text('tenant_id')");
	});
});

describe('runtime-copier unit', () => {
	test('dry-run classifies (planned + status) without writing to disk', async () => {
		const target = fs.mkdtempSync(path.join(os.tmpdir(), 'copier-'));
		tempDirs.push(target);
		const result = await copyRuntime({
			sourceDir: path.join(RUNTIME_ROOT, 'subsystems', 'events'),
			targetDir: path.join(target, 'events'),
			resolveDeps: false,
			dryRun: true,
		});
		expect(result.planned.length).toBeGreaterThan(0);
		// Dry-run now classifies accurately: an empty target → every file is
		// 'written' (created). The no-write invariant is that nothing lands on
		// disk — the target directory is never created.
		expect(result.written.length).toBe(result.planned.length);
		expect(fs.existsSync(path.join(target, 'events'))).toBe(false);
	});

	test('non-dry-run writes files and reports unchanged on second run', async () => {
		const target = fs.mkdtempSync(path.join(os.tmpdir(), 'copier2-'));
		tempDirs.push(target);
		const r1 = await copyRuntime({
			sourceDir: path.join(RUNTIME_ROOT, 'subsystems', 'cache'),
			targetDir: path.join(target, 'cache'),
			resolveDeps: false,
		});
		expect(r1.written.length).toBeGreaterThan(0);
		const r2 = await copyRuntime({
			sourceDir: path.join(RUNTIME_ROOT, 'subsystems', 'cache'),
			targetDir: path.join(target, 'cache'),
			resolveDeps: false,
		});
		expect(r2.unchanged.length).toBe(r1.written.length);
		expect(r2.written.length).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// ADR-037 — package-mode install (no vendoring; config + barrels only)
// ---------------------------------------------------------------------------

describe('subsystem — install (runtime: package)', () => {
	function mkPackageProject(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subsystem-pkg-'));
		tempDirs.push(dir);
		fs.writeFileSync(
			path.join(dir, 'codegen.config.yaml'),
			'runtime: package\npaths:\n  backend_src: src\n',
		);
		return dir;
	}

	test('does NOT vendor runtime into src/shared/subsystems', async () => {
		const root = mkPackageProject();
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run(['subsystem', 'install', 'jobs', '--cwd', root]),
		);
		expect(result).toBe(0);
		// No vendored runtime tree.
		expect(fs.existsSync(path.join(root, 'src/shared/subsystems/jobs'))).toBe(
			false,
		);
	});

	test('records the name in subsystems.install + injects the config block', async () => {
		const root = mkPackageProject();
		const cli = buildCli();
		await capture(() => cli.run(['subsystem', 'install', 'jobs', '--cwd', root]));

		const cfg = fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf-8');
		expect(cfg).toContain('subsystems:');
		expect(cfg).toContain('- jobs');
		// jobs config block injected (runtime-agnostic YAML).
		expect(cfg).toMatch(/^jobs:/m);
	});

	test('regenerates subsystems.ts with PACKAGE imports (symptom #1 fixed)', async () => {
		const root = mkPackageProject();
		const cli = buildCli();
		await capture(() => cli.run(['subsystem', 'install', 'events', '--cwd', root]));
		await capture(() => cli.run(['subsystem', 'install', 'jobs', '--cwd', root]));
		await capture(() => cli.run(['subsystem', 'install', 'integration', '--cwd', root]));

		const barrel = fs.readFileSync(
			path.join(root, 'src/generated/subsystems.ts'),
			'utf-8',
		);
		// Non-empty — the install set drives it (not vendored-file presence).
		expect(barrel).not.toContain('SUBSYSTEM_MODULES: DynamicModule[] = [];');
		expect(barrel).toContain('EventsModule.forRoot(');
		expect(barrel).toContain('JobsEngineModule.forRoot(');
		expect(barrel).toContain('IntegrationModule.forRoot(');
		// Package imports, not the vendored relative path.
		expect(barrel).toContain("from '@pattern-stack/codegen/subsystems'");
		expect(barrel).toContain(
			"from '@pattern-stack/codegen/runtime/subsystems/jobs/index'",
		);
		expect(barrel).not.toContain('./shared/subsystems/');
	});

	test("emits subsystems-schema.ts over each subsystem's own schema file", async () => {
		const root = mkPackageProject();
		const cli = buildCli();
		await capture(() => cli.run(['subsystem', 'install', 'events', '--cwd', root]));
		await capture(() => cli.run(['subsystem', 'install', 'jobs', '--cwd', root]));

		const schema = fs.readFileSync(
			path.join(root, 'src/generated/subsystems-schema.ts'),
			'utf-8',
		);
		expect(schema.match(/^export .*$/gm)).toEqual([
			"export * from '@pattern-stack/codegen/runtime/subsystems/events/domain-events.schema';",
			"export * from '@pattern-stack/jobs/schema';",
		]);
	});

	test("says to run entity new first while schema.ts doesn't export the subsystems' tables", async () => {
		const root = mkPackageProject();
		const cli = buildCli();
		const install = async (name: string) =>
			(await capture(() => cli.run(['subsystem', 'install', name, '--cwd', root]))).out.replace(/\s+/g, ' ');
		const schema = path.join(root, 'src/generated/schema.ts');

		// None yet; then one an older version wrote, holding the entities' tables itself.
		expect(await install('events')).toContain(
			'Run `codegen entity new --all`, which puts its tables (domain_events) in src/generated/schema.ts, then your migration.',
		);
		fs.writeFileSync(schema, "export * from '../modules/notes/note.entity';\n");
		expect(await install('integration')).toContain('Run `codegen entity new --all`');

		fs.writeFileSync(schema, SCHEMA_BARREL_CONTENT);
		expect(await install('auth')).toContain(
			'Run your migration: its tables (auth_oauth_state) are in src/generated/schema.ts.',
		);
	});

	test('idempotent — re-install of a listed subsystem is a no-op (no --force)', async () => {
		const root = mkPackageProject();
		const cli = buildCli();
		await capture(() => cli.run(['subsystem', 'install', 'events', '--cwd', root]));
		const before = fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf-8');

		const { out } = await capture(() =>
			cli.run(['subsystem', 'install', 'events', '--cwd', root]),
		);
		expect(out).toContain('already in subsystems.install');
		// install list unchanged (no duplicate '- events').
		const after = fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf-8');
		expect((after.match(/- events/g) ?? []).length).toBe(1);
		expect(before).toBe(after);
	});

	test('--json reports vendored:false + the install list + emitted barrels', async () => {
		const root = mkPackageProject();
		const cli = buildCli();
		const { out } = await capture(() =>
			cli.run(['subsystem', 'install', 'bridge', '--json', '--cwd', root]),
		);
		const parsed = JSON.parse(out);
		expect(parsed.runtime).toBe('package');
		expect(parsed.vendored).toBe(false);
		expect(parsed.installList).toContain('bridge');
	});

	// -------------------------------------------------------------------------
	// #517 — package-mode jobs install emits the consumer-owned scaffold
	// (worker + main.ts hook). The schema template is SKIPPED (the schema ships
	// in the package, re-exported via the schema barrel).
	// -------------------------------------------------------------------------

	test('jobs: package-mode install vendors nothing: the jobs runtime is the package', async () => {
		const root = mkPackageProject();
		const cli = buildCli();
		expect((await capture(() => cli.run(['subsystem', 'install', 'jobs', '--cwd', root]))).result).toBe(0);
		expect(fs.existsSync(path.join(root, 'src/shared/subsystems/jobs'))).toBe(false);
	});

	test('jobs: package-mode install emits src/worker.ts, which starts the @pattern-stack/jobs executor (#517)', async () => {
		const root = mkPackageProject();
		// main.ts must exist for the embedded-mode hook to inject after
		// `NestFactory.create` (mirrors a `project init` consumer tree).
		fs.mkdirSync(path.join(root, 'src'), { recursive: true });
		fs.writeFileSync(
			path.join(root, 'src/main.ts'),
			"import { NestFactory } from '@nestjs/core';\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(3000);\n}\n",
		);
		const cli = buildCli();
		const { result } = await capture(() =>
			cli.run(['subsystem', 'install', 'jobs', '--cwd', root]),
		);
		expect(result).toBe(0);

		// worker.ts emitted, NOT vendored under src/shared/subsystems.
		const workerPath = path.join(root, 'src/worker.ts');
		expect(fs.existsSync(workerPath)).toBe(true);
		const worker = fs.readFileSync(workerPath, 'utf-8');
		// It boots the app's own AppModule and starts the executor; no second module, no mode-dependent import.
		expect(worker).toContain("import { JOBS_EXECUTOR } from '@pattern-stack/jobs/nest';");
		expect(worker).toContain("import { AppModule } from './app.module';");
		expect(worker).toContain('(JOBS_EXECUTOR).start()');
		expect(worker).not.toContain('@shared/subsystems');
		expect(worker).not.toContain('JobWorkerModule');
	});

	test('jobs: package-mode install injects the main.ts embedded-mode hook (#517)', async () => {
		const root = mkPackageProject();
		fs.mkdirSync(path.join(root, 'src'), { recursive: true });
		fs.writeFileSync(
			path.join(root, 'src/main.ts'),
			"import { NestFactory } from '@nestjs/core';\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(3000);\n}\n",
		);
		const cli = buildCli();
		await capture(() => cli.run(['subsystem', 'install', 'jobs', '--cwd', root]));

		const main = fs.readFileSync(path.join(root, 'src/main.ts'), 'utf-8');
		expect(main).toContain('JOBS — the job executor (@pattern-stack/jobs, JOBS-3)');
	});

	test('jobs: neither mode writes a schema file: the app reads the tables from the package', async () => {
		const vendored = mkTempProject();
		tempDirs.push(vendored);
		for (const root of [mkPackageProject(), vendored]) {
			const cli = buildCli();
			await capture(() => cli.run(['subsystem', 'install', 'jobs', '--force', '--cwd', root]));
			expect(fs.readFileSync(path.join(root, 'src/generated/subsystems-schema.ts'), 'utf-8')).toContain(
				"export * from '@pattern-stack/jobs/schema';",
			);
			const written = fs.readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf-8' });
			expect(written.filter((f) => f.endsWith('.schema.ts') && f.includes('jobs'))).toEqual([]);
		}
	});

	test('jobs: package-mode injects the jobs config block EXACTLY ONCE (no double-injection) (#517)', async () => {
		// Guards the D3 double-handling hazard: executePackageMode step 2b owns
		// the config-block injection, and the post-barrel runJobsScaffold pass
		// must NOT inject it a second time (skipConfigBlock: true).
		const root = mkPackageProject();
		fs.mkdirSync(path.join(root, 'src'), { recursive: true });
		fs.writeFileSync(
			path.join(root, 'src/main.ts'),
			"import { NestFactory } from '@nestjs/core';\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(3000);\n}\n",
		);
		const cli = buildCli();
		await capture(() => cli.run(['subsystem', 'install', 'jobs', '--cwd', root]));

		const cfg = fs.readFileSync(
			path.join(root, 'codegen.config.yaml'),
			'utf-8',
		);
		// Exactly one top-level `jobs:` block key.
		const jobsBlockCount = (cfg.match(/^jobs:/gm) ?? []).length;
		expect(jobsBlockCount).toBe(1);
		// The (commented) pool example, emitted only by the config-block
		// template, appears once — a second injection would append a whole
		// second block.
		const poolHeaderCount = (cfg.match(/^\s+# pools:/gm) ?? []).length;
		expect(poolHeaderCount).toBe(1);
	});

	test('jobs: package-mode dry-run lists the worker + main-hook targets (#517)', async () => {
		const root = mkPackageProject();
		const cli = buildCli();
		const { out } = await capture(() =>
			cli.run([
				'subsystem',
				'install',
				'jobs',
				'--json',
				'--dry-run',
				'--cwd',
				root,
			]),
		);
		const parsed = JSON.parse(out);
		expect(parsed.runtime).toBe('package');
		expect(parsed.dryRun).toBe(true);
		expect(parsed.scaffold).toBeDefined();
		const planned: string[] = parsed.scaffold.planned;
		// worker + main.ts hook planned; the config block (owned by step 2b) is NOT in the scaffold's planned list.
		expect(planned.some((p) => p.endsWith('worker.ts'))).toBe(true);
		expect(planned.some((p) => p.endsWith('main.ts'))).toBe(true);
		expect(planned.some((p) => p.endsWith('codegen.config.yaml'))).toBe(false);
		// Dry-run must not actually write the worker.
		expect(fs.existsSync(path.join(root, 'src/worker.ts'))).toBe(false);
	});

	test('jobs: package-mode --json scaffold reports ok + emitted worker (#517)', async () => {
		const root = mkPackageProject();
		fs.mkdirSync(path.join(root, 'src'), { recursive: true });
		fs.writeFileSync(
			path.join(root, 'src/main.ts'),
			"import { NestFactory } from '@nestjs/core';\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(3000);\n}\n",
		);
		const cli = buildCli();
		const { out } = await capture(() =>
			cli.run(['subsystem', 'install', 'jobs', '--json', '--cwd', root]),
		);
		const parsed = JSON.parse(out);
		expect(parsed.scaffold).toBeDefined();
		expect(parsed.scaffold.ok).toBe(true);
		expect(fs.existsSync(path.join(root, 'src/worker.ts'))).toBe(true);
	});
});

// JOBS-3: an upgrading consumer re-runs `subsystem install jobs` and hits the
// "already installed" early exit — in both runtime modes that exit names the
// one-time edit for a `worker.ts` that still boots ADR-022's JobWorkerModule,
// in text and in `--json`.
describe('subsystem — install jobs: stale worker.ts notice on the already-installed exit (JOBS-3)', () => {
	const CURRENT_START = 'app.get<{ start(): Promise<void> }>(JOBS_EXECUTOR).start()';
	const STALE_CALL = "WorkerAppModule; // JobWorkerModule.forRoot({ mode: 'standalone', allPools: true })";

	function mkProject(runtime: 'vendored' | 'package'): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `subsystem-stale-${runtime}-`));
		tempDirs.push(dir);
		fs.writeFileSync(
			path.join(dir, 'codegen.config.yaml'),
			`runtime: ${runtime}\npaths:\n  backend_src: src\n`,
		);
		return dir;
	}

	for (const runtime of ['vendored', 'package'] as const) {
		test(`${runtime}: a current worker.ts gets no notice; an old-shape one gets the edit`, async () => {
			const root = mkProject(runtime);
			const cli = buildCli();
			const firstArgs = ['subsystem', 'install', 'jobs', '--cwd', root];
			await capture(() => cli.run(runtime === 'vendored' ? [...firstArgs, '--force'] : firstArgs));
			const workerPath = path.join(root, 'src/worker.ts');
			const current = fs.readFileSync(workerPath, 'utf-8');
			expect(current).toContain(CURRENT_START);

			const rerun = ['subsystem', 'install', 'jobs', '--json', '--cwd', root];
			const fresh = JSON.parse((await capture(() => cli.run(rerun))).out);
			expect(fresh.status).toBe('already-installed');
			expect(fresh.staleWorker).toBeUndefined();

			fs.writeFileSync(workerPath, current.replaceAll(CURRENT_START, STALE_CALL));

			const { result, out } = await capture(() => cli.run(rerun));
			expect(result).toBe(0);
			const parsed = JSON.parse(out);
			expect(parsed.status).toBe('already-installed');
			expect(parsed.staleWorker).toContain('src/worker.ts predates JOBS-3');
			expect(parsed.staleWorker).toContain("import { JOBS_EXECUTOR } from '@pattern-stack/jobs/nest';");

			setJsonMode(false);
			const text = await capture(() => cli.run(['subsystem', 'install', 'jobs', '--cwd', root]));
			expect(text.out).toContain('predates JOBS-3');
			expect(text.out).toContain('await app.get(JOBS_EXECUTOR).start();');
		});
	}
});

describe('subsystem install identity under Nest (ID-1)', () => {
	test('is refused, exit 2, and writes nothing', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const before = fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf8');
		const cli = buildCli();
		const { result, out } = await capture(() => cli.run(['subsystem', 'install', 'identity', '--cwd', root]));
		expect(result).toBe(2);
		expect(out).toContain('needs target.wiring: pattern-stack');
		expect(fs.readFileSync(path.join(root, 'codegen.config.yaml'), 'utf8')).toBe(before);
		expect(fs.readdirSync(root)).toEqual(['codegen.config.yaml']);
	});
});
