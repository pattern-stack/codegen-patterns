/**
 * A generated route needs somebody signed in, in every Nest app: with the auth subsystem's `AuthModule`, without it, and with
 * a sign-in that names nobody. An app with none at all doesn't start. Over real HTTP, on the generated files of every kind that
 * has a controller, with a stand-in database that records what reached it. The app's own routes, and its own global guard, stay
 * its own.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Controller, ForbiddenException, Get, Global, Injectable, Module, SetMetadata, type CanActivate, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { APP_GUARD, ApplicationConfig, NestFactory } from '@nestjs/core';
import { getColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';

import { scopedClient } from '../../../runtime/base-classes/scoped-client';
import { systemActor, withRequester, type RequesterContext } from '../../../runtime/base-classes/tenant-context';
import { AUTH_USER_CONTEXT, DRIZZLE } from '../../../runtime/constants/tokens';
import { errorBody } from '../../../runtime/errors';
import { IS_PUBLIC_KEY, Public, SignedInGuard } from '../../../runtime/nest-signed-in.guard';
import { nobodySignedIn } from '../../../runtime/requester';
import { OPENAPI_REGISTRY, OpenApiRegistry } from '../../../runtime/shared/openapi';
import { AuthModule } from '../../../runtime/subsystems/auth';
import { grantEverything } from '../../../test/_grant-everything';
import { withNestNames } from '../_nest-names';

const REPO = path.resolve(import.meta.dir, '../../..');
setDefaultTimeout(180_000);

const field = (name: string, type = 'string') => `  ${name}: { type: ${type}, required: true }\n`;
/** One of each kind of file that prints a controller, and a link table and a closed entity, which print none. */
const YAML: Record<string, string> = {
	'entities/note.yaml': `entity: { name: note, plural: notes }\nfields:\n${field('title')}queries:\n  - name: search\n    filters:\n      - title\n`,
	'entities/person.yaml': `entity: { name: person, plural: persons }\nfields:\n${field('name')}`,
	'entities/lead.yaml': `entity: { name: lead, plural: leads, pattern: Integrated }\neav: true\nfields:\n${field('name')}${field('user_id', 'uuid')}`,
	'entities/field_definition.yaml': `entity: { name: field_definition, plural: field_definitions }\nfields:\n${field('entity_type')}${field('key')}`,
	'entities/field_value.yaml':
		`entity: { name: field_value, plural: field_values, pattern: Metadata }\neav_value_table: true\neav_definition_table: field_definition\nfields:\n` +
		field('entity_type') + field('entity_id', 'uuid') + field('field_definition_id', 'uuid') + field('user_id', 'uuid') + field('value', 'json'),
	'entities/document.yaml': 'entity: { name: document, plural: documents }\ndiscriminator: kind\nfields:\n  kind: { type: enum, choices: [memo, report], required: true }\n' + field('title'),
	'entities/report.yaml': `entity: { name: report, plural: reports }\ninherits: document\nfields:\n${field('quarter')}`,
	'entities/secret.yaml': `entity: { name: secret, plural: secrets }\napi: false\nfields:\n${field('value')}`,
	'junctions/note_person.yaml': 'pattern: Junction\nbetween: [note, person]\n',
	// A link is an entity (PART-3), so its controller is one of an entity's.
	'entities/person_note.yaml': `entity: { name: person_note, plural: person_notes }\nfields:\n  type: { type: enum, choices: [wrote, reviewed], required: true }\nrelationships:\n  person: { type: belongs_to, target: person, foreign_key: person_id }\n  note: { type: belongs_to, target: note, foreign_key: note_id }\nunique_indexes:\n  - { fields: [person_id, note_id, type], natural_key: true }\n`,
};
/** Every controller those files print: each entity's, a link's among them, and a search. */
const CONTROLLERS = [
	'DocumentController', 'FieldDefinitionController', 'FieldValueController', 'LeadController', 'NoteController', 'NoteSearchController',
	'PersonController', 'PersonNoteController', 'ReportController',
];

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-sign-in-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const load = (file: string) => import(path.join(root, 'src', file)) as Promise<Record<string, any>>;

type Class = new (...args: never[]) => object;
let controllers: Class[];
let generated: { modules: never[]; relations: Record<string, any>; notes: never };

beforeAll(async () => {
	const write = (name: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), text);
	};
	write('codegen.config.yaml', 'runtime: vendored\npaths:\n  entities: entities\n  backend_src: src\n');
	for (const [name, yaml] of Object.entries(YAML)) write(name, yaml);
	const paths = { '@shared/http/page': [`${REPO}/runtime/http/pagination`], '@shared/database/*': [`${root}/database/*`], '@shared/*': [`${REPO}/runtime/shared/*`, `${REPO}/runtime/*`] };
	write('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', experimentalDecorators: true, emitDecoratorMetadata: true, paths } }));
	write('database/database.module.ts', "import { Module } from '@nestjs/common';\n@Module({})\nexport class DatabaseModule {}\n");
	fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
	grantEverything(root);
	for (const noun of ['entity', 'junction']) {
		const run = spawnSync('bun', [path.join(REPO, 'src/cli/index.ts'), noun, 'new', '--all', '--force', '--cwd', root], { cwd: REPO, encoding: 'utf8' });
		if (run.status !== 0) throw new Error(`${noun} new failed:\n${run.stdout}${run.stderr}`);
	}
	const files = fs.readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && fs.readFileSync(path.join(root, 'src', f), 'utf8').includes('@Controller('));
	controllers = (await Promise.all(files.map(load))).flatMap((exported) => Object.values(exported)).filter((c): c is Class => typeof c === 'function' && Reflect.hasMetadata(PATH_METADATA, c));
	generated = {
		modules: (await load('generated/modules.ts')).GENERATED_MODULES,
		relations: await load('generated/relations.ts'),
		notes: (await load('modules/notes/note.entity.ts')).notes as never,
	};
});

/** What reached the database. It answers one note to anything about notes, and nothing else. */
const statements: string[] = [];
function database() {
	const note: Record<string, unknown> = { id: ID, title: 'nobody owns me' };
	const client = {
		query: async ({ text }: { text: string }) => {
			statements.push(text);
			if (text.includes('count(')) return { rows: [[1]] };
			return { rows: text.includes('"notes"') ? [Object.keys(getColumns(generated.notes)).map((key) => note[key] ?? null)] : [] };
		},
	};
	return scopedClient(drizzle({ client: client as never, relations: generated.relations.relations }), generated.relations.SCOPES);
}
const ID = '00000000-0000-4000-8000-000000000001';

/** The app's own mark and its own global guard: whoever sends its key, except where the app says a route is public. */
const OwnPublic = () => SetMetadata('own:public', true);
const ownGuardSaw: string[] = [];
@Injectable()
class OwnGuard implements CanActivate {
	canActivate(context: ExecutionContext) {
		const request = context.switchToHttp().getRequest<{ url: string; headers: Record<string, string> }>();
		ownGuardSaw.push(request.url);
		if (Reflect.getMetadata('own:public', context.getHandler()) || request.headers['x-key'] === 'ours') return true;
		throw new ForbiddenException("the app's own guard says no");
	}
}
@Controller()
class OwnController {
	@OwnPublic() @Get('health') health() {
		return { up: true };
	}
	@Get('mine') mine() {
		return { mine: true };
	}
	@Public() @Get('login') login() {
		return { page: 'login' };
	}
}
@Module({ controllers: [OwnController] })
class OwnRoutes {}
@Module({ providers: [{ provide: APP_GUARD, useClass: OwnGuard }] })
class OwnGuardModule {}

interface Options {
	/** The app's own `IUserContext`: whoever a header says, one that never names anybody, or none bound. */
	signIn?: 'header' | 'nobody' | 'none';
	auth?: boolean;
	/** Where the app's own global guard is registered: a module before the generated ones, after them, or in `main.ts`. */
	ownGuard?: 'before' | 'after' | 'main.ts';
	/** The context the app starts to listen inside. */
	inside?: RequesterContext;
}
let asked = 0;
/** How often the app got as far as a module's `onModuleInit`. */
let initialized = 0;
let app: INestApplication | undefined;
async function start({ signIn = 'header', auth = false, ownGuard, inside }: Options = {}): Promise<void> {
	await app?.close();
	const userOf = (req: unknown) => (signIn === 'nobody' ? '' : ((req as { headers: Record<string, string> }).headers['x-user'] ?? ''));
	const userContext = { getCurrentUserId: async (req: unknown) => (asked++, userOf(req)) };
	const providers = [
		{ provide: DRIZZLE, useValue: database() },
		{ provide: OPENAPI_REGISTRY, useValue: new OpenApiRegistry() },
		...(signIn !== 'none' ? [{ provide: AUTH_USER_CONTEXT, useValue: userContext }] : []),
	];
	@Global()
	@Module({ providers, exports: providers.map((p) => p.provide) })
	class Globals {}
	@Module({
		imports: [
			Globals,
			...(auth ? [AuthModule.forRoot({ encryptionKey: { useValue: {} } as never })] : []),
			...(ownGuard === 'before' ? [OwnGuardModule] : []),
			...generated.modules,
			...(ownGuard === 'after' ? [OwnGuardModule] : []),
			OwnRoutes,
		],
	})
	class AppModule {
		onModuleInit() {
			initialized++;
		}
	}
	app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
	if (ownGuard === 'main.ts') app.useGlobalGuards(new OwnGuard());
	const listen = () => app!.listen(0, '127.0.0.1');
	await (inside ? withRequester(inside, listen) : listen());
	asked = 0;
	ownGuardSaw.length = 0;
}
const INSIDE: [string, RequesterContext][] = [
	['the app itself', systemActor(null)],
	['a person', { userId: 'somebody', roles: ['owner'] }],
];
afterAll(() => app?.close());

const ANN = { 'x-user': 'ann' };
async function ask(method: string, url: string, headers: Record<string, string> = {}) {
	statements.length = 0;
	const body = method === 'POST' || method === 'PATCH' ? { body: '{"title":"written"}', headers: { ...headers, 'content-type': 'application/json' } } : { headers };
	const res = await fetch(`http://127.0.0.1:${(app!.getHttpServer().address() as AddressInfo).port}${url}`, { method, ...body });
	const text = await res.text();
	return { status: res.status, body: text === '' ? null : JSON.parse(text), reached: statements.length };
}
/** Every route the running app has but its own three, as a request that names a row. */
function generatedRoutes(): [method: string, url: string][] {
	const { stack } = (app!.getHttpAdapter().getInstance() as { _router: { stack: { route?: { path: string; methods: Record<string, boolean> } }[] } })._router;
	return stack
		.flatMap(({ route }) => (route ? Object.keys(route.methods).map((m): [string, string] => [m.toUpperCase(), route.path.replace(':id', ID)]) : []))
		.filter(([, url]) => !['/health', '/mine', '/login'].includes(url));
}
const UNAUTHORIZED = { status: 401, body: errorBody(nobodySignedIn()) as unknown, reached: 0 };
const NOTE_ROUTES = [['GET', '/notes', 200], ['GET', `/notes/${ID}`, 200], ['GET', '/notes/search', 200], ['POST', '/notes', 201], ['PATCH', `/notes/${ID}`, 200], ['DELETE', `/notes/${ID}`, 204]] as const;

describe('every generated controller', () => {
	it('carries the guard, whatever printed it', () => {
		expect(controllers.map((c) => c.name).sort()).toEqual(CONTROLLERS);
		for (const c of controllers) expect([c.name, Reflect.getMetadata(GUARDS_METADATA, c)]).toEqual([c.name, [SignedInGuard]]);
	});

	it('no template or emitter prints a controller without it', () => {
		const read = (f: string) => withNestNames(fs.readFileSync(path.join(REPO, f), 'utf8'));
		const printing = ['templates', 'src/cli', 'src/emitters', 'src/targets'].flatMap((dir) =>
			fs.readdirSync(path.join(REPO, dir), { recursive: true, encoding: 'utf8' })
				.map((f) => path.join(dir, f))
				.filter((f) => /\.(t|ts|js|mjs)$/.test(f) && /^@Controller\(/m.test(read(f))),
		);
		expect(printing.sort()).toEqual(['templates/entity/new/backend/controller.ejs.t', 'templates/entity/new/backend/search-controller.ejs.t']);
		for (const f of printing) expect([f, /^@UseGuards\(SignedInGuard\)\n@Controller\(/m.test(read(f))]).toEqual([f, true]);
	});
});

const APPS: Record<string, Options> = {
	'its own sign-in and no AuthModule': {},
	'AuthModule': { auth: true },
};
for (const [name, options] of Object.entries(APPS)) {
	describe(`an app with ${name}`, () => {
		beforeAll(() => start(options));

		it('a stranger is a 401 on every generated route, and nothing reaches the database', async () => {
			const routes = generatedRoutes();
			for (const [method, url] of NOTE_ROUTES) expect(routes).toContainEqual([method, url]);
			for (const prefix of ['documents', 'field_definitions', 'field_values', 'leads', 'persons', 'person_notes', 'reports']) {
				expect([prefix, routes.some(([, url]) => url.startsWith(`/${prefix}`))]).toEqual([prefix, true]);
			}
			for (const [method, url] of routes) expect([method, url, await ask(method, url)]).toEqual([method, url, UNAUTHORIZED]);
		});

		it("a stranger's body that isn't JSON is a 401 too: who is asking comes before what they sent", async () => {
			const { port } = app!.getHttpServer().address() as AddressInfo;
			const send = async (headers: Record<string, string>) => (await fetch(`http://127.0.0.1:${port}/notes`, { method: 'POST', headers: { 'content-type': 'text/plain', ...headers }, body: 'x' })).status;
			expect([await send({}), await send(ANN)]).toEqual([401, 400]);
		});

		it('somebody signed in is served, and the sign-in is asked once', async () => {
			for (const [method, url, status] of NOTE_ROUTES) {
				asked = 0;
				const answer = await ask(method, url, ANN);
				expect([method, url, answer.status, answer.reached > 0, asked]).toEqual([method, url, status, true, 1]);
			}
			for (const [method, url] of generatedRoutes()) expect([method, url, (await ask(method, url, ANN)).status]).not.toEqual([method, url, 401]);
		});

		it('`@Public()` takes the guard off one generated route, and its service answers a stranger 401 all the same', async () => {
			const handler = Object.getOwnPropertyDescriptor(controllers.find((c) => c.name === 'NoteController')!.prototype, 'getAll')!;
			Public()({}, 'getAll', handler);
			try {
				// The words are the service's, not the guard's: it asks for its permission, and nobody holds one.
				expect(await ask('GET', '/notes')).toEqual({ status: 401, body: errorBody(nobodySignedIn('the permission note.read')), reached: 0 });
				expect((await ask('GET', '/notes', ANN)).status).toBe(200);
				expect(await ask('GET', `/notes/${ID}`)).toEqual(UNAUTHORIZED);
				expect(await ask('POST', '/notes')).toEqual(UNAUTHORIZED);
			} finally {
				Reflect.deleteMetadata(IS_PUBLIC_KEY, handler.value);
			}
			expect(await ask('GET', '/notes')).toEqual(UNAUTHORIZED);
		});

		it("the app's own routes: AuthModule's guard is on them, and without it they answer as the app decides", async () => {
			expect((await ask('GET', '/mine')).status).toBe(options.auth ? 401 : 200);
			expect((await ask('GET', '/login')).status).toBe(200);
		});
	});
}

describe('a whole app', () => {
	it('gets no global guard from the generated modules: a message handler or a gateway never meets this one', async () => {
		await start();
		const config = app!.get(ApplicationConfig);
		expect([config.getGlobalGuards(), config.getGlobalRequestGuards()]).toEqual([[], []]);
		await start({ auth: true });
		expect(app!.get(ApplicationConfig).getGlobalGuards().map((g) => g.constructor.name)).toEqual(['AuthenticatedGuard']);
	});
});

describe('an app with no sign-in', () => {
	it.each<[string, Options]>([
		['on its own', {}],
		['with AuthModule, which binds none', { auth: true }],
		...INSIDE.map(([who, inside]): [string, Options] => [`listening inside a context, as ${who}`, { inside }]),
	])("doesn't start, and nothing of it has run: %s", async (_how, options) => {
		statements.length = initialized = 0;
		await expect(start({ ...options, signIn: 'none' })).rejects.toThrow(
			/^nobody can sign in to this app, so every route of [^]* would answer 401\. Bind an IUserContext under AUTH_USER_CONTEXT in AppModule's providers\./,
		);
		expect([initialized, statements, app!.getHttpServer().listening]).toEqual([0, [], false]);
		await start(options);
		expect(initialized).toBe(1);
	});
});

describe('an app whose sign-in names nobody', () => {
	it('answers 401 on every generated route, and its own routes as before', async () => {
		await start({ signIn: 'nobody' });
		for (const [method, url] of generatedRoutes()) expect([method, url, await ask(method, url, ANN)]).toEqual([method, url, UNAUTHORIZED]);
		expect((await ask('GET', '/mine')).status).toBe(200);
	});

	it.each(INSIDE)('still answers 401 when it listens inside a context: no stranger runs as %s', async (_who, inside) => {
		await start({ signIn: 'nobody', inside });
		for (const [method, url] of generatedRoutes()) expect([method, url, await ask(method, url)]).toEqual([method, url, UNAUTHORIZED]);
	});
});

describe.each(['before', 'after', 'main.ts'] as const)("an app with a global guard and a public mark of its own (%s)", (ownGuard) => {
	const KEY = { 'x-key': 'ours' };
	it('its public routes stay public, its guard still decides first, and a generated route needs both', async () => {
		await start({ ownGuard });
		expect(await ask('GET', '/health')).toMatchObject({ status: 200, body: { up: true } });
		expect((await ask('GET', '/mine')).status).toBe(403);
		expect((await ask('GET', '/mine', KEY)).status).toBe(200);
		expect(await ask('GET', '/notes', ANN)).toMatchObject({ status: 403, body: { message: "the app's own guard says no" }, reached: 0 });
		expect(await ask('GET', '/notes', KEY)).toEqual(UNAUTHORIZED);
		expect((await ask('GET', '/notes', { ...KEY, ...ANN })).status).toBe(200);
		expect(ownGuardSaw).toEqual(['/health', '/mine', '/mine', '/notes', '/notes', '/notes']);
	});
});
