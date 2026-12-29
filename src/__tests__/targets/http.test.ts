/**
 * `HTTP_LAYERS` (H-1b): one row per `target.http` value, read through `rowFor`; the renderers have one per layer.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { TARGET_HTTPS } from '../../targets/apps';
import { HTTP_LAYERS, patternStackHttpLayer, patternStackHttpName } from '../../targets/http';
import { HTTP_RENDERERS, type HttpAppRequester, type HttpAppWayIn } from '../../emitters/http';
import { createGrantResolver } from '../../../runtime/access';
import { requireRequester, systemActor } from '../../../runtime/base-classes/tenant-context';
import { getLoggerFactory, setLoggerFactory } from '../../../runtime/logger';
import { REQUESTER_RESOLVERS, WORKSPACE_SOURCES } from '../../../runtime/subsystems/identity/core';
import { REQUESTER_CACHES, REQUESTER_RESOLVERS, WORKSPACE_SOURCES } from '../../../runtime/subsystems/identity/core';

describe('HTTP_LAYERS', () => {
	it('has a row for every http value, and renderers for every layer', () => {
		expect(Object.keys(HTTP_LAYERS).sort()).toEqual([...TARGET_HTTPS].sort());
		const layers = Object.entries(HTTP_LAYERS).filter(([, l]) => l !== null).map(([k]) => k);
		expect(Object.keys(HTTP_RENDERERS).sort()).toEqual(layers.sort());
	});

	it('gives pattern-stack/hono its layer, and none none', () => {
		expect(patternStackHttpLayer({ wiring: 'pattern-stack', http: 'hono' })).toBe(HTTP_LAYERS.hono);
		expect(patternStackHttpName({ wiring: 'pattern-stack', http: 'hono' })).toBe('hono');
		expect(patternStackHttpLayer({ wiring: 'pattern-stack' })).toBeNull();
		expect(patternStackHttpName({ wiring: 'pattern-stack', http: 'none' })).toBeNull();
	});

	it("declares the port, and which addresses the app answers at, as the layer's settings", () => {
		expect(HTTP_LAYERS.hono.settings).toEqual([
			expect.objectContaining({ group: 'http', key: 'port', env: 'PORT', default: '3000' }),
			// This machine alone, unless somebody says otherwise.
			expect.objectContaining({ group: 'http', key: 'listenOn', env: 'HTTP_LISTEN_ON', default: '127.0.0.1' }),
			expect.objectContaining({ group: 'http', key: 'hosts', env: 'HTTP_HOSTS', optional: true }),
			expect.objectContaining({ group: 'http', key: 'origins', env: 'HTTP_ORIGINS', optional: true }),
		]);
	});
});

const CONTACT = { module: 'crm', key: 'contact', routesFunction: 'contactRoutes', registerPathsFunction: 'registerContactPaths', routesImport: '../modules/crm/contacts/contact.routes' };
const appFile = (requester: HttpAppRequester, entities = [CONTACT]) =>
	HTTP_RENDERERS.hono.appFile({ banner: '// banner', entities, runtimeImport: '@shared/http/hono', openApiImport: '@shared/openapi', requester, waysIn: [], sync: null, integration: false });
const OPTION: HttpAppRequester = { from: 'option', portImport: '@shared/requester', routed: ['task', 'note'] };

describe('an entity\'s routes template', () => {
	// `tsc` can't see a route that leaves the step out, and only the Docker suites run a generated one.
	it('registers every route with the step before its handler (WAYS-1)', () => {
		const template = fs.readFileSync(path.join(import.meta.dirname, '../../../templates/entity/new/backend/routes.ejs.t'), 'utf8');
		const routes = template.split('\n').filter((line) => /^\s*app\.(?!route\b)/.test(line));
		expect(routes).toHaveLength(1);
		for (const line of routes) expect(line).toMatch(/', step, async \(c\) => \{$/);
	});
});

describe('the Hono app file', () => {
	it('mounts each entity on its module, and the commands with their own binding, behind the step; and serves the document', () => {
		const text = appFile(OPTION);
		expect(text).toContain("import { registerContactPaths, contactRoutes } from '../modules/crm/contacts/contact.routes';");
		expect(text).toContain("http.route(prefix, contactRoutes(app.module('crm').contact.useCases, step));");
		expect(text).toContain("http.route('/', commandRoutes(COMMANDS, app, step));");
		expect(text).toContain("http.get(`${docs.path}-json`");
		expect(text).toContain("if (docs.auth === 'bearer') openApi.registerSecurityScheme('bearer'");
		expect(text).toContain('useNestFallbacks(http);');
		expect(text).toContain('    registerContactPaths(paths);');
		expect(text).toContain('    registerCommandPaths(openApi, COMMANDS);');
	});

	it("without identity, takes the app's own port, and names the entities it can't serve without one (WAYS-1)", () => {
		const text = appFile(OPTION);
		expect(text).toContain("import type { RequesterPort } from '@shared/requester';");
		expect(text).toContain('  requester?: RequesterPort;');
		expect(text).toContain("  assertSignIn(options?.requester, { routed: ['task', 'note'] });\n");
		expect(text).toContain("const step = requesterStep(options.requester ?? null, app.system('access'));");
		expect(text).toContain("http.use('*', whoIsAsking(options.requester ?? null, app.system('access')));");
	});

	it("with identity, uses the composition's requester system: there is no port to pass, and none to forget", () => {
		const text = appFile({ from: 'system' });
		expect(text).toContain("const step = requesterStep(app.system('requester'), app.system('access'));");
		expect(text).toContain("http.use('*', whoIsAsking(app.system('requester'), app.system('access')));");
		expect(text).toContain("const prefix = app.system('requester').workspaces.routePrefix;");
		expect(text).not.toContain('RequesterPort');
		expect(text).not.toContain('assertSignIn');
	});

	it('over no entity, declares nothing it does not use', () => {
		const text = appFile(OPTION, []);
		expect(text).not.toContain('prefix');
		expect(text).not.toContain('pathsUnder');
	});
});

/**
 * The generated `createApp`, run: its text over stand-ins for the files beside it (one routed entity, no hand-written
 * command), with the real runtime and identity's real resolver and workspace sources.
 */
describe('createApp, run (WAYS-1)', () => {
	const REPO = path.resolve(import.meta.dir, '../../..');
	const dirs: string[] = [];
	afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

	const load = async (requester: HttpAppRequester, feeds = false, waysIn: HttpAppWayIn[] = []): Promise<(app: unknown, options?: object) => Hono> => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'http-app-'));
		dirs.push(dir);
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
		const write = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
		write('commands.ts', 'export const COMMANDS = [];');
		write('app-config.ts', "export const openapiConfig = { enabled: true, path: '/docs', title: 't', version: '1', auth: 'none' };");
		write('openapi.ts', 'export const registerOpenApiSchemas = () => {};');
		write('openapi-groups.ts', "export const OPENAPI_GROUPS = { tags: [{ name: 'tasks' }], groups: [{ name: 'Work', tags: ['tasks'] }] };");
		write(
			'task.routes.ts',
			`import { Hono } from 'hono';
export const taskRoutes = (useCases, step) => new Hono().get('/tasks/:id', step, async (c) => c.json({ id: c.req.param('id'), as: await useCases.who() })).post('/tasks', step, async (c) => c.json({ as: await useCases.who() }));
export const registerTaskPaths = (openApi) => openApi.registerPath('/tasks/{id}', 'get', { operationId: 'findTaskById', tags: ['tasks'] });`,
		);
		write(
			'http.ts',
			HTTP_RENDERERS.hono.appFile({
				banner: '',
				entities: [{ module: 'work', key: 'task', routesFunction: 'taskRoutes', registerPathsFunction: 'registerTaskPaths', routesImport: './task.routes' }],
				runtimeImport: path.join(REPO, 'runtime/http/hono'),
				openApiImport: path.join(REPO, 'runtime/shared/openapi'),
				requester,
				waysIn,
				sync: feeds ? { routesImport: path.join(REPO, 'runtime/sync/hono'), feedsImport: './feeds', customFields: false } : null,
			}),
		);
		write('way.ts', "export const stubHandler = (app) => async (request) => (app.module('work').task.useCases.ran(), Response.json({ way: new URL(request.url).pathname }));");
		write(
			'feeds.ts',
			`import { pgTable, uuid } from 'drizzle-orm/pg-core';
import { tableScope, UNSCOPED } from '${path.join(REPO, 'runtime/base-classes/scope-filters')}';
const notes = pgTable('notes', { id: uuid('id').primaryKey(), workspaceId: uuid('workspace_id').notNull() });
const labels = pgTable('labels', { id: uuid('id').primaryKey() });
export const FEEDS = {
  notes: { id: 'notes', scope: tableScope(notes, { ...UNSCOPED, tenantScoped: true, tenantColumn: 'workspaceId' }), columns: ['id'], load: 'whole', permissions: ['note.read', 'task.read'] },
  labels: { id: 'labels', scope: tableScope(labels, UNSCOPED), columns: ['id'], load: 'whole', permissions: ['task.read'] },
};`,
		);
		return ((await import(path.join(dir, 'http.ts'))) as { createApp: (app: unknown, options?: object) => Hono }).createApp;
	};

	const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
	const OURS = '11111111-1111-4111-8111-111111111111';
	const THEIRS = '22222222-2222-4222-8222-222222222222';
	/** The settings that say which addresses it answers at, as an app has them that says nothing. */
	const ADDRESSES = { http: { origins: undefined, hosts: undefined } };
	/** What a command sees of who is asking: the stand-in route answers with the requester it runs as, its grants listed. */
	const module = () => ({
		task: {
			useCases: {
				who: async () => {
					const { grants, ...requester } = requireRequester();
					return { ...requester, holds: [...grants!].map(([permission, levels]) => [permission, ...levels]) };
				},
			},
		},
	});
	const access = createGrantResolver({
		source: 'config',
		grants: { member: { 'task.read': ['tenant'] }, visitor: { 'note.read': ['tenant'] } },
		defaultRole: 'visitor',
		tenants: false,
	});
	const HOLDS_MEMBER = { roles: ['member'], holds: [['task.read', 'tenant']] };
	const membership = (memberOf: readonly string[]) => async ({ workspaceId }: { workspaceId: string }) => (memberOf.includes(workspaceId) ? 'member' : null);
	/** An app with identity: one user, a member of OURS only unless said. */
	const identified = (source: 'header' | 'path', memberOf: readonly string[] = [OURS], cache: object = { role: membership(memberOf) }) => {
		const workspaces = WORKSPACE_SOURCES[source]();
		const resolver = REQUESTER_RESOLVERS.lookup({
			access,
			principals: { principalOf: async (request) => request.header('X-User') ?? null },
			workspaces,
			cache: cache as never,
		});
		const requester = { resolve: (r: never) => resolver.resolve(r), workspaces };
		return { module, system: (name: string) => ({ requester, access, settings: ADDRESSES })[name] };
	};
	const get = async (http: Hono, url: string, headers: Record<string, string> = { 'X-User': USER }) => {
		const res = await http.request(url, { headers });
		return { status: res.status, body: (await res.json()) as Record<string, unknown> };
	};

	it('workspace_from: path: the routes are under the workspace, and the requester reads it from there', async () => {
		const http = (await load({ from: 'system' }))(identified('path'), { listenOn: '0.0.0.0' });
		expect(await get(http, `/w/${OURS}/tasks/1`)).toEqual({ status: 200, body: { id: '1', as: { userId: USER, tenantId: OURS, ...HOLDS_MEMBER } } });
		expect(await get(http, `/w/${THEIRS}/tasks/1`)).toMatchObject({ status: 403, body: { code: 'not-a-member' } });
		// The router decodes a path before it matches; the step reads the same one, so escaping it changes nothing.
		expect(await get(http, `/%77/${THEIRS}/tasks/1`)).toMatchObject({ status: 403, body: { code: 'not-a-member' } });
		// A broken escape reaches the route too, and names a malformed workspace, not none.
		expect(await get(http, `/%77/${THEIRS}%FF/tasks/1`)).toMatchObject({ status: 400, body: { code: 'bad-workspace' } });
		expect(await get(http, '/w/nope/tasks/1')).toMatchObject({ status: 400, body: { code: 'bad-workspace' } });
		expect((await get(http, '/tasks/1')).status).toBe(404);
		const document = await get(http, '/docs-json', {});
		expect(document.status).toBe(200);
		expect(document.body['paths']).toEqual({
			'/w/{workspaceId}/tasks/{id}': { get: { operationId: 'findTaskById', tags: ['tasks'], parameters: [{ name: 'workspaceId', in: 'path', required: true, schema: { type: 'string' } }] } },
		});
		// The served document carries the generator's groups (OPENAPI-GROUPS).
		expect(document.body['tags']).toEqual([{ name: 'tasks' }]);
		expect(document.body['x-tagGroups']).toEqual([{ name: 'Work', tags: ['tasks'] }]);
	});

	it('workspace_from: header: the routes are at the root, and the document and an unknown route need nobody signed in', async () => {
		const http = (await load({ from: 'system' }))(identified('header'), { listenOn: '0.0.0.0' });
		expect(await get(http, '/tasks/1', { 'X-User': USER, 'X-Workspace': OURS })).toMatchObject({ status: 200, body: { as: { tenantId: OURS, ...HOLDS_MEMBER } } });
		// Signed in, in no workspace: somebody with no role there, not the app's default one.
		expect(await get(http, '/tasks/1')).toMatchObject({ status: 200, body: { as: { userId: USER, roles: [], holds: [] } } });
		expect(await get(http, '/tasks/1', { 'X-Workspace': OURS })).toMatchObject({ status: 401, body: { code: 'unauthenticated' } });
		expect((await get(http, '/docs-json', {})).status).toBe(200);
		expect((await get(http, '/nope', {})).status).toBe(404);
	});

	it('with feeds (SYNC-2): their route is under the workspace, behind the step that says who is asking', async () => {
		const settings = { sync: { electricUrl: 'http://electric', electricSecret: 'electric-own', electricInsecure: undefined }, ...ADDRESSES };
		const identity = identified('path');
		const app = { module, system: (name: string) => (name === 'settings' ? settings : identity.system(name)) };
		const http = (await load({ from: 'system' }, true))(app, { listenOn: '0.0.0.0' });
		expect(await get(http, `/w/${OURS}/sync/shape?feed=tasks`)).toMatchObject({ status: 404, body: { code: 'unknown_feed' } });
		expect(await get(http, `/w/${THEIRS}/sync/shape?feed=tasks`)).toMatchObject({ status: 403, body: { code: 'not-a-member' } });
		expect(await get(http, `/w/${OURS}/sync/shape?feed=tasks`, {})).toMatchObject({ status: 401, body: { code: 'unauthenticated' } });
		// At the root nobody could say whose workspace it is.
		expect((await get(http, '/sync/shape?feed=tasks')).status).toBe(404);

		const alone = await load({ from: 'option', portImport: path.join(REPO, 'runtime/requester'), routed: [] }, true);
		expect(() => alone({ module, system: () => settings }, { listenOn: '0.0.0.0' })).toThrow(/every live feed \(notes and labels\) would answer 401[^]*createApp\(app, \{ listenOn, requester \}\)/);
	});

	it("a member of two workspaces reads in each path that workspace's feed, whatever place in the other's they send", async () => {
		const asked: URLSearchParams[] = [];
		const electric = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (request) => (asked.push(new URL(request.url).searchParams), Response.json([])) });
		try {
			const settings = { sync: { electricUrl: `http://127.0.0.1:${electric.port}`, electricSecret: 'electric-own', electricInsecure: undefined }, ...ADDRESSES };
			const identity = identified('path', [OURS, THEIRS]);
			const http = (await load({ from: 'system' }, true))({ module, system: (name: string) => (name === 'settings' ? settings : identity.system(name)) }, { listenOn: '0.0.0.0' });
			const ask = async (workspace: string, feed: string, more = '') => {
				expect((await get(http, `/w/${workspace}/sync/shape?feed=${feed}${more}`)).status).toBe(200);
				const { where, 'params[1]': tenant } = Object.fromEntries(asked.at(-1)!);
				return { where, tenant };
			};
			for (const feed of ['notes', 'labels']) {
				const [ours, theirs] = [await ask(OURS, feed), await ask(THEIRS, feed)];
				expect([ours.tenant ?? null, theirs.tenant ?? null]).toEqual(feed === 'notes' ? [OURS, THEIRS] : [null, null]);
				expect(theirs.where).not.toBe(ours.where);
				// The path says which workspace, and nothing else in the request does.
				expect(await ask(THEIRS, feed, `&handle=of-ours&offset=0_0&params[1]=${OURS}&workspace=${OURS}`)).toEqual(theirs);
			}
		} finally {
			await electric.stop(true);
		}
	});

	it('with feeds: opening one reads a membership once, when nothing is cached yet, as any route does (ACCESS-2c-2)', async () => {
		const electric = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json([]) });
		try {
			const settings = { sync: { electricUrl: `http://127.0.0.1:${electric.port}`, electricSecret: 'electric-own', electricInsecure: undefined }, ...ADDRESSES };
			/** How many memberships a new app has read after each of `paths`, over a cache that starts empty. */
			const readsOf = async (...paths: string[]) => {
				let reads = 0;
				const lookup = async (key: { workspaceId: string }) => ((reads += 1), membership([OURS])(key));
				const identity = identified('path', [OURS], REQUESTER_CACHES.memory({ db: {} as never, lookup }));
				const http = (await load({ from: 'system' }, true))({ module, system: (name: string) => (name === 'settings' ? settings : identity.system(name)) }, { listenOn: '0.0.0.0' });
				const after: number[] = [];
				for (const url of paths) {
					expect([url, (await http.request(`/w/${OURS}${url}`, { headers: { 'X-User': USER } })).status]).toEqual([url, 200]);
					after.push(reads);
				}
				return after;
			};
			expect(await readsOf('/tasks/1')).toEqual([1]);
			// The next feed, about twenty seconds later, finds it there.
			expect(await readsOf('/sync/shape?feed=notes', '/sync/shape?feed=labels')).toEqual([1, 1]);
		} finally {
			await electric.stop(true);
		}
	});

	/** Requesters that name nobody a feed is for: the step refuses the ones that name nobody, the app's own id included, and the feed itself the two that name a role. */
	const NO_PERSON = {
		'a tenant alone': { tenantId: OURS },
		'a blank id': { userId: ' ', tenantId: OURS },
		'a blank id and a blank role': { userId: '\t', tenantId: OURS, roles: ['', ' '] },
		'a blank id with a role': { userId: ' ', tenantId: OURS, roles: ['member'] },
		'a role with no user': { tenantId: OURS, roles: ['member'] },
		"the app's own id": systemActor(OURS),
	};
	it.each(Object.entries(NO_PERSON))('with feeds: %s opens none, at the root or under a workspace, and Electric is not asked', async (_name, nobody) => {
		let asked = 0;
		const electric = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => ((asked += 1), Response.json([])) });
		try {
			const settings = { sync: { electricUrl: `http://127.0.0.1:${electric.port}`, electricSecret: 'electric-own', electricInsecure: undefined }, ...ADDRESSES };
			const { routePrefix } = WORKSPACE_SOURCES.path();
			/** The app with a port of its own, and one whose workspaces are in the path; each signs everybody in as `requester`. */
			const apps = async (requester: object) => {
				const port = { resolve: async () => ({ requester }), workspaces: { routePrefix } };
				const own = await load({ from: 'option', portImport: path.join(REPO, 'runtime/requester'), routed: ['task'] }, true);
				const system = (name: string) => ({ settings, access, requester: port })[name];
				return [['', own({ module, system }, { listenOn: '0.0.0.0', requester: port })], [`/w/${OURS}`, (await load({ from: 'system' }, true))({ module, system }, { listenOn: '0.0.0.0' })]] as const;
			};
			for (const [prefix, http] of await apps(nobody)) {
				for (const feed of ['notes', 'labels', 'nothing']) {
					for (const sent of [{}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"where":"true = true"}' }]) {
						const res = await http.request(`${prefix}/sync/shape?feed=${feed}`, sent);
						expect([prefix, feed, res.status, ((await res.json()) as { code: string }).code, res.headers.get('cache-control')]).toEqual([prefix, feed, 401, 'unauthenticated', 'no-store']);
					}
				}
			}
			expect(asked).toBe(0);
			// The same requests of somebody are answered, so it is who asks that was refused.
			for (const [prefix, http] of await apps({ userId: USER, tenantId: OURS })) expect((await http.request(`${prefix}/sync/shape?feed=notes`)).status).toBe(200);
			expect(asked).toBe(2);
		} finally {
			await electric.stop(true);
		}
	});

	it('asks who is asking once per request, before any route; one the author mounts runs as them, or as nobody (ACCESS-2b-2)', async () => {
		const asked: string[] = [];
		const identity = identified('path');
		const port = identity.system('requester') as { resolve(r: never): Promise<unknown> };
		const requester = { ...port, resolve: (r: { path: string }) => (asked.push(r.path), port.resolve(r as never)) };
		const settings = { sync: { electricUrl: 'http://electric', electricSecret: 'electric-own', electricInsecure: undefined }, ...ADDRESSES };
		const systems: Record<string, unknown> = { requester, settings, access };
		const http = (await load({ from: 'system' }, true))({ module, system: (name: string) => systems[name] }, { listenOn: '0.0.0.0' });
		http.get('/w/:workspaceId/mine', (c) => c.json({ user: requireRequester().userId ?? null, holds: [...requireRequester().grants!.keys()] }));
		expect(await get(http, `/w/${OURS}/mine`)).toEqual({ status: 200, body: { user: USER, holds: ['task.read'] } });
		// Whoever a command's route would refuse is nobody here.
		expect(await get(http, `/w/${THEIRS}/mine`)).toEqual({ status: 200, body: { user: null, holds: [] } });
		expect(await get(http, `/w/${OURS}/mine`, {})).toEqual({ status: 200, body: { user: null, holds: [] } });
		expect((await get(http, `/w/${OURS}/tasks/1`)).status).toBe(200);
		expect(asked.splice(0)).toHaveLength(4);
		// So does a live feed's route, which comes before that look-up.
		expect(await get(http, `/w/${OURS}/sync/shape?feed=nothing`)).toMatchObject({ status: 404, body: { code: 'unknown_feed' } });
		expect(asked).toHaveLength(1);
	});

	it("without identity: refuses to start with a routed entity, and takes the app's own port", async () => {
		const createApp = await load({ from: 'option', portImport: path.join(REPO, 'runtime/requester'), routed: ['task'] });
		const app = { module, system: (name: string) => (name === 'settings' ? ADDRESSES : access) };
		expect(() => createApp(app, { listenOn: '0.0.0.0' })).toThrow(/nobody can sign in to this app, so every route of task would answer 401/);
		const served = async (requester: object) => get(createApp(app, { listenOn: '0.0.0.0', requester: { resolve: async () => ({ requester }) } }), '/tasks/1');
		// A sign-in that says nothing of roles: the default role. One that names a role: that role's, whatever grants it brings.
		expect(await served({ userId: USER, tenantId: OURS })).toMatchObject({
			status: 200,
			body: { as: { tenantId: OURS, roles: ['visitor'], holds: [['note.read', 'tenant']] } },
		});
		expect(await served({ userId: USER, tenantId: OURS, roles: ['member'], grants: new Map([['task.delete', new Set(['tenant'])]]) })).toMatchObject({
			status: 200,
			body: { as: HOLDS_MEMBER },
		});
	});

	/**
	 * HONO-2: on a real port, because a server decides what of a request reaches the app. `Bun.serve`, and Node's server by the
	 * package `main.ts` uses (`address-check.spec.ts` runs that on Node itself).
	 */
	describe.each(['Bun.serve', 'node:http'] as const)('which addresses it answers at, under %s', (kind) => {
		const SERVERS = {
			'Bun.serve': async (http: Hono) => {
				const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: http.fetch });
				return { port: server.port!, stop: () => server.stop(true) };
			},
			'node:http': async (http: Hono) => {
				const server = await new Promise<ReturnType<typeof serve>>((ready) => {
					const s: ReturnType<typeof serve> = serve({ fetch: http.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => ready(s));
				});
				return { port: (server.address() as AddressInfo).port, stop: () => new Promise((closed) => server.close(closed)) };
			},
		};
		const WAYS = ['/trpc', '/mcp'].map((mountPath) => ({ handlerFunction: 'stubHandler', handlerImport: './way', mountPath }));
		/** Everything it serves: each entity's routes, the ways in, the feeds, the document, what isn't there, and what the app's own `main.ts` adds. */
		const EVERYTHING = [
			['GET', '/tasks/1'], ['POST', '/tasks'], ['GET', '/trpc/task.find'], ['POST', '/trpc/task.create'], ['POST', '/mcp'], ['GET', '/mcp'],
			['GET', '/sync/shape?feed=nothing'], ['POST', '/sync/shape?feed=nothing'], ['GET', '/docs-json'], ['GET', '/nope'], ['DELETE', '/nope'], ['GET', '/added'], ['POST', '/added'],
		] as const;

		interface Setup {
			listenOn: string;
			origins?: string;
			hosts?: string;
			/** What the app's own `main.ts` serves in front of `createApp`'s. */
			around?: (http: Hono) => Hono;
		}
		/** Runs `use` over the app; `did` counts who was asked for and what ran, `said` is what was logged. */
		const served = async ({ listenOn, origins, hosts, around = (http) => http }: Setup, use: (app: { send: Send; port: number; did: { lookUps: number; ran: number }; said: string[] }) => Promise<void>) => {
			const said: string[] = [];
			const did = { lookUps: 0, ran: 0 };
			const keep = (...line: unknown[]) => void said.push(line.join(' '));
			const before = getLoggerFactory();
			setLoggerFactory(() => ({ debug: () => undefined, log: () => undefined, warn: keep, error: keep }));
			try {
				const createApp = await load({ from: 'option', portImport: path.join(REPO, 'runtime/requester'), routed: ['task'] }, true, WAYS);
				const settings = { http: { origins, hosts }, sync: { electricUrl: 'http://electric', electricSecret: 'electric-own', electricInsecure: undefined } };
				const useCases = { who: async () => ((did.ran += 1), {}), ran: () => (did.ran += 1) };
				const app = { module: () => ({ task: { useCases } }), system: (name: string) => (name === 'settings' ? settings : access) };
				const requester = { resolve: async () => ((did.lookUps += 1), { requester: { userId: USER } }) };
				const http = createApp(app, { requester, listenOn });
				http.all('/added', (c) => ((did.ran += 1), c.json({ added: true })));
				const server = await SERVERS[kind](around(http));
				try {
					await use({ send: sendTo(server.port), port: server.port, did, said });
				} finally {
					await server.stop();
				}
			} finally {
				setLoggerFactory(before);
			}
		};
		type Send = (method: string, at: string, headers?: readonly (readonly [string, string])[]) => Promise<{ status: number; code?: string; message?: string; text: string }>;
		/** By hand: no client sends a `Host` of somebody else's, or two. */
		const sendTo =
			(port: number): Send =>
			(method, at, headers = [['host', `localhost:${port}`]]) =>
				new Promise((done, failed) => {
					let text = '';
					const socket = connect(port, '127.0.0.1');
					socket.on('data', (chunk) => (text += String(chunk)));
					socket.on('error', failed);
					socket.on('close', () => {
						const json = /\{.*\}/s.exec(text)?.[0];
						done({ status: Number(/^HTTP\/1\.\d (\d+)/.exec(text)?.[1]), text, ...(json ? (JSON.parse(json) as object) : {}) });
					});
					const lines = [...headers, ['connection', 'close'], ...(method === 'GET' ? [] : [['content-length', '0']])].map(([name, value]) => `${name}: ${value}\r\n`);
					socket.write(`${method} ${at} HTTP/1.1\r\n${lines.join('')}\r\n`);
				});

		it("refuses another name and another site's page on everything it serves, with nothing run and nobody asked who they are", () =>
			served({ listenOn: '127.0.0.1' }, async ({ send, port, did, said }) => {
				const own = `localhost:${port}`;
				for (const [method, at] of EVERYTHING) {
					const what = `${method} ${at}`;
					const elsewhere = await send(method, at, [['host', `some-site.example:${port}`]]);
					expect([what, elsewhere.status, elsewhere.code]).toEqual([what, 403, 'foreign_host']);
					expect(elsewhere.message).toContain("'some-site.example'");
					expect(elsewhere.message).toContain('HTTP_HOSTS');
					const page = await send(method, at, [['host', own], ['origin', 'https://some-site.example'], ['sec-fetch-site', 'cross-site']]);
					expect([what, page.status, page.code]).toEqual([what, 403, 'foreign_page']);
					expect(page.message).toContain("'https://some-site.example'");
					expect(page.message).toContain('HTTP_ORIGINS');
					for (const { text } of [elsewhere, page]) expect(text.toLowerCase()).toContain('cache-control: no-store');
					// A name of the attacker's own that points here: to the browser it is the app's own page.
					const pointed = [['host', `some-site.example:${port}`], ['origin', `http://some-site.example:${port}`], ['sec-fetch-site', 'same-origin']] as const;
					expect([what, (await send(method, at, pointed)).code]).toEqual([what, 'foreign_host']);
				}
				expect(did).toEqual({ lookUps: 0, ran: 0 });
				// The same, asked for as they should be: none is a 403, so it was the check that refused them.
				for (const [method, at] of EVERYTHING) expect([method, at, (await send(method, at)).status]).not.toEqual([method, at, 403]);
				expect(did.ran).toBeGreaterThan(6);
				// Of all those, the first of each kind is in the server's log.
				expect(said.map((line) => /'some-site.example'|'https:\/\/some-site.example'/.exec(line)?.[0])).toEqual(["'some-site.example'", "'https://some-site.example'"]);
			}));

		it('answers a request that comes from no page, a link from another site, and its own page', () =>
			served({ listenOn: '127.0.0.1' }, async ({ send, port }) => {
				const own = `localhost:${port}`;
				const site = (said: string) => [['host', own], ['sec-fetch-site', said]] as const;
				for (const from of ['cross-site', 'same-site', 'none']) expect((await send('GET', '/docs-json', site(from))).status).toBe(200);
				for (const from of ['none', 'same-origin']) expect((await send('POST', '/tasks', site(from))).status).toBe(200);
				// Another site's page that doesn't say which it is; and a word no browser says.
				for (const from of ['cross-site', 'same-site', 'same-origin, cross-site', '']) {
					for (const method of ['POST', 'PATCH', 'DELETE', 'OPTIONS']) expect([from, method, (await send(method, '/tasks', site(from))).code]).toEqual([from, method, 'foreign_page']);
				}
				expect((await send('POST', '/tasks', [['host', own], ['origin', `http://${own}`], ['sec-fetch-site', 'same-origin']])).status).toBe(200);
				expect((await send('POST', '/tasks', [['host', own], ['origin', `http://${own}`]])).status).toBe(200);
			}));

		it('takes its own names however they are written, and no Host, two, or half of one for none', () =>
			served({ listenOn: '127.0.0.1', hosts: 'App.example.com' }, async ({ send, port }) => {
				for (const host of [
					'localhost', 'LocalHost', 'localhost.', `localhost:${port}`, 'localhost:5173', '127.0.0.1', `127.0.0.1:${port}`, '[::1]', `[::1]:${port}`,
					'app.example.com', 'APP.example.com.:8443',
					// By address, as a platform's health check asks: nobody can point one of these anywhere.
					'10.0.3.7:3000',
				]) {
					expect([host, (await send('POST', '/tasks', [['host', host]])).status]).toEqual([host, 200]);
				}
				for (const host of ['some-site.example', 'localhost.some-site.example', 'some-site.example.localhost', '127.0.0.1.some-site.example', 'app.example.com.some-site.example', 'localhost..', 'localhost,some-site.example']) {
					expect([host, (await send('POST', '/tasks', [['host', host]])).code]).toEqual([host, 'foreign_host']);
				}
				// Some of these a server refuses by itself, before the app sees them.
				for (const hosts of [[], ['localhost', 'some-site.example'], ['some-site.example', 'localhost'], ['localhost', 'localhost'], ['localhost, some-site.example'], [''], ['localhost/'], ['x@localhost'], ['localhost:nope']]) {
					const { status } = await send('POST', '/tasks', hosts.map((host) => ['host', host] as const));
					expect([hosts, status === 400 || status === 403]).toEqual([hosts, true]);
				}
			}));

		it('deployed: answers any name with one warning, behind a proxy that changes Host too; with HTTP_HOSTS only those', async () => {
			await served({ listenOn: '0.0.0.0' }, async ({ send, said }) => {
				const [warning] = said;
				expect(said).toHaveLength(1);
				for (const line of ['listens beyond this machine, and HTTP_HOSTS is empty', 'or what a proxy in front puts in Host', 'Behind a proxy that changes Host, an app served over plain http', 'HTTP_ORIGINS']) expect(warning).toContain(line);
				expect((await send('POST', '/tasks', [['host', 'app.example.com']])).status).toBe(200);
				const behind = [['host', 'backend:3000'], ['origin', 'https://app.example.com']] as const;
				expect((await send('POST', '/tasks', [...behind, ['sec-fetch-site', 'same-origin']])).status).toBe(200);
				// Over plain http the browser says nothing more: refused, and said once.
				for (let i = 0; i < 3; i++) expect((await send('POST', '/tasks', behind)).code).toBe('foreign_page');
				expect(said).toHaveLength(2);
				for (const word of ["'https://app.example.com'", "'backend:3000'", 'HTTP_ORIGINS']) expect(said[1]).toContain(word);
			});
			await served({ listenOn: '0.0.0.0', origins: 'http://app.example.com' }, async ({ send }) => {
				expect((await send('POST', '/tasks', [['host', 'backend:3000'], ['origin', 'http://app.example.com']])).status).toBe(200);
			});
			await served({ listenOn: '0.0.0.0', hosts: 'app.example.com' }, async ({ send, said }) => {
				expect(said).toEqual([]);
				for (const host of ['app.example.com', 'localhost', '10.0.3.7']) expect((await send('GET', '/docs-json', [['host', host]])).status).toBe(200);
				expect((await send('GET', '/docs-json', [['host', 'some-site.example']])).code).toBe('foreign_host');
			});
		});

		// The set-up guide's example, as it stands there.
		it('a page on another origin: named in HTTP_ORIGINS, and given CORS by an app in front', async () => {
			const around = (http: Hono) => {
				const outer = new Hono();
				outer.use('*', cors({ origin: ['https://app.example.com'], credentials: true }));
				outer.get('/own', (c) => c.text('its own'));
				outer.all('*', (c) => http.fetch(c.req.raw, c.env));
				return outer;
			};
			const setup = { listenOn: '0.0.0.0', hosts: 'api.example.com', origins: 'https://app.example.com' };
			const page = [['host', 'api.example.com'], ['origin', 'https://app.example.com'], ['sec-fetch-site', 'same-site']] as const;
			const asks = [...page, ['access-control-request-method', 'POST'], ['access-control-request-headers', 'content-type,authorization']] as const;
			await served({ ...setup, around }, async ({ send, did }) => {
				const asked = await send('OPTIONS', '/tasks', asks);
				expect(asked.status).toBe(204);
				for (const line of ['access-control-allow-origin: https://app.example.com', 'access-control-allow-credentials: true', 'access-control-allow-headers: content-type,authorization']) expect(asked.text.toLowerCase()).toContain(line);
				const answered = await send('POST', '/tasks', page);
				expect([answered.status, did.ran]).toEqual([200, 1]);
				expect(answered.text.toLowerCase()).toContain('access-control-allow-origin: https://app.example.com');
				// Another page gets neither, and what isn't there is answered as without the app in front.
				const foreign = await send('POST', '/tasks', [page[0], ['origin', 'https://some-site.example'], page[2]]);
				expect([foreign.code, foreign.text.toLowerCase().includes('access-control-allow-origin')]).toEqual(['foreign_page', false]);
				expect((await send('GET', '/nope', [page[0]])).message).toBe('Cannot GET /nope');
				expect(did.ran).toBe(1);
				// The check is createApp's: a route of the app in front is not behind it.
				expect((await send('GET', '/own', [['host', 'some-site.example']])).status).toBe(200);
				expect((await send('GET', '/nope', [['host', 'some-site.example']])).code).toBe('foreign_host');
			});
			// Without it, the browser's question before the request has no answer that lets the page go on.
			await served(setup, async ({ send }) => expect((await send('OPTIONS', '/tasks', asks)).text.toLowerCase()).not.toContain('access-control-allow'));
		});

		it('is not started without the address it listens on, and says which line to write', async () => {
			for (const options of [undefined, {}, { listenOn: '' }, { listenOn: '0.0.0.0:3000' }, { listenOn: undefined, hosts: 'app.example.com' }]) {
				const createApp = await load({ from: 'option', portImport: path.join(REPO, 'runtime/requester'), routed: [] });
				const settings = { http: { origins: undefined, hosts: options?.hosts } };
				const app = { module: () => ({ task: { useCases: {} } }), system: (name: string) => (name === 'settings' ? settings : access) };
				expect(() => createApp(app, options)).toThrow('serve({ fetch: createApp(app, { listenOn }).fetch, hostname: listenOn, port: Number(port) })');
			}
		});
	});
});

describe('a run held open by a request (SYNC-LOCK-1)', () => {
	const appFile = (integration: boolean) =>
		HTTP_RENDERERS.hono.appFile({ banner: '// banner', entities: [], runtimeImport: '@shared/http/hono', openApiImport: '@shared/openapi', requester: { from: 'system' }, waysIn: [], sync: null, connect: null, integration });

	it('createApp asks the runs to end where `stopping` is aborted, and only with the integration system', () => {
		expect(appFile(true)).toContain("options.stopping?.addEventListener('abort', () => app.system('integration').runs.ask(), { once: true });");
		expect(appFile(false)).not.toContain("app.system('integration')");
	});

	it('main.ts aborts `stopping` before it closes the server', () => {
		const main = HTTP_RENDERERS.hono.mainContent({ composeImport: './compose', httpImport: './generated/http' });
		expect(main.indexOf('stopping.abort();')).toBeLessThan(main.indexOf('server.close('));
	});
});

it("the Hono an app is asked for, and the one allowed, keep a query's `__proto__` (4.13.0)", async () => {
	const { peerDependencies } = await Bun.file(`${import.meta.dir}/../../../package.json`).json();
	expect([HTTP_LAYERS.hono.packages[0], peerDependencies.hono]).toEqual(['hono@^4.13.0', '^4.13.0']);
});
