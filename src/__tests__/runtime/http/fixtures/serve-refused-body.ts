/**
 * The app on Nest and on Hono in a process of its own (`../refused-body.spec.ts`): what becomes of a connection whose request was
 * refused before its body was read. A proxy gives such a connection to somebody else, so it either answers the next request or is said
 * to be closed. A line for each request.
 */
import 'reflect-metadata';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { pgTable, uuid } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';

import { TENANT_LEVEL } from '../../../../../runtime/access/names';
import { tableScope, UNSCOPED } from '../../../../../runtime/base-classes/scope-filters';
import { withRequester } from '../../../../../runtime/base-classes/tenant-context';
import { jsonBody, nestJson, useAddressCheck, useCloseOnUnreadBody, useNestBodyLimit, useNestFallbacks, whoIsAsking } from '../../../../../runtime/http/hono';
import { setLoggerFactory } from '../../../../../runtime/logger';
import { feedRoutes } from '../../../../../runtime/sync/hono';
import { FeedsModule } from '../../../../../runtime/sync/nest';
import type { Feeds } from '../../../../../runtime/sync/open-feed';

const quiet = () => undefined;
setLoggerFactory(() => ({ debug: quiet, log: quiet, warn: quiet, error: quiet }) as never);

const feed = (id: string) => ({ id, scope: tableScope(pgTable(id, { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'on_demand' as const, permissions: [`${id}.read`] });
const feeds: Feeds = { labels: feed('labels'), secrets: feed('secrets') };
// Nothing listens there, which is a 502 of the gateway's own.
const settings = { electricUrl: 'http://127.0.0.1:1', electricSecret: undefined, electricInsecure: 'true' };
const ada = { userId: 'ada', grants: new Map([['labels.read', new Set([TENANT_LEVEL])]]) };

async function onNest(): Promise<number> {
	class AppModule {}
	Module({ imports: [FeedsModule.forRoot({ feeds, settings: () => ({ sync: settings, http: { origins: undefined } }) })] })(AppModule);
	const app = await NestFactory.create(AppModule, { logger: false });
	app.use((_req: unknown, _res: unknown, next: () => void) => void withRequester(ada, next));
	await app.listen(0, '127.0.0.1');
	return (app.getHttpServer().address() as AddressInfo).port;
}

/** Another server, whose answer a route passes on as it got it. On Node, nobody may write on such an answer. */
async function elsewhere(): Promise<number> {
	const server = createServer((_req, res) => void res.setHeader('cache-control', 'private').end('from elsewhere')).listen(0, '127.0.0.1');
	await new Promise((ready) => server.once('listening', ready));
	return (server.address() as AddressInfo).port;
}

/** In the order of the generated `createApp`. */
async function onHono(): Promise<number> {
	const passedOn = `http://127.0.0.1:${await elsewhere()}/`;
	const app = new Hono({ strict: false });
	useCloseOnUnreadBody(app);
	useAddressCheck(app, { settings: { origins: undefined, hosts: undefined }, listenOn: '127.0.0.1' });
	app.route('/', feedRoutes({ feeds, settings }, (_c, next) => withRequester(ada, next)));
	useNestBodyLimit(app);
	app.use('*', whoIsAsking(null, { withGrants: async (requester) => requester }));
	app.post('/passed-on', () => fetch(passedOn));
	app.post('/members', (c) => nestJson(c, {}, 401));
	app.post('/rows', async (c) => {
		const read = await jsonBody(c);
		return read.ok ? nestJson(c, read.body, 201) : read.response;
	});
	useNestFallbacks(app);
	return new Promise((ready) => void serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, ({ port }) => ready(port)));
}

const JSON_BODY = { 'content-type': 'application/json' };
const FEED = '/sync/shape?feed=labels';
/** `first`: how much of the body is sent before the answer. The rest goes after it, as a proxy sends it. */
const CASES: Record<string, { path: string; bytes: number; first?: number; headers?: Record<string, string> }> = {
	'a feed, too large': { path: FEED, bytes: 1_900_000, first: 1_100_000 },
	'a feed, not JSON': { path: FEED, bytes: 500_000, headers: { 'content-type': 'text/plain' } },
	'no such feed': { path: '/sync/shape?feed=nothing', bytes: 500_000 },
	'a feed, no right to it': { path: '/sync/shape?feed=secrets', bytes: 500_000 },
	"another site's page": { path: FEED, bytes: 500_000, headers: { ...JSON_BODY, origin: 'https://elsewhere.example.com' } },
	'a feed, read whole': { path: FEED, bytes: 900_000 },
	'a feed, no body': { path: '/sync/shape?feed=nothing', bytes: 0 },
	'a route, too large': { path: '/rows', bytes: 500_000 },
	"a route that passes on another server's answer": { path: '/passed-on', bytes: 50_000 },
	'a route, nobody signed in': { path: '/members', bytes: 50_000 },
	'a route, read whole': { path: '/rows', bytes: 90_000 },
};

const sleep = (ms: number) => new Promise((next) => setTimeout(next, ms));

async function what(target: string, port: number, { path, bytes, first = 1_000, headers = JSON_BODY }: (typeof CASES)[string]): Promise<string> {
	const socket = connect(port, '127.0.0.1');
	let read = '';
	let closed = false;
	socket.on('data', (chunk: Buffer) => (read += chunk.toString('latin1')));
	socket.on('error', () => undefined);
	socket.on('close', () => (closed = true));
	const until = async (there: () => boolean) => {
		for (let i = 0; i < 200 && !there(); i++) await sleep(10);
		return there();
	};
	const answers = () => read.match(/HTTP\/1\.1 \d+/g) ?? [];
	const host = `host: 127.0.0.1:${port}\r\n`;
	const lines = Object.entries({ ...headers, 'content-length': String(bytes) }).map(([name, value]) => `${name}: ${value}\r\n`);
	const body = bytes === 0 ? '' : `{${' '.repeat(bytes - 2)}}`;
	socket.write(bytes === 0 ? `GET ${path} HTTP/1.1\r\n${host}\r\n` : `POST ${path} HTTP/1.1\r\n${host}${lines.join('')}\r\n${body.slice(0, first)}`);
	// One that is read whole is answered only when all of it is there.
	await Promise.race([until(() => read.includes('\r\n\r\n')), sleep(300)]);
	const early = read.includes('\r\n\r\n');
	if (!early) socket.write(body.slice(first));
	if (!(await until(() => read.includes('\r\n\r\n')))) return 'no answer';
	// On Hono every answer says whether it may be kept. On Nest a module says so that isn't in this app.
	const kept = target === 'hono' && !/\r\ncache-control: (no-store|private)\r\n/i.test(read);
	const status = `${answers()[0]!.slice(-3)}${kept ? ', may be kept' : ''}`;
	if (/\r\nconnection: close\r\n/i.test(read)) return `${status}, ${(await until(() => closed)) ? 'and closed' : 'said to be closed'}`;
	if (early) socket.write(body.slice(first));
	socket.write(`GET /nowhere HTTP/1.1\r\n${host}\r\n`);
	const next = await until(() => answers().length === 2);
	socket.destroy();
	return `${status}, and the next request ${next ? 'is answered' : 'has no answer'}`;
}

for (const [target, served] of Object.entries({ nest: onNest, hono: onHono })) {
	const port = await served();
	const said = await Promise.all(Object.entries(CASES).map(async ([name, one]) => `${target}, ${name}: ${await what(target, port, one)}`));
	console.log(said.join('\n'));
}
process.exit(0);
