/**
 * What an entity's `sync:` resolves to (SYNC-1), and the words it is written in: its own declaration, else the
 * project's `frontend.sync.mode` when it generates a frontend, else `api`. One rule, held here for every reader.
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_CODEGEN_CONFIG, parseCodegenConfig } from '../../../config/project-config';
import { emitsFrontend, projectSyncMode, resolveSync } from '../../../derived/sync';
import { EntityDefinitionSchema } from '../../../schema/entity-definition.schema';

const config = (raw: unknown) => parseCodegenConfig(raw, 'codegen.config.yaml');

describe('the project’s mode', () => {
	it('is `api` with no config file, and with one that generates no frontend, whatever `frontend.sync.mode` says', () => {
		expect(projectSyncMode(null)).toBe('api');
		expect(projectSyncMode(DEFAULT_CODEGEN_CONFIG)).toBe('api');
		expect(projectSyncMode(config({ frontend: { sync: { mode: 'electric' } } }))).toBe('api');
	});

	it('is `api` when the switch is on and the target emits no frontend: an app with no HTTP, a storage-only database', () => {
		const on = { generate: { frontend: true } };
		for (const target of [
			{ database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'none' },
			{ database: 'sqlite', orm: 'drizzle' },
		]) {
			expect(emitsFrontend(config({ ...on, target }))).toBe(false);
			expect(projectSyncMode(config({ ...on, target }))).toBe('api');
		}
		expect(emitsFrontend(config(on))).toBe(true);
		// Pattern-stack with Hono has one: the browser code needs the REST routes, and nothing of Nest.
		expect(emitsFrontend(config({ ...on, target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' } }))).toBe(true);
		expect(emitsFrontend(config({}))).toBe(false);
	});

	it('is `frontend.sync.mode` in a project that emits a frontend, `api` when that is unset: nothing streams until somebody says so', () => {
		expect(projectSyncMode(config({ generate: { frontend: true } }))).toBe('api');
		for (const mode of ['api', 'electric']) expect(projectSyncMode(config({ generate: { frontend: true }, frontend: { sync: { mode } } }))).toBe(mode as 'api');
	});
});

describe('an entity’s own `sync:`', () => {
	it('wins over the project, both ways', () => {
		expect(resolveSync('api', 'electric')).toEqual({ mode: 'api', load: null, declared: true });
		expect(resolveSync('electric', 'api')).toEqual({ mode: 'electric', load: 'whole', declared: true });
		expect(resolveSync({ mode: 'electric', load: 'on_demand' }, 'api')).toEqual({ mode: 'electric', load: 'on_demand', declared: true });
		expect(resolveSync({ mode: 'electric' }, 'api')).toEqual({ mode: 'electric', load: 'whole', declared: true });
	});

	it('absent, is the project’s, and says it was not declared', () => {
		expect(resolveSync(undefined, 'electric')).toEqual({ mode: 'electric', load: 'whole', declared: false });
		expect(resolveSync(null, 'api')).toEqual({ mode: 'api', load: null, declared: false });
	});
});

describe('the YAML', () => {
	const parse = (over: { entity?: object; top?: object }) =>
		EntityDefinitionSchema.safeParse({
			entity: { name: 'task', plural: 'tasks', ...over.entity },
			fields: { name: { type: 'string' } },
			...over.top,
		});
	const messages = (over: Parameters<typeof parse>[0]) => {
		const result = parse(over);
		return result.success ? [] : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
	};

	it('takes a mode, or a mode and a load', () => {
		for (const sync of ['api', 'electric', { mode: 'api' }, { mode: 'electric' }, { mode: 'electric', load: 'whole' }, { mode: 'electric', load: 'on_demand' }]) {
			expect(messages({ entity: { sync } })).toEqual([]);
		}
	});

	it('refuses `load` with `mode: api`, saying what to write', () => {
		expect(messages({ entity: { sync: { mode: 'api', load: 'on_demand' } } })).toEqual([
			"entity.sync.load: 'load' says how a feed is loaded, and an entity with mode: api has no feed. Drop load, or write mode: electric",
		]);
	});

	it('refuses a mode or a load it does not know, a load with no mode, and an unknown key', () => {
		for (const sync of ['offline', { mode: 'offline' }, { mode: 'electric', load: 'lazy' }, { load: 'on_demand' }, { mode: 'electric', where: 'x' }]) {
			const said = messages({ entity: { sync } });
			expect(said).toHaveLength(1);
			expect(said[0]).toContain('entity.sync');
		}
	});

	it('refuses the two keys that used to claim Electric, each naming `sync:`', () => {
		expect(messages({ entity: { expose: ['rest', 'electric'] } })).toEqual([
			"entity.expose.1: 'electric' is not a way in: write 'sync: electric' under entity: to stream the entity's rows",
		]);
		for (const electric of [true, false]) {
			expect(messages({ top: { integration: { electric } } })).toEqual([
				"integration.electric: 'integration.electric' is not a key: write 'sync: electric' under entity: to stream the entity's rows",
			]);
		}
		// The block is strict, so a key that is none of its own is not dropped in silence either.
		expect(messages({ top: { integration: { electrik: true } } })[0]).toContain('electrik');
		// The three layers stay, and a word that was never one is refused as before.
		expect(messages({ entity: { expose: ['rest', 'trpc'] } })).toEqual([]);
		expect(messages({ entity: { expose: ['graphql'] } })[0]).not.toContain('sync');
	});
});

describe('one owner', () => {
	it('no other source file resolves an entity’s sync mode for itself', () => {
		const root = join(import.meta.dir, '../../..');
		const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
			(f) => f.endsWith('.ts') && !f.startsWith('__tests__') && !f.startsWith(join('derived', 'sync')),
		);
		expect(files.length).toBeGreaterThan(100);
		const restated = files.filter((f) => /\.sync\s*(\?\?|\|\|)|\.sync\s*[!=]==?\s*'/.test(readFileSync(join(root, f), 'utf8')));
		// The registry carries the declaration as written (`entity.sync ?? null`); it resolves nothing.
		expect(restated).toEqual([join('parser', 'entity-registry.ts')]);
	});
});
