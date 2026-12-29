/**
 * EAV-1: the route `docs/CONSUMER-SETUP.md` gives an app that writes custom fields, run as the guide prints it, on both
 * targets, over the generated services and a stand-in database client. A row the caller can't see is a 404 and nothing is
 * written, though it is there. One they can see is written, with its own user.
 */
import 'reflect-metadata';
import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Global, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Hono } from 'hono';

import { scopedClient } from '../../../runtime/base-classes/scoped-client';
import { withRequester } from '../../../runtime/base-classes/tenant-context';
import { AUTH_USER_CONTEXT, DRIZZLE } from '../../../runtime/constants/tokens';
import { getLoggerFactory, setLoggerFactory } from '../../../runtime/logger';
import type { RequesterPort } from '../../../runtime/requester';
import { OPENAPI_REGISTRY, OpenApiRegistry } from '../../../runtime/shared/openapi';
import type { IUserContext } from '../../../runtime/user-context';
import { grantEverything } from '../../../test/_grant-everything';

const REPO = path.resolve(import.meta.dir, '../../..');
setDefaultTimeout(180_000);
// The modules barrel binds Nest's logger for the whole process (DATABASE-1's boot line is logged through it).
const loggerBefore = getLoggerFactory();
afterAll(() => setLoggerFactory(loggerBefore));
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [OURS, THEIRS, ASKING, ROWS_USER, ROW, DEFINITION] = [1, 2, 3, 4, 5, 6].map(uuid) as [string, string, string, string, string, string];

const field = (name: string, type: string) => `  ${name}: { type: ${type}, required: true }\n`;
const ENTITIES: Record<string, string> = {
	opportunity: `entity: { name: opportunity, plural: opportunities, pattern: Integrated }\ntenant_scoped: true\neav: true\nfields:\n${field('name', 'string')}${field('user_id', 'uuid')}`,
	field_definition: `entity: { name: field_definition, plural: field_definitions }\ntenant_scoped: true\nfields:\n${field('entity_type', 'string')}${field('key', 'string')}`,
	field_value:
		`entity: { name: field_value, plural: field_values, pattern: Metadata }\neav_value_table: true\neav_definition_table: field_definition\napi: false\ngenerate: { commands: false }\nfields:\n` +
		field('entity_type', 'string') + field('entity_id', 'uuid') + field('field_definition_id', 'uuid') + field('user_id', 'uuid') + field('value', 'json'),
};

/** The guide's code block that declares `name`. */
function printed(name: string): string {
	const guide = fs.readFileSync(path.join(REPO, 'docs/CONSUMER-SETUP.md'), 'utf8');
	const blocks = [...guide.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map(([, code]) => code!).filter((code) => code.includes(name));
	expect(blocks).toHaveLength(1);
	return blocks[0]!;
}

/** A generated project with the guide's block in `src/`, its `@shared/*` this repo's runtime. */
function project(target: string, file: string, block: string): (module: string) => Promise<Record<string, never>> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-fields-route-'));
	dirs.push(root);
	const write = (name: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), text);
	};
	write('codegen.config.yaml', `runtime: vendored\n${target}paths:\n  entities: entities\n  backend_src: src\n`);
	for (const [name, yaml] of Object.entries(ENTITIES)) write(`entities/${name}.yaml`, yaml);
	grantEverything(root);
	const run = spawnSync('bun', [path.join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', '--cwd', root], { cwd: REPO, encoding: 'utf8' });
	if (run.status !== 0) throw new Error(`entity new failed:\n${run.stdout}${run.stderr}`);

	const paths = { '@shared/http/page': [`${REPO}/runtime/http/pagination`], '@shared/database/*': [`${root}/database/*`], '@shared/*': [`${REPO}/runtime/shared/*`, `${REPO}/runtime/*`] };
	write('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', experimentalDecorators: true, emitDecoratorMetadata: true, paths } }));
	write('database/database.module.ts', `import { Module } from '@nestjs/common';\n@Module({})\nexport class DatabaseModule {}\n`);
	fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
	write(`src/${file}`, block);
	return (module) => import(path.join(root, 'src', module)) as Promise<Record<string, never>>;
}

/** A database that holds one opportunity, of our tenant: it answers it only to a statement that names that tenant. */
function database({ relations, SCOPES }: Record<string, never>, table: never) {
	const saved: unknown[][] = [];
	const opportunity: Record<string, unknown> = { id: ROW, name: 'Renewal', userId: ROWS_USER, tenantId: OURS };
	const client = {
		query: async ({ text }: { text: string }, values: unknown[] = []) => {
			if (text.startsWith('insert into "field_values"')) {
				saved.push(values);
				return { rows: [[uuid(7), ...Array(20).fill(null)]] };
			}
			if (text.includes('from "opportunities"') && values.includes(OURS)) return { rows: [Object.keys(getColumns(table)).map((key) => opportunity[key] ?? null)] };
			if (text.includes('from "field_definitions"')) return { rows: [[DEFINITION, 'opportunity', 'industry']] };
			return { rows: [] };
		},
	};
	return { db: scopedClient(drizzle({ client: client as never, relations }), SCOPES), saved };
}

/** Each target's app with the guide's route in it, and one request to that route by somebody of `tenantId`. */
type Send = (tenantId: string, id: string) => Promise<{ status: number; saved: unknown[][] }>;
const request = (id: string) => [`/opportunities/${id}/fields`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"industry":"Retail"}' }] as const;

const TARGETS: Record<string, () => Promise<Send>> = {
	nest: async () => {
		const load = project('', 'opportunity-fields.module.ts', printed('class OpportunityFieldsModule'));
		const { OpportunityFieldsModule } = await load('opportunity-fields.module.ts');
		const { GENERATED_MODULES } = (await load('generated/modules.ts')) as unknown as { GENERATED_MODULES: never[] };
		const relations = await load('generated/relations.ts');
		const { opportunities } = await load('modules/opportunities/opportunity.entity.ts');
		return async (tenantId, id) => {
			const { db, saved } = database(relations, opportunities);
			@Global()
			@Module({
				providers: [{ provide: DRIZZLE, useValue: db }, { provide: OPENAPI_REGISTRY, useValue: new OpenApiRegistry() }],
				exports: [DRIZZLE, OPENAPI_REGISTRY],
			})
			class Globals {}
			const signIn: IUserContext = { getCurrentUserId: async () => ASKING, resolveRequester: async () => ({ userId: ASKING, tenantId }) };
			@Module({
				imports: [Globals, ...GENERATED_MODULES, OpportunityFieldsModule],
				providers: [{ provide: AUTH_USER_CONTEXT, useValue: signIn }],
			})
			class AppModule {}
			const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
			try {
				await app.listen(0, '127.0.0.1');
				const [url, init] = request(id);
				const res = await fetch((await app.getUrl()).replace('[::1]', '127.0.0.1') + url, init);
				return { status: res.status, saved };
			} finally {
				await app.close();
			}
		};
	},
	'pattern-stack': async () => {
		const target = 'target: { database: postgres, orm: drizzle, wiring: pattern-stack, http: hono }\n';
		const load = project(target, 'opportunity-fields.routes.ts', printed('function opportunityFieldsRoutes'));
		const { opportunityFieldsRoutes } = (await load('opportunity-fields.routes.ts')) as unknown as { opportunityFieldsRoutes: (app: unknown, requester: RequesterPort) => Hono };
		const { createApp } = (await load('generated/http.ts')) as unknown as { createApp: (app: unknown, options: { listenOn: string; requester: RequesterPort }) => Hono };
		const { compose, defineSystem } = (await load('generated/wiring.ts')) as unknown as Record<'compose' | 'defineSystem', (parts: object) => never>;
		const { MODULES } = (await load('generated/composition.ts')) as unknown as { MODULES: unknown[] };
		const { accessSystem } = await load('generated/access-system.ts');
		const relations = await load('generated/relations.ts');
		const { opportunities } = await load('modules/opportunities/opportunity.entity.ts');
		return async (tenantId, id) => {
			const { db, saved } = database(relations, opportunities);
			// The one setting group the app reads: the HTTP layer's, with nothing set.
			const settings = defineSystem({ name: 'settings', uses: [], create: () => ({ http: {} }) });
			const app = compose({ systems: [settings, defineSystem({ name: 'database', uses: [], create: () => ({ db }) }), accessSystem], modules: MODULES });
			const requester: RequesterPort = { resolve: async () => ({ requester: { userId: ASKING, tenantId } }) };
			const http = createApp(app, { listenOn: '0.0.0.0', requester });
			http.route('/', opportunityFieldsRoutes(app, requester));
			return { status: (await http.request(...request(id))).status, saved };
		};
	},
};

describe("the guide's route that writes custom fields", () => {
	for (const [name, start] of Object.entries(TARGETS)) {
		it(`${name}: a row the caller can't see is a 404 and nothing is written; one they can is saved, with its own user`, async () => {
			const send = await start();
			expect(await send(THEIRS, ROW)).toEqual({ status: 404, saved: [] });
			const { status, saved } = await send(OURS, ROW);
			expect([status, saved.length]).toEqual([200, 1]);
			expect(saved[0]).toEqual(expect.arrayContaining(['opportunity', ROW, DEFINITION, ROWS_USER]));
			expect(saved[0]).not.toContain(ASKING);
		});
	}
});
