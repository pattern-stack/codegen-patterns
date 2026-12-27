/**
 * A cut database connection is logged, not fatal (`runtime/base-classes/pool-errors.ts`),
 * over an `EventEmitter` in a `pg` pool's shape, so no Docker. What Node does with a real
 * cut is `test/scaffold/tests/cut-connections.test.ts`.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { logCutConnections } from '../../../../runtime/base-classes/pool-errors';
import { scopedClient } from '../../../../runtime/base-classes/scoped-client';
import { getLoggerFactory, setLoggerFactory, type LoggerFactory } from '../../../../runtime/logger';

class FakePool extends EventEmitter {
	idleCount = 0;
	connect(): void {}
}

/** As `pg-pool` hands a connection out: `connect` for a new one, then `acquire`. */
function connectionOf(pool: FakePool): EventEmitter {
	const client = new EventEmitter();
	pool.emit('connect', client);
	pool.emit('acquire', client);
	return client;
}

const listeners = (pool: FakePool) => [pool.listenerCount('acquire'), pool.listenerCount('error')];

/** A Drizzle client as far as `scopedClient` reads one. */
const clientOver = (pool: unknown) => ({ query: {}, transaction: async () => undefined, $client: pool });
const wrapped = <T>(client: T): T => scopedClient(client as never, {}) as T;

const line = (why: string) => `A database connection was cut${why}; the pool opens another when it needs one.`;

let lines: unknown[][];
let bound: LoggerFactory;

beforeEach(() => {
	lines = [];
	bound = getLoggerFactory();
	setLoggerFactory((context) => {
		const at = (level: string) => (message: unknown, ...rest: unknown[]) =>
			void lines.push([level, context, message, ...rest]);
		return { debug: at('debug'), log: at('log'), warn: at('warn'), error: at('error') };
	});
});
afterEach(() => setLoggerFactory(bound));

describe('logCutConnections', () => {
	it('logs an idle cut once, though the connection and the pool both report it', () => {
		const pool = new FakePool();
		logCutConnections(pool);
		const client = connectionOf(pool);
		const cut = Object.assign(new Error('terminating connection'), { code: '57P01' });

		client.emit('error', cut);
		pool.emit('error', cut, client);
		client.emit('error', new Error('Connection terminated unexpectedly'));

		// One argument, a string: a logger that keeps what it is given keeps no object.
		expect(lines).toEqual([['error', 'Database', line(' (57P01: terminating connection)')]]);
	});

	// `pg` puts the whole connection on the error it re-emits from the pool.
	it.each(['opened after the wrap', 'the pool had before the wrap'])(
		'keeps the connection on the error out of the line, for one %s',
		(when) => {
			const pool = new FakePool();
			const early = connectionOf(pool);
			logCutConnections(pool);
			const client = when === 'opened after the wrap' ? connectionOf(pool) : early;
			const cut = Object.assign(new Error('cut'), { code: 'ECONNRESET', client: { secretKey: 1765239081 } });
			pool.emit('error', cut, client);
			expect(lines).toEqual([['error', 'Database', line(' (ECONNRESET: cut)')]]);
		},
	);

	it('names no code where the error has none, and keeps a long message on the one line', () => {
		const pool = new FakePool();
		logCutConnections(pool);
		connectionOf(pool).emit('error', new Error('Connection terminated unexpectedly'));
		connectionOf(pool).emit('error', new Error('first\n  second'));
		expect(lines.map((each) => each.slice(2))).toEqual([
			[line(' (Connection terminated unexpectedly)')],
			[line(' (first second)')],
		]);
	});

	it('neither throws nor prints an object for what is not an Error', () => {
		const pool = new FakePool();
		logCutConnections(pool);
		for (const odd of [undefined, null, 'gone away', 42, { client: { secretKey: 1 } }]) {
			connectionOf(pool).emit('error', odd);
		}
		expect(lines.map((each) => each.slice(2))).toEqual(['', '', ' (gone away)', '', ''].map((why) => [line(why)]));
	});

	it('logs each cut connection', () => {
		const pool = new FakePool();
		logCutConnections(pool);
		connectionOf(pool).emit('error', new Error('one'));
		connectionOf(pool).emit('error', new Error('two'));
		expect(lines).toHaveLength(2);
	});

	it('logs, once, a connection the pool had before it was wrapped', () => {
		const pool = new FakePool();
		const early = connectionOf(pool);
		logCutConnections(pool);
		pool.emit('error', new Error('cut'), early);
		expect(lines).toHaveLength(1);
	});

	it('hears a connection the pool had before the wrap from its next acquire, with one listener however often', () => {
		const pool = new FakePool();
		const early = connectionOf(pool);
		logCutConnections(pool);
		pool.emit('acquire', early);
		pool.emit('acquire', early);
		expect(early.listenerCount('error')).toBe(1);
		early.emit('error', new Error('cut'));
		expect(lines).toHaveLength(1);
	});

	it("logs a pool's `error` that names no connection, and does not throw", () => {
		const pool = new FakePool();
		logCutConnections(pool);
		pool.emit('error', new Error('one'));
		pool.emit('error', new Error('two'), undefined);
		expect(lines.map((each) => each.slice(2))).toEqual([[line(' (one)')], [line(' (two)')]]);
	});

	it('leaves alone what is not a pg pool', () => {
		const single = new EventEmitter() as EventEmitter & { connect(): void };
		single.connect = () => {};
		for (const other of [single, { idleCount: 0 }, {}, undefined, null]) logCutConnections(other);
		expect(single.eventNames()).toEqual([]);
		expect(lines).toEqual([]);
	});
});

describe('scopedClient and the pool under it', () => {
	it('listens once per pool, however often a client over it is wrapped', () => {
		const pool = new FakePool();
		wrapped(clientOver(pool));
		wrapped(clientOver(pool));
		expect(listeners(pool)).toEqual([1, 1]);
		connectionOf(pool).emit('error', new Error('cut'));
		expect(lines).toHaveLength(1);
	});

	it('wraps a client with no such pool without a word', () => {
		expect(() => wrapped(clientOver(undefined))).not.toThrow();
		expect(() => wrapped(clientOver({}))).not.toThrow();
		expect(lines).toEqual([]);
	});

	it("listens on each pool of a replica set, and never reads `$replica`", () => {
		const [primary, first, second] = [new FakePool(), new FakePool(), new FakePool()];
		let picked = 0;
		const set = {
			...clientOver(primary),
			$primary: clientOver(primary),
			$replicas: [clientOver(first), clientOver(second)],
			get $replica() {
				picked += 1;
				return this.$replicas[0];
			},
		};
		wrapped(set);
		expect([primary, first, second].map(listeners)).toEqual([
			[1, 1],
			[1, 1],
			[1, 1],
		]);
		expect(picked).toBe(0);
	});
});
