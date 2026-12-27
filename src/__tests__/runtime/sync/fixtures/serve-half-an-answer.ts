/**
 * The feeds' route on Nest in a process of its own (`routes.spec.ts`), on Bun and on Node: what the answer, written by hand
 * (`send`), lives through. Electric is made by hand too, so that it can hang up half way and says how much it was let send.
 * A line for each thing held; whatever isn't held ends the process.
 */
import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { pgTable, uuid } from 'drizzle-orm/pg-core';

import { TENANT_LEVEL } from '../../../../../runtime/access/names';
import { tableScope, UNSCOPED } from '../../../../../runtime/base-classes/scope-filters';
import { withRequester } from '../../../../../runtime/base-classes/tenant-context';
import { FeedsModule } from '../../../../../runtime/sync/nest';
import type { Feeds } from '../../../../../runtime/sync/open-feed';

const MB = 1024 * 1024;
const sleep = (ms: number) => new Promise((next) => setTimeout(next, ms));
const chunkOf = (piece: Buffer) => Buffer.concat([Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n')]);

/** What Electric's next answer is, written to its socket after the headers. */
let answer: (socket: Socket) => Promise<void> = async () => undefined;
const electric = createServer((socket) => {
	socket.on('error', () => undefined);
	socket.setMaxListeners(0);
	socket.on('data', () => {
		socket.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n');
		void answer(socket);
	});
});
await new Promise<void>((ready) => electric.listen(0, '127.0.0.1', ready));

const feeds: Feeds = { labels: { id: 'labels', scope: tableScope(pgTable('labels', { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'whole', permissions: ['label.read'] } };
const settings = { electricUrl: `http://127.0.0.1:${(electric.address() as AddressInfo).port}`, electricSecret: undefined, electricInsecure: 'true' };
class AppModule {}
Module({ imports: [FeedsModule.forRoot({ feeds, settings: () => ({ sync: settings, http: { origins: undefined } }) })] })(AppModule);
const app = await NestFactory.create(AppModule, { logger: false });
app.use((_req: unknown, _res: unknown, next: () => void) => void withRequester({ userId: 'ada', grants: new Map([['label.read', new Set([TENANT_LEVEL])]]) }, next));
await app.listen(0, '127.0.0.1');
const { port } = app.getHttpServer().address() as AddressInfo;
const url = `http://127.0.0.1:${port}/sync/shape`;

/** The app still answers. */
const serves = async () => {
	const { status } = await fetch(`${url}?feed=nothing`);
	if (status !== 404) throw new Error(`the app answered ${status}`);
};
/** Opens the feed on a socket of its own. */
const open = () => {
	const tab = { socket: connect(port, '127.0.0.1'), read: 0, last: '', closed: false };
	tab.socket.on('data', (chunk: Buffer) => {
		tab.read += chunk.length;
		tab.last = `${tab.last}${chunk.toString('latin1')}`.slice(-40);
	});
	tab.socket.on('error', () => undefined);
	tab.socket.on('close', () => (tab.closed = true));
	tab.socket.write('GET /sync/shape?feed=labels&offset=-1 HTTP/1.1\r\nhost: app\r\n\r\n');
	return tab;
};
const until = async (there: () => boolean) => {
	for (let i = 0; i < 500 && !there(); i++) await sleep(10);
	return there();
};
/** A small piece every 10 ms, `times` of them, then a hang-up. */
const beats = (times: number) => async (socket: Socket) => {
	for (let i = 0; i < times && !socket.destroyed; i++) {
		socket.write(chunkOf(Buffer.from('"x",')));
		await sleep(10);
	}
	socket.destroy();
};

answer = beats(1000);
const leaves = open();
if (!(await until(() => leaves.last.includes('"x"')))) throw new Error('the feed never started');
leaves.socket.destroy();
await sleep(200);
await serves();
console.log('the caller left: still serving');

answer = beats(10);
const cut = open();
// Not ended as a whole answer is: the last chunk of one is empty.
if (!(await until(() => cut.closed)) || cut.last.endsWith('0\r\n\r\n')) throw new Error(`the caller was not told: ${cut.last}`);
await serves();
console.log('Electric broke off: still serving, and the caller was told');

/** Writes `pieces`, each when the one before it has gone, and says so far how many bytes went. */
const sent = { bytes: 0 };
const paced = (pieces: number, piece: (i: number) => Buffer) => async (socket: Socket) => {
	sent.bytes = 0;
	for (let i = 0; i < pieces && !socket.destroyed; i++) {
		const bytes = piece(i);
		if (!socket.write(chunkOf(bytes))) await new Promise<void>((on) => (socket.once('drain', on), socket.once('close', on)));
		sent.bytes += bytes.length;
	}
	if (!socket.destroyed) socket.write('0\r\n\r\n');
};
/** 24 MB in which no two pieces are the same, of a size that fits no buffer evenly. */
const pieceOf = (i: number) => Buffer.alloc(65_521, `${i}:`);
answer = paced(384, pieceOf);
const wanted = createHash('sha256');
for (let i = 0; i < 384; i++) wanted.update(pieceOf(i));
const whole = Buffer.from(await (await fetch(`${url}?feed=labels&offset=-1`)).arrayBuffer());
if (whole.length !== 384 * 65_521 || createHash('sha256').update(whole).digest('hex') !== wanted.digest('hex')) throw new Error(`a whole answer arrived changed: ${whole.length} bytes`);
console.log('a large answer arrived byte for byte');

answer = paced(3_200, () => Buffer.alloc(65_536, 'y'));
const slow = open();
if (!(await until(() => slow.read > 0))) throw new Error('the slow reader got nothing');
slow.socket.pause();
await sleep(1_000);
const ahead = sent.bytes / MB;
slow.socket.resume();
if (!(await until(() => slow.last.endsWith('0\r\n\r\n')))) throw new Error('the slow reader never got the end');
if (slow.read < 200 * MB) throw new Error(`the slow reader got ${slow.read} bytes`);
await serves();
console.log(`a slow reader got all of it; while they read nothing, Electric had sent ${ahead < 40 ? 'a small part' : 'most'} of it`);
process.exit(0);
