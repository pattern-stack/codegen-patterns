/**
 * `project upgrade-auth` (ADR-043, ACCESS-2b-2): `AuthModule` in `app.module.ts`, and nothing in `main.ts`, each
 * where `paths.*` puts it. Who a request is from needs no line: the generated `AccessModule` installs it.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mainTsContent } from '../../cli/shared/init-scaffold.js';
import { projectLayout } from '../../cli/shared/project-layout.js';
import { loadProjectConfig } from '../../config/project-config.js';
import { runUpgradeAuth } from '../../cli/commands/project-upgrade-auth.js';

const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function seed(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-auth-'));
	roots.push(root);
	const src = path.join(root, 'apps', 'api', 'src');
	fs.mkdirSync(src, { recursive: true });
	fs.writeFileSync(
		path.join(root, 'codegen.config.yaml'),
		'runtime: vendored\npaths:\n  backend_src: apps/api/src\n',
	);
	fs.writeFileSync(
		path.join(src, 'app.module.ts'),
		"import { Module } from '@nestjs/common';\n\n@Module({ imports: [] })\nexport class AppModule {}\n",
	);
	fs.writeFileSync(
		path.join(src, 'main.ts'),
		"import { NestFactory } from '@nestjs/core';\nimport { AppModule } from './app.module';\n\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(3000);\n}\nbootstrap();\n",
	);
	return root;
}

const MAIN = 'apps/api/src/main.ts';
const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), 'utf-8');

describe('runUpgradeAuth', () => {
	test('writes AuthModule, and nothing else', async () => {
		const root = seed();
		const before = read(root, MAIN);
		const report = await runUpgradeAuth({ projectRoot: root, dryRun: false });
		expect(report.bail).toBeUndefined();
		expect(report.changes.map((c) => [c.path, c.action])).toEqual([
			['apps/api/src/app.module.ts', 'updated'],
		]);
		expect(read(root, MAIN)).toBe(before);
		expect(read(root, 'apps/api/src/app.module.ts')).toContain('AuthModule.forRoot({');
	});

	test('is idempotent', async () => {
		const root = seed();
		await runUpgradeAuth({ projectRoot: root, dryRun: false });
		const second = await runUpgradeAuth({ projectRoot: root, dryRun: false });
		expect(second.changes.every((c) => c.action === 'unchanged')).toBe(true);
	});
});
