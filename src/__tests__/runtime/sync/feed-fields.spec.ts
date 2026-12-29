/**
 * The custom fields a feed's rows get on the server (FIELDS-2, "Live feeds"), on each HTTP target and over a fake Electric on a real
 * port. What the look-up finds is a stand-in's here; `test/integration/feed-custom-fields.integration.test.ts` asks a Postgres.
 */
import 'reflect-metadata';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Global, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect, pgTable, uuid } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';

import { createGrantResolver } from '../../../../runtime/access/grant-resolver';
import { TENANT_LEVEL } from '../../../../runtime/access/names';
import { FIELDS_VERSION, FIELDS_VERSION_HEADER, type ReadsCustomFields } from '../../../../runtime/base-classes/custom-fields';
import { tableScope, UNSCOPED, type ScopeConfig } from '../../../../runtime/base-classes/scope-filters';
import type { RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { AUTH_USER_CONTEXT, DRIZZLE } from '../../../../runtime/constants/tokens';
import { requesterStep, useNestFallbacks } from '../../../../runtime/http/hono';
import { consoleLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';
import { AccessModule } from '../../../../runtime/nest-access.module';
import { KnownErrorsModule } from '../../../../runtime/nest-error-filter';
import { createTurns, SMALL_ANSWER_BYTES } from '../../../../runtime/sync/feed-fields';
import { createFeedServer, LOOK_UP_HOLDS_MS, type Asking } from '../../../../runtime/sync/feed-server';
import { SHAPE_RESPONSE_HEADERS } from '../../../../runtime/sync/gateway';
import { feedRoutes } from '../../../../runtime/sync/hono';
import { FeedsModule } from '../../../../runtime/sync/nest';
import type { Feeds } from '../../../../runtime/sync/open-feed';
import type { DrizzleClient } from '../../../../runtime/types/drizzle';

const NORTH = '11111111-1111-4111-8111-111111111111';
const SOUTH = '22222222-2222-4222-8222-222222222222';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const table = (name: string) => pgTable(name, { id: uuid('id').primaryKey(), workspaceId: uuid('workspace_id').notNull() });
const scoped = (name: string) => tableScope(table(name), { ...UNSCOPED, tenantScoped: true, tenantColumn: 'workspaceId' } as ScopeConfig);
const reads = {
	fields: (record: ReturnType<typeof table>) => sql`fields_of(${record.id})`,
	[FIELDS_VERSION]: (on: DrizzleClient, tenant: string) => on.execute<{ version: string }>(sql`version_of(${tenant})`).then(({ rows }) => rows[0]!.version),
} as unknown as ReadsCustomFields;
const FEEDS = {
	purchases: { id: 'purchases', scope: scoped('purchases'), columns: ['id', 'title'], load: 'on_demand', permissions: ['purchase.read'], fields: reads },
	trips: { id: 'trips', scope: scoped('trips'), columns: ['id', 'title'], load: 'whole', permissions: ['trip.read'], fields: reads },
	// An entity without custom fields, beside those that have them.
	notes: { id: 'notes', scope: scoped('notes'), columns: ['id', 'title'], load: 'whole', permissions: ['note.read'] },
} as const satisfies Feeds;

/** The app's database: what it was asked, and what it finds. A test may hold its answers back, or have it fail. */
const database = {
	asked: [] as { sql: string; params: unknown[] }[],
	found: (ids: string[]): Record<string, string> => Object.fromEntries(ids.map((one) => [one, `{"budget":"${Number(one.slice(-12))}"}`])),
	atWork: 0,
	most: 0,
	before: async (_ids: string[]): Promise<void> => undefined,
	version: 'v-1',
	/** Each statement, by what it reads, in the order they came. */
	read: [] as string[],
};
const db = {
	async execute(statement: SQL) {
		const asked = new PgDialect().sqlToQuery(statement);
		const version = asked.sql.startsWith('version_of');
		database.read.push(version ? `version of ${String(asked.params[0])}` : 'values');
		if (version) return { rows: [{ version: database.version }] };
		database.asked.push({ sql: asked.sql, params: asked.params });
		const ids = asked.params[0] as string[];
		database.atWork += 1;
		database.most = Math.max(database.most, database.atWork);
		try {
			await database.before(ids);
			return { rows: Object.entries(database.found(ids)).map(([one, fields]) => ({ id: one, fields })) };
		} finally {
			database.atWork -= 1;
		}
	},
} as unknown as DrizzleClient;
const { found } = database;

/** Electric: what it says to a request, by the test. */
let electricSays: (query: URLSearchParams) => Response | Promise<Response> = () => new Response('[]');
const electric = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (request) => electricSays(new URL(request.url).searchParams) });
const settings = { electricUrl: `http://127.0.0.1:${electric.port}`, electricSecret: undefined, electricInsecure: 'true' };

const logged: string[] = [];
beforeAll(() => {
	const keep = (...said: unknown[]) => void logged.push(said.map(String).join(' '));
	setLoggerFactory(() => ({ debug: keep, log: keep, warn: keep, error: keep }));
});
afterEach(() => {
	database.asked.length = database.read.length = logged.length = 0;
	Object.assign(database, { found, atWork: 0, most: 0, before: async () => undefined, version: 'v-1' });
});
afterAll(async () => {
	setLoggerFactory(consoleLoggerFactory);
	await electric.stop(true);
});

const SCHEMA = { id: { type: 'uuid', pk_index: 0 }, title: { type: 'text' } };
const answer = (body: unknown, headers: Record<string, string> = {}) =>
	new Response(typeof body === 'string' ? body : JSON.stringify(body), {
		headers: { 'content-type': 'application/json', 'electric-handle': 'h-1', 'electric-offset': '0_0', 'electric-schema': JSON.stringify(SCHEMA), 'cache-control': 'public, max-age=604800', ...headers },
	});
const UP_TO_DATE = { headers: { control: 'up-to-date', global_last_seen_lsn: '12' } };
const row = (n: number, operation: string, value: object = {}) => ({ key: `"public"."purchases"/"${id(n)}"`, value: { id: id(n), ...value }, headers: { operation, lsn: '1', txids: [7] } });
/** More rows than are read without a turn. `n` is the first one's number. */
const big = (n: number) => [row(n, 'insert', { title: 'x'.repeat(SMALL_ANSWER_BYTES + 1) }), row(n + 1, 'insert'), UP_TO_DATE];

const GRANTS = { member: { 'purchase.read': ['tenant'], 'trip.read': ['tenant'], 'note.read': ['tenant'] }, guest: { 'note.read': ['tenant'] } };
const ROLES = { source: 'config', grants: GRANTS, defaultRole: 'member', tenants: true, routed: [] } as const;
const who = (header: (name: string) => string | undefined): RequesterContext | null => {
	const [userId, role] = (header('authorization') ?? '').split(' ');
	return userId ? { userId, tenantId: header('x-workspace') ?? NORTH, ...(role === undefined ? {} : { roles: [role] }) } : null;
};

interface Served {
	url: string;
	stop(): Promise<unknown>;
}
const at = (server: unknown) => `http://127.0.0.1:${(server as { address(): AddressInfo }).address().port}`;
const TARGETS: Record<string, (stopping?: AbortSignal) => Promise<Served>> = {
	nest: async () => {
		class DatabaseModule {}
		Global()(DatabaseModule);
		Module({ providers: [{ provide: DRIZZLE, useValue: db }], exports: [DRIZZLE] })(DatabaseModule);
		class AppModule {}
		Module({
			imports: [DatabaseModule, KnownErrorsModule, AccessModule.forRoot(ROLES), FeedsModule.forRoot({ feeds: FEEDS, settings: () => ({ sync: settings, http: { origins: undefined } }) })],
			providers: [{ provide: AUTH_USER_CONTEXT, useValue: { resolveRequester: async (req: { headers: Record<string, string> }) => who((name) => req.headers[name]) } }],
		})(AppModule);
		const app = await NestFactory.create(AppModule, { logger: false });
		await app.listen(0, '127.0.0.1');
		return { url: at(app.getHttpServer()), stop: () => (app.getHttpServer().closeAllConnections?.(), app.close()) };
	},
	hono: async (stopping) => {
		const app = new Hono({ strict: false });
		const step = requesterStep(
			{
				async resolve(r) {
					const requester = who((name) => r.header(name));
					return requester === null ? { refusal: { reason: 'unauthenticated', detail: 'no', instead: 'sign in' } } : { requester };
				},
			},
			createGrantResolver(ROLES),
		);
		app.route('/', feedRoutes({ feeds: FEEDS, settings, db, stopping }, step));
		useNestFallbacks(app);
		const server = await new Promise<ReturnType<typeof serve>>((ready) => {
			const s: ReturnType<typeof serve> = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => ready(s));
		});
		return { url: at(server), stop: () => ((server as { closeAllConnections?: () => void }).closeAllConnections?.(), new Promise((closed) => server.close(closed))) };
	},
};

const soon = async (there: () => boolean) => {
	for (let i = 0; i < 300 && !there(); i++) await Bun.sleep(10);
	return there();
};

describe.each(Object.keys(TARGETS))('%s', (target) => {
	let app: Served;
	beforeAll(async () => {
		app = await TARGETS[target]!();
	});
	afterAll(() => app.stop());

	const ask = (feed = 'purchases', { query = '', headers = {}, ...init }: { query?: string; headers?: Record<string, string>; signal?: AbortSignal; method?: string; body?: string } = {}) =>
		fetch(`${app.url}/sync/shape?feed=${feed}${query}`, { ...init, headers: { authorization: 'ada', ...headers } });

	it('puts them on a row that was added or changed, and on nothing else; the last message stays the last', async () => {
		const messages = [
			row(1, 'insert', { title: 'one' }),
			row(2, 'update', { title: 'two' }),
			row(3, 'delete'),
			{ headers: { control: 'snapshot-end', xmin: '1', xmax: '2', xip_list: [] } },
			{ headers: { event: 'move-out', patterns: [{ pos: 0, value: 'a' }] } },
			// Gone when the values are looked up.
			row(4, 'insert', { title: 'four' }),
			UP_TO_DATE,
		];
		database.found = () => ({ [id(1)]: '{"budget":"12.50","tags":["a","b"]}', [id(2)]: '{"value":["x","y"]}' });
		electricSays = () => answer(messages);
		const answered = await ask();
		expect(answered.status).toBe(200);
		const text = await answered.text();
		expect(JSON.parse(text)).toEqual([
			{ ...messages[0], value: { id: id(1), title: 'one', fields: '{"budget":"12.50","tags":["a","b"]}' } },
			{ ...messages[1], value: { id: id(2), title: 'two', fields: '{"value":["x","y"]}' } },
			messages[2],
			messages[3],
			messages[4],
			{ ...messages[5], value: { id: id(4), title: 'four', fields: '{}' } },
			messages[6],
		]);
		expect(text.endsWith(`${JSON.stringify(UP_TO_DATE)}]`)).toBe(true);
	});

	it("asks once for all of an answer's records, each by its id, in the workspace of whoever asks", async () => {
		electricSays = () => answer([row(1, 'insert'), row(1, 'update', { title: 'b' }), row(2, 'insert'), row(3, 'delete'), UP_TO_DATE]);
		await (await ask('purchases', { headers: { 'x-workspace': SOUTH } })).text();
		expect(database.asked).toEqual([
			{
				sql: 'select "purchases"."id" as id, (fields_of("purchases"."id"))::text as fields from "purchases" where (("purchases"."id" = any($1::uuid[])) and ("purchases"."workspace_id" = $2))',
				params: [[id(1), id(2)], SOUTH],
			},
		]);
	});

	it('says in the schema how to read them, also when there is no row yet, and asks no database then', async () => {
		electricSays = () => answer([UP_TO_DATE]);
		const answered = await ask();
		expect(JSON.parse(answered.headers.get('electric-schema')!)).toEqual({ ...SCHEMA, fields: { type: 'jsonb' } });
		expect(await answered.json()).toEqual([UP_TO_DATE]);
		expect(database.asked).toEqual([]);
		electricSays = () => new Response(JSON.stringify([row(1, 'update'), UP_TO_DATE]));
		expect((await ask()).headers.has('electric-schema')).toBe(false);
	});

	it("the answer's headers are its own: nothing of the old body's length or encoding, and nothing keeps it", async () => {
		const body = Bun.gzipSync(JSON.stringify([row(1, 'insert'), UP_TO_DATE]));
		electricSays = () => new Response(body, { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'electric-handle': 'h-1', 'cache-control': 'public' } });
		const answered = await ask();
		const text = await answered.text();
		expect(JSON.parse(text)[0].value.fields).toBe('{"budget":"1"}');
		expect(answered.headers.get('content-encoding')).toBeNull();
		expect([null, String(Buffer.byteLength(text))]).toContain(answered.headers.get('content-length'));
		expect([answered.headers.get('cache-control'), answered.headers.get('electric-handle')]).toEqual(['no-store', 'h-1']);
	});

	it('a subset has them too, beside what says which rows it is', async () => {
		const metadata = { snapshot_mark: 5, xmin: '1', xmax: '2', xip_list: [] };
		electricSays = () => answer({ metadata, data: [row(6, 'insert')] });
		const answered = await ask('purchases', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"limit":2}' });
		expect(await answered.json()).toEqual({ metadata, data: [{ ...row(6, 'insert'), value: { id: id(6), fields: '{"budget":"6"}' } }] });
	});

	it("says the version of the workspace's fields, read before the values, on an answer with rows and on one without", async () => {
		electricSays = () => answer([row(1, 'insert'), UP_TO_DATE]);
		const answered = await ask('purchases', { headers: { 'x-workspace': SOUTH } });
		expect([answered.headers.get(FIELDS_VERSION_HEADER), database.read]).toEqual(['v-1', [`version of ${SOUTH}`, 'values']]);
		database.version = 'v-2';
		electricSays = () => answer([UP_TO_DATE]);
		expect((await ask()).headers.get(FIELDS_VERSION_HEADER)).toBe('v-2');
		// A page on another origin reads it too.
		expect(SHAPE_RESPONSE_HEADERS as readonly string[]).toContain(FIELDS_VERSION_HEADER);
		electricSays = () => answer([row(1, 'insert')]);
		expect((await ask('notes')).headers.has(FIELDS_VERSION_HEADER)).toBe(false);
	});

	it('leaves every answer but a 200 as it is', async () => {
		const says = async (status: number, body: string | null) => {
			electricSays = () => new Response(body, { status, headers: { 'electric-handle': 'h-2' } });
			const answered = await ask();
			// No version on a 409 or on anything else but a 200.
			expect(answered.headers.has(FIELDS_VERSION_HEADER)).toBe(false);
			return [answered.status, answered.headers.get('electric-handle'), await answered.text()];
		};
		const again = JSON.stringify([{ headers: { control: 'must-refetch' } }]);
		expect(await says(204, null)).toEqual([204, 'h-2', '']);
		expect(await says(409, again)).toEqual([409, 'h-2', again]);
		expect((await says(400, '{}'))[0]).toBe(400);
		expect((await says(503, ''))[0]).toBe(503);
		expect(database.asked).toEqual([]);
	});

	it('an entity without custom fields is streamed as it is written', async () => {
		let go = () => {};
		const held = new Promise<void>((resolve) => (go = resolve));
		const parts = [JSON.stringify(row(1, 'insert')), JSON.stringify(UP_TO_DATE)];
		electricSays = () =>
			new Response(
				new ReadableStream({
					async start(c) {
						c.enqueue(new TextEncoder().encode(`[${parts[0]},`));
						await held;
						c.enqueue(new TextEncoder().encode(`${parts[1]}]`));
						c.close();
					},
				}),
				{ headers: { 'electric-schema': JSON.stringify(SCHEMA) } },
			);
		const answered = await ask('notes');
		const reader = answered.body!.getReader();
		const first = await Promise.race([reader.read(), Bun.sleep(2_000)]);
		go();
		expect(new TextDecoder().decode(first?.value)).toBe(`[${parts[0]},`);
		expect(new TextDecoder().decode((await reader.read()).value)).toBe(`${parts[1]}]`);
		expect(JSON.parse(answered.headers.get('electric-schema')!)).toEqual(SCHEMA);
	});

	it('whoever may not read the record gets nothing, and no value is looked up', async () => {
		electricSays = () => answer([row(1, 'insert')]);
		expect((await ask('purchases', { headers: { authorization: 'eve guest' } })).status).toBe(403);
		expect((await ask('purchases', { headers: { authorization: '' } })).status).toBe(401);
		expect([(await ask('purchases', { headers: { authorization: 'eve guest' } })).headers.has(FIELDS_VERSION_HEADER), database.read]).toEqual([false, []]);
	});

	it('is an error when the values, or the whole answer, are not to be had, and never a row without them', async () => {
		const refused = async () => {
			const answered = await ask();
			const body = await answered.text();
			expect([answered.status, JSON.parse(body).code, body.includes(id(1))]).toEqual([502, 'feed_unavailable', false]);
		};
		electricSays = () => answer([row(1, 'insert'), UP_TO_DATE]);
		database.before = () => Promise.reject(Object.assign(new Error(`no such record ${id(1)}`), { code: '42P01' }));
		await refused();
		expect(logged).toEqual(['the feed purchases: no custom fields could be put in its rows (42P01)']);
		database.before = async () => undefined;
		for (const body of [{ message: 'hello' }, 'null', '[{"headers":', [{ value: { title: 'no id' }, headers: { operation: 'insert' } }]]) {
			electricSays = () => answer(body);
			await refused();
		}
	});

	describe('turns', () => {
		/** Holds the look-up of the record `n`. */
		const holding = () => {
			const held = new Map<number, () => void>();
			database.before = ([first]) => (first === id(1) || first === id(11) ? new Promise<void>((resolve) => void held.set(Number(first.slice(-12)), resolve)) : Promise.resolve());
			return held;
		};
		const says = (byHandle: Record<string, unknown>) => (electricSays = (query) => answer(byHandle[query.get('handle')!]));
		const status = async (answered: Promise<Response>) => (await answered).status;

		it('two big answers go one after the other, whichever feed and whichever request; a small one passes them', async () => {
			says({ a: big(1), b: big(11), small: [row(21, 'insert'), UP_TO_DATE] });
			const held = holding();
			const first = status(ask('purchases', { query: '&handle=a' }));
			expect(await soon(() => held.has(1))).toBe(true);
			// It waited for a change, which was a big one.
			const second = status(ask('trips', { query: '&handle=b&live=true' }));
			await Bun.sleep(50);
			expect(await status(ask('purchases', { query: '&handle=small' }))).toBe(200);
			expect(held.has(11)).toBe(false);
			held.get(1)!();
			expect(await first).toBe(200);
			expect(await soon(() => held.has(11))).toBe(true);
			held.get(11)!();
			expect(await second).toBe(200);
		});

		it('gives the turn back when the look-up fails, and when the page has gone', async () => {
			says({ a: big(1), b: big(11), c: big(21) });
			database.before = async ([first]) => (first === id(1) ? Promise.reject(new Error('no')) : undefined);
			expect(await status(ask('purchases', { query: '&handle=a' }))).toBe(502);
			expect(await status(ask('purchases', { query: '&handle=c' }))).toBe(200);

			const held = holding();
			const first = status(ask('purchases', { query: '&handle=a' }));
			expect(await soon(() => held.has(1))).toBe(true);
			const page = new AbortController();
			const left = ask('purchases', { query: '&handle=b', signal: page.signal }).then(() => 'answered', () => 'left');
			await Bun.sleep(50);
			const last = status(ask('purchases', { query: '&handle=c' }));
			await Bun.sleep(50);
			logged.length = 0;
			page.abort();
			expect(await left).toBe('left');
			await Bun.sleep(50);
			held.get(1)!();
			expect([await first, await last]).toEqual([200, 200]);
			// Nothing was looked up for whoever left, and it is nobody's fault.
			expect([held.has(11), logged]).toEqual([false, []]);
		});

		it('gives the turn back at once when the page goes in the middle of its big answer', async () => {
			let sent = false;
			// The first answer never ends: only its reader's leaving can end it.
			electricSays = (query) => {
				if (query.get('handle') !== 'a') return answer(big(11));
				const half = new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode(JSON.stringify(big(1)).slice(0, -1))), void (sent = true)) });
				return new Response(half);
			};
			const page = new AbortController();
			const left = ask('purchases', { query: '&handle=a', signal: page.signal }).then(() => 'answered', () => 'left');
			expect(await soon(() => sent)).toBe(true);
			await Bun.sleep(100);
			const next = status(ask('purchases', { query: '&handle=b' }));
			const within = (ms: number) => Promise.race([next, Bun.sleep(ms).then(() => 'waiting')]);
			expect(await within(200)).toBe('waiting');
			page.abort();
			expect(await left).toBe('left');
			expect(await within(3_000)).toBe(200);
		});

		// Nest's feeds are told of no stop.
		it.skipIf(target === 'nest')('a stop ends whoever waits for a turn, and whoever asks for one after; the one that has it finishes', async () => {
			const stopping = new AbortController();
			const stopped = await TARGETS[target]!(stopping.signal);
			try {
				// Electric has begun the last answer before the stop, and it grows big after it.
				let begun = false;
				let grow = () => {};
				const text = JSON.stringify(big(21));
				electricSays = (query) => {
					const handle = query.get('handle');
					if (handle !== 'c') return answer(handle === 'a' ? big(1) : big(11));
					const late = new ReadableStream({
						start(c) {
							c.enqueue(new TextEncoder().encode(text.slice(0, 1)));
							grow = () => (c.enqueue(new TextEncoder().encode(text.slice(1))), c.close());
							begun = true;
						},
					});
					return new Response(late);
				};
				const held = holding();
				const from = (handle: string) => status(fetch(`${stopped.url}/sync/shape?feed=purchases&handle=${handle}`, { headers: { authorization: 'ada' } }));
				const within = (asked: Promise<number>) => Promise.race([asked, Bun.sleep(2_000).then(() => 'waiting')]);
				const first = from('a');
				expect(await soon(() => held.has(1))).toBe(true);
				const second = from('b');
				const third = from('c');
				expect(await soon(() => begun)).toBe(true);
				await Bun.sleep(100);
				stopping.abort();
				const atTheStop = await within(second);
				grow();
				const afterIt = await within(third);
				held.get(1)!();
				expect([atTheStop, afterIt, await first]).toEqual([502, 502, 200]);
				expect([held.has(11), logged]).toEqual([false, []]);
			} finally {
				await stopped.stop();
			}
		});
	});
});

describe('turns', () => {
	const order = () => {
		const went: string[] = [];
		return { went, as: (name: string) => (giveBack: () => void) => (went.push(name), giveBack) };
	};

	it('of one person go in the order they were asked for', async () => {
		const take = createTurns(10_000);
		const { went, as } = order();
		const a = await take('ada', []).then(as('a'));
		const [b, c] = [take('ada', []).then(as('b')), take('ada', []).then(as('c'))];
		await Bun.sleep(5);
		expect(went).toEqual(['a']);
		a();
		(await b)();
		(await c)();
		expect(went).toEqual(['a', 'b', 'c']);
	});

	it('go round by person: whoever asks for many holds up somebody else by one', async () => {
		const take = createTurns(10_000);
		const { went, as } = order();
		const first = await take('ada', []).then(as('ada 1'));
		const page = new AbortController();
		const all = [
			take('ada', []).then(as('ada 2')),
			take('ada', []).then(as('ada 3')),
			take('ada', [page.signal]).then(as('ada 4'), () => () => {}),
			take('bob', []).then(as('bob 1')),
			take('cyd', [page.signal]).then(as('cyd 1'), () => () => {}),
			take('bob', []).then(as('bob 2')),
			take('dan', []).then(as('dan 1')),
		];
		// Who leaves keeps nobody's place, their own others' neither.
		page.abort();
		const done = all.map(async (turn) => (await turn)());
		first();
		await Promise.all(done);
		expect(went).toEqual(['ada 1', 'bob 1', 'dan 1', 'ada 2', 'bob 2', 'ada 3']);
		(await take('eve', []))();
	});

	it('whoever leaves is out of the queue at once, also one who had left before', async () => {
		const take = createTurns(10_000);
		const { went, as } = order();
		const a = await take('ada', []).then(as('a'));
		const page = new AbortController();
		const b = take('ada', [new AbortController().signal, page.signal]).then(as('b'), () => void went.push('b left'));
		const c = take('ada', []).then(as('c'));
		page.abort();
		await b;
		await take('ada', [AbortSignal.abort()]).catch(() => void went.push('d left'));
		expect(went).toEqual(['a', 'b left', 'd left']);
		a();
		(await c)();
		expect(went).toEqual(['a', 'b left', 'd left', 'c']);
		(await take('ada', []))();
	});

	it('one that takes too long lets the next go ahead, and counts once when it is done after all', async () => {
		const take = createTurns(40);
		const { went, as } = order();
		const a = await take('ada', []).then(as('a'));
		const b = take('ada', []).then(as('b'));
		const c = take('ada', []).then(as('c'));
		await b;
		expect(went).toEqual(['a', 'b']);
		// `a` is done now, and the turn is `b`'s: it isn't `c`'s yet.
		a();
		await Bun.sleep(5);
		expect(went).toEqual(['a', 'b']);
		(await b)();
		(await c)();
	});
});

describe('the server', () => {
	const grants = new Map(['purchase.read', 'trip.read'].map((permission) => [permission, new Set([TENANT_LEVEL])]));
	const ada: RequesterContext = { userId: 'ada', tenantId: NORTH, grants };
	const asAda: Asking = { requester: ada, again: async () => ({ requester: ada }) };
	const request = (handle: string) => new Request(`http://app/sync/shape?feed=purchases&handle=${handle}`);

	it('a big answer goes ahead when the one before it hangs, and that one is answered when it is done', async () => {
		const serveFeed = createFeedServer({ feeds: FEEDS, settings, db, turnLapsesMs: 50 });
		electricSays = (query) => answer(query.get('handle') === 'a' ? big(1) : big(11));
		let go = () => {};
		database.before = ([first]) => (first === id(1) ? new Promise<void>((resolve) => (go = resolve)) : Promise.resolve());
		const first = serveFeed(request('a'), asAda);
		expect(await soon(() => database.atWork === 1)).toBe(true);
		expect((await serveFeed(request('b'), asAda)).status).toBe(200);
		expect(database.most).toBe(2);
		go();
		expect((await first).status).toBe(200);
	});

	it("somebody else's big answer goes before the rest of those one person has asked for", async () => {
		const serveFeed = createFeedServer({ feeds: FEEDS, settings, db });
		electricSays = (query) => answer(big({ a: 1, b: 11, c: 21, d: 31 }[query.get('handle')!]!));
		const looked: string[] = [];
		let go = () => {};
		database.before = ([first]) => (looked.push(first!), first === id(1) ? new Promise<void>((resolve) => (go = resolve)) : Promise.resolve());
		const asBob: Asking = { requester: { ...ada, userId: 'bob' }, again: async () => ({ requester: { ...ada, userId: 'bob' } }) };
		const answers = [serveFeed(request('a'), asAda)];
		expect(await soon(() => looked.length === 1)).toBe(true);
		for (const [handle, asking] of [['b', asAda], ['c', asAda], ['d', asBob]] as const) {
			answers.push(serveFeed(request(handle), asking));
			await Bun.sleep(50);
		}
		go();
		expect((await Promise.all(answers)).map(({ status }) => status)).toEqual([200, 200, 200, 200]);
		expect(looked).toEqual([1, 31, 11, 21].map(id));
	});

	it('whoever is taken out while their answer waits for its turn or its values gets none of it, a first load too', async () => {
		const serveFeed = createFeedServer({ feeds: FEEDS, settings, db });
		electricSays = () => answer([row(1, 'insert', { title: 'one' })]);
		let go = () => {};
		database.before = () => new Promise<void>((resolve) => (go = resolve));
		let out = false;
		const answered = serveFeed(request('a'), { requester: ada, again: async () => ({ requester: out ? undefined : ada }) });
		expect(await soon(() => database.atWork === 1)).toBe(true);
		await Bun.sleep(LOOK_UP_HOLDS_MS + 50);
		out = true;
		go();
		const refusal = await answered;
		expect([refusal.status, ((await refusal.json()) as { code: string }).code]).toEqual([401, 'unauthenticated']);
	});

	it('an Electric that breaks off half way is an error', async () => {
		const breaks = createServer((_, res) => void res.write(`[${JSON.stringify(row(1, 'insert'))},`, () => setTimeout(() => res.destroy(), 20)));
		await new Promise<void>((ready) => breaks.listen(0, '127.0.0.1', ready));
		const serveFeed = createFeedServer({ feeds: FEEDS, settings: { ...settings, electricUrl: at(breaks) }, db });
		const answered = await serveFeed(request('a'), asAda);
		expect([answered.status, (await answered.json()).code]).toEqual([502, 'feed_unavailable']);
		breaks.close();
	});

	it("doesn't start without the database a feed's custom fields are in, and needs none without them", () => {
		const { notes, purchases } = FEEDS;
		expect(() => createFeedServer({ feeds: { notes, purchases }, settings })).toThrow('The feed purchases has custom fields');
		expect(createFeedServer({ feeds: { notes }, settings })).toBeFunction();
	});
});
