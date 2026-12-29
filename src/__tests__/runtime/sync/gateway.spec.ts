/**
 * `gateway.ts` (SYNC-2), over a fake Electric: what it asks for is the feed it was given, whatever the request says, and
 * a request it refuses asks for nothing. That a real Electric then gives only the caller's rows is `just test-electric`.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { ConsoleLogger } from '@nestjs/common';

import { consoleLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';
import { AppError, errorBody } from '../../../../runtime/errors';
import { createShapeGateway, LONGEST_WAIT_MS, MAX_SUBSET_BYTES, type ShapeGatewayOptions } from '../../../../runtime/sync/gateway';
import type { OpenFeed } from '../../../../runtime/sync/open-feed';

const ELECTRIC = 'http://electric.internal:3000';
const ELECTRIC_SECRET = 'electric-own-secret';
const TENANT = 'tenant-of-the-caller';

const WHERE = `("tenant" = $1) AND 'one-persons-own-mark_' = 'one-persons-own-mark_'`;
const WHOLE: OpenFeed = { id: 'tasks', table: '"app_tasks"', where: WHERE, params: { 1: TENANT }, columns: ['id', 'tenant'], log: 'full' };
const ON_DEMAND: OpenFeed = { ...WHOLE, log: 'changes_only', queryableColumns: ['id', 'stage'] };

interface Asked {
	readonly url: URL;
	readonly init: RequestInit;
}
let asked: Asked[];
let logged: string[];
/** What is logged only when somebody asks for detail. */
let detail: string[];
const LEVEL = process.env.LOG_LEVEL;
const setLevel = (level: string | undefined) => {
	if (level === undefined) delete process.env.LOG_LEVEL;
	else process.env.LOG_LEVEL = level;
};
beforeEach(() => {
	setLevel(undefined);
	asked = [];
	logged = [];
	detail = [];
	const keep = (message: unknown) => void logged.push(String(message));
	setLoggerFactory(() => ({ debug: (message) => void detail.push(String(message)), log: keep, warn: keep, error: keep }));
});
afterEach(() => {
	setLevel(LEVEL);
	setLoggerFactory(consoleLoggerFactory);
});

const ROWS = '[{"headers":{"control":"up-to-date"}}]';
const answers = (status = 200, headers: Record<string, string> = {}, body: BodyInit | null = ROWS) => async () =>
	new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } });

/** The gateway, over `answer`, as the feed's server calls it: an application's error it throws is that error's answer. */
function gateway(answer: () => Promise<Response> = answers(), over: Partial<ShapeGatewayOptions> = {}) {
	const run = createShapeGateway({
		electricUrl: ELECTRIC,
		electricSecret: ELECTRIC_SECRET,
		fetch: (url, init) => {
			asked.push({ url, init });
			return answer();
		},
		...over,
	});
	return async ({ request, feed }: Ask, gone?: AbortSignal): Promise<Response> => {
		try {
			return await run(request, feed, gone);
		} catch (error) {
			if (!(error instanceof AppError)) throw error;
			return Response.json(errorBody(error), { status: error.status, headers: { 'cache-control': 'no-store' } });
		}
	};
}

/** A request, and the feed worked out for whoever sent it. */
interface Ask {
	readonly request: Request;
	readonly feed: OpenFeed;
}
const request = (feed: OpenFeed, query = '', init: RequestInit = {}): Ask => ({ feed, request: new Request(`https://app.example/sync/shape?feed=tasks${query}`, init) });
const post = (feed: OpenFeed, body: unknown, query = ''): Ask =>
	request(feed, query, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } });

/** The refusal's status and code, having checked that Electric was asked for nothing and that the body gives nothing away. */
async function refusal(response: Response, askedFor = 0): Promise<[number, string]> {
	const text = await response.text();
	expect(asked).toHaveLength(askedFor);
	for (const secret of [TENANT, 'electric.internal', ELECTRIC_SECRET]) expect(text).not.toContain(secret);
	expect(response.headers.get('cache-control')).toBe('no-store');
	const body = JSON.parse(text) as { statusCode: number; code: string };
	expect(body.statusCode).toBe(response.status);
	return [response.status, body.code];
}

const params = (url: URL) => Object.fromEntries(url.searchParams);
const RULE = { table: '"app_tasks"', where: WHERE, 'params[1]': TENANT, columns: '"id","tenant"', log: 'full', secret: ELECTRIC_SECRET };

describe('what Electric is asked', () => {
	it('is the feed it was given, and where the client has read to', async () => {
		const response = await gateway()(request(WHOLE, '&offset=0_0&handle=h1&live=true&cursor=9&u=x&d=y'));
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(ROWS);
		expect(asked).toHaveLength(1);
		expect(asked[0]!.url.origin + asked[0]!.url.pathname).toBe(`${ELECTRIC}/v1/shape`);
		expect(params(asked[0]!.url)).toEqual({ ...RULE, offset: '0_0', handle: 'h1', live: 'true', cursor: '9' });
		expect(asked[0]!.init).toMatchObject({ method: 'GET', redirect: 'manual' });
	});

	it('is never what the request says of the rule, whatever the name looks like', async () => {
		const sent = new URLSearchParams([
			['table', 'users'], ['where', 'true'], ['where', '1=1'], ['columns', 'password'], ['params', '{"1":"other"}'], ['params[1]', 'other'], ['params[2]', 'x'],
			['secret', 'mine'], ['api_secret', 'mine'], ['replica', 'full'], ['Table', 'users'], [' where', 'true'], ['source_id', 's'], ['offset', '-1'],
		]);
		await gateway()(request(WHOLE, `&${sent}`));
		expect([...asked[0]!.url.searchParams.keys()].sort()).toEqual([...Object.keys(RULE), 'offset'].sort());
		expect(params(asked[0]!.url)).toEqual({ ...RULE, offset: '-1' });
	});

	it("has no header of the request, the app's sign-in least of all", async () => {
		await gateway()(request(WHOLE, '&offset=-1', { headers: { authorization: 'Bearer sign-in', cookie: 'session=1', 'x-electric': '1', 'if-none-match': '"e"' } }));
		expect(asked[0]!.init.headers).toBeUndefined();
	});

	it('keeps what the address already holds, and has no secret when there is none', async () => {
		const run = gateway(answers(), { electricUrl: 'https://hosted.example/base/?source_id=s1', electricSecret: undefined });
		await run(request(WHOLE, '&offset=-1&source_id=other'));
		expect(asked[0]!.url.pathname).toBe('/base/v1/shape');
		const { secret: _secret, ...rule } = RULE;
		expect(params(asked[0]!.url)).toEqual({ ...rule, source_id: 's1', offset: '-1' });
	});

	it('is no event stream, by either of its names, whatever its value: the refusal says how to wait instead', async () => {
		for (const name of ['live_sse', 'experimental_live_sse']) {
			for (const value of ['true', 'false', '']) {
				const response = await gateway()(request(WHOLE, `&offset=0_0&handle=h1&live=true&${name}=${value}`));
				expect(((await response.clone().json()) as { message: string }).message).toBe(`${name}: a feed has no event stream: ask with live=true`);
				expect(await refusal(response)).toEqual([400, 'no_event_stream']);
			}
		}
	});

	it("is the feed's own log, said or not, at the start, further on and for a subset; the other one is refused, not put right", async () => {
		for (const [feed, own, other] of [[WHOLE, 'full', 'changes_only'], [ON_DEMAND, 'changes_only', 'full']] as const) {
			for (const at of ['&offset=-1', '&offset=now', '&offset=0_0&handle=h1&live=true']) {
				asked = [];
				for (const said of ['', `&log=${own}`]) expect((await gateway()(request(feed, at + said))).status).toBe(200);
				// The same request, so the same feed and the same handle.
				expect(asked[0]!.url.searchParams.get('log')).toBe(own);
				expect(asked[1]!.url.href).toBe(asked[0]!.url.href);
				asked = [];
				for (const wrong of [other, '', `${own}&log=${other}`, 'FULL']) {
					const response = await gateway()(request(feed, `${at}&log=${wrong}`));
					expect(((await response.clone().json()) as { message: string }).message).toBe(`log: this feed is read with log=${own}`);
					expect(await refusal(response)).toEqual([400, 'wrong_log']);
				}
			}
		}
		expect((await gateway()(post(ON_DEMAND, { where: 'true = true' }, '&offset=now&log=changes_only'))).status).toBe(200);
		expect(asked[0]!.url.searchParams.get('log')).toBe('changes_only');
	});

	it('sends no secret where the one it was given is blank', async () => {
		for (const electricSecret of ['', '   ']) {
			await gateway(answers(), { electricSecret })(request(WHOLE, '&offset=-1'));
			expect(asked.at(-1)!.url.searchParams.has('secret')).toBe(false);
		}
	});

	it('a parameter given twice is refused', async () => {
		expect(await refusal(await gateway()(request(WHOLE, '&offset=-1&offset=0_0')))).toEqual([400, 'repeated_parameter']);
	});
});

describe('how it may be asked', () => {
	it('GET and POST only', async () => {
		for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
			const response = await gateway()(request(WHOLE, '', { method }));
			expect(response.headers.get('allow')).toBe('GET, POST');
			expect(await refusal(response)).toEqual([405, 'method_not_allowed']);
		}
	});

	it('an app whose address for Electric is wrong does not start', () => {
		for (const [electricUrl, why] of [
			['electric', 'expected an address'],
			['ftp://electric.internal', 'starts with http:// or https://'],
			['http://me:hunter2@electric.internal', 'no user or password'],
			['http://me@electric.internal', 'no user or password'],
		] as const) {
			let said = '';
			try {
				gateway(answers(), { electricUrl });
			} catch (error) {
				said = String(error);
			}
			expect(said).toContain(why);
			// Refused without being shown: it may hold a password.
			for (const part of ['hunter2', 'electric.internal']) expect(said).not.toContain(part);
		}
		expect(() => gateway(answers(), { electricUrl: 'https://electric.internal/base?source_id=s' })).not.toThrow();
	});
});

describe('a subset', () => {
	const SUBSET = { where: '"stage" = $1 AND "id" > $2', params: { 1: 'open', 2: 'x' }, order_by: '"id" DESC,"stage"', limit: 10, offset: 5 };
	const PRINTED = { ...SUBSET, where: `(${SUBSET.where})`, order_by: '"id" DESC, "stage"' };

	it('goes to Electric printed again, beside the rule, the same way from a query as from a body', async () => {
		const query = Object.entries(SUBSET).map(([k, v]) => `&subset__${k}=${encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : String(v))}`).join('');
		for (const ask of [post(ON_DEMAND, SUBSET, '&offset=0_0&handle=h1'), request(ON_DEMAND, `&offset=0_0&handle=h1${query}`)]) {
			asked = [];
			expect((await gateway()(ask)).status).toBe(200);
			expect(params(asked[0]!.url)).toEqual({ ...RULE, log: 'changes_only', offset: '0_0', handle: 'h1' });
			expect(asked[0]!.init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' } });
			expect(JSON.parse(asked[0]!.init.body as string)).toEqual(PRINTED);
		}
	});

	it('is refused for a feed that is read whole, however it is asked', async () => {
		for (const ask of [post(WHOLE, SUBSET), post(WHOLE, {}), request(WHOLE, '&subset__where=true'), request(WHOLE, '&subset__anything=1')]) {
			expect(await refusal(await gateway()(ask))).toEqual([400, 'subset_not_allowed']);
		}
	});

	it('names only columns the feed lets it name, though it carries more', async () => {
		for (const body of [{ where: '"tenant" = $1', params: { 1: 'other' } }, { order_by: '"tenant"' }]) {
			expect(await refusal(await gateway()(post(ON_DEMAND, body)))).toEqual([400, 'subset_refused']);
		}
	});

	it('has no other form: no expressions, no second rule, no key it does not know', async () => {
		for (const key of ['order_by_expr', 'where_expr', 'table', 'columns', 'subset', 'secret']) {
			for (const ask of [post(ON_DEMAND, { where: 'true = true', [key]: 'x' }), request(ON_DEMAND, `&subset__where=true&subset__${key}=x`)]) {
				const response = await gateway()(ask);
				expect(await response.clone().text()).toContain(key);
				expect(await refusal(response)).toEqual([400, 'subset_refused']);
			}
		}
	});

	it('is refused in two places at once, and twice in one', async () => {
		expect(await refusal(await gateway()(post(ON_DEMAND, { where: 'true = true' }, '&subset__where=true')))).toEqual([400, 'subset_refused']);
		expect(await refusal(await gateway()(request(ON_DEMAND, '&subset__where=true&subset__where=false')))).toEqual([400, 'subset_refused']);
	});

	it('is a JSON object, sent as one', async () => {
		const typed = (type: string) => request(ON_DEMAND, '', { method: 'POST', body: '{}', headers: { 'content-type': type } });
		expect(await refusal(await gateway()(typed('text/plain')))).toEqual([415, 'not_json']);
		expect(await refusal(await gateway()(typed('application/x-www-form-urlencoded')))).toEqual([415, 'not_json']);
		for (const body of ['', '{', '[]', '1', 'null', '"x"']) expect(await refusal(await gateway()(post(ON_DEMAND, body)))).toEqual([400, 'subset_refused']);
		expect((await gateway()(typed('application/json; charset=utf-8'))).status).toBe(200);
	});

	it("that never arrives whole is a 400, not a crash of the app's", async () => {
		const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"where":')); }, pull(c) { c.error(new Error('the caller left')); } });
		const response = await gateway()(request(ON_DEMAND, '', { method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json' } } as RequestInit));
		expect(await refusal(response)).toEqual([400, 'subset_refused']);
	});

	it('is at most a megabyte, counted while it is read and not as it is declared', async () => {
		let chunks = 0;
		const endless = new ReadableStream({ pull(c) { chunks += 1; c.enqueue(new Uint8Array(64 * 1024).fill(32)); } });
		const response = await gateway()(request(ON_DEMAND, '', { method: 'POST', body: endless, duplex: 'half', headers: { 'content-type': 'application/json' } } as RequestInit));
		expect(await refusal(response)).toEqual([413, 'subset_too_large']);
		expect(chunks).toBeLessThan(20);
		const exact = `{"where":"true = true"}`.padEnd(MAX_SUBSET_BYTES);
		expect((await gateway()(post(ON_DEMAND, exact))).status).toBe(200);
		asked = [];
		expect(await refusal(await gateway()(post(ON_DEMAND, `${exact} `)))).toEqual([413, 'subset_too_large']);
	});
});

describe('what the caller gets back', () => {
	it('the headers its client reads, and none that names what is behind', async () => {
		const response = await gateway(answers(200, { 'electric-handle': 'h', 'electric-offset': '0_0', 'electric-schema': '{}', server: 'Electric', via: ELECTRIC, 'electric-internal': 'x', 'set-cookie': 'a=b', 'content-encoding': 'gzip', 'access-control-allow-origin': '*' }))(
			request(WHOLE, '&offset=-1'),
		);
		expect(Object.fromEntries(response.headers)).toEqual({ 'cache-control': 'no-store', 'content-type': 'application/json', 'electric-handle': 'h', 'electric-offset': '0_0', 'electric-schema': '{}' });
	});

	it('nothing that a browser or a cache may keep, whatever Electric says of it', async () => {
		for (const electric of ['public, max-age=604800, s-maxage=3600, stale-while-revalidate=2629746', 'private, max-age=5']) {
			const kept = { 'cache-control': electric };
			const sent = [
				await gateway(answers(200, kept))(request(WHOLE, '&offset=-1')),
				await gateway(answers(204, kept, null))(request(WHOLE, '&live=true')),
				await gateway(answers(409, kept))(request(WHOLE, '&offset=0_0&handle=h1')),
				await gateway(answers(200, kept))(post(ON_DEMAND, { where: 'true = true' })),
			];
			expect(sent.map((response) => response.headers.get('cache-control'))).toEqual(['no-store', 'no-store', 'no-store', 'no-store']);
		}
	});

	it('"start over" with its handle, and "nothing new"', async () => {
		const over = await gateway(answers(409, { 'electric-handle': 'h2' }, '[{"headers":{"control":"must-refetch"}}]'))(request(WHOLE, '&offset=0_0&handle=h1'));
		expect([over.status, over.headers.get('electric-handle'), await over.text()]).toEqual([409, 'h2', '[{"headers":{"control":"must-refetch"}}]']);
		expect((await gateway(answers(204, {}, null))(request(WHOLE, '&live=true'))).status).toBe(204);
	});

	it.each([
		[400, 400, 'feed_request_refused'],
		[429, 429, 'feed_busy'],
		[503, 503, 'feed_busy'],
		[401, 502, 'feed_unavailable'],
		[403, 502, 'feed_unavailable'],
		[302, 502, 'feed_unavailable'],
		[404, 502, 'feed_unavailable'],
		[500, 502, 'feed_unavailable'],
		[418, 502, 'feed_unavailable'],
	])('a %i of Electric is a %i of our own; the server logs which feed and which status, and never what it said', async (electric, status, code) => {
		const said = `"tenant" = '${TENANT}' at ${ELECTRIC}`;
		const response = await gateway(answers(electric, { 'retry-after': '7', location: 'http://elsewhere' }, said))(request(WHOLE, '&offset=-1'));
		expect(response.headers.get('retry-after')).toBe(code === 'feed_busy' ? '7' : null);
		expect(response.headers.get('location')).toBeNull();
		expect(await refusal(response, 1)).toEqual([status, code]);
		expect(logged).toEqual([`the feed tasks: Electric answered ${electric}`]);
		expect(detail).toEqual([]);
	});

	describe('a 400 of Electric about the part of the question that the app wrote', () => {
		const about = (errors: unknown) => JSON.stringify({ message: 'Invalid request', errors });
		const COLUMNS = { columns: ['The following columns are not found on the table: notes'] };

		it('is "not ready yet" to the client, which asks again and keeps its rows; the log names the feed and the column, once', async () => {
			let body = about(COLUMNS);
			let status = 400;
			const ask = gateway(async () => new Response(body, { status }));
			for (let i = 0; i < 3; i += 1) expect(await refusal(await ask(request(WHOLE, '&offset=0_0&handle=h1')), i + 1)).toEqual([503, 'feed_not_ready']);
			expect(logged).toHaveLength(1);
			expect(logged[0]).toStartWith("the feed tasks: Electric doesn't know its table as the app does (columns: The following columns are not found on the table: notes). ");
			// Read again, and then unknown once more: that is another migration.
			[body, status] = [ROWS, 200];
			await ask(request(WHOLE, '&offset=0_0&handle=h1'));
			[body, status] = [about(COLUMNS), 400];
			await ask(request(WHOLE, '&offset=0_0&handle=h1'));
			expect(logged).toHaveLength(2);
		});

		it('says of a rule only that it is one, since Electric can quote it', async () => {
			const response = await gateway(answers(400, {}, about({ where: [`At location 0: "tenant" = '${TENANT}'`] })))(request(WHOLE, '&offset=-1'));
			expect(await refusal(response, 1)).toEqual([503, 'feed_not_ready']);
			expect(logged[0]).toContain('does (where).');
			expect(logged[0]).not.toContain(TENANT);
		});

		it.each([
			['the place it was read to', { offset: ['has invalid format'] }],
			['both', { ...COLUMNS, handle: ["can't be blank when offset != -1"] }],
			['nothing', {}],
			['no list of errors', null],
		])("stays the client's when it is about %s", async (_name, errors) => {
			expect(await refusal(await gateway(answers(400, {}, about(errors)))(request(WHOLE, '&offset=5_0')), 1)).toEqual([400, 'feed_request_refused']);
			expect(logged).toEqual(['the feed tasks: Electric answered 400']);
		});
	});

	// Nest's prints a debug line unless it is told not to, and doesn't read `LOG_LEVEL`. This is the one its `Logger` hands every
	// line to. `Logger` itself is one for the whole process, which other tests turn off and spy on (`logger.spec.ts` has the binding).
	it.each([
		['nothing', undefined, false],
		['LOG_LEVEL=log', 'log', false],
		['LOG_LEVEL=debug', 'debug', true],
	])("Nest's logger prints what Electric said only when LOG_LEVEL asks for it: %s", async (_name, level, prints) => {
		setLevel(level);
		setLoggerFactory((context) => new ConsoleLogger(context));
		const printed: string[] = [];
		const write = spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => printed.push(String(text)) > 0);
		try {
			await gateway(answers(500, {}, `"tenant" = '${TENANT}'`))(request(WHOLE, '&offset=-1'));
		} finally {
			write.mockRestore();
		}
		expect(printed.join('')).toContain('the feed tasks: Electric answered 500');
		expect(printed.join('').includes(TENANT)).toBe(prints);
	});

	it.each([
		// Node: the reason is the cause's. Bun: it is the error's own. And one that has none.
		['ECONNREFUSED', Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ECONNREFUSED ${ELECTRIC}`), { code: 'ECONNREFUSED' }) })],
		['ConnectionRefused', Object.assign(new Error(`Unable to connect to ${ELECTRIC}/v1/shape?secret=${ELECTRIC_SECRET}`), { code: 'ConnectionRefused' })],
		['TypeError', new TypeError(`Request cannot be constructed from a URL that includes credentials: ${ELECTRIC}/v1/shape?secret=${ELECTRIC_SECRET}&params[1]=${TENANT}`)],
	])('an Electric that is not there (%s) is a 502 that names no address, and neither does the log', async (code, error) => {
		const response = await gateway(async () => { throw error; })(request(WHOLE, '&offset=-1'));
		expect(await refusal(response, 1)).toEqual([502, 'feed_unavailable']);
		expect([...logged, ...detail]).toEqual([`the feed tasks: Electric can't be reached (${code})`]);
	});
});

describe('how long it stays open', () => {
	const endless = () => {
		const seen = { cancelled: false };
		const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[')); }, cancel() { seen.cancelled = true; } });
		return { seen, answer: answers(200, {}, body) };
	};
	describe('how long a request may wait for the next change', () => {
		/** An Electric that never answers by itself, and stops when it is told to. */
		const silent = (over: Partial<ShapeGatewayOptions> = {}) =>
			gateway(() => new Promise((_, reject) => asked.at(-1)!.init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))), { longestWaitMs: 20, ...over });
		const first = <T>(answer: Promise<T>, ms: number) => Promise.race([answer, new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), ms))]);

		it('ends one that Electric leaves without an answer, and says so in the log', async () => {
			const answer = await first(silent()(request(WHOLE, '&live=true')), 2000);
			if (answer === 'waiting') throw new Error('it still waits');
			expect(answer.status).toBe(502);
			expect(((await answer.json()) as { code: string }).code).toBe('feed_unavailable');
			expect(asked[0]!.init.signal!.aborted).toBe(true);
			expect(logged).toEqual(['the feed tasks: Electric did not answer within 20 ms']);
		});

		it('is longer than Electric waits by itself, and is no limit for a first load', async () => {
			expect(LONGEST_WAIT_MS).toBeGreaterThan(20_000);
			const caller = new AbortController();
			const load = silent()(request(WHOLE, '', { signal: caller.signal }));
			expect(await first(load, 100)).toBe('waiting');
			caller.abort();
			await load;
		});

		it('is over once Electric has begun to answer: the rest of the answer arrives whole', async () => {
			let end = (): void => {};
			const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[')); end = () => { c.enqueue(new TextEncoder().encode(']')); c.close(); }; } });
			const answer = await gateway(answers(200, {}, body), { longestWaitMs: 20 })(request(WHOLE, '&live=true'));
			setTimeout(end, 100);
			expect(await answer.text()).toBe('[]');
			expect(logged).toEqual([]);
		});
	});

	describe('a request that is to be answered now', () => {
		/** A question Electric says nothing to, until whoever asked lets go of it. */
		const left = () => new Promise<Response>((_, reject) => asked.at(-1)!.init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
		const again = (ms: number, times: number) => `the feed tasks: Electric had not begun to answer after ${ms} ms and is asked once more (number ${times} since the app started)`;
		/** An Electric that forgets the first who asks, and answers whoever asks next. */
		const forgetful = (over: Partial<ShapeGatewayOptions> = {}) =>
			gateway(async () => {
				if (asked.length > 1) return answers()();
				return left();
			}, { askAgainMs: 20, ...over });

		it.each([
			['a first load', () => request(WHOLE, '&offset=-1')],
			['a subset', () => post(ON_DEMAND, { limit: 1 })],
		])('is asked once more when Electric has forgotten it: %s', async (_what, ask) => {
			const answer = await forgetful()(ask());
			expect([answer.status, await answer.text()]).toEqual([200, ROWS]);
			expect(asked.map(({ url }) => String(url))).toEqual([String(asked[0]!.url), String(asked[0]!.url)]);
			expect(asked.map(({ init }) => init.body)).toEqual([asked[0]!.init.body, asked[0]!.init.body]);
			expect(asked.map(({ init }) => init.signal!.aborted)).toEqual([true, false]);
			expect(logged).toEqual([again(20, 1)]);
		});

		it('is a line in the log each time, with how many there were, and none when Electric answers in time', async () => {
			// Every other question is forgotten.
			const load = gateway(() => (asked.length % 2 === 0 ? answers()() : left()), { askAgainMs: 10 });
			for (let i = 0; i < 2; i += 1) expect((await load(request(WHOLE, '&offset=-1'))).status).toBe(200);
			expect(logged).toEqual([again(10, 1), again(10, 2)]);
			logged = [];
			await gateway(answers(), { askAgainMs: 10 })(request(WHOLE, '&offset=-1'));
			await Bun.sleep(30);
			expect(logged).toEqual([]);
		});

		it('gets its rows when the second question takes long too, and is not asked a third time', async () => {
			const load = gateway(() => (asked.length === 1 ? left() : Bun.sleep(80).then(answers())), { askAgainMs: 10 });
			const answer = await load(request(WHOLE, '&offset=-1'));
			expect([answer.status, await answer.text()]).toEqual([200, ROWS]);
			expect(asked).toHaveLength(2);
		});

		it('is asked once more and no oftener: the second waits as long as it takes', async () => {
			const caller = new AbortController();
			const load = gateway(left, { askAgainMs: 10 })(
				request(WHOLE, '&offset=-1', { signal: caller.signal }),
			);
			await Bun.sleep(80);
			expect(asked.map(({ init }) => init.signal!.aborted)).toEqual([true, false]);
			caller.abort();
			expect((await load).status).toBe(502);
			expect(asked.map(({ init }) => init.signal!.aborted)).toEqual([true, true]);
			expect(logged).toEqual([again(10, 1)]);
		});

		it('is not asked again once it is answered, however long the answer takes, or once its caller has left', async () => {
			let end = (): void => {};
			const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[')); end = () => { c.enqueue(new TextEncoder().encode(']')); c.close(); }; } });
			const answer = await gateway(answers(200, {}, body), { askAgainMs: 20 })(request(WHOLE, '&offset=-1'));
			setTimeout(end, 80);
			expect(await answer.text()).toBe('[]');
			expect(asked).toHaveLength(1);

			const caller = new AbortController();
			asked.length = 0;
			const load = forgetful()(request(WHOLE, '&offset=-1', { signal: caller.signal }));
			await Bun.sleep(1);
			caller.abort();
			await load;
			await Bun.sleep(40);
			expect(asked).toHaveLength(1);
			expect(logged).toEqual([]);
		});

		it('an Electric that is not there is told at once, and one that is gone by the second time as well', async () => {
			const refused = Object.assign(new Error('x'), { code: 'ConnectionRefused' });
			expect((await gateway(async () => { throw refused; }, { askAgainMs: 20 })(request(WHOLE, '&offset=-1'))).status).toBe(502);
			expect(asked).toHaveLength(1);
			asked.length = 0;
			expect((await gateway(() => (asked.length === 1 ? left() : Promise.reject(refused)), { askAgainMs: 20 })(request(WHOLE, '&offset=-1'))).status).toBe(502);
			expect(asked).toHaveLength(2);
			const gone = "the feed tasks: Electric can't be reached (ConnectionRefused)";
			expect(logged).toEqual([gone, again(20, 1), gone]);
		});

		it('one that waits for a change is not asked again', async () => {
			const answer = await gateway(left, { askAgainMs: 10, longestWaitMs: 60 })(request(WHOLE, '&live=true'));
			expect(answer.status).toBe(502);
			expect(asked).toHaveLength(1);
		});
	});

	it('a caller who leaves closes Electric too, waiting or reading, and one who has left already never opens it', async () => {
		const { seen, answer } = endless();
		const response = await gateway(answer)(request(WHOLE, '&live=true'));
		await response.body!.cancel();
		expect(seen.cancelled).toBe(true);
		expect(asked[0]!.init.signal!.aborted).toBe(true);

		const gone = new AbortController();
		const other = endless();
		const reading = await gateway(other.answer)(request(WHOLE, '&live=true', { signal: gone.signal }));
		gone.abort();
		await Bun.sleep(1);
		expect(other.seen.cancelled).toBe(true);
		// Whoever still holds the answer finds it ended: a failure would be a line in the log for every page closed.
		expect(await reading.text()).toBe('[');

		asked = [];
		// Left while it was looked up what they may read: a first load as well as one that waits.
		for (const query of ['&live=true', '&offset=-1']) {
			expect((await gateway()(request(WHOLE, query), AbortSignal.abort())).status).toBe(502);
			expect((await gateway()(request(WHOLE, query, { signal: AbortSignal.abort() }))).status).toBe(502);
		}
		expect(asked).toEqual([]);
		expect(logged).toEqual([]);
	});

	it('an answer Electric breaks off fails, so it is not taken for a whole one', async () => {
		let breakOff: () => void = () => undefined;
		const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[')); breakOff = () => c.error(new Error('gone')); } });
		const response = await gateway(answers(200, {}, body))(request(WHOLE, '&offset=-1'));
		const read = response.text();
		breakOff();
		await expect(read).rejects.toThrow();
	});
});
