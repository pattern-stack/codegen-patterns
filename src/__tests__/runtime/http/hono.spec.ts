/**
 * `runtime/http/hono.ts` (H-1b): the answers a Hono route and app send, each the Nest target's.
 */
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { defineCommand } from '@pattern-stack/wiring/commands';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import {
	answer,
	badId,
	BODY_LIMIT_BYTES,
	commandRoutes,
	jsonBody,
	mountWayIn,
	nestOpenApiDocument,
	pathsUnder,
	queryOf,
	registerCommandPaths,
	requesterStep,
	runRouted,
	useNestBodyLimit,
	useNestFallbacks,
	whoIsAsking,
} from '../../../../runtime/http/hono';
import { Access, createGrantResolver } from '../../../../runtime/access';
import { enterRequest, getTenantId, isTheAppItself, namesNobody, requireRequester, tryGetRequester, withRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { refusalOf } from '../../../../runtime/commands';
import { BadRequestError, ForbiddenError, NotFoundError, UnauthorizedError } from '../../../../runtime/errors';
import { requestSchema } from '../../../../runtime/http/request';
import { getLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';
import { factsOf, type RequesterOutcome, type RequesterPort, type WayInHandler } from '../../../../runtime/requester';
import { OpenApiRegistry } from '../../../../runtime/shared/openapi';
import { MemoryOAuthStateStore, startOAuthConnect } from '../../../../runtime/subsystems/auth/core';
import { WORKSPACE_SOURCES, workspaceCommandsFor } from '../../../../runtime/subsystems/identity/core';
import { A, B, W, fakeWorkspaces } from '../subsystems/identity/fake-workspaces';

const appWith = (handler: Parameters<Hono['post']>[1]) => {
	const app = new Hono();
	app.post('/x/:id', handler);
	app.get('/boom', () => {
		throw new Error('boom');
	});
	useNestFallbacks(app);
	return app;
};

describe('a way in that answers whole requests (tRPC, MCP)', () => {
	const mounted = (prefix: string) => {
		const app = new Hono();
		app.use('*', whoIsAsking(null, access));
		mountWayIn(app, { path: '/way', prefix, handler: async (request, endpoint) => Response.json({ endpoint, method: request.method }) });
		useNestFallbacks(app);
		return app;
	};
	const reach = async (app: Hono, path: string, method = 'GET') => (await app.request(path, { method })).json() as Promise<{ endpoint?: string; method?: string }>;

	it('is mounted at the root, and told where the request reached it', async () => {
		const app = mounted('');
		expect(await reach(app, '/way')).toEqual({ endpoint: '/way', method: 'GET' });
		expect(await reach(app, '/way/contacts.find?input=1', 'POST')).toEqual({ endpoint: '/way', method: 'POST' });
		expect((await app.request('/ways')).status).toBe(404);
	});

	it('is mounted under the workspace too, as the request spelled it', async () => {
		const app = mounted('/w/:workspaceId');
		expect((await reach(app, '/w/one%20two/way/contacts.find')).endpoint).toBe('/w/one%20two/way');
		expect((await reach(app, '/way/contacts.find')).endpoint).toBe('/way');
		expect((await app.request('/w/one/other')).status).toBe(404);
	});

	it("reads a workspace's path as the workspace's, however its characters were sent", async () => {
		const app = new Hono();
		app.use('*', whoIsAsking(null, access));
		mountWayIn(app, { path: '/way', prefix: '/w/:workspaceId', handler: async (request) => new Response(factsOf(request).path) });
		// The router takes this to the workspace's mount, so who is asking must be asked about that workspace too.
		expect(await (await app.request('/%77/one%FF/way/contacts.find')).text()).toBe('/w/one%FF/way/contacts.find');
	});

	it('is handed who is asking as it was looked up, once for the request; and stops where nothing looked', async () => {
		const { port, asked } = headerPort();
		const app = new Hono();
		app.use('*', whoIsAsking(port, access));
		const handler: WayInHandler = async (_request, _endpoint, who) =>
			Response.json(await who().then(({ userId }) => userId, (refused: Error) => refused.message));
		mountWayIn(app, { path: '/way', prefix: '', handler });
		expect(await (await app.request('/way', { headers: { 'X-User': 'ada' } })).json()).toBe('ada');
		expect(await (await app.request('/way')).json()).toBe('nobody is signed in: sign in');
		expect(asked).toEqual(['/way', '/way']);
		const unasked = new Hono();
		mountWayIn(unasked, { path: '/way', prefix: '', handler });
		unasked.onError((err, c) => c.text(err.message, 500));
		expect(await (await unasked.request('/way')).text()).toContain('whoIsAsking');
	});

	it("reaches MCP's own handler with its body whole, on Bun's server, after a wait for who is asking", async () => {
		const mcp = createMcpHandler(() => {
			const server = new Server({ name: 'test', version: '0' }, { capabilities: { tools: {} } });
			server.setRequestHandler('tools/list', async () => ({ tools: [] }));
			return server;
		});
		const app = new Hono();
		useNestBodyLimit(app);
		// As `createApp` has it: who is asking is looked up before any route, and that waits for a database.
		app.use('*', whoIsAsking({ resolve: async (request) => (await Bun.sleep(5), headerPort().port.resolve(request)) }, access));
		mountWayIn(app, {
			path: '/mcp',
			prefix: '',
			handler: async (request, _endpoint, who) => {
				await who();
				await Bun.sleep(5);
				return mcp.fetch(request);
			},
		});
		app.post('/own', async (c) => c.text(await c.req.text()));
		const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
		try {
			const answer = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
				method: 'POST',
				headers: { 'x-user': 'ada', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
			});
			expect([answer.status, await answer.text()]).toEqual([200, expect.stringContaining('"tools":[]')]);
			// And a route of the app's own reads its body after that wait.
			expect(await (await fetch(`http://127.0.0.1:${server.port}/own`, { method: 'POST', body: 'mine' })).text()).toBe('mine');
		} finally {
			await server.stop(true);
		}
	});

	it('still refuses a body over the limit, and hands on what else the request had', async () => {
		const app = new Hono();
		useNestBodyLimit(app);
		app.use('*', whoIsAsking(headerPort().port, access));
		mountWayIn(app, { path: '/way', prefix: '', handler: async (request) => Response.json([request.method, request.headers.get('x-who'), new URL(request.url).search, await request.text()]) });
		const send = (body: string) => app.request('/way?a=1', { method: 'POST', headers: { 'x-who': 'me', 'content-length': String(body.length) }, body });
		expect(await (await send('hello')).json()).toEqual(['POST', 'me', '?a=1', 'hello']);
		expect((await send('x'.repeat(BODY_LIMIT_BYTES + 1))).status).toBe(413);
	});
});

describe('the path a requester is resolved from', () => {
	it("is the router's own, however the request spells it", async () => {
		const app = new Hono();
		app.all('*', (c) => c.json({ router: c.req.path, facts: factsOf(c.req.raw).path }));
		const spellings = [
			'/w/abc/tasks', '/%77/abc/tasks', '/%77/abc%FF/tasks', '/%77%FF/abc/tasks', '/%77/%FF/tasks', '/%2577/abc', '/w%2Fabc/tasks',
			'/w/%252F', '/w/%C3%A9/%C3', '/w/a%20b', '/%77/%zz/tasks', '/%77/abc%', '/w/abc/tasks?x=%FF',
		];
		for (const spelling of spellings) {
			const { router, facts } = (await (await app.request(spelling)).json()) as { router: string; facts: string };
			expect(facts, spelling).toBe(router);
		}
	});
});

describe('the Hono view of the commands', () => {
	it("names Nest's JSON content type on every JSON answer: results, refusals, fallbacks (H-1c)", async () => {
		const app = new Hono();
		app.get('/ok', (c) => answer(c, { ok: true, result: { a: 1 } }, 200));
		app.get('/gone', (c) => answer(c, { ok: false, refusal: refusalOf(new NotFoundError('gone'))! }, 200));
		app.get('/bad/:id', (c) => badId(c, c.req.param('id'))!);
		useNestFallbacks(app);
		for (const path of ['/ok', '/gone', '/bad/x', '/nope']) {
			expect((await app.request(path)).headers.get('content-type')).toBe('application/json; charset=utf-8');
		}
	});

	it("wraps a document in DocumentBuilder's envelope, keeping its info", () => {
		expect(nestOpenApiDocument({ openapi: '3.0.3', info: { title: 'API', version: '1' }, paths: {} })).toEqual({
			openapi: '3.0.0',
			info: { description: '', contact: {}, title: 'API', version: '1' },
			paths: {},
			tags: [],
			servers: [],
		});
	});

	it("answers a refusal with the status its owner's body names", async () => {
		const app = new Hono();
		app.get('/gone', (c) => answer(c, { ok: false, refusal: refusalOf(new NotFoundError('gone'))! }, 200));
		const res = await app.request('/gone');
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ message: 'gone', error: 'Not Found', statusCode: 404 });
	});

	it("refuses a body over the limit with Nest's 413, before reading it", async () => {
		const app = new Hono();
		useNestBodyLimit(app);
		app.post('/x', (c) => c.json({ ok: true }));
		const big = await app.request('/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(BODY_LIMIT_BYTES + 1) });
		expect(big.status).toBe(413);
		expect(await big.json()).toEqual({ message: 'request entity too large', statusCode: 413 });
		const small = await app.request('/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
		expect(small.status).toBe(200);
	});

	it('answers a result with its success status, and no result with an empty body', async () => {
		const app = new Hono();
		app.get('/ok', (c) => answer(c, { ok: true, result: { a: 1 } }, 201));
		app.get('/none', (c) => answer(c, { ok: true, result: undefined }, 200));
		const ok = await app.request('/ok');
		expect(ok.status).toBe(201);
		expect(await ok.json()).toEqual({ a: 1 });
		const none = await app.request('/none');
		expect(none.status).toBe(200);
		expect(await none.text()).toBe('');
	});

	it("answers a refusal with its reason's status and its data", async () => {
		const app = new Hono();
		const data = { message: 'gone', error: 'Not Found', statusCode: 404 };
		app.get('/r', (c) => answer(c, { ok: false, refusal: { reason: 'not-found', detail: 'gone', instead: 'look', data } }, 200));
		// A refusal whose body names no status is a crash.
		app.get('/odd', (c) => answer(c, { ok: false, refusal: { reason: 'who-knows', detail: 'x', instead: 'y' } }, 200));
		useNestFallbacks(app);
		const r = await app.request('/r');
		expect(r.status).toBe(404);
		expect(await r.json()).toEqual(data);
		// A reason no row names is a crash: Nest's 500.
		const odd = await app.request('/odd');
		expect(odd.status).toBe(500);
	});

	it("refuses a malformed id with ParseUUIDPipe's body", async () => {
		const app = appWith((c) => badId(c, c.req.param('id')) ?? c.json({ fine: true }));
		const bad = await app.request('/x/nope', { method: 'POST' });
		expect(bad.status).toBe(400);
		expect(JSON.stringify(await bad.json())).toBe(
			JSON.stringify({ message: 'Validation failed (uuid is expected)', error: 'Bad Request', statusCode: 400 }),
		);
		const good = await app.request('/x/00000000-0000-4000-8000-000000000000', { method: 'POST' });
		expect(await good.json()).toEqual({ fine: true });
	});

	it('reads a JSON body as the Nest body parser does', async () => {
		const app = appWith(async (c) => {
			const read = await jsonBody(c);
			return read.ok ? c.json({ body: read.body }) : read.response;
		});
		const post = (body: string, type?: string) =>
			app.request('/x/1', { method: 'POST', body, ...(type ? { headers: { 'content-type': type } } : {}) });
		expect(await (await post('{"a":1}', 'application/json')).json()).toEqual({ body: { a: 1 } });
		// Only application/json is parsed (a charset is fine), as body-parser's default type. Any other body is refused
		// (HTTP-1): read as `{}`, an update without its header would answer 200 and change nothing.
		for (const type of [undefined, 'application/vnd.x+json', 'application/x-www-form-urlencoded']) {
			const refused = await post('{"a":1}', type);
			expect([refused.status, await refused.json()]).toEqual([
				400,
				{ message: 'Send the body as JSON, with the header content-type: application/json.', error: 'Bad Request', statusCode: 400 },
			]);
		}
		expect(await (await app.request('/x/1', { method: 'POST' })).json()).toEqual({ body: {} });
		expect(await (await post('{"a":1}', 'application/json; charset=utf-8')).json()).toEqual({ body: { a: 1 } });
		// Strict: a top level that is not an object or array is refused, as body-parser's strict mode refuses it.
		const primitive = await post('"abc"', 'application/json');
		expect(primitive.status).toBe(400);
		expect(((await primitive.json()) as { message: string }).message).toContain('"');
		expect(await (await post('', 'application/json')).json()).toEqual({ body: {} });
		const malformed = await post('{"a":', 'application/json');
		expect(malformed.status).toBe(400);
		expect(await malformed.json()).toMatchObject({ error: 'Bad Request', statusCode: 400 });
	});

	it('reads a repeated query key as an array, as Express does', async () => {
		const app = new Hono();
		app.get('/q', (c) => c.json(queryOf(c)));
		expect(await (await app.request('/q?a=1&b=2&b=3')).json()).toEqual({ a: '1', b: ['2', '3'] });
	});

	describe('a routed command', () => {
		const find = defineCommand({
			name: 'thing find',
			summary: 'Find one',
			effect: 'read',
			input: requestSchema({ id: z.string(), include: z.string().optional() }),
			run: async (_apis: null, input) => ({ ok: true as const, result: input }),
		});
		const rename = defineCommand({
			name: 'thing rename',
			summary: 'Rename one',
			effect: 'idempotent',
			input: z.object({ id: z.string(), name: z.string() }),
			run: async (_apis: null, input) => ({ ok: true as const, result: input }),
		});
		const app = new Hono();
		app.get('/x/:id', (c) => runRouted(c, find, null, { sent: queryOf(c), path: { id: c.req.param('id') } }, 200));
		app.patch('/x/:id', async (c) => runRouted(c, rename, null, { sent: await c.req.json(), path: { id: c.req.param('id') } }, 200));
		const said = async (res: Response) => ((await res.json()) as { issues: { path: string; message: string }[] }).issues;

		it("runs on what was sent and what the path carries", async () => {
			expect(await (await app.request('/x/1?include=a')).json()).toEqual({ id: '1', include: 'a' });
			expect(await (await app.request('/x/1', { method: 'PATCH', body: JSON.stringify({ name: 'n' }) })).json()).toEqual({ id: '1', name: 'n' });
		});

		it("refuses an id in the query, as Nest's query pipe does: the path's is the only one", async () => {
			const res = await app.request('/x/1?id=2');
			expect(res.status).toBe(400);
			expect(await said(res)).toEqual([{ path: '', code: 'unrecognized_keys', message: "Unknown 'id'. This request takes include." }] as never);
		});

		it("an entity's id is checked after what was sent, in the order Nest's pipes run", async () => {
			const rows = new Hono();
			rows.get('/x/:id', (c) => runRouted(c, find, null, { sent: queryOf(c), id: c.req.param('id') }, 200));
			const id = '00000000-0000-4000-8000-000000000001';
			expect(await (await rows.request(`/x/${id}`)).json()).toEqual({ id });
			expect(await (await rows.request('/x/1')).json()).toMatchObject({ statusCode: 400, message: 'Validation failed (uuid is expected)' });
			expect(await said(await rows.request('/x/1?nope=2'))).toMatchObject([{ message: "Unknown 'nope'. This request takes include." }]);
		});

		describe('a hand-written command whose input can not lose the field its path carries', () => {
			const range = z.object({ id: z.string(), from: z.coerce.number(), to: z.coerce.number() });
			const INPUTS: Record<string, z.ZodType> = {
				'a rule across its fields': range.refine((r) => r.from <= r.to, { path: ['to'], message: 'to comes after from' }),
				'a union': z.union([range, z.object({ id: z.string(), from: z.literal('ever') })]),
				'a transform': range.transform((r) => ({ id: r.id, from: r.from, to: r.to })),
			};
			for (const [name, input] of Object.entries(INPUTS)) {
				it(`${name}: is checked whole, with the path's field`, async () => {
					const command = {
						...defineCommand({ name: 'thing range', summary: 'A range', effect: 'read', input, run: async (_apis: null, value) => ({ ok: true as const, result: value }) }),
						http: { tag: 'things', verb: 'GET', path: '/things/:id', binding: { path: ['id'], query: 'all', body: false }, success: 200 },
					};
					const routes = commandRoutes([command] as never, null, async (_c, next) => next());
					const good = await routes.request('/things/1?from=1&to=2');
					expect([good.status, await good.json()]).toEqual([200, { id: '1', from: 1, to: 2 }]);
					expect((await routes.request('/things/1?from=x')).status).toBe(400);
					// The path's field is the path's, whatever the query says of it.
					expect(await (await routes.request('/things/1?id=2&from=1&to=2')).json()).toMatchObject({ id: '1' });
				});
			}

			it("a path field its input doesn't name: runs as it did, and the document is written", async () => {
				const ping = {
					...defineCommand({ name: 'thing ping', summary: 'Ping', effect: 'idempotent', input: z.object({ q: z.string() }), run: async (_apis: null, value) => ({ ok: true as const, result: value }) }),
					http: { tag: 'things', verb: 'PATCH', path: '/things/:thingId/ping', binding: { path: ['thingId'], query: [], body: true }, success: 200 },
				};
				const routes = commandRoutes([ping] as never, null, async (_c, next) => next());
				const res = await routes.request('/things/1/ping', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"q":"x"}' });
				expect([res.status, await res.json()]).toEqual([200, { q: 'x' }]);
				const openApi = new OpenApiRegistry();
				registerCommandPaths(openApi, [ping] as never);
				const { paths } = await openApi.build({ title: 't', version: '1' });
				expect(Object.keys(paths ?? {})).toEqual(['/things/{thingId}/ping']);
			});

			it('and the rule itself refuses, naming its field', async () => {
				const command = defineCommand({ name: 'thing range', summary: 'A range', effect: 'read', input: INPUTS['a rule across its fields']!, run: async (_apis: null, value) => ({ ok: true as const, result: value }) });
				const refused = await new Hono().get('/x/:id', (c) => runRouted(c, command, null, { sent: queryOf(c), path: { id: c.req.param('id') } }, 200)).request('/x/1?from=3&to=2');
				expect(refused.status).toBe(400);
				expect(await said(refused)).toMatchObject([{ path: 'to', message: 'to comes after from' }]);
			});
		});

		it("never lets a body's id take the path's place, and refuses a body that is no object at its root", async () => {
			expect(await (await app.request('/x/1', { method: 'PATCH', body: JSON.stringify({ id: '2', name: 'n' }) })).json()).toEqual({ id: '1', name: 'n' });
			const list = await app.request('/x/1', { method: 'PATCH', body: '[1]' });
			expect(list.status).toBe(400);
			expect((await said(list))[0]).toMatchObject({ path: '' });
		});
	});

	it("answers an unknown route and a crash as Nest does", async () => {
		const app = appWith((c) => c.json({}));
		const unknown = await app.request('/nope');
		expect(unknown.status).toBe(404);
		expect(await unknown.json()).toEqual({ message: 'Cannot GET /nope', error: 'Not Found', statusCode: 404 });
		const withQuery = await app.request('/nope?x=1');
		expect(((await withQuery.json()) as { message: string }).message).toBe('Cannot GET /nope?x=1');
		const boom = await app.request('/boom');
		expect(boom.status).toBe(500);
		expect(await boom.json()).toEqual({ statusCode: 500, message: 'Internal server error' });
	});
});

const access = createGrantResolver({ source: 'config', grants: { owner: { 'task.read': ['tenant'] } }, defaultRole: null, tenants: false });

/** A port that reads who and where from two headers, and counts how often it was asked. */
function headerPort() {
	const asked: string[] = [];
	const port: RequesterPort = {
		resolve: async (request) => {
			asked.push(request.path);
			const userId = request.header('X-User');
			if (!userId) return { refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in' } };
			const tenantId = request.header('X-Workspace');
			return { requester: { userId, ...(tenantId ? { tenantId, roles: ['owner'] } : {}) } };
		},
	};
	return { port, asked };
}

const NOBODY_SIGNED_IN = {
	statusCode: 401,
	error: 'Unauthorized',
	code: 'unauthenticated',
	message: 'nobody is signed in, and this needs somebody who is: sign in, then try again',
};

describe('the step before every route that runs a command (WAYS-1)', () => {
	it('refuses before the route runs, and runs it as the requester otherwise', async () => {
		const { port } = headerPort();
		let ran = 0;
		const app = new Hono();
		app.get('/me', requesterStep(port, access), (c) => {
			ran += 1;
			const { grants, ...requester } = requireRequester();
			return c.json({ ...requester, holds: [...grants!.keys()] });
		});
		const refused = await app.request('/me');
		expect(refused.status).toBe(401);
		expect(await refused.json()).toEqual({ statusCode: 401, error: 'Unauthorized', code: 'unauthenticated', message: 'nobody is signed in: sign in' });
		expect(ran).toBe(0);
		const answered = await app.request('/me', { headers: { 'X-User': 'u', 'X-Workspace': 'w' } });
		expect(await answered.json()).toEqual({ userId: 'u', tenantId: 'w', roles: ['owner'], holds: ['task.read'] });
	});

	it('runs once per request, and never for a route nothing owns', async () => {
		const { port, asked } = headerPort();
		const step = requesterStep(port, access);
		const app = new Hono();
		// Both match GET /tasks/search: the first answers, so the second's step is not reached.
		app.get('/tasks/search', step, (c) => c.json({}));
		app.get('/tasks/:id', step, (c) => c.json({}));
		useNestFallbacks(app);
		expect((await app.request('/tasks/search', { headers: { 'X-User': 'u' } })).status).toBe(200);
		expect(asked).toEqual(['/tasks/search']);
		expect((await app.request('/nope')).status).toBe(404);
		// Nor is a path under a route's, or a route's with a verb it doesn't have.
		expect((await app.request('/tasks/a/b')).status).toBe(404);
		expect((await app.request('/tasks/search', { method: 'PUT' })).status).toBe(404);
		expect(asked).toHaveLength(1);
	});

	it('requests at once each keep their own requester', async () => {
		const app = new Hono();
		app.get('/who', requesterStep(headerPort().port, access), async (c) => {
			const before = tryGetRequester()?.tenantId;
			await new Promise((r) => setTimeout(r, Number(c.req.query('wait'))));
			return c.json([before, tryGetRequester()?.tenantId]);
		});
		const ask = async (workspace: string, wait: number) =>
			(await app.request(`/who?wait=${wait}`, { headers: { 'X-User': 'u', 'X-Workspace': workspace } })).json();
		expect(await Promise.all([ask('one', 20), ask('two', 5), ask('three', 10)])).toEqual([['one', 'one'], ['two', 'two'], ['three', 'three']]);
	});

	it('a crash in the port is a 500, not a way past it', async () => {
		let ran = false;
		const app = new Hono();
		app.get('/me', requesterStep({ resolve: async () => Promise.reject(new Error('the database is down')) }, access), (c) => {
			ran = true;
			return c.json({});
		});
		useNestFallbacks(app);
		expect((await app.request('/me')).status).toBe(500);
		expect(ran).toBe(false);
	});

	it('with no port every request is a 401, and no route runs', async () => {
		const app = new Hono();
		let ran = 0;
		app.all('/notes', requesterStep(null, access), (c) => c.json({ ran: ++ran }));
		for (const method of ['GET', 'POST']) {
			const refused = await app.request('/notes', { method, headers: { 'X-User': 'u' } });
			expect([refused.status, await refused.json()]).toEqual([401, NOBODY_SIGNED_IN]);
		}
		expect(ran).toBe(0);
	});

	it('a port that names nobody is refused too: a tenant and no more, or a blank name, is not somebody', async () => {
		let ran = 0;
		const app = new Hono();
		const nobody = Object.entries({ '/none': {}, '/tenant': { tenantId: 't' }, '/no-role': { roles: [] }, '/blank-role': { roles: [''] }, '/blank-user': { userId: ' ' } });
		for (const [path, requester] of nobody) app.get(path, requesterStep({ resolve: async () => ({ requester }) }, access), (c) => c.json({ ran: ++ran }));
		for (const [path] of nobody) {
			const refused = await app.request(path);
			expect([path, refused.status, await refused.json()]).toEqual([path, 401, NOBODY_SIGNED_IN]);
		}
		expect(ran).toBe(0);
	});

	it("looks up who is asking as the app itself, whoever's context the request started in", async () => {
		const as: unknown[] = [];
		const seen = () => void as.push(isTheAppItself(requireRequester()) ? 'the app itself' : requireRequester().userId);
		const port: RequesterPort = { resolve: async () => (seen(), { requester: { userId: 'u' } }) };
		const app = new Hono();
		app.get('/me', requesterStep(port, { ...access, withGrants: async (r) => (seen(), access.withGrants(r)) }), (c) => c.json({}));
		expect((await withRequester({ userId: 'somebody' }, async () => await app.request('/me'))).status).toBe(200);
		expect(as).toEqual(['the app itself', 'the app itself']);
	});

	it("a request that starts inside somebody else's context: refused, or its own requester; never them", async () => {
		let ran = 0;
		const app = new Hono();
		app.get('/me', requesterStep(headerPort().port, access), async (c) => {
			ran += 1;
			await new Promise((r) => setTimeout(r, 1));
			return c.json([tryGetRequester()?.userId, tryGetRequester()?.tenantId ?? null]);
		});
		app.get('/open', whoIsAsking(null, access), async (c) => {
			await new Promise((r) => setTimeout(r, 1));
			return c.json({ nobody: namesNobody(requireRequester()), tenantId: requireRequester().tenantId ?? null });
		});
		const inside = (path: string, headers = {}) =>
			withRequester({ userId: 'somebody', tenantId: 'theirs' }, async () => await app.request(path, { headers }));
		expect((await inside('/me')).status).toBe(401);
		expect(ran).toBe(0);
		expect(await (await inside('/me', { 'X-User': 'u' })).json()).toEqual(['u', null]);
		expect(await (await inside('/open')).json()).toEqual({ nobody: true, tenantId: null });
	});
});

describe('who is asking, on every request (ACCESS-2b-2)', () => {
	/** As `createApp` mounts them: the question, then a command's route; the author's own routes come after. */
	const served = (port: RequesterPort | null, grantsBy = access) => {
		const app = new Hono();
		app.use('*', whoIsAsking(port, grantsBy));
		app.get('/tasks', requesterStep(port ?? null, grantsBy), (c) => c.json([requireRequester().userId]));
		useNestFallbacks(app);
		app.get('/mine', (c) => c.json([requireRequester().userId ?? 'nobody', new Access<'task.read'>().allows('task.read')]));
		app.get('/needs', (c) => {
			new Access<'task.read'>().require('task.read');
			return c.json({});
		});
		app.get('/refuses', () => {
			throw new UnauthorizedError('sign in', { code: 'unauthenticated' });
		});
		app.get('/crashes', () => {
			throw new Error('boom');
		});
		return app;
	};
	const ada = { headers: { 'X-User': 'ada', 'X-Workspace': 'w' } };

	it("somebody the sign-in says has no roles gets none, never the app's default role: `[]` on a copy, and an untyped `null`; a blank tenant is a 400 that asks for one", async () => {
		const withDefault = createGrantResolver({ source: 'config', grants: { member: { 'task.read': ['tenant'] } }, defaultRole: 'member', tenants: true });
		const as = (requester: () => object) => {
			const app = served({ resolve: async () => ({ requester: requester() as RequesterContext }) }, withDefault);
			app.get('/tenant', (c) => c.json(getTenantId('TaskRepository')));
			return app;
		};
		const none = [() => ({ ...requireRequester(), userId: 'ada', roles: [] }), () => ({ ...requireRequester(), userId: 'ada', roles: null }), () => ({ userId: 'ada', roles: null })];
		for (const [i, requester] of none.entries()) expect([i, await (await as(requester).request('/mine')).json()]).toEqual([i, ['ada', false]]);
		const blank = as(() => ({ userId: 'ada', tenantId: ' ' }));
		expect(await (await blank.request('/mine')).json()).toEqual(['ada', true]);
		const refused = await blank.request('/tenant');
		expect([refused.status, await refused.json()]).toMatchObject([400, { code: 'workspace_required' }]);
	});

	it('a route the author mounts runs as whoever signed in, with their grants, or as nobody', async () => {
		const app = served(headerPort().port);
		expect(await (await app.request('/mine', ada)).json()).toEqual(['ada', true]);
		expect(await (await app.request('/mine')).json()).toEqual(['nobody', false]);
		expect((await app.request('/needs', ada)).status).toBe(200);
		expect((await app.request('/needs')).status).toBe(401);
	});

	it('with no port everybody is nobody: a 401 where a command runs or a way in answers, whatever they send, and a route the author mounts still runs', async () => {
		const app = served(null);
		mountWayIn(app, { path: '/way', prefix: '', handler: async (_request, _endpoint, who) => Response.json(await who()) });
		for (const path of ['/tasks', '/way']) {
			const refused = await app.request(path, ada);
			expect([path, refused.status, await refused.json()]).toEqual([path, 401, NOBODY_SIGNED_IN]);
		}
		expect(await (await app.request('/mine', ada)).json()).toEqual(['nobody', false]);
		expect((await app.request('/nope', ada)).status).toBe(404);
	});

	it("an error the runtime knows is its own status there, as on Nest; a crash is a 500", async () => {
		const app = served(headerPort().port);
		const refused = await app.request('/refuses');
		expect([refused.status, await refused.json()]).toEqual([401, { statusCode: 401, error: 'Unauthorized', code: 'unauthenticated', message: 'sign in' }]);
		const crashed = await app.request('/crashes');
		expect([crashed.status, await crashed.json()]).toEqual([500, { statusCode: 500, message: 'Internal server error' }]);
	});

	it('the port is asked once per request, its refusal answered on the routes that run a command alone', async () => {
		const { port, asked } = headerPort();
		const app = served(port);
		expect((await app.request('/tasks', ada)).status).toBe(200);
		expect((await app.request('/tasks')).status).toBe(401);
		expect((await app.request('/mine')).status).toBe(200);
		expect((await app.request('/nope')).status).toBe(404);
		expect(asked).toEqual(['/tasks', '/tasks', '/mine', '/nope']);
	});

	it("a requester that names nobody is nobody where a command runs, as it is to Nest's guard; a route of the app's own has what it says", async () => {
		const app = served({ resolve: async () => ({ requester: { tenantId: 'of-the-host', roles: [] } }) });
		app.get('/tenant', (c) => c.json(requireRequester().tenantId));
		expect(await (await app.request('/tenant')).json()).toBe('of-the-host');
		const refused = await app.request('/tasks');
		expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([401, 'unauthenticated']);
	});

	it("a connect route of the app's own refuses an admin who acts as somebody, said by the port or by a step after `requesterStep`", async () => {
		const made: unknown[] = [];
		const store = new MemoryOAuthStateStore();
		const counted = { ttlMs: store.ttlMs, generate: (record: Parameters<typeof store.generate>[0]) => (made.push(record), store.generate(record)), consume: (state: string) => store.consume(state) };
		const connect = async (c: Context) => {
			const { userId } = requireRequester();
			const { setCookie } = await startOAuthConnect(counted, { provider: 'crm', callbackUrl: 'https://app.example.test/auth/crm/callback', userId: userId! });
			return c.body(null, 302, { 'Set-Cookie': setCookie, Location: 'https://crm.example.test/authorize' });
		};
		const fromParts: MiddlewareHandler = (_c, next) => enterRequest({ userId: requireRequester().userId, tenantId: 'w' }, next);
		const asked = async (port: RequesterPort, actedBy?: string) => {
			const app = served(port);
			// What an app with identity writes, whose port is told a user's id alone.
			const says: MiddlewareHandler = (_c, next) => enterRequest({ ...requireRequester(), ...(actedBy ? { actedBy } : {}) }, next);
			app.get('/connect', requesterStep(port, access), says, fromParts, connect);
			const res = await app.request('/connect');
			return [res.status, res.headers.has('Set-Cookie'), res.status === 403 ? ((await res.json()) as { code: string }).code : null, made.length];
		};
		const as = (actedBy?: string): RequesterPort => ({ resolve: async () => ({ requester: { userId: 'ann', roles: ['member'], actedBy } }) });
		expect(await asked(as('admin'))).toEqual([403, false, 'acting_as_another', 0]);
		expect(await asked(as(), 'admin')).toEqual([403, false, 'acting_as_another', 0]);
		expect(await asked(as('ann'))).toEqual([302, true, null, 1]);
	});

	it('who is really there, once said, stays behind `requesterStep`; a request that arrives inside another one starts without it', async () => {
		const { port } = headerPort();
		const acts: MiddlewareHandler = (_c, next) => enterRequest({ ...requireRequester(), actedBy: 'an-admin' }, next);
		const says = (c: Context) => c.json([requireRequester().userId ?? 'nobody', requireRequester().actedBy ?? 'themselves']);
		const app = new Hono();
		app.use('*', whoIsAsking(port, access));
		app.get('/plain', says);
		app.get('/acts', acts, requesterStep(port, access), says);
		// The app calls itself in the middle of a request, once behind each step a request can arrive at.
		const alone = new Hono();
		alone.get('/step', requesterStep(port, access), says);
		alone.get('/none', whoIsAsking(null, access), says);
		app.get('/calls', acts, async (c) =>
			c.json(await Promise.all([app.request('/plain', ada), alone.request('/step', ada), alone.request('/none')].map(async (res) => (await res).json()))),
		);
		expect(await (await app.request('/acts', ada)).json()).toEqual(['ada', 'an-admin']);
		expect(await (await app.request('/calls', ada)).json()).toEqual([['ada', 'themselves'], ['ada', 'themselves'], ['nobody', 'themselves']]);
	});

	it('a step with a port of its own asks that one: what another port answered is not its answer', async () => {
		const app = served({ resolve: async () => ({ requester: { userId: 'ada' } }) });
		const refuses: RequesterPort = { resolve: async () => ({ refusal: { reason: 'unauthenticated', detail: 'no', instead: 'use a key' } }) };
		app.get('/keys', requesterStep(refuses, access), (c) => c.json({}));
		expect((await app.request('/keys')).status).toBe(401);
	});

	it('a step runs its route as who it says, whatever a step before it entered', async () => {
		const { port } = headerPort();
		const app = new Hono();
		app.use('*', whoIsAsking(port, access));
		app.use('*', (_c, next) => withRequester({ userId: 'somebody', scope: 'superuser' }, next));
		app.get('/tasks', requesterStep(port, access), (c) => c.json([requireRequester().userId, requireRequester().scope ?? 'user']));
		expect(await (await app.request('/tasks', ada)).json()).toEqual(['ada', 'user']);
	});

	it("a port that throws is a 500 where a command runs; elsewhere it is nobody. Logged, once, either way", async () => {
		const errors: unknown[] = [];
		const original = getLoggerFactory();
		const silent = () => {};
		setLoggerFactory(() => ({ debug: silent, log: silent, warn: silent, error: (message) => void errors.push(message) }));
		try {
			const app = served({ resolve: async () => Promise.reject(new Error('the database is down')) });
			expect((await app.request('/tasks')).status).toBe(500);
			expect(errors.splice(0)).toEqual([expect.stringContaining('GET /tasks crashed: Error: the database is down\n')]);
			expect(await (await app.request('/mine')).json()).toEqual(['nobody', false]);
			expect(errors).toEqual([expect.stringMatching(/^GET \/mine ran as nobody, .*: Error: the database is down\n/)]);
		} finally {
			setLoggerFactory(original);
		}
	});

	describe('a sign-in whose look-up is refused (ACCESS-2c-2)', () => {
		const logged: unknown[] = [];
		const original = getLoggerFactory();
		beforeEach(() => {
			logged.length = 0;
			const note = (level: string) => (message: string) => void logged.push([level, message.split('\n')[0]]);
			setLoggerFactory(() => ({ debug: () => {}, log: () => {}, warn: note('warn'), error: note('error') }));
		});
		afterEach(() => setLoggerFactory(original));

		/** As a generated service asks: the look-up runs as `system`, which holds nothing here. */
		const ungranted: RequesterPort = { resolve: async () => (new Access<'api_key.read'>().require('api_key.read'), { requester: { userId: 'ada' } }) };
		const CAUSE = "this needs the permission api_key.read, which the role system doesn't have";
		const warning = (route: string) => ['warn', expect.stringMatching(new RegExp(`^${route}: nobody is signed in.*: ForbiddenError: ${CAUSE}`))];

		it('because `system` lacks a permission: one warning a request that names the route and the permission, and the answers as they were', async () => {
			const app = served(ungranted);
			mountWayIn(app, { path: '/way', prefix: '', handler: async (_request, _endpoint, who) => Response.json(await who()) });
			for (const path of ['/tasks', '/way']) {
				const refused = await app.request(`${path}?key=sk_live_1`, ada);
				expect([path, refused.status, await refused.json()]).toMatchObject([path, 403, { code: 'not_granted', permission: 'api_key.read' }]);
				expect(logged.splice(0)).toEqual([warning(`GET ${path}`)]);
			}
			expect(await (await app.request('/mine', ada)).json()).toEqual(['nobody', false]);
			expect(logged.splice(0)).toEqual([warning('GET /mine')]);
			expect((await app.request('/needs', ada)).status).toBe(401);
			expect(logged.splice(0)).toEqual([warning('GET /needs')]);
			expect((await app.request('/nope', { ...ada, method: 'POST' })).status).toBe(404);
			expect(logged).toEqual([warning('POST /nope')]);
		});

		it('behind a step that asks by itself, as a live feed is: the same warning, once', async () => {
			const app = new Hono();
			app.get('/feed', requesterStep(ungranted, access), (c) => c.json({}));
			expect((await app.request('/feed', ada)).status).toBe(403);
			expect(logged).toEqual([warning('GET /feed')]);
		});

		it('by the port, on purpose: nothing is logged', async () => {
			const refusals: RequesterPort['resolve'][] = [
				...(['unauthenticated', 'not-a-member', 'bad-workspace'] as const).map((reason) => async () => ({ refusal: { reason, detail: 'no', instead: 'ask' } })),
				...[new UnauthorizedError('no'), new ForbiddenError('no', { code: 'suspended' }), new BadRequestError('no')].map((err) => () => Promise.reject(err)),
			];
			const statuses: number[] = [];
			for (const resolve of refusals) {
				const app = served({ resolve });
				statuses.push((await app.request('/tasks', ada)).status);
				expect((await app.request('/mine', ada)).status).toBe(200);
			}
			expect(statuses).toEqual([401, 403, 400, 401, 403, 400]);
			expect(logged).toEqual([]);
		});
	});
});

describe('the routes of the commands that carry their own (WAYS-1)', () => {
	const LIMITS = { name: 40, slug: 12 };
	const setup = (source: 'header' | 'path') => {
		const fake = fakeWorkspaces();
		const commands = workspaceCommandsFor({ source: WORKSPACE_SOURCES[source](), limits: LIMITS });
		const app = new Hono();
		app.route('/', commandRoutes(commands as never, { service: fake.service }, requesterStep(headerPort().port, access)));
		useNestFallbacks(app);
		const call = async (method: string, path: string, who: string | null, body?: unknown) => {
			const res = await app.request(path, {
				method,
				headers: { 'content-type': 'application/json', ...(who ? { 'X-User': who, 'X-Workspace': W } : {}) },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
			const text = await res.text();
			return { status: res.status, body: text === '' ? null : JSON.parse(text) };
		};
		return { ...fake, call };
	};

	it('with nobody to ask who is asking, each is a 401 and none runs', async () => {
		const fake = fakeWorkspaces();
		const commands = workspaceCommandsFor({ source: WORKSPACE_SOURCES.header(), limits: LIMITS });
		const app = new Hono();
		app.route('/', commandRoutes(commands as never, new Proxy({}, { get: () => { throw new Error('a command ran'); } }) as never, requesterStep(null, access)));
		for (const { http } of commands) {
			const refused = await app.request(http.path.replace(':userId', B), { method: http.verb });
			expect([http.path, refused.status, await refused.json()]).toEqual([http.path, 401, NOBODY_SIGNED_IN]);
		}
		expect(fake.memberships).toEqual([]);
	});

	it('binds the path and the body as each command says, and answers with its status', async () => {
		const { call, memberships } = setup('header');
		expect(await call('POST', '/workspaces', A, { name: 'Acme', slug: 'acme' })).toMatchObject({ status: 201, body: { role: 'owner' } });
		expect(await call('GET', '/workspaces/mine', A)).toMatchObject({ status: 200, body: [{ role: 'owner' }] });
		expect((await call('POST', '/memberships', A, { userId: B, role: 'member' })).status).toBe(201);
		// The path names whose role changes, and a body that names another is refused, not overruled (HTTP-1).
		expect(await call('PATCH', `/memberships/${B}`, A, { userId: A, role: 'admin' })).toMatchObject({
			status: 400,
			body: { issues: [{ message: "Unknown 'userId'. This request takes role." }] },
		});
		expect(await call('PATCH', `/memberships/${B}`, A, { role: 'admin' })).toMatchObject({ status: 200, body: { userId: B, role: 'admin' } });
		expect(await call('DELETE', `/memberships/${B}`, A)).toEqual({ status: 204, body: null });
		expect(memberships.map((m) => m.userId)).toEqual([A]);
	});

	it('what needs no workspace answers whoever is signed in, whichever they name; everything else is refused', async () => {
		const fake = fakeWorkspaces();
		const commands = workspaceCommandsFor({ source: WORKSPACE_SOURCES.header(), limits: LIMITS });
		let said: RequesterOutcome;
		const port: RequesterPort = { resolve: async () => said };
		const app = new Hono();
		app.use('*', whoIsAsking(port, access));
		app.route('/', commandRoutes(commands as never, { service: fake.service }, requesterStep(port, access)));
		const call = (method: string, path: string, body?: object) =>
			app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) });
		const refusal = { reason: 'not-a-member', detail: 'no', instead: 'ask' } as const;
		const every = async () => {
			const out: unknown[] = [];
			for (const { http } of commands) {
				const res = await call(http.verb, http.path.replace(':userId', B), http.path === '/workspaces' ? { name: 'New', slug: 'new' } : http.verb === 'GET' || http.verb === 'DELETE' ? undefined : { userId: B, role: 'member' });
				out.push([`${http.verb} ${http.path}`, res.status]);
			}
			return out;
		};
		said = { refusal, signedInAs: A };
		expect(await every()).toEqual([
			['POST /workspaces', 201],
			['GET /workspaces/mine', 200],
			['POST /memberships', 403],
			['PATCH /memberships/:userId', 403],
			['DELETE /memberships/:userId', 403],
			['GET /memberships', 403],
			['GET /users/me', 200],
		]);
		// The same where what they named is no id: the three don't look at it, and the others answer what is wrong with it.
		said = { refusal: { ...refusal, reason: 'bad-workspace' }, signedInAs: A };
		expect((await every()).map((one) => (one as unknown[])[1])).toEqual([201, 200, 400, 400, 400, 400, 200]);
		// The port didn't say who is signed in, or nobody is: refused, all of them.
		said = { refusal };
		expect((await every()).map((one) => (one as unknown[])[1])).toEqual([403, 403, 403, 403, 403, 403, 403]);
		for (const signedInAs of [undefined, A]) {
			said = { refusal: { ...refusal, reason: 'unauthenticated' }, signedInAs };
			expect((await every()).map((one) => (one as unknown[])[1])).toEqual([401, 401, 401, 401, 401, 401, 401]);
		}
		// Words that name nobody are nobody.
		for (const signedInAs of [' ', '__system__']) {
			said = { refusal, signedInAs };
			expect((await every()).map((one) => (one as unknown[])[1])).toEqual([403, 403, 403, 403, 403, 403, 403]);
		}
	});

	it('is behind the step, and refuses bad input with the issue naming the field', async () => {
		const { call, memberships } = setup('header');
		expect((await call('POST', '/workspaces', null, { name: 'Acme', slug: 'acme' })).status).toBe(401);
		expect(memberships).toEqual([]);
		expect(await call('PATCH', '/memberships/nope', A, { role: 'admin' })).toMatchObject({ status: 400, body: { issues: [{ path: 'userId' }] } });
	});

	it('documents each from the command: its path, its own fields as the body, and no second description', async () => {
		const openApi = new OpenApiRegistry();
		registerCommandPaths(openApi, workspaceCommandsFor({ source: WORKSPACE_SOURCES.path(), limits: LIMITS }) as never);
		const document = await openApi.build({ title: 't', version: '1' });
		expect(Object.entries(document.paths).flatMap(([p, ops]) => Object.entries(ops).map(([m, op]) => `${m} ${p} ${op.operationId}`))).toEqual([
			'post /workspaces workspaceCreate',
			'get /workspaces/mine workspaceListMine',
			'post /w/{workspaceId}/memberships membershipAdd',
			'get /w/{workspaceId}/memberships membershipList',
			'patch /w/{workspaceId}/memberships/{userId} membershipChangeRole',
			'delete /w/{workspaceId}/memberships/{userId} membershipRemove',
			'get /users/me userMe',
		]);
		const change = document.paths['/w/{workspaceId}/memberships/{userId}']!['patch']!;
		expect((change.parameters as { name: string }[]).map((p) => p.name)).toEqual(['workspaceId', 'userId']);
		expect(change.requestBody).toMatchObject({ content: { 'application/json': { schema: { $ref: '#/components/schemas/MembershipChangeRoleInput' } } } });
		expect(document.components.schemas['MembershipChangeRoleInput']).toMatchObject({
			properties: { role: { enum: ['owner', 'admin', 'member'] } },
			required: ['role'],
		});
		expect(document.components.schemas['WorkspaceCreateInput']).toMatchObject({ properties: { slug: { maxLength: 12 } } });
	});

	it('a prefix is part of every path registered under it, with its parameter; none leaves the registry as it is', () => {
		const openApi = new OpenApiRegistry();
		expect(pathsUnder('', openApi)).toBe(openApi);
		const seen: unknown[] = [];
		pathsUnder('/w/:workspaceId', { registerPath: (...args) => void seen.push(args) }).registerPath('/tasks/{id}', 'get', { parameters: [{ name: 'id' }] });
		expect(seen).toEqual([
			['/w/{workspaceId}/tasks/{id}', 'get', { parameters: [{ name: 'workspaceId', in: 'path', required: true, schema: { type: 'string' } }, { name: 'id' }] }],
		]);
	});
});

describe('a body nobody reads to its end', () => {
	const piece = `4000\r\n${'x'.repeat(0x4000)}\r\n`;
	const REQUESTS = {
		'over the limit, in pieces, never ended': { status: 413, sent: `POST /nowhere HTTP/1.1\r\nHost: app\r\nTransfer-Encoding: chunked\r\n\r\n${piece.repeat(8)}` },
		'half of a small one, from somebody not signed in': { status: 401, sent: 'POST /signed-in-only HTTP/1.1\r\nHost: app\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"a":' },
	};
	const APPS = { 'as init writes it': [], 'with something around fetch': ['wrapped'] };
	for (const [app, args] of Object.entries(APPS)) {
		for (const [body, { status, sent }] of Object.entries(REQUESTS)) {
			it.concurrent(`does not stop an app on node-server, ${app}: ${body}`, async () => {
				const child = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures/serve-on-node-server.ts'), ...args], { stdout: 'pipe', stderr: 'ignore' });
				try {
					const { value } = await child.stdout.getReader().read();
					const port = Number(/port (\d+)/.exec(new TextDecoder().decode(value))![1]);
					const socket = connect(port, '127.0.0.1');
					const answer = new Promise<string>((resolve) => socket.once('data', (data) => resolve(String(data))));
					const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
					socket.on('error', () => undefined);
					socket.write(sent);
					expect(await answer).toStartWith(`HTTP/1.1 ${status}`);
					// node-server gives such a body half a second, then ends the connection.
					await closed;
					await Bun.sleep(100);
					expect(child.exitCode).toBeNull();
					expect(await (await fetch(`http://127.0.0.1:${port}/ok`)).text()).toBe('ok');
				} finally {
					child.kill();
					await child.exited;
				}
			});
		}
	}
});

it('hands on every name of a query as a key of its own, `__proto__` too', async () => {
	const app = new Hono();
	app.get('/q', (c) => c.json(Object.entries(queryOf(c))));
	expect(await (await app.request('/q?__proto__=3&a=1&a=2')).json()).toEqual([['__proto__', '3'], ['a', ['1', '2']]]);
});
