/**
 * Integration tests for `codegen project upgrade-openapi`.
 *
 * Runs the `runUpgradeOpenapi` function directly (same entry point the
 * Clipanion command uses) against tmp fixtures representing pre-0.4.0
 * consumer projects.
 */

import { describe, test, expect, afterEach, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Cli } from 'clipanion';

import { ProjectUpgradeOpenapiCommand, runUpgradeOpenapi } from '../../cli/commands/project-upgrade-openapi.js';
import { loadContext } from '../../cli/shared/context.js';
import { buildInitPlan, writePlan } from '../../cli/shared/init-scaffold.js';

let tempRoots: string[] = [];

/** Vendored unless the test says otherwise: these projects are older than the package runtime (ADR-037). */
function mkTempDir(prefix: string, runtime: 'package' | 'vendored' = 'vendored'): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), `upgrade-oapi-${prefix}-`));
	tempRoots.push(d);
	fs.writeFileSync(path.join(d, 'codegen.config.yaml'), `runtime: ${runtime}\n`);
	return d;
}

afterEach(() => {
	for (const r of tempRoots) {
		try {
			fs.rmSync(r, { recursive: true, force: true });
		} catch {
			// ignore
		}
	}
	tempRoots = [];
});

function seedPre041(cwd: string): void {
	fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
	fs.writeFileSync(
		path.join(cwd, 'src', 'app.module.ts'),
		`import { Module } from '@nestjs/common';
import { DatabaseModule } from './shared/database/database.module';
import { GENERATED_MODULES } from './generated/modules';

/**
 * AppModule — pre-0.4.0 shape (no OpenApiModule).
 */
@Module({
  imports: [DatabaseModule, ...GENERATED_MODULES],
})
export class AppModule {}
`
	);
	fs.writeFileSync(
		path.join(cwd, 'src', 'main.ts'),
		`import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  await app.listen(3000);
}

bootstrap();
`
	);
	fs.writeFileSync(path.join(cwd, 'package.json'), '{"name":"consumer-pre-041"}');
}

describe('runUpgradeOpenapi', () => {
	test('patches a pre-0.4.0 app.module.ts + main.ts', async () => {
		const cwd = mkTempDir('happy');
		seedPre041(cwd);

		const report = await runUpgradeOpenapi({ projectRoot: cwd, dryRun: false, force: false });
		expect(report.bail).toBeUndefined();

		const appText = fs.readFileSync(path.join(cwd, 'src', 'app.module.ts'), 'utf-8');
		expect(appText).toContain("import { Module, Global } from '@nestjs/common'");
		expect(appText).toContain("from './shared/openapi'");
		expect(appText).toContain('class OpenApiModule {}');
		// OpenApiModule must appear BEFORE the spread (convention).
		const openIdx = appText.indexOf('OpenApiModule, ...GENERATED_MODULES');
		expect(openIdx).toBeGreaterThan(-1);

		const mainText = fs.readFileSync(path.join(cwd, 'src', 'main.ts'), 'utf-8');
		expect(mainText).toMatch(/SwaggerModule\.setup/);
		expect(mainText).toContain("from './shared/openapi'");
		// CFG-1: the block reads the generated module, never the YAML.
		expect(mainText).toContain("import { openapiConfig } from './generated/app-config';");
		expect(mainText).toContain('withTagGroups(nestDocument, OPENAPI_GROUPS)');
		expect(mainText).toContain("import { withTagGroups } from './shared/openapi/tag-groups';");
		expect(mainText).toContain('swaggerOptions: { persistAuthorization: true, plugins: NEST_SWAGGER_PLUGINS },');
		expect(mainText).toContain("import { NEST_SWAGGER_PLUGINS } from './shared/http/tag-group-headings';");
		expect(fs.existsSync(path.join(cwd, 'src', 'shared', 'http', 'tag-group-headings.ts'))).toBe(true);
		expect(fs.existsSync(path.join(cwd, 'src', 'generated', 'openapi-groups.ts'))).toBe(true);
		expect(mainText).toContain("import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';");
		expect(mainText).not.toContain("'codegen.config.yaml'");
		expect(mainText).not.toContain('parseYaml');
		expect(fs.readFileSync(path.join(cwd, 'src', 'generated', 'app-config.ts'), 'utf-8')).toContain(
			'export const openapiConfig',
		);

		// Vendored files created
		expect(fs.existsSync(path.join(cwd, 'src', 'shared', 'openapi', 'registry.ts'))).toBe(true);
		expect(fs.existsSync(path.join(cwd, 'src', 'shared', 'openapi', 'index.ts'))).toBe(true);

		// Summary reports at least one created + one updated change.
		const updated = report.changes.filter((c) => c.action === 'updated');
		const created = report.changes.filter((c) => c.action === 'created');
		expect(updated.some((c) => c.path === 'src/app.module.ts')).toBe(true);
		expect(updated.some((c) => c.path === 'src/main.ts')).toBe(true);
		expect(created.length).toBeGreaterThan(0);
	});

	test('is idempotent — running twice leaves files byte-identical', async () => {
		const cwd = mkTempDir('idempotent');
		seedPre041(cwd);

		await runUpgradeOpenapi({ projectRoot: cwd, dryRun: false, force: false });
		const afterFirst = {
			app: fs.readFileSync(path.join(cwd, 'src', 'app.module.ts'), 'utf-8'),
			main: fs.readFileSync(path.join(cwd, 'src', 'main.ts'), 'utf-8'),
		};

		const report2 = await runUpgradeOpenapi({
			projectRoot: cwd,
			dryRun: false,
			force: false,
		});
		expect(report2.bail).toBeUndefined();

		const afterSecond = {
			app: fs.readFileSync(path.join(cwd, 'src', 'app.module.ts'), 'utf-8'),
			main: fs.readFileSync(path.join(cwd, 'src', 'main.ts'), 'utf-8'),
		};
		expect(afterSecond.app).toBe(afterFirst.app);
		expect(afterSecond.main).toBe(afterFirst.main);

		// Every change from the second run must be unchanged / skipped
		// (nothing should be re-updated).
		const nonNoop = report2.changes.filter(
			(c) => c.action !== 'unchanged' && c.action !== 'skipped'
		);
		expect(nonNoop.length).toBe(0);
	});

	test('runtime: package — vendors nothing, and imports the registry from the package', async () => {
		const cwd = mkTempDir('package', 'package');
		seedPre041(cwd);

		const report = await runUpgradeOpenapi({ projectRoot: cwd, dryRun: false, force: false });
		expect(report.bail).toBeUndefined();
		expect(fs.existsSync(path.join(cwd, 'src/shared/openapi'))).toBe(false);
		for (const file of ['app.module.ts', 'main.ts']) {
			const text = fs.readFileSync(path.join(cwd, 'src', file), 'utf-8');
			expect(text).toContain("OpenApiRegistry } from '@pattern-stack/codegen/runtime/shared/openapi';");
			expect(text).not.toContain("'./shared/openapi'");
		}
	});

	test('runtime: package — an app that project init wired is left as it is', async () => {
		const cwd = mkTempDir('package-current', 'package');
		const ctx = await loadContext({ cwd, skipDetection: true });
		writePlan(await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'package' }));
		const read = () => ['app.module.ts', 'main.ts'].map((f) => fs.readFileSync(path.join(cwd, 'src', f), 'utf-8'));
		const before = read();

		const report = await runUpgradeOpenapi({ projectRoot: cwd, dryRun: false, force: false });
		expect(report.bail).toBeUndefined();
		expect(read()).toEqual(before);
	});

	describe('an app the command upgraded before it knew the runtime mode', () => {
		const PACKAGE = '@pattern-stack/codegen/runtime/shared/openapi';
		const OLD_LINE = "import { OPENAPI_REGISTRY, OpenApiRegistry } from './shared/openapi';";
		const NEW_LINE = `import { OPENAPI_REGISTRY, OpenApiRegistry } from '${PACKAGE}';`;
		const FILES = ['app.module.ts', 'main.ts'] as const;
		const read = (cwd: string) => FILES.map((f) => fs.readFileSync(path.join(cwd, 'src', f), 'utf-8'));
		const write = (cwd: string, file: (typeof FILES)[number], text: string) => fs.writeFileSync(path.join(cwd, 'src', file), text);
		const tree = (cwd: string) =>
			Object.fromEntries(
				(fs.readdirSync(cwd, { recursive: true }) as string[])
					.filter((f) => fs.statSync(path.join(cwd, f)).isFile())
					.map((f) => [f, fs.readFileSync(path.join(cwd, f), 'utf-8')]),
			);
		const upgrade = (cwd: string, force = false) => runUpgradeOpenapi({ projectRoot: cwd, dryRun: false, force });

		/** What it wrote in either mode: the vendored imports. The app is in package mode. */
		async function upgradedBefore(prefix: string): Promise<string> {
			const cwd = mkTempDir(prefix, 'vendored');
			seedPre041(cwd);
			await upgrade(cwd);
			// That command's block didn't group the document's tags yet.
			const main = read(cwd)[1]!
				.replace(/^import \{ (withTagGroups|OPENAPI_GROUPS|NEST_SWAGGER_PLUGINS) \}.*\n/gm, '')
				.replace('withTagGroups(nestDocument, OPENAPI_GROUPS)', 'nestDocument')
				.replace(/, \{\n\s*swaggerOptions: \{ plugins: NEST_SWAGGER_PLUGINS \},\n\s*\}/, '');
			write(cwd, 'main.ts', main);
			for (const text of read(cwd)) expect(text).toContain(OLD_LINE);
			fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), 'runtime: package\n');
			return cwd;
		}

		test('its imports are repointed, in both files, and nothing else changes', async () => {
			const cwd = await upgradedBefore('old');
			const before = read(cwd);

			const report = await upgrade(cwd);
			expect(report.bail).toBeUndefined();
			expect(read(cwd)).toEqual(before.map((text) => text.replace(OLD_LINE, NEW_LINE)));
			expect(report.changes.filter((c) => c.action === 'updated').map((c) => c.path)).toEqual(['src/app.module.ts', 'src/main.ts']);

			const after = tree(cwd);
			const again = await upgrade(cwd);
			expect(again.bail).toBeUndefined();
			expect(again.changes.map((c) => c.action)).toEqual(['unchanged', 'unchanged', 'unchanged']);
			expect(tree(cwd)).toEqual(after);
		});

		for (const force of [false, true]) {
			test(`an import doubled beside init's own is one again${force ? ' (--force)' : ''}`, async () => {
				const cwd = await upgradedBefore('doubled');
				const ctx = await loadContext({ cwd, skipDetection: true });
				fs.rmSync(path.join(cwd, 'src/app.module.ts'));
				const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'package' });
				const init = plan.entries.find((e) => e.relPath === 'src/app.module.ts')!.content!;
				expect(init).toContain(NEW_LINE);
				write(cwd, 'app.module.ts', init.replace(NEW_LINE, `${NEW_LINE}\n${OLD_LINE}`));
				const main = read(cwd)[1]!;

				const report = await upgrade(cwd, force);
				expect(report.bail).toBeUndefined();
				expect(read(cwd)).toEqual([init, main.replace(OLD_LINE, NEW_LINE)]);
			});
		}

		for (const [written, repointed] of [
			['import { OPENAPI_REGISTRY, OpenApiRegistry } from "./shared/openapi"', `import { OPENAPI_REGISTRY, OpenApiRegistry } from "${PACKAGE}"`],
			["import { OpenApiRegistry, OPENAPI_REGISTRY } from '@shared/openapi';", `import { OpenApiRegistry, OPENAPI_REGISTRY } from '${PACKAGE}';`],
			["import {\n  OPENAPI_REGISTRY as TOKEN,\n  OpenApiRegistry as Registry,\n} from './shared/openapi/index';", `import {\n  OPENAPI_REGISTRY as TOKEN,\n  OpenApiRegistry as Registry,\n} from '${PACKAGE}/index';`],
			["import * as openapi from './shared/openapi';", `import * as openapi from '${PACKAGE}';`],
			[
				"import { OpenApiRegistry } from './shared/openapi/registry.js';\nimport { OPENAPI_REGISTRY } from './shared/openapi/registry.tokens.js';",
				`import { OpenApiRegistry } from '${PACKAGE}/registry';\nimport { OPENAPI_REGISTRY } from '${PACKAGE}/registry.tokens';`,
			],
		] as const) {
			test(`however it is written: ${written.replace(/\s+/g, ' ')}`, async () => {
				const cwd = await upgradedBefore('written');
				for (const [i, file] of FILES.entries()) write(cwd, file, read(cwd)[i]!.replace(OLD_LINE, written));
				const before = read(cwd);

				expect((await upgrade(cwd)).bail).toBeUndefined();
				expect(read(cwd)).toEqual(before.map((text) => text.replace(written, repointed)));
			});
		}

		test('of a type and a value of one name, the value stays', async () => {
			const cwd = await upgradedBefore('type-twin');
			const [, main] = read(cwd);
			write(cwd, 'main.ts', main!.replace(OLD_LINE, `import type { OpenApiRegistry } from './shared/openapi';\n${NEW_LINE}`));
			expect((await upgrade(cwd)).bail).toBeUndefined();
			expect(read(cwd)[1]).toBe(main!.replace(OLD_LINE, NEW_LINE));
		});

		test('an app that went from the package to the vendored copy is repointed the other way', async () => {
			const cwd = mkTempDir('to-vendored', 'package');
			seedPre041(cwd);
			await upgrade(cwd);
			const before = read(cwd);
			fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), 'runtime: vendored\n');
			expect((await upgrade(cwd)).bail).toBeUndefined();
			expect(read(cwd)).toEqual(
				before.map((text) => text.replace(NEW_LINE, OLD_LINE).replace(`${PACKAGE}/tag-groups`, './shared/openapi/tag-groups')),
			);
			expect(fs.existsSync(path.join(cwd, 'src/shared/openapi/index.ts'))).toBe(true);
		});

		test('a vendored app keeps its import, however it names the copy', async () => {
			const cwd = mkTempDir('vendored-alias');
			seedPre041(cwd);
			await upgrade(cwd);
			for (const [i, file] of FILES.entries()) write(cwd, file, read(cwd)[i]!.replace("'./shared/openapi'", "'@shared/openapi'"));
			const before = tree(cwd);
			expect((await upgrade(cwd)).bail).toBeUndefined();
			expect(tree(cwd)).toEqual(before);
		});

		for (const [what, file, edit] of [
			['a path it does not know', 'app.module.ts', (t: string) => t.replace("'./shared/openapi'", "'~/shared/openapi'")],
			['a path it does not know', 'main.ts', (t: string) => t.replace("'./shared/openapi'", "'~/shared/openapi'")],
			['another thing of that name', 'main.ts', () => `import { NestFactory } from '@nestjs/core';\nimport { AppModule } from './app.module';\n\nconst OPENAPI_REGISTRY = 'mine';\nexport const app = await NestFactory.create(AppModule);\n`],
			['a file that does not parse', 'main.ts', (t: string) => t.replace(OLD_LINE, "import { OPENAPI_REGISTRY, from './shared/openapi';")],
		] as const) {
			test(`${what}, in ${file}: it changes nothing, and says which line to write`, async () => {
				const cwd = await upgradedBefore('unsure');
				write(cwd, file, edit(read(cwd)[FILES.indexOf(file)]!));
				const before = tree(cwd);

				const cli = new Cli({ binaryName: 'codegen' });
				cli.register(ProjectUpgradeOpenapiCommand);
				const printed: string[] = [];
				const log = spyOn(console, 'log').mockImplementation((...a) => void printed.push(a.join(' ')));
				const error = spyOn(console, 'error').mockImplementation((...a) => void printed.push(a.join(' ')));
				const stderr = spyOn(process.stderr, 'write').mockImplementation((text) => (printed.push(String(text)), true));
				let code: number;
				try {
					code = await cli.run(['project', 'upgrade-openapi', '--path', cwd]);
				} finally {
					for (const spy of [log, error, stderr]) spy.mockRestore();
				}
				expect(code).toBe(1);
				expect(tree(cwd)).toEqual(before);
				const out = printed.join('\n');
				expect(out).toContain(`src/${file}`);
				expect(out).toContain(NEW_LINE);
				expect(out).not.toContain('[OK]');
				expect(out).not.toContain('complete');
			});
		}
	});

	test('dry-run writes no files', async () => {
		const cwd = mkTempDir('dryrun');
		seedPre041(cwd);
		const appBefore = fs.readFileSync(path.join(cwd, 'src', 'app.module.ts'), 'utf-8');
		const mainBefore = fs.readFileSync(path.join(cwd, 'src', 'main.ts'), 'utf-8');

		const report = await runUpgradeOpenapi({
			projectRoot: cwd,
			dryRun: true,
			force: false,
		});
		expect(report.bail).toBeUndefined();

		expect(fs.readFileSync(path.join(cwd, 'src', 'app.module.ts'), 'utf-8')).toBe(appBefore);
		expect(fs.readFileSync(path.join(cwd, 'src', 'main.ts'), 'utf-8')).toBe(mainBefore);
		expect(fs.existsSync(path.join(cwd, 'src', 'shared', 'openapi', 'registry.ts'))).toBe(
			false
		);
		// But the report still lists the planned changes.
		expect(report.changes.some((c) => c.action === 'updated' || c.action === 'created')).toBe(
			true
		);
	});

	test('bails with clear message when AppModule is missing', async () => {
		const cwd = mkTempDir('bail');
		fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
		fs.writeFileSync(path.join(cwd, 'package.json'), '{}');

		const report = await runUpgradeOpenapi({
			projectRoot: cwd,
			dryRun: false,
			force: false,
		});
		expect(report.bail).toBeDefined();
		expect(report.bail?.file).toBe('src/app.module.ts');
	});

	test('bails with snippet when AppModule uses a non-array imports', async () => {
		const cwd = mkTempDir('bail-exotic');
		fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
		fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
		fs.writeFileSync(
			path.join(cwd, 'src', 'app.module.ts'),
			`import { Module } from '@nestjs/common';
const ALL_IMPORTS = [];
@Module({ imports: ALL_IMPORTS })
export class AppModule {}
`
		);

		const report = await runUpgradeOpenapi({
			projectRoot: cwd,
			dryRun: false,
			force: false,
		});
		expect(report.bail).toBeDefined();
		expect(report.bail?.snippet).toContain('OpenApiModule');
	});

	test('skips main.ts cleanly when SwaggerModule.setup already wired', async () => {
		const cwd = mkTempDir('main-already');
		seedPre041(cwd);
		// Replace main.ts with one that already has Swagger wired.
		fs.writeFileSync(
			path.join(cwd, 'src', 'main.ts'),
			`import { NestFactory } from '@nestjs/core';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';
async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  SwaggerModule.setup('/docs', app, SwaggerModule.createDocument(app, new DocumentBuilder().build()));
  await app.listen(3000);
}
bootstrap();
`
		);
		const before = fs.readFileSync(path.join(cwd, 'src', 'main.ts'), 'utf-8');

		const report = await runUpgradeOpenapi({
			projectRoot: cwd,
			dryRun: false,
			force: false,
		});
		expect(report.bail).toBeUndefined();

		expect(fs.readFileSync(path.join(cwd, 'src', 'main.ts'), 'utf-8')).toBe(before);
		const mainChange = report.changes.find((c) => c.path === 'src/main.ts');
		expect(mainChange?.action).toBe('unchanged');
	});
});
