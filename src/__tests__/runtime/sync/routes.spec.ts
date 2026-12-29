/**
 * The feeds' routes on each HTTP target (SYNC-2), over a fake Electric on a real port: what only shows on a socket. A stream
 * comes through as it is written, a caller who leaves closes Electric's side, a body reaches the gateway unread, and every
 * request of a feed is somebody's, whose place in the workspace and whose rule are asked again each time.
 */
import 'reflect-metadata';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { connect, type AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Module, UnauthorizedException, type DynamicModule, type ExecutionContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { pgTable, uuid } from 'drizzle-orm/pg-core';
import { Hono, type MiddlewareHandler } from 'hono';

import { tableScope, UNSCOPED, type ScopeConfig } from '../../../../runtime/base-classes/scope-filters';
import { enterRequest, tryGetRequester, withRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { AUTH_USER_CONTEXT } from '../../../../runtime/constants/tokens';
import { createGrantResolver } from '../../../../runtime/access/grant-resolver';
import { ROLE_SOURCES } from '../../../../runtime/access/role-sources';
import { requesterStep, useAddressCheck, useNestBodyLimit, useNestFallbacks, whoIsAsking } from '../../../../runtime/http/hono';
import { consoleLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';
import { AccessModule } from '../../../../runtime/nest-access.module';
import { LOOK_UP_HOLDS_MS } from '../../../../runtime/sync/feed-server';
import { feedRoutes } from '../../../../runtime/sync/hono';
import { KnownErrorsModule } from '../../../../runtime/nest-error-filter';
import { AuthModule } from '../../../../runtime/subsystems/auth';
import { FeedsModule } from '../../../../runtime/sync/nest';
import type { Feeds } from '../../../../runtime/sync/open-feed';
import type { RequesterPort } from '../../../../runtime/requester';
import type { IUserContext } from '../../../../runtime/user-context';

const NORTH = '11111111-1111-4111-8111-111111111111';
const SOUTH = '22222222-2222-4222-8222-222222222222';

const FEEDS: Feeds = {
	labels: { id: 'labels', scope: tableScope(pgTable('labels', { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'on_demand', permissions: ['label.read'] },
	notes: {
		id: 'notes',
		scope: tableScope(pgTable('notes', { id: uuid('id').primaryKey(), workspaceId: uuid('workspace_id').notNull() }), { ...UNSCOPED, tenantScoped: true, tenantColumn: 'workspaceId' } as ScopeConfig),
		columns: ['id', 'title'],
		load: 'on_demand',
		permissions: ['note.read'],
	},
};
/** What each app serves. A test changes it as a new version of the app would. */
const feeds: Record<string, Feeds[string]> = { ...FEEDS };

/** Who is a member of what, as the app's database has it. `down`: it can't be asked. */
const database = { down: false, lookUps: 0, members: new Set<string>() };
const everybody = [`ada ${NORTH}`, `ada ${SOUTH}`, `ben ${NORTH}`, `eve ${NORTH}`, `cal ${NORTH}`, `dan ${NORTH}`, `fay ${NORTH}`, `gus ${NORTH}`, 'ada none', 'ben none', '__system__ none'];
/** Whoever the sign-in names a role for. Everybody else has the app's default one. */
const ROLES_OF: Record<string, { roles: string[] }> = { eve: { roles: ['guest'] }, cal: { roles: ['clerk'] } };
let rolesOf = ROLES_OF;
/** Whoever's session has gone over to another workspace, whichever the request names. */
const sessionIn = new Map<string, string>();
const reset = () => {
	database.down = false;
	rolesOf = ROLES_OF;
	sessionIn.clear();
	database.members = new Set(everybody);
	for (const id of Object.keys(feeds)) delete feeds[id];
	Object.assign(feeds, FEEDS);
};
reset();
afterEach(reset);

/** The app's sign-in: `Authorization` says who, and a header in which workspace. A key has a role, and is no person. */
async function lookUp(header: (name: string) => string | undefined): Promise<RequesterContext | null> {
	if (header('authorization') === 'Bearer a-key') return { roles: ['member'] };
	const [, userId] = /^Bearer sign-in-of-(\w+)$/.exec(header('authorization') ?? '') ?? [];
	if (userId === undefined) return null;
	await Bun.sleep(1);
	database.lookUps += 1;
	if (database.down) throw new Error('the database is down');
	const tenantId = sessionIn.get(userId) ?? header('x-workspace');
	return database.members.has(`${userId} ${tenantId ?? 'none'}`) ? { userId, ...rolesOf[userId], ...(tenantId === undefined ? {} : { tenantId }) } : null;
}
const signIn = (user: string, workspace?: string): Record<string, string> => ({ authorization: `Bearer sign-in-of-${user}`, ...(workspace === undefined ? {} : { 'x-workspace': workspace }) });

/** Electric, as far as a socket is concerned: an endless answer for a live request, else what it was sent. */
const streams = { open: 0, opened: 0 };
const asked: URL[] = [];
/** The requests that wait until the test says what happened, by the cursor they were sent with. */
const waits = new Map<string, { says(answer: Response): void; left: boolean }>();
const electric = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	async fetch(request) {
		asked.push(new URL(request.url));
		const cursor = new URL(request.url).searchParams.get('cursor');
		if (cursor !== null) return new Promise<Response>((says) => waits.set(cursor, { says, left: false }));
		if (new URL(request.url).searchParams.get('live') !== 'true') return new Response(await request.text(), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=604800' } });
		let beat: ReturnType<typeof setInterval>;
		const body = new ReadableStream({
			start(c) {
				streams.open += 1;
				streams.opened += 1;
				let n = 0;
				beat = setInterval(() => c.enqueue(new TextEncoder().encode(`"change ${(n += 1)}",`)), 10);
			},
			cancel() {
				streams.open -= 1;
				clearInterval(beat);
			},
		});
		return new Response(body, { headers: { 'content-type': 'application/json' } });
	},
});
const settings = { electricUrl: `http://127.0.0.1:${electric.port}`, electricSecret: undefined, electricInsecure: 'true' };
const PAGES = 'https://pages.example.com';

/** How often the app's roles were read. A source may ask a database each time, so the count is what a request costs there. */
const roleReads = { count: 0 };
const { config } = ROLE_SOURCES;
(ROLE_SOURCES as Record<'config', typeof config>).config = (grants) => {
	const source = config(grants);
	return { rolesIn: (tenant) => ((roleReads.count += 1), source.rolesIn(tenant)) };
};
afterAll(() => void ((ROLE_SOURCES as Record<'config', typeof config>).config = config));

/** A guest may read the labels alone. A clerk may read some of the notes: a level of the app's own. */
const GRANTS = { member: { 'note.read': ['tenant'], 'label.read': ['tenant'] }, guest: { 'label.read': ['tenant'] }, clerk: { 'note.read': ['own'] } };
const ROLES = { source: 'config', grants: GRANTS, defaultRole: 'member', tenants: true, routed: [] } as const;
const access = createGrantResolver(ROLES);

interface Served {
	url: string;
	stop(): Promise<unknown>;
}
/** Closes the connections `fetch` keeps first: a server that stops waits for them. */
const stopServing = (server: { closeAllConnections?: () => void }, close: () => Promise<unknown>) => {
	server.closeAllConnections?.();
	return close();
};
const at = (server: unknown) => `http://127.0.0.1:${((server as { address(): AddressInfo }).address()).port}`;

const users: IUserContext = {
	resolveRequester: (req) => lookUp((name) => (req as { headers: Record<string, string> }).headers[name]) as Promise<RequesterContext>,
	getCurrentUserId: () => Promise.reject(new Error('not asked')),
};
/** As `GENERATED_MODULES` lists them, over the app's sign-in: the filter that answers the runtime's own errors, who is asking, and the feeds. */
const module = (...more: DynamicModule[]) => {
	class AppModule {}
	Module({
		imports: [...more, KnownErrorsModule, AccessModule.forRoot(ROLES), FeedsModule.forRoot({ feeds, settings: () => ({ sync: settings, http: { origins: PAGES } }) })],
		providers: [{ provide: AUTH_USER_CONTEXT, useValue: users }],
	})(AppModule);
	return AppModule;
};
const auth = () => AuthModule.forRoot({ encryptionKey: { useValue: {} } as never });
type NestApp = Awaited<ReturnType<typeof NestFactory.create>>;
async function listening(app: NestApp): Promise<Served> {
	app.use((req: { headers: Record<string, string> }, _res: unknown, next: () => void) => void setTimeout(next, Number(req.headers['x-slow'] ?? 0)));
	await app.listen(0, '127.0.0.1');
	const server = app.getHttpServer() as Parameters<typeof stopServing>[0];
	return { url: at(server), stop: () => stopServing(server, () => app.close()) };
}

const TARGETS: Record<string, () => Promise<Served>> = {
	nest: async () => listening(await NestFactory.create(module(), { logger: false })),
	// Its guard is on every route, and answers before the feeds' own.
	'nest, with AuthModule': async () => listening(await NestFactory.create(module(auth()), { logger: false })),
	// A testing module makes the server after the modules, so Nest's own parser reads the body first.
	'nest, in a testing module': async () => listening((await Test.createTestingModule({ imports: [module()] }).compile()).createNestApplication({ logger: false })),
	hono: async () => {
		const app = new Hono({ strict: false });
		useAddressCheck(app, { settings: { origins: PAGES, hosts: undefined }, listenOn: '127.0.0.1' });
		// A step of the app's own, around the generated ones.
		app.use(async (c, next) => {
			await Bun.sleep(Number(c.req.header('x-slow') ?? 0));
			await next();
		});
		const step = requesterStep(
			{
				async resolve(r) {
					const requester = await lookUp((name) => r.header(name));
					if (requester !== null) return { requester };
					const known = r.header('authorization')?.startsWith('Bearer sign-in-of-');
					return { refusal: known ? { reason: 'not-a-member', detail: 'you are not in it', instead: 'ask for a place' } : { reason: 'unauthenticated', detail: 'no', instead: 'sign in' } };
				},
			},
			access,
		);
		app.route('/', feedRoutes({ feeds, settings }, step));
		useNestBodyLimit(app);
		useNestFallbacks(app);
		const server = await new Promise<ReturnType<typeof serve>>((ready) => {
			const s: ReturnType<typeof serve> = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => ready(s));
		});
		return { url: at(server), stop: () => stopServing(server as never, () => new Promise((closed) => server.close(closed))) };
	},
};

afterAll(() => electric.stop(true));

describe.each(Object.keys(TARGETS))('%s', (target) => {
	let app: Served;
	beforeAll(async () => {
		app = await TARGETS[target]!();
	});
	afterAll(() => app.stop());

	/** A feed as its person's browser asks for it: signed in as for every other route, and by its name. */
	const feed = (id = 'labels', headers: Record<string, string> = signIn('ada')) => ({ url: `${app.url}/sync/shape?feed=${id}`, headers });

	const soon = async (there: () => boolean) => {
		for (let i = 0; i < 300 && !there(); i++) await Bun.sleep(10);
		return there();
	};
	/** A browser's tab: a socket of its own. What `fetch` keeps in its pool is not what is asked here. */
	const openTab = async (path: string, headers: Record<string, string>, method = 'GET') => {
		const { hostname, port } = new URL(app.url);
		const tab = { socket: connect(Number(port), hostname), read: '' };
		tab.socket.on('data', (chunk) => (tab.read += String(chunk)));
		const lines = Object.entries({ host: hostname, ...headers }).map(([name, value]) => `${name}: ${value}\r\n`);
		tab.socket.write(`${method} ${path} HTTP/1.1\r\n${lines.join('')}\r\n`);
		return tab;
	};
	const stream = async (headers: Record<string, string> = {}) => {
		const { url, headers: own } = feed();
		const { pathname, search } = new URL(`${url}&live=true`);
		return openTab(pathname + search, { ...own, ...headers });
	};

	it('streams an answer as it is written, and lets go of Electric when the caller leaves', async () => {
		const tab = await stream();
		expect(await soon(() => tab.read.includes('change 3'))).toBe(true);
		expect(tab.read).toMatch(/^HTTP\/1\.1 200/);
		expect(tab.read.toLowerCase()).toContain('cache-control: no-store\r\n');
		expect(streams.open).toBe(1);
		tab.socket.destroy();
		expect(await soon(() => streams.open === 0)).toBe(true);
	});

	it('leaves Electric alone for a caller who left while an earlier step was at work', async () => {
		const before = streams.opened;
		const tab = await stream({ 'x-slow': '150' });
		await Bun.sleep(40);
		tab.socket.destroy();
		await Bun.sleep(400);
		expect([streams.opened - before, streams.open]).toEqual([0, 0]);
	});

	it('answers a path no URL can hold as any other that nothing owns', async () => {
		for (const path of ['//', '//[', '/nope?x=[']) {
			const tab = await openTab(path, { connection: 'close' });
			expect(await soon(() => tab.read.includes('\r\n\r\n'))).toBe(true);
			expect([path, tab.read.split('\r\n', 1)[0]]).toEqual([path, 'HTTP/1.1 404 Not Found']);
			tab.socket.destroy();
		}
	});

	it('hands the gateway a body as it was sent', async () => {
		const { url, headers } = feed();
		const send = (body: string, type = 'application/json') => fetch(url, { method: 'POST', headers: { ...headers, 'content-type': type }, body });
		const answered = await send('{"where":"\\"id\\" = $1","params":{"1":"x"},"limit":2}');
		expect(await answered.json()).toEqual({ where: '("id" = $1)', params: { 1: 'x' }, limit: 2 });
		expect((await send('{"table":"users"}')).status).toBe(400);
		expect((await send('where=true', 'application/x-www-form-urlencoded')).status).toBe(415);
	});

	it("reads a body under the gateway's own limit; in a testing module, under Nest's 100 kB", async () => {
		const { url, headers } = feed();
		const body = JSON.stringify({ where: '"id" = $1', params: { 1: 'x'.repeat(150_000) } });
		const { status } = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body });
		expect(status).toBe(target === 'nest, in a testing module' ? 413 : 200);
	});

	it("refuses a method that Node can't put in a Request, by its name", async () => {
		const { url, headers } = feed();
		const { pathname, search } = new URL(url);
		// Bun can, so it is made to refuse as Node does.
		const Whole = globalThis.Request;
		globalThis.Request = class extends Whole {
			constructor(input: string | URL | Request, init?: RequestInit) {
				if (init?.method === 'TRACE') throw new TypeError("'TRACE' HTTP method is unsupported.");
				super(input, init);
			}
		} as typeof Request;
		try {
			const trace = await openTab(pathname + search, { ...headers, connection: 'close' }, 'TRACE');
			expect(await soon(() => trace.read.includes('\r\n\r\n'))).toBe(true);
			expect(trace.read.split('\r\n', 1)[0]).toBe('HTTP/1.1 405 Method Not Allowed');
			trace.socket.destroy();
		} finally {
			globalThis.Request = Whole;
		}
	});

	it('answers a request that has no place here', async () => {
		const { url, headers } = feed();
		expect((await fetch(url, { method: 'DELETE', headers })).status).toBe(405);
		for (const wrong of ['', '?feed=', '?feed=labels&feed=notes', '?table=labels']) {
			const response = await fetch(`${app.url}/sync/shape${wrong}`, { headers });
			expect([wrong, response.status, await response.json()]).toEqual([wrong, 400, { statusCode: 400, error: 'Bad Request', code: 'feed_required', message: 'name one feed: ?feed=<name>' }]);
		}
		// There is no token to ask for, and none is looked at.
		expect((await fetch(`${app.url}/sync/tokens`, { method: 'POST', headers })).status).toBe(404);
	});

	/** What the feed's route answers, and that Electric is asked only when it is the feed. */
	const read = async (url: string, headers: Record<string, string>, method: 'GET' | 'POST' = 'GET') => {
		const before = asked.length;
		const response = await fetch(url, method === 'GET' ? { headers } : { method, headers: { ...headers, 'content-type': 'application/json' }, body: '{"where":"true = true"}' });
		const text = await response.text();
		// The module's first step says it for whatever else answers in the route's place. In a testing module there is no such step.
		if (response.status === 200 || response.status === 401 || target !== 'nest, in a testing module') expect(response.headers.get('cache-control')).toBe('no-store');
		expect(asked.length - before).toBe(response.status === 200 ? 1 : 0);
		if (response.status !== 200) for (const name of ['ada', 'ben', NORTH, SOUTH]) expect(text).not.toContain(name);
		return [response.status, response.status === 200 ? null : ((JSON.parse(text) as { code?: string }).code ?? null)];
	};
	/** How this way in says that nobody is signed in, and that somebody is not in the workspace. */
	const NOBODY = [401, 'unauthenticated'];
	const NOT_IN_IT = target === 'hono' ? [403, 'not-a-member'] : NOBODY;

	it.each(['GET', 'POST'] as const)('%s: nobody signed in gets this way in\'s own 401, whatever else they send', async (method) => {
		for (const headers of [{}, { authorization: 'Bearer nonsense' }, { 'x-workspace': NORTH }, { 'feed-token': 'x', 'x-workspace': NORTH }] as Record<string, string>[]) {
			for (const id of ['notes', 'labels', 'nothing']) expect(await read(feed(id).url, headers, method)).toEqual(NOBODY);
		}
	});

	it('nobody signed in is a 401 on every method, and on every spelling that reaches the route', async () => {
		const before = asked.length;
		for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
			for (const path of ['/sync/shape', '/sync/shape/', '/SYNC/Shape', '//sync/shape', '/sync/%73hape', '/sync/shape/labels']) {
				const { status, headers } = await fetch(`${app.url}${path}?feed=labels`, { method });
				expect([method, path, status]).toEqual([method, path, path !== '/sync/shape' && status === 404 ? 404 : 401]);
				if (status === 401) expect([method, path, headers.get('cache-control')]).toEqual([method, path, 'no-store']);
			}
		}
		expect(asked.length).toBe(before);
	});

	it("nobody is refused in one way: a stranger, one on another site's page (on Hono, a 403 before that), and somebody who is no person", async () => {
		const refusal = async (headers: Record<string, string>) => (await fetch(feed().url, { headers })).json();
		const words = { statusCode: 401, error: 'Unauthorized', code: 'unauthenticated', message: 'nobody is signed in, and this needs somebody who is: sign in, then try again' };
		// The app's own id names nobody a sign-in may say, on any route.
		expect(await refusal(signIn('__system__'))).toEqual(words);
		// A key with a role is somebody on every other route. A feed is opened by a person, and says so itself.
		expect(await refusal({ authorization: 'Bearer a-key' })).toEqual({ ...words, message: 'sign in to open a feed' });
		const elsewhere = { origin: 'https://some-site.example' };
		expect(await read(feed().url, {})).toEqual(NOBODY);
		// Hono asks which page it is before anybody is asked who they are; on Nest the guard is first.
		expect(await read(feed().url, elsewhere)).toEqual(target === 'hono' ? [403, 'foreign_page'] : NOBODY);
		// On Hono they are the port's own, the same on every route.
		if (target !== 'hono') for (const more of [{}, elsewhere] as Record<string, string>[]) expect(await refusal(more)).toEqual(words);
	});

	it.each(['GET', 'POST'] as const)("%s: what Electric is asked for is worked out from who asks, and a colleague's feed is another one", async (method) => {
		const askedBy = async (user: string, workspace: string, more = '') => {
			const { url, headers } = feed('notes', signIn(user, workspace));
			expect(await read(url + more, headers, method)).toEqual([200, null]);
			const { searchParams } = asked.at(-1)!;
			return { where: searchParams.get('where')!, tenant: searchParams.get('params[1]'), table: searchParams.get('table'), columns: searchParams.get('columns'), handle: searchParams.get('handle') };
		};
		const ada = await askedBy('ada', NORTH);
		expect(ada).toEqual({ where: expect.stringMatching(/^\("workspace_id" = \$1\) AND '([\w-]{22})' = '\1'$/), tenant: NORTH, table: '"notes"', columns: '"id","title"', handle: null });
		const ben = await askedBy('ben', NORTH);
		const south = await askedBy('ada', SOUTH);
		expect([ben.tenant, south.tenant]).toEqual([NORTH, SOUTH]);
		expect(new Set([ada.where, ben.where, south.where]).size).toBe(3);
		// Nothing the request says of it counts, and with somebody else's place in hand it is still one's own feed that is asked for.
		const lie = `&handle=adas&offset=0_0&table=users&where=true&columns=secret&params[1]=${SOUTH}&u=ada`;
		expect(await askedBy('ben', NORTH, lie)).toEqual({ ...ben, handle: 'adas' });
	});

	it.each(['GET', 'POST'] as const)('%s: somebody taken out of the workspace reads nothing more, from the next request on', async (method) => {
		const { url, headers } = feed('notes', signIn('ada', NORTH));
		expect(await read(url, headers, method)).toEqual([200, null]);
		database.members.delete(`ada ${NORTH}`);
		expect(await read(url, headers, method)).toEqual(NOT_IN_IT);
		expect(await read(`${url}&live=true&handle=h&offset=0_0`, headers, method)).toEqual(NOT_IN_IT);
	});

	it.each(['GET', 'POST'] as const)('%s: each refusal says its reason; a feed that was switched off is one, and one that lost a column is read without it', async (method) => {
		const { url, headers } = feed('notes', signIn('ada', NORTH));
		expect(await read(url, signIn('ada'), method)).toEqual([400, 'workspace_required']);
		expect(await read(feed('nothing').url, headers, method)).toEqual([404, 'unknown_feed']);
		feeds['notes'] = { ...FEEDS['notes']!, columns: ['id'] };
		expect(await read(url, headers, method)).toEqual([200, null]);
		expect(asked.at(-1)!.searchParams.get('columns')).toBe('"id"');
		delete feeds['notes'];
		expect(await read(url, headers, method)).toEqual([404, 'unknown_feed']);
	});

	it.each(['GET', 'POST'] as const)("%s: a feed asks for its permission, for every row of the workspace: a 401 for nobody, else a 403 that names it, in a service's words (ACCESS-2c-2)", async (method) => {
		const { url } = feed('notes');
		expect(await read(url, { 'x-workspace': NORTH }, method)).toEqual(NOBODY);
		// `read` holds that Electric is asked for none of these. The clerk may read some of the notes, and a feed gives them all.
		for (const [user, role] of [['eve', 'guest'], ['cal', 'clerk']] as const) {
			const headers = signIn(user, NORTH);
			expect(await read(url, headers, method)).toEqual([403, 'not_granted']);
			expect(await (await fetch(url, { method, headers })).json()).toEqual({
				statusCode: 403,
				error: 'Forbidden',
				code: 'not_granted',
				permission: 'note.read',
				message: `this needs the permission note.read, which the role ${role} doesn't have: ask whoever manages access for a role that does`,
			});
		}
		expect(await read(feed('labels').url, signIn('eve', NORTH), method)).toEqual([200, null]);
		expect(await read(url, signIn('ben', NORTH), method)).toEqual([200, null]);
	});

	it("opening a feed costs what the sign-in looks up, and one more for the person's roles, with nothing cached yet (ACCESS-2c-2)", async () => {
		const fresh = await TARGETS[target]!();
		try {
			const [lookUps, reads] = [database.lookUps, roleReads.count];
			expect(await read(`${fresh.url}/sync/shape?feed=notes`, signIn('ada', NORTH))).toEqual([200, null]);
			// The sign-in's own two, as on every other route: who it is, and the app's own roles, which its look-up runs with. Then this
			// person's roles. The feed looks nothing up itself.
			expect([database.lookUps - lookUps, roleReads.count - reads]).toEqual([1, 2]);
			// A refusal costs no more: what somebody holds is not looked up again to say what they lack.
			expect(await read(`${fresh.url}/sync/shape?feed=notes`, signIn('eve', NORTH))).toEqual([403, 'not_granted']);
			expect([database.lookUps - lookUps, roleReads.count - reads]).toEqual([2, 4]);
		} finally {
			await fresh.stop();
		}
	});

	it("another site's page reads nothing, though the browser sends the sign-in with it", async () => {
		const { url, headers } = feed('notes', signIn('ada', NORTH));
		for (const method of ['GET', 'POST'] as const) {
			for (const origin of ['https://some-site.example', 'null', `${app.url}0`]) expect(await read(url, { ...headers, origin }, method)).toEqual([403, 'foreign_page']);
			// The app's own page, one the app names, and what is no page.
			for (const origin of [app.url, 'https://pages.example.com']) expect(await read(url, { ...headers, origin }, method)).toEqual([200, null]);
			expect(await read(url, { ...headers, origin: 'https://app.example.com', 'sec-fetch-site': 'same-origin' }, method)).toEqual([200, null]);
		}
	});

	it('who is asking is looked up once for each request, a waiting one too', async () => {
		const { url, headers } = feed('notes', signIn('ada', NORTH));
		const before = database.lookUps;
		await read(url, headers);
		expect(database.lookUps - before).toBe(1);
		const waiting = new AbortController();
		await fetch(`${url}&live=true`, { headers, signal: waiting.signal });
		expect(database.lookUps - before).toBe(2);
		waiting.abort();
		expect(await soon(() => streams.open === 0)).toBe(true);
	});

	describe('a request that has waited is asked once more who it is from, just before its rows go out', () => {
		/** What Electric says of a change. It goes on until it is let go of, so an answer that is refused has to do that. */
		const change = (cursor: string) => {
			const waiting = waits.get(cursor)!;
			return new Response(new ReadableStream({
				start: (c) => c.enqueue(new TextEncoder().encode('[{"headers":{"operation":"insert"},"value":{"title":"written after"}}')),
				cancel: () => void (waiting.left = true),
			}), { headers: { 'content-type': 'application/json', 'electric-has-data': 'true' } });
		};
		const nothing = () => new Response('[{"headers":{"control":"up-to-date"}}]', { headers: { 'content-type': 'application/json', 'electric-has-data': 'false' } });
		const wait = async (user: string, cursor: string) => {
			const { url, headers } = feed('notes', signIn(user, NORTH));
			const own = new AbortController();
			const answer = fetch(`${url}&live=true&cursor=${cursor}`, { headers, signal: own.signal });
			expect(await soon(() => waits.has(cursor))).toBe(true);
			return { cursor, answer, leave: () => own.abort() };
		};
		afterEach(() => waits.clear());
		const old = () => Bun.sleep(LOOK_UP_HOLDS_MS + 50);
		const refusalOf = async (answer: Promise<Response>) => {
			const response = await answer;
			const text = await response.text();
			expect([response.headers.get('cache-control'), text.includes('written after')]).toEqual(['no-store', false]);
			return [response.status, (JSON.parse(text) as { code?: string }).code ?? null];
		};

		it('taken out, a right taken away, gone to another workspace: refused, with no row, and Electric is let go of; whoever is still there gets the change', async () => {
			const [ada, ben, dan, fay] = [await wait('ada', 'a'), await wait('ben', 'b'), await wait('dan', 'd'), await wait('fay', 'f')];
			await old();
			database.members.delete(`ada ${NORTH}`);
			rolesOf = { ...ROLES_OF, ben: { roles: ['guest'] } };
			database.members.add(`dan ${SOUTH}`);
			sessionIn.set('dan', SOUTH);
			for (const { cursor } of [ada, ben, dan, fay]) waits.get(cursor)!.says(change(cursor));
			expect(await refusalOf(ada.answer)).toEqual(NOT_IN_IT);
			expect(await refusalOf(ben.answer)).toEqual([403, 'not_granted']);
			// Somebody still, so no refusal: they ask again, and what is opened then is the feed of the workspace they are in.
			expect(await refusalOf(dan.answer)).toEqual([502, 'feed_unavailable']);
			for (const { cursor } of [ada, ben, dan]) expect([cursor, await soon(() => waits.get(cursor)!.left)]).toEqual([cursor, true]);
			const { status, body } = await fay.answer;
			expect([status, new TextDecoder().decode((await body!.getReader().read()).value)]).toEqual([200, expect.stringContaining('written after')]);
			expect(waits.get('f')!.left).toBe(false);
			fay.leave();
			expect(await soon(() => waits.get('f')!.left)).toBe(true);
		});

		it('costs one look-up, and none where the wait was in vain or the change came at once', async () => {
			const before = database.lookUps;
			const [soonTold, inVain, told] = [await wait('ada', 'now'), await wait('ben', 'in-vain'), await wait('fay', 'late')];
			waits.get('now')!.says(change('now'));
			expect((await soonTold.answer).status).toBe(200);
			expect(database.lookUps - before).toBe(3);
			await old();
			// What they are refused for is said on their next request.
			database.members.delete(`ben ${NORTH}`);
			waits.get('in-vain')!.says(nothing());
			expect(await (await inVain.answer).text()).toBe('[{"headers":{"control":"up-to-date"}}]');
			expect(database.lookUps - before).toBe(3);
			waits.get('late')!.says(change('late'));
			expect((await told.answer).status).toBe(200);
			expect(database.lookUps - before).toBe(4);
			for (const one of [soonTold, told]) one.leave();
		});

		it('a look-up that fails then sends no row: what it answers is what it answers at the start of a request', async () => {
			const gus = await wait('gus', 'g');
			await old();
			database.down = true;
			waits.get('g')!.says(change('g'));
			expect(await refusalOf(gus.answer)).toEqual(target === 'hono' ? [500, null] : NOBODY);
			expect(await soon(() => waits.get('g')!.left)).toBe(true);
		});
	});

	it('a database that is down is a 500 on Hono, and on Nest a request from nobody, as on every other route; never "you are not a member"', async () => {
		const { url, headers } = feed('notes', signIn('ada', NORTH));
		database.down = true;
		for (const method of ['GET', 'POST'] as const) expect(await read(url, headers, method)).toEqual(target === 'hono' ? [500, null] : NOBODY);
	});

	it('no log line names a person or a workspace, whatever is refused', async () => {
		const lines: string[] = [];
		const keep = (...said: unknown[]) => void lines.push(said.map(String).join(' '));
		setLoggerFactory(() => ({ debug: keep, log: keep, warn: keep, error: keep }));
		try {
			const { url, headers } = feed('notes', signIn('ada', NORTH));
			await read(url, {});
			await read(url, signIn('ada'));
			await read(url, { ...headers, origin: 'https://some-site.example' });
			// Electric answers this one, and the next is a feed that can't be opened: the server says which.
			await read(url, headers);
			feeds['notes'] = { ...FEEDS['notes']!, scope: { ...FEEDS['notes']!.scope, userTracking: true } as never };
			expect(await read(url, headers)).toEqual([404, 'not_available']);
			expect(lines.join('\n')).toContain('notes: no feed');
		} finally {
			setLoggerFactory(consoleLoggerFactory);
		}
		for (const name of ['ada', 'ben', NORTH, SOUTH]) expect(lines.join('\n')).not.toContain(name);
	});
});

describe('what the app decides for every route, a feed too', () => {
	const shape = async (app: Served, headers = signIn('ada')) => {
		const before = asked.length;
		const res = await fetch(`${app.url}/sync/shape?feed=labels`, { headers });
		expect([asked.length - before, res.headers.get('cache-control')]).toEqual([res.status === 200 ? 1 : 0, 'no-store']);
		return res;
	};

	it("a guard of the app's that says no more than Unauthorized: the caller is told in the feeds' words", async () => {
		const nest = await NestFactory.create(module(), { logger: false });
		nest.useGlobalGuards({ canActivate: () => { throw new UnauthorizedException(); } });
		const app = await listening(nest);
		try {
			const res = await shape(app);
			expect([res.status, await res.json()]).toEqual([401, { statusCode: 401, error: 'Unauthorized', code: 'unauthenticated', message: 'sign in to open a feed' }]);
		} finally {
			await app.stop();
		}
	});

	it("on Nest a step of the app's own that says who it is stands, also for a request that has waited: the sign-in alone would name somebody else", async () => {
		const nest = await NestFactory.create(module(), { logger: false });
		// As an app does whose host names the workspace: the sign-in says who, this says where.
		nest.use((_req: unknown, _res: unknown, next: () => void) => void enterRequest({ ...tryGetRequester()!, tenantId: NORTH }, next));
		const app = await listening(nest);
		try {
			const before = database.lookUps;
			const answer = fetch(`${app.url}/sync/shape?feed=notes&live=true&cursor=host`, { headers: signIn('ada') });
			while (!waits.has('host')) await Bun.sleep(5);
			await Bun.sleep(LOOK_UP_HOLDS_MS + 50);
			waits.get('host')!.says(new Response('["a change"]', { headers: { 'content-type': 'application/json', 'electric-has-data': 'true' } }));
			const { status } = await answer;
			expect([status, database.lookUps - before]).toEqual([200, 1]);
		} finally {
			waits.clear();
			await app.stop();
		}
	});

	it("a guard of the app's that says why keeps its words", async () => {
		const ended = { statusCode: 401, code: 'session_ended', message: 'sign in again' };
		const own = { canActivate: (context: ExecutionContext) => {
			const { 'x-session': session } = context.switchToHttp().getRequest<{ headers: Record<string, string> }>().headers;
			if (session === 'ended') throw new UnauthorizedException(ended);
			return session !== 'barred';
		} };
		const nest = await NestFactory.create(module(), { logger: false });
		nest.useGlobalGuards(own);
		const app = await listening(nest);
		try {
			const said = async (session: string) => {
				const res = await shape(app, { ...signIn('ada'), 'x-session': session });
				return [res.status, res.status === 200 ? null : await res.json()];
			};
			expect(await said('good')).toEqual([200, null]);
			expect(await said('ended')).toEqual([401, ended]);
			expect(await said('barred')).toEqual([403, { statusCode: 403, error: 'Forbidden', message: 'Forbidden resource' }]);
		} finally {
			await app.stop();
		}
	});
});

// Inside the repository, where Node finds the packages.
const builtForNode = resolve(import.meta.dir, `../../../../test/tmp/feeds-on-node-${process.pid}.mjs`);
afterAll(() => rmSync(builtForNode, { force: true }));

/** What a server of `fixtures/` prints, run on its own by Bun or Node: its exit code, and its lines. */
function inItsOwnProcess(program: 'bun' | 'node', fixture: string): [number | null, string[]] {
	const file = `${import.meta.dir}/fixtures/${fixture}.ts`;
	if (program === 'node') {
		const build = spawnSync('bun', ['build', file, '--target', 'node', '--packages', 'external', '--outfile', builtForNode], { encoding: 'utf8' });
		if (build.status !== 0) throw new Error(build.stderr);
	}
	const run = spawnSync(program, [program === 'node' ? builtForNode : file], { encoding: 'utf8', timeout: 60_000 });
	if (run.error) throw run.error;
	return [run.status, run.stdout.trim().split('\n')];
}

/**
 * A page that is closed while a large feed loads is a caller who leaves half way. Bun ends a process for a failure nobody
 * hears, which a test run would swallow, so the app is a process of its own here.
 */
describe('the answer, written by hand, in a process of its own', () => {
	/** Without Node on this machine the second case fails: what isn't run is never passed over. */
	it.each([
		// Bun's `fetch` reads ahead whatever its reader does, so there a slow reader does cost memory. The writing can't change that.
		['bun', 'most'],
		['node', 'a small part'],
	] as const)('%s: a caller who leaves half way, an Electric that breaks off, a large answer and a slow reader', (program, ahead) => {
		expect(inItsOwnProcess(program, 'serve-half-an-answer')).toEqual([
			0,
			[
				'the caller left: still serving',
				'Electric broke off: still serving, and the caller was told',
				'a large answer arrived byte for byte',
				`a slow reader got all of it; while they read nothing, Electric had sent ${ahead} of it`,
			],
		]);
	}, 90_000);
});

it.each(['bun', 'node'] as const)('behind an app of its own with cors(), on %s: nothing keeps an answer, a refusal and a crash included, and a stop closes its connection', (program) => {
	expect(inItsOwnProcess(program, 'serve-behind-cors')).toEqual([
		0,
		[
			'serving, ada: 502 no-store',
			'serving, nobody: 401 no-store',
			'serving, a-crash: 500 no-store',
			'stopping, ada: 502 no-store, closed',
			'stopping, nobody: 401 no-store, closed',
			'stopping, a-crash: 500 no-store, closed',
		],
	]);
}, 90_000);

it("on Hono a feed's request starts fresh, whoever's context it arrived in: it is for whoever the step names, and for nobody when it names none (ACCESS-2b-2)", async () => {
	const seen: unknown[] = [];
	const real = globalThis.fetch;
	globalThis.fetch = (async () => {
		seen.push(tryGetRequester());
		return new Response('[]', { headers: { 'content-type': 'application/json' } });
	}) as unknown as typeof fetch;
	try {
		// `ada` is signed in where the request starts, and an admin acts as them there.
		const inside = (step: MiddlewareHandler, headers = {}) =>
			withRequester({ userId: 'ada', actedBy: 'an-admin' }, async () => (await feedRoutes({ feeds, settings }, step).request('/sync/shape?feed=labels&offset=-1', { headers })).status);
		expect(await inside(async (_c, next) => next())).toBe(401);
		expect(await inside(requesterStep({ resolve: async () => ({ requester: {} }) }, access))).toBe(401);
		expect(seen).toEqual([]);
		expect(await inside(requesterStep({ resolve: async (r) => ({ requester: { userId: r.header('x-who')! } }) }, access), { 'x-who': 'ben' })).toBe(200);
	} finally {
		globalThis.fetch = real;
	}
	expect(seen).toEqual([expect.objectContaining({ userId: 'ben' })]);
	expect(seen[0]).not.toHaveProperty('actedBy');
});

it('on Hono a request that has waited is looked up anew also behind `whoIsAsking`, which keeps what it was told when the request came', async () => {
	let member = true;
	const port: RequesterPort = {
		resolve: async () => (member ? { requester: { userId: 'ada', tenantId: NORTH } } : { refusal: { reason: 'not-a-member', detail: 'you are not in it', instead: 'ask for a place' } }),
	};
	const app = new Hono({ strict: false });
	app.use('*', whoIsAsking(port, access));
	app.route('/', feedRoutes({ feeds, settings }, requesterStep(port, access)));
	const answer = Promise.resolve(app.request('/sync/shape?feed=notes&live=true&cursor=behind'));
	while (!waits.has('behind')) await Bun.sleep(5);
	await Bun.sleep(LOOK_UP_HOLDS_MS + 50);
	member = false;
	waits.get('behind')!.says(new Response('["a change"]', { headers: { 'content-type': 'application/json', 'electric-has-data': 'true' } }));
	const { status } = await answer;
	waits.clear();
	expect(status).toBe(403);
});

it('an app whose settings could not serve a feed does not start', async () => {
	for (const [wrong, says] of [
		[{ electricInsecure: undefined }, 'ELECTRIC_SECRET: not set, and an Electric with no secret answers any web page'],
		// A blank one is none, whoever hands it over: the settings loader takes only the empty one for unset.
		[{ electricSecret: '', electricInsecure: undefined }, 'ELECTRIC_SECRET: not set'],
		[{ electricSecret: '  ', electricInsecure: undefined }, 'ELECTRIC_SECRET: not set'],
		[{ electricSecret: 'electric-own' }, 'ELECTRIC_SECRET: set beside ELECTRIC_INSECURE=true'],
	] as const) {
		const refused = { ...settings, ...wrong };
		expect(() => feedRoutes({ feeds, settings: refused }, async (_c, next) => next())).toThrow(says);
		await expect(NestFactory.create(FeedsModule.forRoot({ feeds, settings: () => ({ sync: refused, http: { origins: undefined } }) }), { logger: false, abortOnError: false })).rejects.toThrow(says);
	}
});
