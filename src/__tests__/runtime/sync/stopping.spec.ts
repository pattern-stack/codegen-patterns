/**
 * A stop ends what a Hono app's live feeds wait for, and nothing Electric has begun to answer (`createApp`'s `stopping`,
 * HONO-2): over a made-up Electric on a real port, under `@hono/node-server`.
 */
import { afterAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { getEventListeners } from 'node:events';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { pgTable, uuid } from 'drizzle-orm/pg-core';

import { createGrantResolver } from '../../../../runtime/access/grant-resolver';
import { tableScope, UNSCOPED } from '../../../../runtime/base-classes/scope-filters';
import { requesterStep } from '../../../../runtime/http/hono';
import { createShapeGateway } from '../../../../runtime/sync/gateway';
import { feedRoutes } from '../../../../runtime/sync/hono';
import type { Feeds } from '../../../../runtime/sync/open-feed';

const FEEDS: Feeds = {
	labels: { id: 'labels', scope: tableScope(pgTable('labels', { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'on_demand', permissions: ['label.read'] },
};

/**
 * Electric, as a stop meets it. A live request is held with no answer at all; with `halfway` it has sent its headers and half of
 * its body, and `finishes` has each such answer send the rest; anything else is answered at once. `ended` counts the held ones
 * that were let go.
 */
const held = { asked: 0, ended: 0, halfway: false, finishes: [] as (() => void)[] };
const electric = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	idleTimeout: 30,
	fetch(request) {
		if (new URL(request.url).searchParams.get('live') !== 'true') return Response.json([]);
		held.asked += 1;
		request.signal.addEventListener('abort', () => (held.ended += 1));
		if (!held.halfway) return new Promise<Response>(() => undefined);
		const half = new ReadableStream({
			start: (c) => {
				c.enqueue(new TextEncoder().encode('["half",'));
				held.finishes.push(() => {
					c.enqueue(new TextEncoder().encode('"and the rest"]'));
					c.close();
				});
			},
		});
		return new Response(half, { headers: { 'content-type': 'application/json' } });
	},
});
afterAll(() => electric.stop(true));
beforeEach(() => Object.assign(held, { asked: 0, ended: 0, halfway: false, finishes: [] }));

async function served() {
	const stopping = new AbortController();
	const app = new Hono({ strict: false });
	const step = requesterStep({ resolve: async () => ({ requester: { userId: 'ada' } }) }, createGrantResolver({ source: 'config', grants: { reader: { 'label.read': ['tenant'] } }, defaultRole: 'reader', tenants: false }));
	app.route('/', feedRoutes({ feeds: FEEDS, settings: { electricUrl: `http://127.0.0.1:${electric.port}`, electricSecret: undefined, electricInsecure: 'true' }, stopping: stopping.signal }, step));
	const server = await new Promise<ReturnType<typeof serve>>((ready) => {
		const s: ReturnType<typeof serve> = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => ready(s));
	});
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sync/shape?feed=labels&offset=-1`;
	const close = () => new Promise<void>((closed) => server.close(() => closed()));
	return { url, stopping, close };
}
/**
 * Without a stop a held request is not answered for as long as Electric keeps it (30 s here), so what is over within this was
 * ended by the stop. It is far above what that takes, for a machine that is busy.
 */
const AT_ONCE_MS = 5000;
setDefaultTimeout(AT_ONCE_MS * 4);
const soon = async (there: () => boolean) => {
	for (const until = performance.now() + AT_ONCE_MS; performance.now() < until && !there(); ) await Bun.sleep(5);
	return there();
};

describe('a stop, with a live feed held open', () => {
	it('answers the caller that it can ask again, lets go of Electric, and the server closes, all at once', async () => {
		const { url, stopping, close } = await served();
		const waiting = fetch(`${url}&live=true`);
		expect(await soon(() => held.asked === 1)).toBe(true);
		const from = performance.now();
		stopping.abort();
		const closed = close();
		const answer = await waiting;
		expect([answer.status, ((await answer.json()) as { code: string }).code]).toEqual([502, 'feed_unavailable']);
		// Not kept: on Node a closing server would wait for an idle connection for some seconds.
		expect(answer.headers.get('connection')).toBe('close');
		await closed;
		expect(performance.now() - from).toBeLessThan(AT_ONCE_MS);
		expect(await soon(() => held.ended === 1)).toBe(true);
	});

	it('lets an answer under way arrive whole, and the server closes after it', async () => {
		held.halfway = true;
		const { url, stopping, close } = await served();
		const answer = await fetch(`${url}&live=true`, { headers: { connection: 'close' } });
		expect(answer.status).toBe(200);
		const read = answer.text();
		stopping.abort();
		let closed = false;
		const closing = close().then(() => (closed = true));
		await Bun.sleep(50);
		expect([closed, held.ended]).toEqual([false, 0]);
		held.finishes[0]!();
		expect(await read).toBe('["half","and the rest"]');
		await closing;
	});

	it('is not taken for a whole answer when it comes as Electric answers', async () => {
		const stopping = new AbortController();
		const gateway = createShapeGateway({
			electricUrl: 'http://127.0.0.1:1',
			stopping: stopping.signal,
			fetch: async () => {
				stopping.abort();
				return new Response('["half",');
			},
		});
		const feed = { id: 'labels', table: 'labels', where: 'true', params: {}, columns: ['id'], log: 'full' as const };
		const answer = await gateway(new Request('http://app/sync/shape?offset=-1'), feed);
		expect(answer.status).toBe(502);
	});

	it('gives a request that comes after it the same answer, without asking Electric', async () => {
		const { url, stopping, close } = await served();
		stopping.abort();
		const answer = await fetch(`${url}&live=true`);
		expect([answer.status, ((await answer.json()) as { code: string }).code]).toEqual([502, 'feed_unavailable']);
		expect(held.asked).toBe(0);
		await close();
	});

	it('keeps nothing on the signal once a request has ended', async () => {
		const { url, stopping, close } = await served();
		for (let i = 0; i < 100; i++) expect((await (await fetch(url)).json()) as unknown).toEqual([]);
		expect(getEventListeners(stopping.signal, 'abort')).toHaveLength(0);
	});

	it('has one listener on the signal for all the requests that wait, and none once they have ended', async () => {
		const { url, stopping, close } = await served();
		const listeners = () => getEventListeners(stopping.signal, 'abort').length;
		const callers = Array.from({ length: 12 }, () => new AbortController());
		const waiting = callers.map((c) => fetch(`${url}&live=true`, { signal: c.signal }).then((a) => a.status, () => 'left'));
		expect(await soon(() => held.asked === 12)).toBe(true);
		expect(listeners()).toBe(1);
		// Some leave of their own, and the stop ends the rest.
		for (const caller of callers.slice(0, 6)) caller.abort();
		expect(await soon(() => held.ended === 6)).toBe(true);
		expect(listeners()).toBe(1);
		stopping.abort();
		expect(await Promise.all(waiting)).toEqual([...Array(6).fill('left'), ...Array(6).fill(502)]);
		expect(listeners()).toBe(0);
		await close();
	});
});
