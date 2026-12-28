/**
 * Access, wired (ACCESS-2a): the generated files themselves, run, for an app with an `access:` block and one without.
 * Pattern-stack: `permissions.ts`, `access-system.ts`, `wiring.ts` and `composition.ts` composed with
 * `@pattern-stack/wiring`. Nest: `permissions.ts` and `modules.ts` booted over HTTP. Both apps start; the one without a
 * block grants nothing to anyone.
 */
import 'reflect-metadata';
import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Controller, Get, Inject, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { Access, type GrantResolver } from '../../../runtime/access';
import { withRequester, type RequesterContext } from '../../../runtime/base-classes/tenant-context';
import { ACCESS } from '../../../runtime/constants/tokens';
import { getLoggerFactory, setLoggerFactory } from '../../../runtime/logger';
import { buildModulesBarrel } from '../../cli/shared/barrel-generator';
import { planComposition } from '../../emitters/composition/emit-composition';
import { renderPermissionsModule } from '../../emitters/access';
import { DATABASE_STEPS_FILE, renderDatabaseStepsModule } from '../../emitters/database';
import { accessOf, entity, oneRole } from '../derived/access/_access';

const REPO = path.resolve(import.meta.dir, '../../..');
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const BLOCK = oneRole([{ entity: 'task', actions: ['read'] }], { default_role: 'member', nobody: ['task.create', 'task.update', 'task.delete'] });
/** What each app's requesters may read: with the block, a member and somebody whose way in names no role; else nobody. */
const APPS = [
	{ app: 'with an `access:` block', access: BLOCK, reads: [true, true, false] },
	{ app: 'with none', access: undefined, reads: [false, false, false] },
];
const ASKING: RequesterContext[] = [{ userId: 'u', roles: ['member'] }, { userId: 'u' }, { userId: 'u', roles: ['auditor'] }];

/** A generated directory: `permissions.ts` as this app gets it, and the given files, their `@shared/*` the real runtime. */
function generated(access: unknown, files: Record<string, string>): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-wiring-'));
	dirs.push(dir);
	fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
	const all = { 'permissions.ts': renderPermissionsModule(accessOf([entity('task')], access === undefined ? {} : { access })), ...files };
	for (const [name, text] of Object.entries(all)) fs.writeFileSync(path.join(dir, name), text.replaceAll("'@shared/", `'${REPO}/runtime/`));
	return dir;
}

const mayRead = async (resolver: GrantResolver) =>
	Promise.all(ASKING.map(async (requester) => withRequester(await resolver.withGrants(requester), () => new Access<string>().allows('task.read'))));

describe('pattern-stack: the access system', () => {
	/** The composition over no entity: its registry, its systems, and nothing else to stand in for. */
	const composition = Object.fromEntries(
		planComposition({
			relations: { entities: [], definitions: new Map(), junctions: [], tenancyColumn: 'tenant_id', tablePrefix: '' },
			modulesDir: '/app/modules',
			generatedDir: '/app/generated',
			drizzleTypeImport: '@shared/types/drizzle',
			commandsImport: '@shared/commands',
			runtimeImport: (module: string) => `@shared/${module}`,
			waysIn: ['rest'],
			openApiImport: '@shared/openapi',
			banner: '// @generated',
			access: { source: 'config', coreImport: '@shared/access/index' },
			dryRun: true,
		})
			.filter((f) => ['wiring.ts', 'composition.ts', 'access-system.ts'].includes(path.basename(f.path)))
			.map((f) => [path.basename(f.path), f.content]),
	);

	it.each(APPS)('$app: composes, and answers for each requester', async ({ access, reads }) => {
		const dir = generated(access, composition);
		const { compose } = (await import(path.join(dir, 'wiring.ts'))) as { compose: (parts: object) => { system(name: string): GrantResolver } };
		const { SYSTEMS, MODULES } = (await import(path.join(dir, 'composition.ts'))) as { SYSTEMS: unknown[]; MODULES: unknown[] };
		const app = compose({ systems: SYSTEMS, modules: MODULES });
		expect(await mayRead(app.system('access'))).toEqual(reads);
	});
});

describe('Nest: ACCESS, from the modules barrel', () => {
	// The barrel's modules bind Nest's logger for the whole process.
	const loggerBefore = getLoggerFactory();
	afterAll(() => setLoggerFactory(loggerBefore));

	it.each(APPS)('$app: boots, and gives any module the resolver with no import', async ({ access, reads }) => {
		const barrel = buildModulesBarrel([], 'src/generated/modules.ts', { modules_dir: 'src/modules' }, 'vendored', 'config');
		// What the barrel imports beside `permissions.ts`; over no entity, so the database is asked nothing.
		const steps = renderDatabaseStepsModule([], '@shared/database-steps');
		const dir = generated(access, { 'modules.ts': barrel, [DATABASE_STEPS_FILE]: steps });
		const { GENERATED_MODULES } = (await import(path.join(dir, 'modules.ts'))) as { GENERATED_MODULES: never[] };

		@Controller()
		class ProbeController {
			constructor(@Inject(ACCESS) private readonly resolver: GrantResolver) {}
			@Get('may-read')
			answers() {
				return mayRead(this.resolver);
			}
		}
		// A feature module that imports nothing: ACCESS is global.
		@Module({ controllers: [ProbeController] })
		class FeatureModule {}
		@Module({ imports: [...GENERATED_MODULES, FeatureModule] })
		class AppModule {}

		const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
		try {
			await app.listen(0, '127.0.0.1');
			const res = await fetch(`${await app.getUrl()}/may-read`);
			expect(await res.json()).toEqual(reads);
		} finally {
			await app.close();
		}
	});
});
