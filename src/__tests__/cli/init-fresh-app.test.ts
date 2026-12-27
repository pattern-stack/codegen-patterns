/**
 * A project `project init` has just made, with no entity yet: it compiles, and it starts: nothing in it needs somebody
 * signed in yet (ACCESS-2c-2). Its modules barrel is the one `entity new` writes, over no entity, so the runtime's own modules are in it.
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

	test('starts with no sign-in, because nothing in it needs one yet', async () => {
		const { GENERATED_MODULES } = await import(path.join(root, 'src/generated/modules.ts'));
		@Module({ imports: [...GENERATED_MODULES] })
		class AppModule {}
		const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
		await app.init();
		await app.close();
	});
});
