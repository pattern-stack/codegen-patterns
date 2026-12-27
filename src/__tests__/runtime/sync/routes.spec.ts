/**
 * The feeds' routes on each HTTP target (SYNC-2), over a fake Electric on a real port: what only shows on a socket. A stream
 * comes through as it is written, a caller who leaves closes Electric's side, and a body reaches the gateway unread.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { connect, type AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { pgTable, uuid } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';

import { tableScope, UNSCOPED } from '../../../../runtime/base-classes/scope-filters';
import { withRequester } from '../../../../runtime/base-classes/tenant-context';
import { createGrantResolver } from '../../../../runtime/access/grant-resolver';
import { requesterStep, useNestBodyLimit } from '../../../../runtime/http/hono';
import { feedRoutes } from '../../../../runtime/sync/hono';
import { KnownErrorsModule } from '../../../../runtime/nest-error-filter';
import { AuthModule } from '../../../../runtime/subsystems/auth';
import { FeedsModule } from '../../../../runtime/sync/nest';
import type { Feeds } from '../../../../runtime/sync/tokens';

const FEEDS = {
	labels: { id: 'labels', scope: tableScope(pgTable('labels', { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'on_demand', permissions: ['label.read'] },
} as const satisfies Feeds;

/** Electric, as far as a socket is concerned: an endless event stream for a live request, else what it was sent. */
const streams = { open: 0, opened: 0 };
const electric = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	async fetch(request) {
		if (new URL(request.url).searchParams.get('live') !== 'true') return new Response(await request.text(), { headers: { 'content-type': 'application/json' } });
		let beat: ReturnType<typeof setInterval>;
		const body = new ReadableStream({
			start(c) {
				streams.open += 1;
				streams.opened += 1;
				let n = 0;
				beat = setInterval(() => c.enqueue(new TextEncoder().encode(`data: ${(n += 1)}\n\n`)), 10);
			},
			cancel() {
				streams.open -= 1;
				clearInterval(beat);
			},
		});
		return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
	},
});
const settings = { electricUrl: `http://127.0.0.1:${electric.port}`, electricSecret: undefined, tokenSecret: 'a-secret-of-thirty-two-bytes-or-more' };

const access = createGrantResolver({ source: 'config', grants: {}, defaultRole: null });

interface Served {
	url: string;
	stop(): Promise<unknown>;
}
const at = (server: unknown) => `http://127.0.0.1:${((server as { address(): AddressInfo }).address()).port}`;

/** As `GENERATED_MODULES` lists them: the filter that answers the runtime's own errors, and the feeds. */
const module = (...more: DynamicModule[]) => {
	class AppModule {}
	Module({ imports: [...more, KnownErrorsModule, FeedsModule.forRoot({ feeds: FEEDS, settings: () => settings })] })(AppModule);
	return AppModule;
};
type NestApp = Awaited<ReturnType<typeof NestFactory.create>>;
async function listening(app: NestApp): Promise<Served> {
	app.use((req: { headers: Record<string, string> }, _res: unknown, next: () => void) => void setTimeout(next, Number(req.headers['x-slow'] ?? 0)));
	app.use((req: { headers: Record<string, string> }, _res: unknown, next: () => void) => (req.headers['x-user'] ? void withRequester({ userId: req.headers['x-user'] }, next) : next()));
	await app.listen(0, '127.0.0.1');
	return { url: at(app.getHttpServer()), stop: () => app.close() };
}

const TARGETS: Record<string, () => Promise<Served>> = {
	nest: async () => listening(await NestFactory.create(module(), { logger: false })),
	// Its guard is on every route: the gateway's checks a token, not who is signed in.
	'nest, with AuthModule': async () => listening(await NestFactory.create(module(AuthModule.forRoot({ encryptionKey: { useValue: {} } as never })), { logger: false })),
	// A testing module makes the server after the modules, so Nest's own parser reads the body first.
	'nest, in a testing module': async () => listening((await Test.createTestingModule({ imports: [module()] }).compile()).createNestApplication({ logger: false })),
	hono: async () => {
		const app = new Hono({ strict: false });
		// A step of the app's own, around the generated ones.
		app.use(async (c, next) => {
			await Bun.sleep(Number(c.req.header('x-slow') ?? 0));
			await next();
		});
		const routes = feedRoutes({ feeds: FEEDS, settings });
		app.route('/', routes.gateway);
		useNestBodyLimit(app);
		app.route('/', routes.tokens(requesterStep({ resolve: async (r) => (r.header('x-user') ? { requester: { userId: r.header('x-user')! } } : { refusal: { reason: 'unauthenticated', detail: 'no', instead: 'sign in' } }) }, access)));
		const server = await new Promise<ReturnType<typeof serve>>((ready) => {
			const s: ReturnType<typeof serve> = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => ready(s));
		});
		return { url: at(server), stop: () => {
				// Else it waits for the connections `fetch` keeps.
				(server as { closeAllConnections?: () => void }).closeAllConnections?.();
				return new Promise((closed) => server.close(closed));
			} };
	},
};

afterAll(() => electric.stop(true));

describe.each(Object.keys(TARGETS))('%s', (target) => {
	let app: Served;
	beforeAll(async () => {
		app = await TARGETS[target]!();
	});
	afterAll(() => app.stop());

	const feed = async () => {
		const minted = await fetch(`${app.url}/sync/tokens`, { method: 'POST', headers: { 'x-user': 'ada', 'content-type': 'application/json' }, body: '{"feeds":["labels"]}' });
		expect(minted.status).toBe(200);
		const { token, url } = ((await minted.json()) as { tokens: { labels: { token: string; url: string } } }).tokens.labels;
		return { url: `${app.url}${url}`, headers: { authorization: `Bearer ${token}` } };
	};

	const soon = async (there: () => boolean) => {
		for (let i = 0; i < 300 && !there(); i++) await Bun.sleep(10);
		return there();
	};
	/** A browser's tab: a socket of its own. What `fetch` keeps in its pool is not what is asked here. */
	const openTab = async (path: string, headers: Record<string, string>) => {
		const { hostname, port } = new URL(app.url);
		const tab = { socket: connect(Number(port), hostname), read: '' };
		tab.socket.on('data', (chunk) => (tab.read += String(chunk)));
		const lines = Object.entries({ host: hostname, ...headers }).map(([name, value]) => `${name}: ${value}\r\n`);
		tab.socket.write(`GET ${path} HTTP/1.1\r\n${lines.join('')}\r\n`);
		return tab;
	};
	const stream = async (headers: Record<string, string> = {}) => {
		const { url, headers: token } = await feed();
		const { pathname, search } = new URL(`${url}&live=true&live_sse=true`);
		return openTab(pathname + search, { ...token, ...headers });
	};

	it('streams events as they are written, and lets go of Electric when the caller leaves', async () => {
		const tab = await stream();
		expect(await soon(() => tab.read.includes('data: 3'))).toBe(true);
		expect(tab.read).toMatch(/^HTTP\/1\.1 200/);
		expect(tab.read.toLowerCase()).toContain('content-type: text/event-stream');
		expect(tab.read.toLowerCase()).toContain('cache-control: no-store, no-transform');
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
		const { url, headers } = await feed();
		const send = (body: string, type = 'application/json') => fetch(url, { method: 'POST', headers: { ...headers, 'content-type': type }, body });
		const answered = await send('{"where":"\\"id\\" = $1","params":{"1":"x"},"limit":2}');
		expect(await answered.json()).toEqual({ where: '("id" = $1)', params: { 1: 'x' }, limit: 2 });
		expect((await send('{"table":"users"}')).status).toBe(400);
		expect((await send('where=true', 'application/x-www-form-urlencoded')).status).toBe(415);
	});

	it("reads a body under the gateway's own limit; in a testing module, under Nest's 100 kB", async () => {
		const { url, headers } = await feed();
		const body = JSON.stringify({ where: '"id" = $1', params: { 1: 'x'.repeat(150_000) } });
		const { status } = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body });
		expect(status).toBe(target === 'nest, in a testing module' ? 413 : 200);
	});

	it('answers a request that has no place here', async () => {
		const { url, headers } = await feed();
		expect((await fetch(url, { method: 'DELETE', headers })).status).toBe(405);
		expect((await fetch(url)).status).toBe(401);
		const nobody = await fetch(`${app.url}/sync/tokens`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"feeds":["labels"]}' });
		expect(nobody.status).toBe(401);
		// The caller is told in the body every other route of the app answers with.
		// With `AuthModule` its guard answers first, with Nest's own body.
		if (target !== 'nest, with AuthModule') expect(await nobody.json()).toMatchObject({ statusCode: 401, error: 'Unauthorized', code: 'unauthenticated' });
		expect((await fetch(`${app.url}/sync/tokens`)).status).toBe(404);
	});
});

it('an app whose settings could not serve a feed does not start', async () => {
	const short = { ...settings, tokenSecret: 'short' };
	expect(() => feedRoutes({ feeds: FEEDS, settings: short })).toThrow('expected at least 32 bytes');
	await expect(NestFactory.create(FeedsModule.forRoot({ feeds: FEEDS, settings: () => short }), { logger: false, abortOnError: false })).rejects.toThrow('expected at least 32 bytes');
});
