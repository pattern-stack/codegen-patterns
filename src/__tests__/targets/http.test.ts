/**
 * `HTTP_LAYERS` (H-1b): one row per `target.http` value, read through `rowFor`; the renderers have one per layer.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Hono } from 'hono';
import { TARGET_HTTPS } from '../../targets/apps';
import { HTTP_LAYERS, patternStackHttpLayer, patternStackHttpName } from '../../targets/http';
import { HTTP_RENDERERS, type HttpAppRequester } from '../../emitters/http';
import { createGrantResolver } from '../../../runtime/access';
import { requireRequester, systemActor } from '../../../runtime/base-classes/tenant-context';
import { REQUESTER_RESOLVERS, WORKSPACE_SOURCES } from '../../../runtime/subsystems/identity/core';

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

	it("declares the port as the layer's setting", () => {
		expect(HTTP_LAYERS.hono.settings).toEqual([expect.objectContaining({ group: 'http', key: 'port', env: 'PORT', default: '3000' })]);
	});
});

const CONTACT = { module: 'crm', key: 'contact', routesFunction: 'contactRoutes', registerPathsFunction: 'registerContactPaths', routesImport: '../modules/crm/contacts/contact.routes' };
const appFile = (requester: HttpAppRequester, entities = [CONTACT]) =>
	HTTP_RENDERERS.hono.appFile({ banner: '// banner', entities, runtimeImport: '@shared/http/hono', openApiImport: '@shared/openapi', requester, waysIn: [], sync: null });
const OPTION: HttpAppRequester = { from: 'option', portImport: '@shared/requester', scoped: ['task', 'note'] };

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
		expect(text).toContain("const step = options.requester ? requesterStep(options.requester, app.system('access')) : noRequesterStep(['task', 'note']);");
	});

	it("with identity, uses the composition's requester system: there is no port to pass, and none to forget", () => {
		const text = appFile({ from: 'system' });
		expect(text).toContain("const step = requesterStep(app.system('requester'), app.system('access'));");
		expect(text).toContain("const prefix = app.system('requester').workspaces.routePrefix;");
		expect(text).not.toContain('RequesterPort');
		expect(text).not.toContain('noRequesterStep');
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

	const load = async (requester: HttpAppRequester, feeds = false): Promise<(app: unknown, options?: object) => Hono> => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'http-app-'));
		dirs.push(dir);
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
		const write = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
		write('commands.ts', 'export const COMMANDS = [];');
		write('app-config.ts', "export const openapiConfig = { enabled: true, path: '/docs', title: 't', version: '1', auth: 'none' };");
		write('openapi.ts', 'export const registerOpenApiSchemas = () => {};');
		write(
			'task.routes.ts',
			`import { Hono } from 'hono';
export const taskRoutes = (useCases, step) => new Hono().get('/tasks/:id', step, async (c) => c.json({ id: c.req.param('id'), as: await useCases.who() }));
export const registerTaskPaths = (openApi) => openApi.registerPath('/tasks/{id}', 'get', { operationId: 'findTaskById' });`,
		);
		write(
			'http.ts',
			HTTP_RENDERERS.hono.appFile({
				banner: '',
				entities: [{ module: 'work', key: 'task', routesFunction: 'taskRoutes', registerPathsFunction: 'registerTaskPaths', routesImport: './task.routes' }],
				runtimeImport: path.join(REPO, 'runtime/http/hono'),
				openApiImport: path.join(REPO, 'runtime/shared/openapi'),
				requester,
				waysIn: [],
				sync: feeds ? { routesImport: path.join(REPO, 'runtime/sync/hono'), feedsImport: './feeds' } : null,
			}),
		);
		write(
			'feeds.ts',
			`import { pgTable, uuid } from 'drizzle-orm/pg-core';
import { tableScope, UNSCOPED } from '${path.join(REPO, 'runtime/base-classes/scope-filters')}';
const notes = pgTable('notes', { id: uuid('id').primaryKey(), workspaceId: uuid('workspace_id').notNull() });
const labels = pgTable('labels', { id: uuid('id').primaryKey() });
export const FEEDS = {
  notes: { id: 'notes', scope: tableScope(notes, { ...UNSCOPED, tenantScoped: true, tenantColumn: 'workspaceId' }), columns: ['id'], load: 'whole', permissions: [] },
  labels: { id: 'labels', scope: tableScope(labels, UNSCOPED), columns: ['id'], load: 'whole', permissions: [] },
};`,
		);
		return ((await import(path.join(dir, 'http.ts'))) as { createApp: (app: unknown, options?: object) => Hono }).createApp;
	};

	const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
	const OURS = '11111111-1111-4111-8111-111111111111';
	const THEIRS = '22222222-2222-4222-8222-222222222222';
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
	/** An app with identity: one user, a member of OURS only unless said. */
	const identified = (source: 'header' | 'path', memberOf: readonly string[] = [OURS]) => {
		const workspaces = WORKSPACE_SOURCES[source]();
		const resolver = REQUESTER_RESOLVERS.lookup({
			access,
			principals: { principalOf: async (request) => request.header('X-User') ?? null },
			workspaces,
			cache: { role: async ({ workspaceId }: { workspaceId: string }) => (memberOf.includes(workspaceId) ? 'member' : null) } as never,
		});
		const requester = { resolve: (r: never) => resolver.resolve(r), workspaces };
		return { module, system: (name: string) => ({ requester, access })[name] };
	};
	const get = async (http: Hono, url: string, headers: Record<string, string> = { 'X-User': USER }) => {
		const res = await http.request(url, { headers });
		return { status: res.status, body: (await res.json()) as Record<string, unknown> };
	};

	it('workspace_from: path: the routes are under the workspace, and the requester reads it from there', async () => {
		const http = (await load({ from: 'system' }))(identified('path'));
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
			'/w/{workspaceId}/tasks/{id}': { get: { operationId: 'findTaskById', parameters: [{ name: 'workspaceId', in: 'path', required: true, schema: { type: 'string' } }] } },
		});
	});

	it('workspace_from: header: the routes are at the root, and the document and an unknown route need nobody signed in', async () => {
		const http = (await load({ from: 'system' }))(identified('header'));
		expect(await get(http, '/tasks/1', { 'X-User': USER, 'X-Workspace': OURS })).toMatchObject({ status: 200, body: { as: { tenantId: OURS, ...HOLDS_MEMBER } } });
		// Signed in, in no workspace: somebody with no role there, not the app's default one.
		expect(await get(http, '/tasks/1')).toMatchObject({ status: 200, body: { as: { userId: USER, roles: [], holds: [] } } });
		expect(await get(http, '/tasks/1', { 'X-Workspace': OURS })).toMatchObject({ status: 401, body: { code: 'unauthenticated' } });
		expect((await get(http, '/docs-json', {})).status).toBe(200);
		expect((await get(http, '/nope', {})).status).toBe(404);
	});

	it('with feeds (SYNC-2): their route is under the workspace, behind the step that says who is asking', async () => {
		const settings = { sync: { electricUrl: 'http://electric', electricSecret: 'electric-own', electricInsecure: undefined, origins: undefined } };
		const identity = identified('path');
		const app = { module, system: (name: string) => (name === 'settings' ? settings : identity.system(name)) };
		const http = (await load({ from: 'system' }, true))(app);
		expect(await get(http, `/w/${OURS}/sync/shape?feed=tasks`)).toMatchObject({ status: 404, body: { code: 'unknown_feed' } });
		expect(await get(http, `/w/${THEIRS}/sync/shape?feed=tasks`)).toMatchObject({ status: 403, body: { code: 'not-a-member' } });
		expect(await get(http, `/w/${OURS}/sync/shape?feed=tasks`, {})).toMatchObject({ status: 401, body: { code: 'unauthenticated' } });
		// At the root nobody could say whose workspace it is.
		expect((await get(http, '/sync/shape?feed=tasks')).status).toBe(404);

		const alone = await load({ from: 'option', portImport: path.join(REPO, 'runtime/requester'), scoped: [] }, true);
		expect(() => alone({ module, system: () => settings })).toThrow(/only someone signed in may open a live feed, and it has notes, labels/);
	});

	it("a member of two workspaces reads in each path that workspace's feed, whatever place in the other's they send", async () => {
		const asked: URLSearchParams[] = [];
		const electric = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (request) => (asked.push(new URL(request.url).searchParams), Response.json([])) });
		try {
			const settings = { sync: { electricUrl: `http://127.0.0.1:${electric.port}`, electricSecret: 'electric-own', electricInsecure: undefined, origins: undefined } };
			const identity = identified('path', [OURS, THEIRS]);
			const http = (await load({ from: 'system' }, true))({ module, system: (name: string) => (name === 'settings' ? settings : identity.system(name)) });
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

	/** Requesters that name nobody a feed is for: the step refuses the first three, on every route, and the feed itself the rest. */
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
			const settings = { sync: { electricUrl: `http://127.0.0.1:${electric.port}`, electricSecret: 'electric-own', electricInsecure: undefined, origins: undefined } };
			const { routePrefix } = WORKSPACE_SOURCES.path();
			/** The app with a port of its own, and one whose workspaces are in the path; each signs everybody in as `requester`. */
			const apps = async (requester: object) => {
				const port = { resolve: async () => ({ requester }), workspaces: { routePrefix } };
				const own = await load({ from: 'option', portImport: path.join(REPO, 'runtime/requester'), scoped: ['task'] }, true);
				const system = (name: string) => ({ settings, access, requester: port })[name];
				return [['', own({ module, system }, { requester: port })], [`/w/${OURS}`, (await load({ from: 'system' }, true))({ module, system })]] as const;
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

	it("without identity: refuses to start over scoped rows, and takes the app's own port", async () => {
		const createApp = await load({ from: 'option', portImport: path.join(REPO, 'runtime/requester'), scoped: ['task'] });
		const app = { module, system: () => access };
		expect(() => createApp(app)).toThrow(/task depends on who is asking/);
		const served = async (requester: object) => get(createApp(app, { requester: { resolve: async () => ({ requester }) } }), '/tasks/1');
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
});
