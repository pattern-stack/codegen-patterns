/**
 * `gateway.ts` (SYNC-2), over a fake Electric: what it asks for is what the token says, whatever the request says, and a
 * request it refuses asks for nothing. That a real Electric then gives only the caller's rows is `just test-electric`.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { ConsoleLogger } from '@nestjs/common';

import { consoleLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';
import { feedSigner, type SignedShape } from '../../../../runtime/sync/feed-token';
import { createShapeGateway, MAX_SUBSET_BYTES, type ShapeGatewayOptions } from '../../../../runtime/sync/gateway';

const SECRET = 'a-secret-of-thirty-two-bytes-or-more';
const ELECTRIC = 'http://electric.internal:3000';
const ELECTRIC_SECRET = 'electric-own-secret';
const TENANT = 'tenant-of-the-caller';
const NOW = new Date('2026-01-01T00:00:00Z');

const WHOLE: SignedShape = { table: '"app_tasks"', where: '"tenant" = $1', params: { 1: TENANT }, columns: ['id', 'tenant'] };
const ON_DEMAND: SignedShape = { ...WHOLE, queryableColumns: ['id', 'stage'] };
const EVERY_ROW: SignedShape = { table: '"app_labels"', where: null, params: {}, columns: ['id'] };

const signer = feedSigner(SECRET);
const tokenFor = async (shape: SignedShape, at = NOW) => (await signer.sign('tasks', shape, at)).token;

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

function gateway(answer: () => Promise<Response> = answers(), over: Partial<ShapeGatewayOptions> = {}) {
	return createShapeGateway({
		electricUrl: ELECTRIC,
		electricSecret: ELECTRIC_SECRET,
		tokenSecret: SECRET,
		now: () => NOW,
		fetch: (url, init) => {
			asked.push({ url, init });
			return answer();
		},
		...over,
	});
}

const request = (token: string | null, query = '', init: RequestInit = {}) =>
	new Request(`https://app.example/sync/shape?feed=tasks${query}`, {
		...init,
		headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...(init.headers as Record<string, string>) },
	});
const post = (token: string, body: unknown, query = '') =>
	request(token, query, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } });

/** The refusal's status and code, having checked that Electric was asked for nothing and that the body gives nothing away. */
async function refusal(response: Response, askedFor = 0): Promise<[number, string]> {
	const text = await response.text();
	expect(asked).toHaveLength(askedFor);
	for (const secret of [TENANT, 'electric.internal', ELECTRIC_SECRET, SECRET]) expect(text).not.toContain(secret);
	expect(response.headers.get('cache-control')).toBe('no-store');
	const body = JSON.parse(text) as { statusCode: number; code: string };
	expect(body.statusCode).toBe(response.status);
	return [response.status, body.code];
}

const params = (url: URL) => Object.fromEntries(url.searchParams);
const RULE = { table: '"app_tasks"', where: '"tenant" = $1', 'params[1]': TENANT, columns: '"id","tenant"', secret: ELECTRIC_SECRET };

describe('what Electric is asked', () => {
	it('is the token, and where the client has read to', async () => {
		const response = await gateway()(request(await tokenFor(WHOLE), '&offset=0_0&handle=h1&live=true&cursor=9&u=x&d=y'));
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
		await gateway()(request(await tokenFor(WHOLE), `&${sent}`));
		expect([...asked[0]!.url.searchParams.keys()].sort()).toEqual([...Object.keys(RULE), 'offset'].sort());
		expect(params(asked[0]!.url)).toEqual({ ...RULE, offset: '-1' });
	});

	it('has no header of the request, the token least of all', async () => {
		await gateway()(request(await tokenFor(WHOLE), '&offset=-1', { headers: { cookie: 'session=1', 'x-electric': '1', 'if-none-match': '"e"' } }));
		expect(asked[0]!.init.headers).toBeUndefined();
	});

	it('has no filter only when the token says there is none', async () => {
		await gateway()(request(await tokenFor(EVERY_ROW), '&offset=-1&where=x'));
		expect(params(asked[0]!.url)).toEqual({ table: '"app_labels"', columns: '"id"', secret: ELECTRIC_SECRET, offset: '-1' });
	});

	it('keeps what the address already holds, and has no secret when there is none', async () => {
		const run = gateway(answers(), { electricUrl: 'https://hosted.example/base/?source_id=s1', electricSecret: undefined });
		await run(request(await tokenFor(EVERY_ROW), '&offset=-1&source_id=other'));
		expect(asked[0]!.url.pathname).toBe('/base/v1/shape');
		expect(params(asked[0]!.url)).toEqual({ source_id: 's1', table: '"app_labels"', columns: '"id"', offset: '-1' });
	});

	it('a parameter given twice is refused', async () => {
		expect(await refusal(await gateway()(request(await tokenFor(WHOLE), '&offset=-1&offset=0_0')))).toEqual([400, 'repeated_parameter']);
	});
});

describe('who may ask', () => {
	it('GET and POST only', async () => {
		const token = await tokenFor(WHOLE);
		for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
			const response = await gateway()(request(token, '', { method }));
			expect(response.headers.get('allow')).toBe('GET, POST');
			expect(await refusal(response)).toEqual([405, 'method_not_allowed']);
		}
	});

	it('the holder of a token that opens, sent as one', async () => {
		const other = (await feedSigner(`${SECRET}!`).sign('tasks', WHOLE, NOW)).token;
		const expired = await tokenFor(WHOLE, new Date(NOW.getTime() - 1_800_000));
		expect(await refusal(await gateway()(request(null)))).toEqual([401, 'token_missing']);
		expect(await refusal(await gateway()(request(null, `&token=${await tokenFor(WHOLE)}`)))).toEqual([401, 'token_missing']);
		expect(await refusal(await gateway()(request(null, '', { headers: { authorization: 'Basic eDp5' } })))).toEqual([401, 'token_missing']);
		expect(await refusal(await gateway()(request(other)))).toEqual([401, 'token_invalid']);
		const response = await gateway()(request(expired));
		expect(response.headers.get('www-authenticate')).toBe('Bearer');
		expect(await refusal(response)).toEqual([401, 'token_expired']);
	});

	it('is settled before a body is read', async () => {
		let read = false;
		const body = new ReadableStream({ pull(c) { read = true; c.enqueue(new Uint8Array(1)); c.close(); } }, { highWaterMark: 0 });
		const response = await gateway()(request('not-a-token', '', { method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json' } } as RequestInit));
		expect(await refusal(response)).toEqual([401, 'token_invalid']);
		expect(read).toBe(false);
	});

	it('an app whose secret or address is wrong does not start', () => {
		expect(() => gateway(answers(), { tokenSecret: 'short' })).toThrow('expected at least 32 bytes');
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
		const token = await tokenFor(ON_DEMAND);
		const query = Object.entries(SUBSET).map(([k, v]) => `&subset__${k}=${encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : String(v))}`).join('');
		for (const ask of [post(token, SUBSET, '&offset=0_0&handle=h1'), request(token, `&offset=0_0&handle=h1${query}`)]) {
			asked = [];
			expect((await gateway()(ask)).status).toBe(200);
			expect(params(asked[0]!.url)).toEqual({ ...RULE, offset: '0_0', handle: 'h1' });
			expect(asked[0]!.init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' } });
			expect(JSON.parse(asked[0]!.init.body as string)).toEqual(PRINTED);
		}
	});

	it('is refused for a feed that is read whole, however it is asked', async () => {
		const token = await tokenFor(WHOLE);
		for (const ask of [post(token, SUBSET), post(token, {}), request(token, '&subset__where=true'), request(token, '&subset__anything=1')]) {
			expect(await refusal(await gateway()(ask))).toEqual([400, 'subset_not_allowed']);
		}
	});

	it('names only columns the token lets it name, though the feed carries more', async () => {
		const token = await tokenFor(ON_DEMAND);
		for (const body of [{ where: '"tenant" = $1', params: { 1: 'other' } }, { order_by: '"tenant"' }]) {
			expect(await refusal(await gateway()(post(token, body)))).toEqual([400, 'subset_refused']);
		}
	});

	it('has no other form: no expressions, no second rule, no key it does not know', async () => {
		const token = await tokenFor(ON_DEMAND);
		for (const key of ['order_by_expr', 'where_expr', 'table', 'columns', 'subset', 'secret']) {
			for (const ask of [post(token, { where: 'true = true', [key]: 'x' }), request(token, `&subset__where=true&subset__${key}=x`)]) {
				const response = await gateway()(ask);
				expect(await response.clone().text()).toContain(key);
				expect(await refusal(response)).toEqual([400, 'subset_refused']);
			}
		}
	});

	it('is refused in two places at once, and twice in one', async () => {
		const token = await tokenFor(ON_DEMAND);
		expect(await refusal(await gateway()(post(token, { where: 'true = true' }, '&subset__where=true')))).toEqual([400, 'subset_refused']);
		expect(await refusal(await gateway()(request(token, '&subset__where=true&subset__where=false')))).toEqual([400, 'subset_refused']);
	});

	it('is a JSON object, sent as one', async () => {
		const token = await tokenFor(ON_DEMAND);
		const typed = (type: string) => request(token, '', { method: 'POST', body: '{}', headers: { 'content-type': type } });
		expect(await refusal(await gateway()(typed('text/plain')))).toEqual([415, 'not_json']);
		expect(await refusal(await gateway()(typed('application/x-www-form-urlencoded')))).toEqual([415, 'not_json']);
		for (const body of ['', '{', '[]', '1', 'null', '"x"']) expect(await refusal(await gateway()(post(token, body)))).toEqual([400, 'subset_refused']);
		expect((await gateway()(typed('application/json; charset=utf-8'))).status).toBe(200);
	});

	it("that never arrives whole is a 400, not a crash of the app's", async () => {
		const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"where":')); }, pull(c) { c.error(new Error('the caller left')); } });
		const response = await gateway()(request(await tokenFor(ON_DEMAND), '', { method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json' } } as RequestInit));
		expect(await refusal(response)).toEqual([400, 'subset_refused']);
	});

	it('is at most a megabyte, counted while it is read and not as it is declared', async () => {
		const token = await tokenFor(ON_DEMAND);
		let chunks = 0;
		const endless = new ReadableStream({ pull(c) { chunks += 1; c.enqueue(new Uint8Array(64 * 1024).fill(32)); } });
		const response = await gateway()(request(token, '', { method: 'POST', body: endless, duplex: 'half', headers: { 'content-type': 'application/json' } } as RequestInit));
		expect(await refusal(response)).toEqual([413, 'subset_too_large']);
		expect(chunks).toBeLessThan(20);
		const exact = `{"where":"true = true"}`.padEnd(MAX_SUBSET_BYTES);
		expect((await gateway()(post(token, exact))).status).toBe(200);
		asked = [];
		expect(await refusal(await gateway()(post(token, `${exact} `)))).toEqual([413, 'subset_too_large']);
	});
});

describe('what the caller gets back', () => {
	it('the headers its client reads, and none that names what is behind', async () => {
		const response = await gateway(answers(200, { 'electric-handle': 'h', 'electric-offset': '0_0', 'electric-schema': '{}', server: 'Electric', via: ELECTRIC, 'electric-internal': 'x', 'set-cookie': 'a=b', 'content-encoding': 'gzip', 'access-control-allow-origin': '*' }))(
			request(await tokenFor(WHOLE), '&offset=-1'),
		);
		expect(Object.fromEntries(response.headers)).toEqual({ 'cache-control': 'no-store', 'content-type': 'application/json', 'electric-handle': 'h', 'electric-offset': '0_0', 'electric-schema': '{}' });
	});

	it.each([
		['public, max-age=604800, s-maxage=3600, stale-while-revalidate=2629746', 'private, max-age=604800, stale-while-revalidate=2629746'],
		['no-store', 'private, no-store'],
		['PUBLIC,max-age=5', 'private, max-age=5'],
	])('%j kept as Electric says, but by the caller alone', async (electric, sent) => {
		const response = await gateway(answers(200, { 'cache-control': electric }))(request(await tokenFor(WHOLE), '&offset=-1'));
		expect(response.headers.get('cache-control')).toBe(sent);
	});

	it('a subset and an event stream are not kept', async () => {
		const cached = { 'cache-control': 'public, max-age=60' };
		const subset = await gateway(answers(200, cached))(post(await tokenFor(ON_DEMAND), { where: 'true = true' }));
		expect(subset.headers.get('cache-control')).toBe('no-store');
		const events = await gateway(answers(200, { ...cached, 'content-type': 'text/event-stream' }, 'data: 1\n\n'))(request(await tokenFor(WHOLE), '&live=true&live_sse=true'));
		expect(events.headers.get('cache-control')).toBe('no-store, no-transform');
	});

	it('"start over" with its handle, and "nothing new"', async () => {
		const over = await gateway(answers(409, { 'electric-handle': 'h2' }, '[{"headers":{"control":"must-refetch"}}]'))(request(await tokenFor(WHOLE), '&offset=0_0&handle=h1'));
		expect([over.status, over.headers.get('electric-handle'), await over.text()]).toEqual([409, 'h2', '[{"headers":{"control":"must-refetch"}}]']);
		expect((await gateway(answers(204, {}, null))(request(await tokenFor(WHOLE), '&live=true'))).status).toBe(204);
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
		const response = await gateway(answers(electric, { 'retry-after': '7', location: 'http://elsewhere' }, said))(request(await tokenFor(WHOLE), '&offset=-1'));
		expect(response.headers.get('retry-after')).toBe(code === 'feed_busy' ? '7' : null);
		expect(response.headers.get('location')).toBeNull();
		expect(await refusal(response, 1)).toEqual([status, code]);
		expect(logged).toEqual([`the feed tasks: Electric answered ${electric}`]);
		expect(detail).toEqual([]);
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
			await gateway(answers(500, {}, `"tenant" = '${TENANT}'`))(request(await tokenFor(WHOLE), '&offset=-1'));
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
		const response = await gateway(async () => { throw error; })(request(await tokenFor(WHOLE), '&offset=-1'));
		expect(await refusal(response, 1)).toEqual([502, 'feed_unavailable']);
		expect([...logged, ...detail]).toEqual([`the feed tasks: Electric can't be reached (${code})`]);
	});
});

describe('how long it stays open', () => {
	/** A token with this many milliseconds left. */
	const almostOver = async (ms: number) => ({ token: await tokenFor(WHOLE), now: () => new Date(NOW.getTime() + 1_800_000 - ms) });
	const endless = (type: string) => {
		const seen = { cancelled: false };
		const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: 1\n\n')); }, cancel() { seen.cancelled = true; } });
		return { seen, answer: answers(200, { 'content-type': type }, body) };
	};
	/** What a wait comes to within a second, else 'still open', with what it waits on let go: nothing is left to run on. */
	const within = async <T>(wait: Promise<T>, letGo: () => unknown): Promise<T | 'still open'> => {
		let deadline: ReturnType<typeof setTimeout>;
		const late = new Promise<'still open'>((over) => { deadline = setTimeout(() => over('still open'), 1_000); });
		const first = await Promise.race([wait, late]).finally(() => clearTimeout(deadline));
		if (first === 'still open') await letGo();
		return first;
	};
	/** The whole answer, how its reading failed, or 'still open'. */
	const readToTheEnd = (response: Response) => {
		const reader = response.body!.getReader();
		const all = async () => {
			let text = '';
			for (let read = await reader.read(); !read.done; read = await reader.read()) text += new TextDecoder().decode(read.value);
			return text;
		};
		return within(all().catch((error: Error) => `failed: ${error.message}`), () => reader.cancel());
	};

	it('an event stream ends when the token does, and lets go of Electric', async () => {
		const { token, now } = await almostOver(60);
		const { seen, answer } = endless('text/event-stream');
		const response = await gateway(answer, { now })(request(token, '&live=true&live_sse=true'));
		expect(await readToTheEnd(response)).toBe('data: 1\n\n');
		expect(seen.cancelled).toBe(true);
	});

	it('any other answer cut by the token fails, so it is not taken for a whole one', async () => {
		const { token, now } = await almostOver(60);
		const response = await gateway(endless('application/json').answer, { now })(request(token, '&live=true'));
		expect(await readToTheEnd(response)).toStartWith('failed: the answer was cut');
	});

	it('a request still waiting for a change when the token ends is told to ask for a new one', async () => {
		const { token, now } = await almostOver(40);
		const leave = new AbortController();
		const waiting = createShapeGateway({
			electricUrl: ELECTRIC,
			tokenSecret: SECRET,
			now,
			fetch: (_url, init) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))),
		});
		const answered = await within(waiting(request(token, '&live=true', { signal: leave.signal })), () => leave.abort());
		expect(answered).not.toBe('still open');
		expect(await refusal(answered as Response)).toEqual([401, 'token_expired']);
		expect(logged).toEqual([]);
	});

	it('a caller who leaves closes Electric too, waiting or reading, and one who has left already never opens it', async () => {
		const { seen, answer } = endless('text/event-stream');
		const response = await gateway(answer)(request(await tokenFor(WHOLE), '&live=true&live_sse=true'));
		await response.body!.cancel();
		expect(seen.cancelled).toBe(true);
		expect(asked[0]!.init.signal!.aborted).toBe(true);

		const gone = new AbortController();
		const other = endless('text/event-stream');
		const reading = await gateway(other.answer)(request(await tokenFor(WHOLE), '&live=true', { signal: gone.signal }));
		gone.abort();
		await Bun.sleep(1);
		expect(other.seen.cancelled).toBe(true);
		await reading.body!.cancel().catch(() => undefined);

		asked = [];
		await gateway()(request(await tokenFor(WHOLE), '&live=true'), AbortSignal.abort());
		expect(asked).toEqual([]);
		expect(logged).toEqual([]);
	});
});
