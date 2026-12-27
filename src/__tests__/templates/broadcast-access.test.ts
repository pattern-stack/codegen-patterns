/**
 * BCAST-1: a socket joins a broadcast channel only when the app says it may.
 *
 * Generates the broadcast tree with the real generator, in both runtime modes, starts it as a Nest app and connects
 * real Socket.IO clients to it. Nothing else in the repo runs or compiles this output.
 */

import 'reflect-metadata';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ForbiddenException, type INestApplication, type Provider } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { io, type Socket } from 'socket.io-client';
import { Access } from '../../../runtime/access/access';
import { TENANT_LEVEL } from '../../../runtime/access/names';
import { tryGetRequester, type RequesterContext } from '../../../runtime/base-classes/tenant-context';
import { AUTH_USER_CONTEXT } from '../../../runtime/constants/tokens';
import { UnauthorizedError } from '../../../runtime/errors';
import { AccessModule } from '../../../runtime/nest-access.module';
import type { IUserContext } from '../../../runtime/user-context';
import { tscGateErrors } from '../../../test/smoke/_consumer-errors';
import { runPinned } from '../_pinned-tools';
import { invokeHygen } from '../../cli/shared/hygen.js';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const TREE = 'src/infrastructure/broadcast';

/**
 * The `@nestjs/websockets` that `@nestjs/core` itself loads. The workspace install can hold a second copy, and Nest
 * recognises a `WsException` only from its own; an app has one.
 */
const WEBSOCKETS = realpathSync(path.join(realpathSync(path.join(REPO, 'node_modules/@nestjs/core')), '../websockets'));

/** `Bearer <tenant>:<user>` is that user; anything else throws, as an app's own verification does. */
const userContext: IUserContext = {
	getCurrentUserId: async () => {
		throw new Error('resolveRequester answers');
	},
	resolveRequester: async (req) => {
		const header = (req as { headers: Record<string, string | undefined> }).headers.authorization;
		if (!header) throw new Error('no credentials');
		const [tenantId, userId] = header.replace('Bearer ', '').split(':');
		return ROLES[userId!] ? { tenantId, userId, roles: ROLES[userId!] } : { tenantId, userId };
	},
};
/** What each may do: a role that reads orders, none, and one copied from a token. */
const ROLES: Readonly<Record<string, string[]>> = { ann: ['reader'], bob: [], mal: ['system'] };

/** What the app's generated modules bring: the access step, and who a request is from. */
const ACCESS_MODULE = AccessModule.forRoot({
	source: 'config',
	grants: { reader: { 'order.read': [TENANT_LEVEL] }, system: { 'order.read': [TENANT_LEVEL] } },
	defaultRole: null,
	tenants: true,
	routed: [],
});

/** The app's own file in the guide's example. */
const APP_USER_CONTEXT = `export class AppUserContext {
	async getCurrentUserId(): Promise<string> {
		throw new Error('resolveRequester answers')
	}
	async resolveRequester(req: unknown): Promise<{ tenantId?: string; userId?: string }> {
		const { authorization = '' } = (req as { headers: Record<string, string | undefined> }).headers
		const [tenantId, userId] = authorization.replace('Bearer ', '').split(':')
		return { tenantId, userId }
	}
}
`;

/** The TypeScript blocks of the consumer guide, in order: the server, then the client. */
function guideExamples(): string[] {
	const guide = readFileSync(path.join(REPO, 'consumer-skills/subsystems/broadcast.md'), 'utf8');
	return [...guide.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!);
}

type MayJoin = (requester: RequesterContext, channel: string) => Promise<boolean>;

/** Channels are `<topic>:<tenant>`; a caller joins its own tenant's. */
const ownTenant: MayJoin = async (requester, channel) => channel.split(':')[1] === requester.tenantId;

type Answer = { subscribed: string[] } | { refused: unknown };

function subscribe(socket: Socket, channels: unknown): Promise<Answer> {
	return new Promise((resolve) => {
		socket.once('exception', (error: { message: unknown }) => resolve({ refused: error.message }));
		socket.emit('subscribe', { channels }, resolve);
	});
}

describe.each(['package', 'vendored'] as const)('generated broadcast, runtime: %s', (runtime) => {
	let dir: string;
	// biome-ignore lint/suspicious/noExplicitAny: the generated module, imported from a temp folder
	let generated: any;
	let app: INestApplication | undefined;
	let sockets: Socket[] = [];

	beforeAll(async () => {
		dir = mkdtempSync(path.join(realpathSync(tmpdir()), `broadcast-${runtime}-`));
		symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
		writeFileSync(path.join(dir, 'codegen.config.yaml'), `runtime: ${runtime}\n`);
		writeFileSync(
			path.join(dir, 'broadcast.yaml'),
			'broadcast:\n  channels: [session]\n  bridge_events:\n    session: [SessionRunning]\n',
		);
		mkdirSync(path.join(dir, 'src/domain/events'), { recursive: true });
		writeFileSync(
			path.join(dir, 'src/domain/events/session.events.ts'),
			`export class SessionRunning {
	static readonly eventName = 'session.running'
	constructor(readonly sessionId: string, readonly appUrl: string, readonly vncUrl: string) {}
}
`,
		);
		// The guide's two examples, with the import paths it gives for each mode, and the one file it calls yours.
		const [server, client] = guideExamples().map((code) =>
			runtime === 'package'
				? code
				: code
						.replaceAll('@pattern-stack/codegen/runtime/', '@shared/'),
		);
		writeFileSync(path.join(dir, 'src/app.module.ts'), server!);
		writeFileSync(path.join(dir, 'src/watch-orders.ts'), client!);
		mkdirSync(path.join(dir, 'src/auth'));
		writeFileSync(path.join(dir, 'src/auth/app-user-context.ts'), APP_USER_CONTEXT);
		// Each mode sees only its own specifiers, so output that prints the other mode's does not resolve.
		const paths =
			runtime === 'package'
				? {
						'@pattern-stack/codegen/subsystems': [`${REPO}/runtime/subsystems/index.ts`],
						'@pattern-stack/codegen/runtime/*': [`${REPO}/runtime/*`],
					}
				: { '@shared/*': [`${REPO}/runtime/*`] };
		writeFileSync(
			path.join(dir, 'tsconfig.json'),
			JSON.stringify({
				extends: `${REPO}/tsconfig.build.json`,
				compilerOptions: {
					noEmit: true,
					declaration: false,
					sourceMap: false,
					paths: { ...paths, '@nestjs/websockets': [WEBSOCKETS] },
				},
				include: ['src/**/*'],
				exclude: [],
			}),
		);
		const run = invokeHygen({
			generator: 'broadcast',
			action: 'new',
			args: ['--yaml', 'broadcast.yaml'],
			cwd: dir,
			inherit: false,
		});
		if (!run.ok) throw new Error(`broadcast new failed: ${run.stdout}\n${run.stderr}`);
		generated = await import(path.join(dir, TREE, 'index.ts'));
	}, 60_000);

	afterEach(async () => {
		for (const socket of sockets) socket.disconnect();
		sockets = [];
		await app?.close();
		app = undefined;
	});

	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	async function start(providers: Provider[], imports = [generated.BroadcastModule]): Promise<void> {
		const module = await Test.createTestingModule({ imports: [ACCESS_MODULE, ...imports], providers }).compile();
		app = module.createNestApplication({ logger: false, forceCloseConnections: true });
		await app.listen(0, '127.0.0.1');
	}

	const startWith = (mayJoin: MayJoin) =>
		start([
			{ provide: AUTH_USER_CONTEXT, useValue: userContext },
			{ provide: generated.BROADCAST_ACCESS, useValue: { mayJoin } },
		]);

	const backend = () => app!.get(generated.WebSocketBroadcastBackend, { strict: false });

	/** A connected client and everything broadcast to it. */
	async function connect(caller?: string): Promise<{ socket: Socket; received: unknown[] }> {
		const socket = io(await app!.getUrl(), {
			path: '/ws/broadcast',
			forceNew: true,
			extraHeaders: caller ? { authorization: `Bearer ${caller}` } : {},
		});
		sockets.push(socket);
		const received: unknown[] = [];
		socket.on('broadcast', (message) => received.push(message));
		await new Promise<void>((resolve) => socket.once('connect', resolve));
		return { socket, received };
	}

	/** Broadcast, then wait for a later answer on the same socket, so anything sent to it has arrived. */
	async function broadcastPast(socket: Socket, channel: string): Promise<void> {
		await backend().broadcast(channel, 'order.placed', { total: 42 });
		await socket.emitWithAck('unsubscribe', { channels: [] });
	}

	const refusal = (channel: string) => ({ refused: `You may not join channel "${channel}"` });

	test('a stranger is refused and gets nothing', async () => {
		await startWith(async () => true);
		const { socket, received } = await connect();
		expect(await subscribe(socket, ['orders:acme'])).toEqual(refusal('orders:acme'));
		await broadcastPast(socket, 'orders:acme');
		expect(received).toEqual([]);
		expect(backend().getStats()).toEqual({ totalConnections: 1, channelCounts: {} });
	});

	test("a caller gets its own tenant's events, and never another tenant's", async () => {
		await startWith(ownTenant);
		const acme = await connect('acme:ann');
		const globex = await connect('globex:gus');
		expect(await subscribe(acme.socket, ['orders:acme'])).toEqual({ subscribed: ['orders:acme'] });
		expect(await subscribe(acme.socket, ['orders:globex'])).toEqual(refusal('orders:globex'));
		expect(await subscribe(globex.socket, ['orders:globex'])).toEqual({ subscribed: ['orders:globex'] });

		await broadcastPast(acme.socket, 'orders:globex');
		expect(acme.received).toEqual([]);
		await broadcastPast(acme.socket, 'orders:acme');
		expect(acme.received).toEqual([{ channel: 'orders:acme', event: 'order.placed', payload: { total: 42 } }]);
	});

	test('one refused channel refuses the whole list', async () => {
		await startWith(ownTenant);
		const { socket } = await connect('acme:ann');
		expect(await subscribe(socket, ['orders:acme', 'orders:globex'])).toEqual(refusal('orders:globex'));
		expect(backend().getStats().channelCounts).toEqual({});
	});

	test('a reconnect starts with nothing and is asked again', async () => {
		let allowed = true;
		await startWith(async () => allowed);
		const { socket, received } = await connect('acme:ann');
		expect(await subscribe(socket, ['orders:acme'])).toEqual({ subscribed: ['orders:acme'] });

		allowed = false;
		const back = new Promise<void>((resolve) => socket.once('connect', resolve));
		socket.disconnect().connect();
		await back;
		await broadcastPast(socket, 'orders:acme');
		expect(received).toEqual([]);
		expect(await subscribe(socket, ['orders:acme'])).toEqual(refusal('orders:acme'));
	});

	test('mayJoin runs as the caller, so the repositories it reads are scoped', async () => {
		const seen: unknown[] = [];
		await startWith(async (requester) => {
			await Promise.resolve();
			seen.push([requester, tryGetRequester()]);
			return true;
		});
		const { socket } = await connect('acme:ann');
		await subscribe(socket, ['orders:acme']);
		const ann = { tenantId: 'acme', userId: 'ann', roles: ['reader'], grants: new Map([['order.read', new Set([TENANT_LEVEL])]]) };
		expect(seen).toEqual([[ann, ann]]);
	});

	test.each([
		['allows', (permissions: Access<'order.read'>) => permissions.allows('order.read')],
		['require', (permissions: Access<'order.read'>) => (permissions.require('order.read'), true)],
	] as const)('mayJoin can ask for a permission, with `%s`: whoever holds it joins, and nobody is refused unasked (ACCESS-2b-2)', async (_how, asks) => {
		const permissions = new Access<'order.read'>();
		const asked: unknown[] = [];
		await startWith(async (requester) => {
			asked.push(requester.userId);
			return asks(permissions);
		});
		const join = async (caller?: string) => subscribe((await connect(caller)).socket, ['orders:acme']);
		expect(await join('acme:ann')).toEqual({ subscribed: ['orders:acme'] });
		expect(await join('acme:bob')).toEqual(refusal('orders:acme'));
		// A sign-in that copies the role `system` from a token holds nothing from it.
		expect(await join('acme:mal')).toEqual(refusal('orders:acme'));
		expect(await join()).toEqual(refusal('orders:acme'));
		expect(asked).toStrictEqual(['ann', 'bob', 'mal']);
	});

	test('a key with a role and no person is asked about, as on an HTTP route', async () => {
		const permissions = new Access<'order.read'>();
		await start([
			{ provide: AUTH_USER_CONTEXT, useValue: { ...userContext, resolveRequester: async () => ({ roles: ['reader'] }) } },
			{ provide: generated.BROADCAST_ACCESS, useValue: { mayJoin: async () => permissions.allows('order.read') } },
		]);
		expect(await subscribe((await connect()).socket, ['orders:acme'])).toEqual({ subscribed: ['orders:acme'] });
	});

	test("a 401 or a 403 mayJoin throws itself is a refusal too; anything else is not", async () => {
		await startWith(async (_requester, channel) => {
			throw channel === 'a' ? new UnauthorizedError('no') : new ForbiddenException();
		});
		const { socket } = await connect('acme:ann');
		expect(await subscribe(socket, ['a'])).toEqual(refusal('a'));
		expect(await subscribe(socket, ['b'])).toEqual(refusal('b'));
	});

	test('a mayJoin that throws joins nothing', async () => {
		await startWith(async () => {
			throw new Error('the database is down');
		});
		const { socket } = await connect('acme:ann');
		expect(await subscribe(socket, ['orders:acme'])).toEqual({ refused: 'Internal server error' });
		expect(backend().getStats().channelCounts).toEqual({});
	});

	/** A `mayJoin` that waits for the test: `asked` lists what it was asked, `decide` answers the oldest (an error: throws). */
	async function startUndecided() {
		const asked: string[] = [];
		const waiting: ((answer: boolean | Error) => void)[] = [];
		await startWith((_requester, channel) => {
			asked.push(channel);
			return new Promise((resolve, reject) =>
				waiting.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer))),
			);
		});
		return {
			asked,
			decide: (answer: boolean | Error) => waiting.shift()!(answer),
			untilAsked: async (count: number) => {
				while (asked.length < count) await Bun.sleep(2);
			},
		};
	}

	test('a socket that leaves while the app decides is not kept, and the app is asked nothing more', async () => {
		const app = await startUndecided();
		const { socket } = await connect('acme:ann');
		socket.emit('subscribe', { channels: ['orders:acme', 'invoices:acme'] });
		await app.untilAsked(1);
		socket.disconnect();
		while (backend().getStats().totalConnections > 0) await Bun.sleep(5);
		app.decide(true);
		await Bun.sleep(20);
		expect(app.asked).toEqual(['orders:acme']);
		expect(backend().getStats()).toEqual({ totalConnections: 0, channelCounts: {} });
	});

	// The answer about a name already left no longer matters, whichever way it goes wrong.
	test.each([
		['refuses', false],
		['throws', new Error('the database is down')],
	])('an unsubscribe sent while the app decides is kept, when the app then %s', async (_what, late) => {
		const app = await startUndecided();
		const { socket, received } = await connect('acme:ann');
		const answer = subscribe(socket, ['orders:acme', 'invoices:acme']);
		await app.untilAsked(1);
		await socket.emitWithAck('unsubscribe', { channels: ['orders:acme'] });
		app.decide(late);
		await app.untilAsked(2);
		app.decide(true);
		expect(await answer).toEqual({ subscribed: ['invoices:acme'] });
		await broadcastPast(socket, 'orders:acme');
		expect(received).toEqual([]);
	});

	test('leaving and joining again while the app decides ends joined', async () => {
		const app = await startUndecided();
		const { socket } = await connect('acme:ann');
		const first = subscribe(socket, ['orders:acme']);
		await app.untilAsked(1);
		await socket.emitWithAck('unsubscribe', { channels: ['orders:acme'] });
		const second = subscribe(socket, ['orders:acme']);
		await app.untilAsked(2);
		app.decide(true);
		expect(await first).toEqual({ subscribed: [] });
		app.decide(true);
		expect(await second).toEqual({ subscribed: ['orders:acme'] });
		expect(backend().getStats().channelCounts).toEqual({ 'orders:acme': 1 });
	});

	test('a name repeated in one message is asked once', async () => {
		const asked: string[] = [];
		await startWith(async (_requester, channel) => {
			asked.push(channel);
			return true;
		});
		const { socket } = await connect('acme:ann');
		const names = ['orders:acme', 'invoices:acme'];
		expect(await subscribe(socket, Array(500).fill(names).flat())).toEqual({ subscribed: names });
		expect(asked.length).toBe(2);
	});

	test('only `true` lets a caller in', async () => {
		await startWith((async () => ({ id: 1 })) as unknown as MayJoin);
		const { socket } = await connect('acme:ann');
		expect(await subscribe(socket, ['orders:acme'])).toEqual(refusal('orders:acme'));
	});

	test('the app refuses to start without both providers, and says what to write', async () => {
		const access = { provide: generated.BROADCAST_ACCESS, useValue: { mayJoin: ownTenant } };
		const user = { provide: AUTH_USER_CONTEXT, useValue: userContext };
		for (const [providers, missing] of [
			[[], 'user-context'],
			[[access], 'user-context'],
			[[user], 'BROADCAST_ACCESS'],
			[[user, { provide: generated.BROADCAST_ACCESS, useValue: undefined }], 'BROADCAST_ACCESS'],
			[[access, { provide: AUTH_USER_CONTEXT, useValue: null }], 'user-context'],
		] as const) {
			const refused = await start([...providers]).then(
				() => 'started',
				(error: Error) => error.message,
			);
			expect(refused).toContain('{ provide: BROADCAST_ACCESS, useClass:');
			expect(refused).toContain('{ provide: AUTH_USER_CONTEXT, useClass:');
			expect(refused).toContain('mayJoin(requester, channel)');
			expect(refused.split('\n').at(-1)).toContain(missing);
			await app?.close();
		}
	});

	test('subscribe is the only message that joins, on the only backend with clients', () => {
		const messages = readdirSync(path.join(dir, TREE)).flatMap((file) =>
			[...readFileSync(path.join(dir, TREE, file), 'utf8').matchAll(/@SubscribeMessage\('(\w+)'\)/g)].map(
				(match) => `${file}: ${match[1]}`,
			),
		);
		expect(messages).toEqual([
			'websocket-broadcast.backend.ts: subscribe',
			'websocket-broadcast.backend.ts: unsubscribe',
		]);
	});

	test("the guide's server and client work as printed", async () => {
		const { AppModule } = await import(path.join(dir, 'src/app.module.ts'));
		const { watchOrders } = await import(path.join(dir, 'src/watch-orders.ts'));
		await start([], [AppModule]);
		const socket: Socket = watchOrders(await app!.getUrl(), 'acme:ann', 'acme');
		sockets.push(socket);
		const received: unknown[] = [];
		socket.on('broadcast', (message) => received.push(message));
		while (!backend().getStats().channelCounts['orders:acme']) await Bun.sleep(5);

		const events = app!.get(EventEmitter2, { strict: false });
		await events.emitAsync('order.placed', { orderId: 'o-1', tenantId: 'globex' });
		await events.emitAsync('order.placed', { orderId: 'o-2', tenantId: 'acme' });
		await socket.emitWithAck('unsubscribe', { channels: [] });
		expect(received).toEqual([{ channel: 'orders:acme', event: 'order.placed', payload: { orderId: 'o-2' } }]);
	});

	test('the tree and the guide type-check', () => {
		expect(tscGateErrors(runPinned('tsc', ['-p', dir], { cwd: dir }), dir)).toEqual([]);
	}, 60_000);
});
