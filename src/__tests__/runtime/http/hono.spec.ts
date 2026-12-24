/**
 * `runtime/http/hono.ts` (H-1b): the answers a Hono route and app send, each the Nest target's.
 */
import { connect } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import {
	answer,
	badId,
	bindInput,
	BODY_LIMIT_BYTES,
	commandRoutes,
	jsonBody,
	mountWayIn,
	nestOpenApiDocument,
	noRequesterStep,
	pathsUnder,
	queryOf,
	registerCommandPaths,
	requesterStep,
	useNestBodyLimit,
	useNestFallbacks,
} from '../../../../runtime/http/hono';
import { createGrantResolver } from '../../../../runtime/access';
import { requireRequester, tryGetRequester, withRequester } from '../../../../runtime/base-classes/tenant-context';
import { refusalOf } from '../../../../runtime/commands';
import { NotFoundError } from '../../../../runtime/errors';
import { factsOf, type RequesterPort } from '../../../../runtime/requester';
import { OpenApiRegistry } from '../../../../runtime/shared/openapi';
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
		mountWayIn(app, { path: '/way', prefix: '/w/:workspaceId', handler: async (request) => new Response(factsOf(request).path) });
		// The router takes this to the workspace's mount, so who is asking must be asked about that workspace too.
		expect(await (await app.request('/%77/one%FF/way/contacts.find')).text()).toBe('/w/one%FF/way/contacts.find');
	});

	it("reaches MCP's own handler with its body whole, on Bun's server, after a wait for who is asking", async () => {
		const mcp = createMcpHandler(() => {
			const server = new Server({ name: 'test', version: '0' }, { capabilities: { tools: {} } });
			server.setRequestHandler('tools/list', async () => ({ tools: [] }));
			return server;
		});
		const app = new Hono();
		useNestBodyLimit(app);
		mountWayIn(app, {
			path: '/mcp',
			prefix: '',
			handler: async (request) => {
				await Bun.sleep(5);
				return mcp.fetch(request);
			},
		});
		const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
		try {
			const answer = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
			});
			expect([answer.status, await answer.text()]).toEqual([200, expect.stringContaining('"tools":[]')]);
		} finally {
			await server.stop(true);
		}
	});

	it('still refuses a body over the limit, and hands on what else the request had', async () => {
		const app = new Hono();
		useNestBodyLimit(app);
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
		expect(await (await post('{"a":1}')).json()).toEqual({ body: {} });
		// Only application/json is parsed (a charset is fine), as body-parser's default type.
		expect(await (await post('{"a":1}', 'application/json; charset=utf-8')).json()).toEqual({ body: { a: 1 } });
		expect(await (await post('{"a":1}', 'application/vnd.x+json')).json()).toEqual({ body: {} });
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

	it('binds the path and query onto an object body, and leaves any other body as it is', () => {
		expect(bindInput({ a: 1 }, { id: 'x' })).toEqual({ a: 1, id: 'x' });
		expect(bindInput([1], { id: 'x' })).toEqual([1]);
		expect(bindInput('s', { id: 'x' })).toBe('s');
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

	it('with no port, an app whose rows depend on who is asking refuses to start; any other runs as before', async () => {
		expect(() => noRequesterStep(['task', 'note'])).toThrow(/task, note depends on who is asking[^]*subsystem install identity[^]*createApp\(app, \{ requester \}\)/);
		// SYNC-2: nor does one that serves live feeds, though none of its rows depends on it.
		expect(() => noRequesterStep([], ['labels'])).toThrow(/only someone signed in may open a live feed, and it has labels[^]*createApp\(app, \{ requester \}\)/);
		const app = new Hono();
		app.get('/open', noRequesterStep([]), (c) => c.json({ requester: tryGetRequester() ?? null }));
		expect(await (await app.request('/open')).json()).toEqual({ requester: null });
	});

	it("looks up who is asking as nobody, whoever's context the request started in", async () => {
		const as: unknown[] = [];
		const seen = () => void as.push(tryGetRequester()?.userId ?? 'nobody');
		const port: RequesterPort = { resolve: async () => (seen(), { requester: { userId: 'u' } }) };
		const app = new Hono();
		app.get('/me', requesterStep(port, { ...access, withGrants: async (r) => (seen(), access.withGrants(r)) }), (c) => c.json({}));
		expect((await withRequester({ userId: 'somebody' }, async () => await app.request('/me'))).status).toBe(200);
		expect(as).toEqual(['nobody', 'nobody']);
	});

	it("a request that starts inside somebody else's context: refused, its own requester, or nobody; never them", async () => {
		let ran = 0;
		const app = new Hono();
		app.get('/me', requesterStep(headerPort().port, access), async (c) => {
			ran += 1;
			await new Promise((r) => setTimeout(r, 1));
			return c.json([tryGetRequester()?.userId, tryGetRequester()?.tenantId ?? null]);
		});
		app.get('/open', noRequesterStep([]), async (c) => {
			await new Promise((r) => setTimeout(r, 1));
			return c.json({ requester: tryGetRequester() ?? null });
		});
		const inside = (path: string, headers = {}) =>
			withRequester({ userId: 'somebody', tenantId: 'theirs' }, async () => await app.request(path, { headers }));
		expect((await inside('/me')).status).toBe(401);
		expect(ran).toBe(0);
		expect(await (await inside('/me', { 'X-User': 'u' })).json()).toEqual(['u', null]);
		expect(await (await inside('/open')).json()).toEqual({ requester: null });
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

	it('binds the path and the body as each command says, and answers with its status', async () => {
		const { call, memberships } = setup('header');
		expect(await call('POST', '/workspaces', A, { name: 'Acme', slug: 'acme' })).toMatchObject({ status: 201, body: { role: 'owner' } });
		expect(await call('GET', '/workspaces/mine', A)).toMatchObject({ status: 200, body: [{ role: 'owner' }] });
		expect((await call('POST', '/memberships', A, { userId: B, role: 'member' })).status).toBe(201);
		// The path names whose role changes, whatever the body says.
		expect(await call('PATCH', `/memberships/${B}`, A, { userId: A, role: 'admin' })).toMatchObject({ status: 200, body: { userId: B, role: 'admin' } });
		expect(await call('DELETE', `/memberships/${B}`, A)).toEqual({ status: 200, body: null });
		expect(memberships.map((m) => m.userId)).toEqual([A]);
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
			'patch /w/{workspaceId}/memberships/{userId} membershipChangeRole',
			'delete /w/{workspaceId}/memberships/{userId} membershipRemove',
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
