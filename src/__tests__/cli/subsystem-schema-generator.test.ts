/**
 * The subsystems' schema barrel (SCHEMA-1, #348): what it lists, and the table it reads, `SUBSYSTEM_TABLES`.
 * `test/migrations/subsystem-tables.test.ts` runs drizzle-kit over it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';

import { loadContext } from '../../cli/shared/context.js';
import { SUBSYSTEMS } from '../../cli/shared/subsystem-detect.js';
import { regenerateSubsystemSchemaBarrel } from '../../cli/shared/subsystem-schema-generator.js';
import { referencedBy, SUBSYSTEM_TABLES, SUBSYSTEMS_WITH_TABLES } from '../../cli/shared/subsystem-tables.js';

const REPO = path.resolve(import.meta.dir, '../../..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'subsystems-schema-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

let made = 0;
async function barrel(config: string, vendored: Record<string, string[]> = {}): Promise<string[]> {
	const dir = path.join(temp, `app-${++made}`);
	for (const [subsystem, files] of Object.entries(vendored)) {
		const root = path.join(dir, 'src/shared/subsystems', subsystem);
		fs.mkdirSync(root, { recursive: true });
		for (const f of files) fs.writeFileSync(path.join(root, f), '');
	}
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), config);
	const ctx = await loadContext({ cwd: dir, skipDetection: true });
	const { content, schemaBarrel } = regenerateSubsystemSchemaBarrel({ ctx });
	expect(fs.readFileSync(schemaBarrel, 'utf8')).toBe(content);
	return content.match(/^export .*$/gm) ?? [];
}

const PACKAGE = (install: string) => `subsystems:\n  install: [${install}]\n`;

describe('what the barrel lists', () => {
	test('nothing installed: an empty module', async () => {
		expect(await barrel('runtime: package\n')).toEqual(['export {};']);
	});

	test('package mode: the published schema files, whatever the backend', async () => {
		expect(await barrel(`${PACKAGE('integration, events, cache, auth, jobs')}events: { backend: memory }\n`)).toEqual([
			"export * from '@pattern-stack/codegen/runtime/subsystems/events/domain-events.schema';",
			"export * from '@pattern-stack/jobs/schema';",
			"export * from '@pattern-stack/codegen/runtime/subsystems/integration/integration-audit.schema';",
			"export * from '@pattern-stack/codegen/runtime/subsystems/auth/auth-oauth-state.schema';",
			"export * from '@pattern-stack/codegen/runtime/subsystems/cache/cache.schema';",
		]);
	});

	test('the same under pattern-stack wiring', async () => {
		const target = 'target: { database: postgres, orm: drizzle, wiring: pattern-stack, http: none }\n';
		expect(await barrel(`${target}${PACKAGE('events')}`)).toEqual([
			"export * from '@pattern-stack/codegen/runtime/subsystems/events/domain-events.schema';",
		]);
	});

	test("the bridge brings events' tables, which its own reference, installed or not", async () => {
		expect(await barrel(PACKAGE('bridge'))).toEqual([
			"export * from '@pattern-stack/codegen/runtime/subsystems/events/domain-events.schema';",
			"export * from '@pattern-stack/codegen/runtime/subsystems/bridge/bridge-delivery.schema';",
		]);
	});

	test('vendored: the vendored files; a memory install without one is left out, an incomplete one too', async () => {
		expect(
			await barrel('runtime: vendored\n', {
				events: ['events.module.ts', 'domain-events.schema.ts', 'event-bus.drizzle-backend.ts'],
				cache: ['cache.module.ts', 'cache.protocol.ts', 'cache.memory-backend.ts'],
				bridge: ['bridge.protocol.ts', 'bridge-delivery.schema.ts'],
			}),
		).toEqual(["export * from '../shared/subsystems/events/domain-events.schema';"]);
	});

	test('a storage-only target has none', async () => {
		expect(await barrel(`target: { database: sqlite, orm: drizzle }\n${PACKAGE('events')}`)).toEqual(['export {};']);
	});
});

describe('SUBSYSTEM_TABLES', () => {
	for (const name of SUBSYSTEMS_WITH_TABLES) {
		test(`${name}: the row's tables are its schema file's, and its references are the foreign keys there`, async () => {
			const row = SUBSYSTEM_TABLES[name]!;
			const module = 'package' in row.leaf ? row.leaf.package : path.join(REPO, 'runtime', row.leaf.runtime);
			const tables = Object.values((await import(module)) as Record<string, unknown>).filter((v): v is PgTable => is(v, PgTable));
			expect(tables.map((t) => getTableConfig(t).name).sort()).toEqual([...row.tables].sort());
			const foreign = tables
				.flatMap((t) => getTableConfig(t).foreignKeys.map((fk) => getTableConfig(fk.reference().foreignTable).name))
				.filter((t) => !row.tables.includes(t));
			expect([...new Set(foreign)].sort()).toEqual((row.references ?? []).flatMap((r) => SUBSYSTEM_TABLES[r]!.tables).sort());
		});
	}

	test('every subsystem has a row, and the bridge holds events', () => {
		expect(Object.keys(SUBSYSTEM_TABLES).sort()).toEqual(SUBSYSTEMS.map((s) => s.name).sort());
		expect(referencedBy('events', ['jobs', 'bridge', 'cache'])).toEqual(['bridge']);
		expect(referencedBy('cache', ['bridge'])).toEqual([]);
	});
});
