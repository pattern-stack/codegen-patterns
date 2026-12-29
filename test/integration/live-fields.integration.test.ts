/**
 * Live custom fields on a real Postgres and a real Electric (FIELDS-2, "Live feeds"): the generated frontend of
 * `test/fixtures/feeds-fields-live` on the generated app it belongs to, the Hono one on Bun and the Nest one on Node, each in a
 * process of its own (`_fields-server.ts`). The page's packages are the frontend's own list, installed from npm, and each page
 * is a process too (`_fields-page.ts`), which keeps every answer it got: whoever may not see a value is looked for in the bytes.
 *
 * What the step that puts the fields in does with each kind of answer is `feed-custom-fields`'s subject, and what the page does
 * when the fields change the frontend smoke's (`run/fields-live.ts`), both over an Electric that is made up. This one's is all of
 * it together. Between an app and its Electric stands a proxy that can hold an answer half way.
 *
 * The cases that don't measure are started together, each with workspaces of its own, and each test waits for its case. The two
 * that measure run after them, one at a time, and their figures are printed at the end.
 *
 * `just test-electric`, in CI's integration job. Without Docker it fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';

import { mergeFrontendDeps } from '../../src/cli/shared/init-scaffold';
import { startElectric, type ElectricStack } from './_electric';
import { FEED_PROJECTS } from './_feed-apps';
import type { Asked, Commands, Holds, Live, Reply } from './_fields-page';
import { serveApart, type Served } from './_fields-server';

type Target = keyof typeof FEED_PROJECTS;
const TARGETS = ['hono', 'nest'] as const satisfies readonly Target[];
const projects = TARGETS.map((target) => [target, FEED_PROJECTS[target]('feeds-fields-live')] as const);

let stack: ElectricStack | undefined;
let pool: Pool | undefined;
let folder: string | undefined;
let proxy: ReturnType<typeof Bun.serve> | undefined;
const apps = new Map<Target, Served>();
const pages: Page[] = [];
/** For the person who reads the run. */
const measured: string[] = [];

// ---- Between an app and its Electric.

/** By a workspace's id: the next answer of its feed's start is sent half, and the rest when this resolves. */
const holds = new Map<string, Promise<void>>();

function proxyTo(electric: string): ReturnType<typeof Bun.serve> {
	return Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		// A request that waits for a change is quiet for 20 seconds.
		idleTimeout: 0,
		async fetch(request) {
			const at = new URL(request.url);
			// A subset is asked for by `POST`, with what is asked in its body.
			const type = request.headers.get('content-type');
			const answer = await fetch(`${electric}${at.pathname}${at.search}`, {
				method: request.method,
				signal: request.signal,
				headers: { 'accept-encoding': 'identity', ...(type !== null && { 'content-type': type }) },
				...(request.method === 'POST' && { body: await request.arrayBuffer() }),
			});
			const headers = new Headers(answer.headers);
			headers.delete('content-length');
			headers.delete('content-encoding');
			const workspace = at.searchParams.get('offset') === '-1' ? [...holds.keys()].find((id) => decodeURIComponent(at.search).includes(id)) : undefined;
			if (workspace === undefined) return new Response(answer.body, { status: answer.status, headers });
			const released = holds.get(workspace)!;
			holds.delete(workspace);
			const bytes = new Uint8Array(await answer.arrayBuffer());
			const half = new ReadableStream<Uint8Array>({
				async start(out) {
					out.enqueue(bytes.slice(0, bytes.length >> 1));
					await released;
					out.enqueue(bytes.slice(bytes.length >> 1));
					out.close();
				},
			});
			return new Response(half, { status: answer.status, headers });
		},
	});
}

// ---- Who asks, and what they ask over REST.

interface Person {
	readonly target: Target;
	readonly workspace: string;
	/** What requests are sent with as `Authorization`, and the session the page is told of. */
	readonly as: string;
}
const person = (target: Target, name: string, workspace: string = randomUUID()): Person => ({ target, workspace, as: `${name};${workspace}` });

type Json = Record<string, any>;
async function send(who: Person, method: string, path: string, body?: object): Promise<{ status: number; text: string; body: Json; headers: Headers }> {
	const answer = await fetch(`${apps.get(who.target)!.url}${path}`, {
		method,
		headers: { authorization: who.as, ...(body && { 'content-type': 'application/json' }) },
		...(body && { body: JSON.stringify(body) }),
	});
	const text = await answer.text();
	return { status: answer.status, text, headers: answer.headers, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : {} };
}
async function ok(who: Person, method: string, path: string, body?: object): Promise<Json> {
	const answer = await send(who, method, path, body);
	if (answer.status >= 300) throw new Error(`${method} ${path} → ${answer.status} ${answer.text}`);
	return answer.body;
}
const make = async (who: Person, path: string, body: object): Promise<string> => (await ok(who, 'POST', path, body)).id as string;

/** One field of `entityType`, with its options in this order when it is a choice. */
async function define(who: Person, entityType: string, key: string, type: string, options: readonly string[] = []): Promise<{ id: string; options: Record<string, string> }> {
	const id = await make(who, '/field_definitions', { entityType, key, label: key, type });
	const made: Record<string, string> = {};
	for (const [i, option] of options.entries()) made[option] = await make(who, '/field_options', { fieldId: id, key: option, label: option, position: i });
	return { id, options: made };
}

/** `n` copies of one record, its values and its choices, in the database: ids by the record's own and a number. */
async function copies(entity: 'purchase' | 'purchase_line' | 'voucher' | 'parcel', template: string, n: number): Promise<void> {
	const id = 'md5($1 || n)::uuid';
	const copy = (table: string, column: string) =>
		pool!.query(
			`INSERT INTO ${table} SELECT (jsonb_populate_record(t, jsonb_build_object('${column}', ${id}))).* FROM ${table} t, generate_series(1, $2::int) n WHERE t.${column} = $1::uuid`,
			[template, n],
		);
	await copy(`app_${entity}s`, 'id');
	await copy(`app_${entity}_field_values`, `${entity}_id`);
	await copy(`app_${entity}_field_choices`, `${entity}_id`);
}

// ---- The pages.

class Page {
	#next = 0;
	readonly #waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	#child!: ReturnType<typeof Bun.spawn>;

	/** A process with the page loaded, its feeds not opened yet. */
	static async load(who: Person, options: { spread?: number } = {}): Promise<Page> {
		const page = new Page();
		const gone = (code: number | null) => {
			for (const one of page.#waiting.values()) one.reject(new Error(`the page of ${who.as} on ${who.target} ended (${code})`));
		};
		const ready = new Promise((resolve, reject) => page.#waiting.set(-1, { resolve, reject }));
		page.#child = Bun.spawn(['bun', 'run', 'page.ts', JSON.stringify({ url: apps.get(who.target)!.url, origin: 'https://app.test', as: who.as, ...options })], {
			cwd: join(folder!, who.target),
			stdout: 'inherit',
			stderr: 'inherit',
			ipc: ({ n, value, failed }: Reply) => {
				const one = page.#waiting.get(n);
				page.#waiting.delete(n);
				if (failed === undefined) one?.resolve(value);
				else one?.reject(new Error(failed));
			},
		});
		void page.#child.exited.then(gone);
		pages.push(page);
		await ready;
		return page;
	}

	static async open(who: Person, feeds: readonly Live[], options: { spread?: number } = {}): Promise<Page> {
		const page = await Page.load(who, options);
		await page.tell('open', { feeds });
		return page;
	}

	tell<K extends keyof Commands>(what: K, take: Commands[K]['take']): Promise<Commands[K]['give']> {
		const n = this.#next++;
		const reply = new Promise<unknown>((resolve, reject) => this.#waiting.set(n, { resolve, reject }));
		this.#child.send({ n, do: what, ...take });
		return reply as Promise<Commands[K]['give']>;
	}
	holds = (feed: Live): Promise<Holds> => this.tell('holds', { feed });
	asked = (): Promise<readonly Asked[]> => this.tell('asked', {});
	answered = (text: string): Promise<readonly Asked[]> => this.tell('answered', { text });
	close = (): void => this.#child.kill();

	/** A row's custom fields, by its id; `undefined` when the page holds no such row. */
	async fields(feed: Live, id: string): Promise<unknown> {
		return (await this.holds(feed)).rows.find((row) => row.id === id)?.fields;
	}
}

/** Asks until what is there is what is expected, then answers how long that took. */
async function becomes(what: string, got: () => unknown, expected: unknown, seconds = 10): Promise<number> {
	const from = Date.now();
	for (;;) {
		const now = await got();
		if (Bun.deepEquals(now, expected, true)) return Date.now() - from;
		if (Date.now() - from > seconds * 1000) throw new Error(`${what}: after ${seconds} seconds it is ${JSON.stringify(now)}, not ${JSON.stringify(expected)}`);
		await Bun.sleep(20);
	}
}
const count = (page: Page, feed: Live) => async () => (await page.holds(feed)).rows.length;
/** Each feed's next request is out, waiting for a change. */
const waiting = (page: Page, feeds: readonly Live[]) =>
	becomes(
		'the feeds that wait for a change',
		async () => {
			const asked = await page.asked();
			return feeds.filter((feed) => asked.some((one) => one.feed === feed && one.waits && one.to === undefined));
		},
		[...feeds],
	);
/** How often a feed was asked for from its start. */
const openings = async (page: Page, feed: Live): Promise<number> => (await page.asked()).filter((one) => one.feed === feed && one.offset === '-1').length;

// ---- The cases that run side by side.

const PART = 0.02;

const CASES: Readonly<Record<string, (target: Target) => Promise<void>>> = {
	'after the first load a live row has the fields REST has, of every type, and so has a row of a subset': async (target) => {
		const ada = person(target, 'ada');
		for (const [key, type, options] of [
			['remark', 'text'], ['budget', 'number'], ['gift', 'boolean'], ['due_on', 'date'], ['seen_at', 'moment'], ['bought_from', 'supplier'], ['never_set', 'text'],
			['paid_with', 'option', ['card', 'cash']], ['tags', 'options', ['food', 'travel', 'home']], ['value', 'options', ['x', 'y']],
		] as [string, string, string[]?][]) await define(ada, 'purchase', key, type, options);
		const retired = await define(ada, 'purchase', 'old', 'text');
		await define(ada, 'purchase_line', 'secret', 'text');
		await define(ada, 'supplier', 'rating', 'number');
		const supplier = await make(ada, '/suppliers', { name: 'Corner Bakery', fields: { rating: '4.50' } });
		// The letters outside ASCII hold that a feed's live code reads an answer by its bytes (`textOf`, emit-live.ts): a page on Bun.
		const values = {
			remark: 'a "quoted" word, ünïcode 🍞\nand a second line', budget: '12345678901234567.50', gift: false, due_on: '2027-04-01', seen_at: '2027-04-01T10:20:30.123+02:00',
			bought_from: supplier, paid_with: 'cash', tags: ['travel', 'food'], value: ['x', 'y'], old: 'long gone',
		};
		const full = await make(ada, '/purchases', { title: 'Brötchen 🍞', fields: values });
		const bare = await make(ada, '/purchases', { title: 'Nothing' });
		const line = await make(ada, '/purchase_lines', { purchaseId: full, note: 'one', fields: { secret: 'of the line' } });
		await ok(ada, 'DELETE', `/field_definitions/${retired.id}`);

		const page = await Page.open(ada, ['purchases', 'purchase_lines']);
		await becomes('the purchases', count(page, 'purchases'), 2, 20);
		await becomes('the lines', count(page, 'purchase_lines'), 1);
		const { old: _, ...kept } = values;
		expect(await page.fields('purchases', full)).toEqual({ ...kept, seen_at: '2027-04-01T08:20:30.123Z', tags: ['food', 'travel'] });
		for (const [feed, path, id] of [['purchases', '/purchases', full], ['purchases', '/purchases', bare], ['purchase_lines', '/purchase_lines', line]] as const) {
			expect(await page.fields(feed, id)).toEqual((await ok(ada, 'GET', `${path}/${id}`)).fields);
		}

		// A page reads a feed that is loaded on demand over REST, so its subsets are asked for here.
		const subset = await send(ada, 'POST', '/sync/shape?feed=suppliers&offset=-1', { where: '"name" = $1', params: { '1': 'Corner Bakery' } });
		expect([subset.status, subset.body.data?.map((row: Json) => [row.value.id, JSON.parse(row.value.fields)])]).toEqual([200, [[supplier, (await ok(ada, 'GET', `/suppliers/${supplier}`)).fields]]]);
		expect(JSON.parse(subset.headers.get('electric-schema')!).fields).toEqual({ type: 'jsonb' });
	},

	'a save of only fields shows, one of only a column leaves them whole, and so do a clearing, a new record, quick saves and a clock that stands still': async (target) => {
		const ada = person(target, 'ada');
		await define(ada, 'purchase', 'remark', 'text');
		await define(ada, 'purchase', 'budget', 'number');
		await define(ada, 'purchase', 'tags', 'options', ['food', 'home']);
		const id = await make(ada, '/purchases', { title: 'Tea', fields: { remark: 'first', budget: '1', tags: ['home'] } });
		const page = await Page.open(ada, ['purchases']);
		const shows = (what: string, expected: object) => becomes(what, () => page.fields('purchases', id), expected);
		const save = (data: object) => page.tell('call', { api: 'purchase', method: 'update', args: [id, data] });
		await shows('the first load', { remark: 'first', budget: '1', tags: ['home'] });
		await waiting(page, ['purchases']);

		await save({ fields: { remark: 'second' } });
		await shows('a save of only fields', { remark: 'second', budget: '1', tags: ['home'] });

		await save({ title: 'Coffee' });
		await becomes('a save of only a column', async () => (await page.holds('purchases')).rows[0]!.title, 'Coffee');
		expect(await page.fields('purchases', id)).toEqual({ remark: 'second', budget: '1', tags: ['home'] });

		await save({ fields: { remark: null } });
		await shows('a clearing of one', { budget: '1', tags: ['home'] });
		await save({ fields: { budget: null, tags: null } });
		await shows('a clearing of all', {});

		const made = (await page.tell('call', { api: 'purchase', method: 'create', args: [{ title: 'Milk', fields: { remark: 'new' } }] })) as { id: string };
		await becomes('a new record', () => page.fields('purchases', made.id), { remark: 'new' });

		for (const budget of ['2', '3', '4', '5']) await save({ fields: { budget } });
		await shows('saves close together', { budget: '5' });
		await waiting(page, ['purchases']);
		expect(await page.fields('purchases', id)).toEqual({ budget: '5' });

		// Two saves that the app's clock gives one moment. The row changes all the same, or Electric would say nothing.
		apps.get(target)!.control({ clock: Date.now() + 60_000 });
		try {
			await save({ fields: { remark: 'held' } });
			await shows('the first save at a moment', { budget: '5', remark: 'held' });
			await save({ fields: { remark: 'held again' } });
			await shows('the second at the same moment', { budget: '5', remark: 'held again' });
		} finally {
			apps.get(target)!.control({ clock: null });
		}
	},

	'whoever may not see a record gets its values in no answer': async (target) => {
		const ada = person(target, 'ada');
		await define(ada, 'purchase', 'remark', 'text');
		await define(ada, 'purchase_line', 'secret', 'text');
		const kept = await make(ada, '/purchases', { title: 'Kept', fields: { remark: 'value-of-the-kept' } });
		const gone = await make(ada, '/purchases', { title: 'Gone', fields: { remark: 'value-of-the-deleted' } });
		const owner = await make(ada, '/purchases', { title: 'Owner' });
		await make(ada, '/purchase_lines', { purchaseId: owner, note: 'one', fields: { secret: 'value-of-the-part' } });
		const LIVE = ['purchases', 'purchase_lines'] as const;

		// Whoever may see them does, by the same search: so it can find a value.
		const page = await Page.open(ada, LIVE);
		await becomes('the purchases', count(page, 'purchases'), 3, 20);
		await becomes('the lines', count(page, 'purchase_lines'), 1);
		for (const text of ['value-of-the-kept', 'value-of-the-deleted', 'value-of-the-part']) expect((await page.answered(text)).length).toBeGreaterThan(0);
		await waiting(page, LIVE);

		const deleted = Date.now();
		await ok(ada, 'DELETE', `/purchases/${gone}`);
		await ok(ada, 'DELETE', `/purchases/${owner}`);
		await becomes('the purchases after two were deleted', count(page, 'purchases'), 1);
		await becomes('the lines after their owner was', count(page, 'purchase_lines'), 0);
		for (const text of ['value-of-the-deleted', 'value-of-the-part']) expect((await page.answered(text)).filter((one) => one.from >= deleted)).toEqual([]);

		const again = await Page.open(ada, LIVE);
		await becomes('a new page', count(again, 'purchases'), 1, 20);
		await waiting(again, LIVE);
		for (const text of ['value-of-the-deleted', 'value-of-the-part']) expect(await again.answered(text)).toEqual([]);
		expect((await again.answered('value-of-the-kept')).length).toBeGreaterThan(0);

		// Somebody of another workspace, and somebody of this one who may read no purchase.
		const ben = person(target, 'ben');
		const gail = person(target, 'gail', ada.workspace);
		apps.get(target)!.control({ roles: { [gail.as]: 'supplier_only' } });
		const theirs = await Page.open(ben, LIVE);
		const guest = await Page.open(gail, LIVE);
		await becomes("another workspace's page", async () => (await theirs.holds('purchases')).ready, true, 20);
		await becomes('the refusal', async () => [(await guest.holds('purchases')).problem, (await guest.holds('purchase_lines')).problem], ['not_granted', 'not_granted'], 20);
		await waiting(theirs, LIVE);
		await ok(ada, 'PATCH', `/purchases/${kept}`, { fields: { remark: 'value-saved-meanwhile' } });
		await becomes('the save', () => page.fields('purchases', kept), { remark: 'value-saved-meanwhile' });
		for (const one of [theirs, guest]) {
			expect([(await one.holds('purchases')).rows, (await one.holds('purchase_lines')).rows]).toEqual([[], []]);
			expect((await one.asked()).filter((asked) => asked.status === 200).length > 0).toBe(one === theirs);
			for (const text of ['value-of-the', 'value-saved']) expect(await one.answered(text)).toEqual([]);
		}

		// No page can send another's place in a feed, so this is asked by hand.
		const first = await send(ada, 'GET', '/sync/shape?feed=purchases&offset=-1');
		expect(first.text).toContain('value-saved-meanwhile');
		const place = `handle=${first.headers.get('electric-handle')}&offset=${first.headers.get('electric-offset')}`;
		for (const who of [ben, gail]) {
			const answer = await send(who, 'GET', `/sync/shape?feed=purchases&${place}`);
			expect([who.as, answer.text.includes('value-')]).toEqual([who.as, false]);
		}
	},

	'a permission taken away while a request waits: that change may still come, then a 403 and no rows': async (target) => {
		const ada = person(target, 'ada');
		const cam = person(target, 'cam', ada.workspace);
		await define(ada, 'purchase', 'remark', 'text');
		await define(ada, 'purchase_line', 'secret', 'text');
		const id = await make(ada, '/purchases', { title: 'Kept', fields: { remark: 'before' } });
		const line = await make(ada, '/purchase_lines', { purchaseId: id, note: 'one', fields: { secret: 'before' } });
		const LIVE = ['purchases', 'purchase_lines'] as const;
		const page = await Page.open(cam, LIVE);
		await becomes('the purchases', count(page, 'purchases'), 1, 20);
		await becomes('the lines', count(page, 'purchase_lines'), 1);
		await waiting(page, LIVE);

		const taken = Date.now();
		apps.get(target)!.control({ roles: { [cam.as]: 'supplier_only' } });
		await ok(ada, 'PATCH', `/purchases/${id}`, { fields: { remark: 'first-after' } });
		await ok(ada, 'PATCH', `/purchase_lines/${line}`, { fields: { secret: 'first-after' } });
		await becomes('the rows', async () => [await count(page, 'purchases')(), await count(page, 'purchase_lines')()], [0, 0]);
		await ok(ada, 'PATCH', `/purchases/${id}`, { fields: { remark: 'second-after' } });
		await ok(ada, 'PATCH', `/purchase_lines/${line}`, { fields: { secret: 'second-after' } });
		await Bun.sleep(1_000);

		const asked = await page.asked();
		for (const feed of LIVE) {
			// What was over after the permission went, in the order it was asked. One request that began before then may still be
			// answered, with its change; it may as well be refused. Every later one is refused.
			const over = asked.filter((one) => one.feed === feed && one.to! > taken);
			const answered = over[0]?.status === 200 && over[0].from <= taken ? 1 : 0;
			const later = over.slice(answered).map((one) => one.status);
			expect([feed, [...new Set(later)]]).toEqual([feed, [403]]);
			expect((await page.holds(feed)).problem).toBe('not_granted');
		}
		expect(await page.answered('second-after')).toEqual([]);
		// One change to each of the two feeds at the most.
		expect((await page.answered('first-after')).length).toBeLessThanOrEqual(2);
	},

	'an entity without custom fields: its first answer comes on in parts, one with them is sent only when it is whole': async (target) => {
		const ada = person(target, 'ada');
		await define(ada, 'purchase', 'remark', 'text');
		await make(ada, '/purchases', { title: 'Tea', fields: { remark: 'here' } });
		await pool!.query(`INSERT INTO app_shops (id, workspace_id, title) SELECT gen_random_uuid(), $1, 'shop ' || n FROM generate_series(1, 2000) n`, [ada.workspace]);

		/** Asks for a feed's start while Electric's answer is held half way, and says whether its first bytes came meanwhile. */
		const askHeld = async (feed: string): Promise<{ early: boolean; text: string }> => {
			let release = (): void => {};
			holds.set(ada.workspace, new Promise<void>((done) => (release = done)));
			const answer = fetch(`${apps.get(target)!.url}/sync/shape?feed=${feed}&offset=-1`, { headers: { authorization: ada.as } });
			const first = answer.then(async (response) => {
				const reader = response.body!.getReader();
				return { reader, chunk: await reader.read() };
			});
			const early = await Promise.race([first.then(() => true), Bun.sleep(2_000).then(() => false)]);
			release();
			const { reader, chunk } = await first;
			const parts = [chunk.value!];
			for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
			return { early, text: await new Blob(parts).text() };
		};
		const shops = await askHeld('shops');
		expect(shops.early).toBe(true);
		const rows = (JSON.parse(shops.text) as Json[]).filter((message) => message.value);
		expect([rows.length, rows.filter((message) => 'fields' in message.value).length]).toEqual([2000, 0]);
		// The same hold on an entity with custom fields: nothing comes until Electric's answer is whole.
		const purchases = await askHeld('purchases');
		expect([purchases.early, purchases.text.includes('here')]).toEqual([false, true]);

		const page = await Page.open(ada, ['shops']);
		await becomes('the page', count(page, 'shops'), 2000, 20);
	},
};

/** A change of a workspace's fields under an open page: the fields of its one purchase, before and after. */
interface Change {
	/** Makes the fields, and the purchase. Answers the purchase's id, its fields as the page first has them, and the change. */
	set(who: Person): Promise<{ id: string; before: object; change(): Promise<unknown>; after: object }>;
}
const purchase = (who: Person, fields: object) => make(who, '/purchases', { title: 'Tea', fields });
const CHANGES: Readonly<Record<string, Change>> = {
	'a renamed field': {
		async set(who) {
			const field = await define(who, 'purchase', 'remark', 'text');
			const id = await purchase(who, { remark: 'kept' });
			return { id, before: { remark: 'kept' }, change: () => ok(who, 'PATCH', `/field_definitions/${field.id}`, { key: 'memo' }), after: { memo: 'kept' } };
		},
	},
	'a renamed option': {
		async set(who) {
			const field = await define(who, 'purchase', 'paid', 'option', ['card', 'cash']);
			const id = await purchase(who, { paid: 'card' });
			return { id, before: { paid: 'card' }, change: () => ok(who, 'PATCH', `/field_options/${field.options.card}`, { key: 'bank' }), after: { paid: 'bank' } };
		},
	},
	'another order of the options': {
		async set(who) {
			const field = await define(who, 'purchase', 'tags', 'options', ['food', 'home']);
			const id = await purchase(who, { tags: ['food', 'home'] });
			return { id, before: { tags: ['food', 'home'] }, change: () => ok(who, 'PATCH', `/field_options/${field.options.food}`, { position: 5 }), after: { tags: ['home', 'food'] } };
		},
	},
	'a retired field': {
		async set(who) {
			const field = await define(who, 'purchase', 'remark', 'text');
			await define(who, 'purchase', 'budget', 'number');
			const id = await purchase(who, { remark: 'kept', budget: '1' });
			return { id, before: { remark: 'kept', budget: '1' }, change: () => ok(who, 'DELETE', `/field_definitions/${field.id}`), after: { budget: '1' } };
		},
	},
	'a restored field': {
		async set(who) {
			const field = await define(who, 'purchase', 'remark', 'text');
			const id = await purchase(who, { remark: 'back again' });
			await ok(who, 'DELETE', `/field_definitions/${field.id}`);
			// There is no route that restores, so the database is told.
			return { id, before: {}, change: () => pool!.query('UPDATE app_field_definitions SET deleted_at = NULL WHERE id = $1', [field.id]), after: { remark: 'back again' } };
		},
	},
};

const DEFINITIONS: Readonly<Record<string, (target: Target) => Promise<void>>> = {
	...Object.fromEntries(
		Object.entries(CHANGES).map(([name, { set }]) => [
			`${name} shows within 25 seconds, without a reload`,
			async (target: Target) => {
				const ada = person(target, 'ada');
				const { id, before, change, after } = await set(ada);
				const page = await Page.open(ada, ['purchases'], { spread: PART });
				await becomes('the first load', () => page.fields('purchases', id), before, 20);
				await waiting(page, ['purchases']);
				expect(await openings(page, 'purchases')).toBe(1);
				await change();
				const took = await becomes(name, () => page.fields('purchases', id), after, 25);
				expect(await openings(page, 'purchases')).toBe(2);
				measured.push(`${target}: ${name} showed after ${(took / 1000).toFixed(1)} s`);
			},
		]),
	),
	'an added option opens nothing anew': async (target) => {
		const ada = person(target, 'ada');
		const field = await define(ada, 'purchase', 'tags', 'options', ['food']);
		const id = await purchase(ada, { tags: ['food'] });
		const page = await Page.open(ada, ['purchases'], { spread: PART });
		await becomes('the first load', () => page.fields('purchases', id), { tags: ['food'] }, 20);
		await waiting(page, ['purchases']);
		const added = Date.now();
		await make(ada, '/field_options', { fieldId: field.id, key: 'home', label: 'home', position: 1 });
		// The page hears of it with the answer of the request that waits, and reads the fields.
		await becomes('the fields are read', async () => (await page.asked()).some((one) => one.path === '/purchases/custom-fields' && one.from >= added && one.status === 200), true, 25);
		await Bun.sleep(PART * 5_000 + 1_000);
		expect(await openings(page, 'purchases')).toBe(1);
		await ok(ada, 'PATCH', `/purchases/${id}`, { fields: { tags: ['food', 'home'] } });
		await becomes('a record saved with it', () => page.fields('purchases', id), { tags: ['food', 'home'] });
		expect(await openings(page, 'purchases')).toBe(1);
	},
};

// ---- The two that measure.

const ms = (n: number) => `${n.toFixed(0)} ms`;
const middle = (all: readonly number[]): number => [...all].sort((a, b) => a - b)[all.length >> 1]!;
const figures = (all: readonly number[]) => `middle ${ms(middle(all))}, worst ${ms(Math.max(...all))} of ${all.length}`;

/** Ten fields, two of them choices of several, and one purchase that has nine of them: what a row of the big workspace holds. */
async function tenFields(ada: Person): Promise<string> {
	for (const [key, type, options] of [
		['remark', 'text'], ['budget', 'number'], ['gift', 'boolean'], ['due_on', 'date'], ['seen_at', 'moment'], ['bought_from', 'supplier'], ['never_set', 'text'],
		['paid_with', 'option', ['card', 'cash']], ['tags', 'options', ['food', 'travel', 'home']], ['value', 'options', ['x', 'y']],
	] as [string, string, string[]?][]) await define(ada, 'purchase', key, type, options);
	const supplier = await make(ada, '/suppliers', { name: 'Corner Bakery' });
	return make(ada, '/purchases', {
		title: 'row',
		fields: { remark: 'a remark of some length, as people write them', budget: '1200.50', gift: true, due_on: '2027-04-01', seen_at: '2027-04-01T10:20:30Z', bought_from: supplier, paid_with: 'cash', tags: ['food', 'home'], value: ['x'] },
	});
}

const ROWS = 10_000;
const AT_ONCE = 10;

async function tenFirstLoads(target: Target): Promise<void> {
	const big = person(target, 'bea');
	await copies('purchase', await tenFields(big), ROWS - 1);
	const quiet = person(target, 'quin');
	await define(quiet, 'purchase', 'remark', 'text');
	const id = await make(quiet, '/purchases', { title: 'Quiet', fields: { remark: '0' } });
	const page = await Page.open(quiet, ['purchases']);
	await becomes('the waiting page', () => page.fields('purchases', id), { remark: '0' }, 20);
	let saves = 0;
	const save = () => page.tell('saveAndSee', { api: 'purchase', feed: 'purchases', id, data: { fields: { remark: String(++saves) } }, key: 'remark', value: String(saves) });

	/** How long a page takes from opening the big feed until it holds every row, its fields with it. */
	const load = async (one: Page): Promise<number> => {
		const from = performance.now();
		await one.tell('open', { feeds: ['purchases'] });
		await becomes('a first load', () => one.tell('count', { feed: 'purchases' }), { rows: ROWS, withFields: ROWS, ready: true }, 60);
		return performance.now() - from;
	};
	const alone: number[] = [];
	for (let run = 0; run < 3; run += 1) {
		const one = await Page.load(big);
		alone.push(await load(one));
		one.close();
	}
	const quietly: number[] = [];
	for (let run = 0; run < 5; run += 1) quietly.push(await save());

	const ten = await Promise.all(Array.from({ length: AT_ONCE }, () => Page.load(big)));
	let loading = true;
	const loads = Promise.all(ten.map(load)).finally(() => (loading = false));
	loads.catch(() => {});
	const meanwhile: number[] = [];
	while (loading) {
		meanwhile.push(await save());
		await Bun.sleep(100);
	}
	const each = await loads;
	for (const one of ten) one.close();

	measured.push(`${target}: a first load of ${ROWS} rows alone: ${figures(alone)}`);
	measured.push(`${target}: ${AT_ONCE} such first loads at once: each ended, ${figures(each)}`);
	measured.push(`${target}: a save until a waiting page shows it: ${figures(quietly)} with nothing else going, ${figures(meanwhile)} during the ten loads`);
	expect(meanwhile.length).toBeGreaterThan(3);
	// Without the way past, a save waited 4.4 s here.
	expect(Math.max(...meanwhile)).toBeLessThan(3_000);
}

/** Four live entities with custom fields on one page, 200 rows each. */
async function fourOnAPage(target: Target): Promise<void> {
	const ada = person(target, 'fay');
	const FOUR = [['purchases', 'purchase'], ['purchase_lines', 'purchaseLine'], ['vouchers', 'voucher'], ['parcels', 'parcel']] as const;
	const fields = { remark: 'a remark', budget: '12.50', tags: ['food'] };
	for (const entity of ['purchase', 'purchase_line', 'voucher', 'parcel']) {
		await define(ada, entity, 'remark', 'text');
		await define(ada, entity, 'budget', 'number');
		await define(ada, entity, 'tags', 'options', ['food', 'home']);
	}
	const bought = await make(ada, '/purchases', { title: 'row', fields });
	const ids = {
		purchases: bought,
		purchase_lines: await make(ada, '/purchase_lines', { purchaseId: bought, note: 'row', fields }),
		vouchers: await make(ada, '/vouchers', { title: 'row', fields }),
		parcels: await make(ada, '/parcels', { title: 'row', fields }),
	};
	await copies('purchase', ids.purchases, 199);
	await copies('purchase_line', ids.purchase_lines, 199);
	await copies('voucher', ids.vouchers, 199);
	await copies('parcel', ids.parcels, 199);
	const feeds = FOUR.map(([feed]) => feed);

	const load = async (which: readonly Live[]): Promise<{ page: Page; took: number }> => {
		const page = await Page.load(ada);
		const from = performance.now();
		await page.tell('open', { feeds: which });
		await becomes('the rows', () => Promise.all(which.map(async (feed) => (await page.tell('count', { feed })).withFields)), which.map(() => 200), 20);
		return { page, took: performance.now() - from };
	};
	const one: number[] = [];
	const four: number[] = [];
	let page: Page | undefined;
	for (let run = 0; run < 5; run += 1) {
		const single = await load(['purchases']);
		one.push(single.took);
		single.page.close();
		page?.close();
		const all = await load(feeds);
		four.push(all.took);
		page = all.page;
	}
	await waiting(page!, feeds);

	const saved: number[] = [];
	for (let run = 0; run < 24; run += 1) {
		const [feed, api] = FOUR[run % FOUR.length]!;
		saved.push(await page!.tell('saveAndSee', { api, feed, id: ids[feed], data: { fields: { remark: `run ${run}` } }, key: 'remark', value: `run ${run}` }));
	}
	measured.push(`${target}: a first load of 200 rows: one feed ${figures(one)}; four feeds on one page ${figures(four)}`);
	measured.push(`${target}: a save of only fields until the page with four live entities shows it: ${figures(saved)}`);
	expect(Math.max(...saved)).toBeLessThan(2_000);
}

const MEASURED: Readonly<Record<string, (target: Target) => Promise<void>>> = {
	'ten first loads of 10,000 rows at once: each ends, and a waiting page hears of a change within three seconds': tenFirstLoads,
	'four live entities with custom fields on one page': fourOnAPage,
};

// ---- Running them.

/** The packages an app installs for its generated frontend, and what runs it here. */
async function install(into: string): Promise<void> {
	const { content } = mergeFrontendDeps('{ "name": "page", "private": true, "type": "module" }');
	const app = JSON.parse(content) as { dependencies: Record<string, string> };
	Object.assign(app.dependencies, { react: '^19', 'react-dom': '^19', 'happy-dom': '^20' });
	writeFileSync(join(into, 'package.json'), JSON.stringify(app, null, 2));
	const run = Bun.spawn(['bun', 'install'], { cwd: into, stdout: 'pipe', stderr: 'pipe' });
	if ((await run.exited) !== 0) throw new Error(`bun install failed:\n${await new Response(run.stderr).text()}`);
}
/** The app's frontend: the generated one, the page, and the one module an app writes for it. */
function writeFrontend(target: Target, generated: string): void {
	const at = join(folder!, target);
	mkdirSync(at);
	cpSync(generated, join(at, 'generated'), { recursive: true });
	copyFileSync(join(import.meta.dir, '_fields-page.ts'), join(at, 'page.ts'));
	writeFileSync(join(at, 'auth.ts'), "let header = '';\nexport const signIn = (as: string): void => void (header = as);\nexport const getAuthorizationHeader = (): string => header;\n");
	writeFileSync(join(at, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/lib/collections/auth': ['./auth.ts'] } } }));
}

const running = new Map<string, Promise<void>>();

beforeAll(async () => {
	folder = mkdtempSync(join(tmpdir(), 'codegen-live-fields-'));
	const installed = install(folder);
	installed.catch(() => {});
	stack = await startElectric(await projects[0]![1].database());
	pool = new Pool({ connectionString: stack.databaseUrl });
	const electric = stack.shapeUrl();
	proxy = proxyTo(electric.origin);
	for (const [target, project] of projects) {
		const env = { DATABASE_URL: stack.databaseUrl, ELECTRIC_URL: `http://127.0.0.1:${proxy.port}`, ELECTRIC_SECRET: electric.searchParams.get('secret')! };
		apps.set(target, await serveApart(target, project.dir, env));
		writeFrontend(target, project.frontend);
	}
	await installed;

	const start = (target: Target, name: string, run: () => Promise<void>): Promise<void> => {
		const started = run();
		started.catch(() => {});
		running.set(`${target} ${name}`, started);
		return started;
	};
	const together = TARGETS.flatMap((target) => Object.entries({ ...CASES, ...DEFINITIONS }).map(([name, run]) => start(target, name, () => run(target))));
	let after: Promise<unknown> = Promise.allSettled(together);
	for (const target of TARGETS) {
		for (const [name, run] of Object.entries(MEASURED)) {
			const before = after;
			after = start(target, name, () => before.then(() => run(target))).catch(() => undefined);
		}
	}
}, 240_000);

afterAll(async () => {
	for (const page of pages) page.close();
	for (const app of apps.values()) app.stop();
	// Not waited for: it closes at once, but under Bun 1.3 the promise never ends while an answer it passes on is half sent.
	void proxy?.stop(true);
	await pool?.end();
	await stack?.stop();
	for (const [, project] of projects) project.remove();
	if (folder) rmSync(folder, { recursive: true, force: true });
	if (measured.length > 0) console.info(measured.join('\n'));
}, 60_000);

describe.each(TARGETS)('%s: live custom fields', (target) => {
	it(`runs on ${target === 'nest' ? 'Node' : 'Bun'}`, () => {
		expect(apps.get(target)!.runtime.split(' ')[0]).toBe(target === 'nest' ? 'node' : 'bun');
		measured.push(`${target} runs on ${apps.get(target)!.runtime}`);
	});
	for (const name of Object.keys({ ...CASES, ...DEFINITIONS, ...MEASURED })) it(name, () => running.get(`${target} ${name}`)!, 180_000);
});
