/**
 * A project `project init` has just made, with no entity yet: it compiles, and it starts once a sign-in is bound
 * (ACCESS-2b-2). Its modules barrel is the one `entity new` writes, over no entity, so the runtime's own modules are in it.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { loadContext } from '../../cli/shared/context';
import { buildInitPlan, writePlan } from '../../cli/shared/init-scaffold';
import { consumerErrors } from '../../../test/smoke/_consumer-errors';
import { runPinned } from '../_pinned-tools';

const REPO = path.resolve(import.meta.dir, '../../..');
setDefaultTimeout(120_000);

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe.each(['package', 'vendored'] as const)('a new project with no entity, runtime: %s', (runtimeMode) => {
	let root: string;
	beforeAll(async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `init-fresh-${runtimeMode}-`)));
		roots.push(root);
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
		writePlan(await buildInitPlan(await loadContext({ cwd: root, skipDetection: true }), { cwd: root, skipScan: true, withTsconfig: true, runtimeMode }));
		// The checkout has no built package: its specifiers go to the sources.
		const tsconfig = path.join(root, 'tsconfig.json');
		const config = JSON.parse(fs.readFileSync(tsconfig, 'utf8'));
		Object.assign(config.compilerOptions.paths, { '@pattern-stack/codegen/subsystems': [`${REPO}/runtime/subsystems/index`], '@pattern-stack/codegen/runtime/*': [`${REPO}/runtime/*`] });
		fs.writeFileSync(tsconfig, JSON.stringify(config));
	});

	test('compiles', () => {
		const run = runPinned('tsc', ['--noEmit', '-p', '.'], { cwd: root });
		expect(consumerErrors(run.output, root)).toEqual([]);
		expect(run.code).toBe(0);
	});

	test('starts once a sign-in is bound, and is refused with none', async () => {
		const { GENERATED_MODULES } = await import(path.join(root, 'src/generated/modules.ts'));
		const runtime = runtimeMode === 'vendored' ? path.join(root, 'src/shared') : path.join(REPO, 'runtime');
		const { assertSignIn } = await import(path.join(runtime, 'nest-access.module.ts'));
		const { AUTH_USER_CONTEXT } = await import(path.join(runtime, 'constants/tokens.ts'));
		const start = async (providers: { provide: symbol; useValue: unknown }[]) => {
			@Module({ imports: [...GENERATED_MODULES], providers })
			class AppModule {}
			return await NestFactory.create(AppModule, { logger: false, abortOnError: false });
		};

		const signedIn = await start([{ provide: AUTH_USER_CONTEXT, useValue: { getCurrentUserId: async () => 'ann' } }]);
		expect(() => assertSignIn(signedIn)).not.toThrow();
		await signedIn.close();

		const nobody = await start([]);
		expect(() => assertSignIn(nobody)).toThrow('nobody can sign in to this app');
		await nobody.close();
	});
});
