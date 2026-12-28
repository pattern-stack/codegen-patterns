/**
 * The custom fields of a live row are those of the same record's REST answer (FIELDS-2, "Live feeds"), on each HTTP target of a
 * generated app, over a real Postgres. And whoever may not see the record sees no value of it, whatever Electric sends.
 *
 * Electric is a stand-in that says what a test has it say: the real one's rule keeps back the rows that are sent here on purpose, so
 * with it the look-up's own scope would never be asked for anything. The step's answers and turns are `feed-fields.spec.ts`'s.
 *
 * `just test-feed-custom-fields`, in CI's integration job. Without Docker it fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Pool } from 'pg';
import { Wait } from 'testcontainers';

import { FEED_PROJECTS, NOT_SIGNED_IN, USER, WORKSPACE, type FeedApp, type SignIn } from './_feed-apps';

type Target = keyof typeof FEED_PROJECTS;
const TARGETS = Object.keys(FEED_PROJECTS) as Target[];

/** Ada's workspace on each target: both share the database, and a field's key is there once in a workspace. */
const ADAS: Readonly<Record<Target, string>> = { nest: '11111111-1111-4111-8111-111111111111', hono: '33333333-3333-4333-8333-333333333333' };
/** Somebody of another workspace. */
const BEN = { [USER]: 'ben', [WORKSPACE]: '22222222-2222-4222-8222-222222222222' };
/** Whoever has a role other than the app's default one. */
const roles = new Map<string, string>();
const signIn: SignIn = (userId, tenantId) =>
	userId === undefined || tenantId === undefined ? NOT_SIGNED_IN : { requester: { userId, tenantId, ...(roles.has(userId) ? { roles: [roles.get(userId)!] } : {}) } };

/** What Electric sends, and how often it was asked. */
const electric = { says: [] as unknown, asked: 0 };
const standIn = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	fetch() {
		electric.asked += 1;
		return Response.json(electric.says, { headers: { 'electric-handle': 'h-1', 'electric-offset': '0_0', 'electric-schema': '{"id":{"type":"uuid"}}' } });
	},
});
const UP_TO_DATE = { headers: { control: 'up-to-date' } };
const insert = (id: string) => ({ key: id, value: { id }, headers: { operation: 'insert' } });

type Json = Record<string, any>;
interface Asks {
	(method: string, path: string, body?: Json, headers?: Record<string, string>): Promise<{ status: number; body: Json; text: string; headers: Headers }>;
}

let container: import('@testcontainers/postgresql').StartedPostgreSqlContainer | undefined;
const projects = TARGETS.map((target) => [target, FEED_PROJECTS[target]('feeds-custom-fields')] as const);
const before = { ...process.env };

beforeAll(async () => {
	const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
	container = await new PostgreSqlContainer('postgres:16')
		.withCommand(['postgres', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off'])
		.withWaitStrategy(Wait.forHealthCheck())
		.withStartupTimeout(60_000)
		.start();
	const pool = new Pool({ connectionString: container.getConnectionUri() });
	// One database for both: they are generated from the same YAML.
	for (const statement of (await projects[0]![1].database()).ddl) await pool.query(statement);
	await pool.end();
	Object.assign(process.env, { ELECTRIC_URL: `http://127.0.0.1:${standIn.port}`, ELECTRIC_INSECURE: 'true' });
}, 240_000);
afterAll(async () => {
	for (const name of ['ELECTRIC_URL', 'ELECTRIC_INSECURE', 'DATABASE_URL']) {
		if (before[name] === undefined) delete process.env[name];
		else process.env[name] = before[name];
	}
	for (const [, project] of projects) project.remove();
	await standIn.stop(true);
	await container?.stop();
});

describe.each(projects)('%s', (target, project) => {
	const ADA = { [USER]: 'ada', [WORKSPACE]: ADAS[target] };
	let app: FeedApp;
	let ask: Asks;
	/** One of `entity`'s fields, with its options when it is a choice. */
	const define = async (entityType: string, key: string, type: string, options: string[] = [], headers = ADA) => {
		const made = await ask('POST', '/field_definitions', { entityType, key, label: key, type }, headers);
		expect([key, made.status, made.status === 201 ? '' : made.text]).toEqual([key, 201, '']);
		for (const [i, option] of options.entries()) {
			const { status, text } = await ask('POST', '/field_options', { fieldId: made.body.id, key: option, label: option, position: i }, headers);
			expect([option, status, status === 201 ? '' : text]).toEqual([option, 201, '']);
		}
		return made.body.id as string;
	};
	const make = async (path: string, body: Json, headers = ADA) => {
		const made = await ask('POST', path, body, headers);
		expect([path, made.status, made.status === 201 ? '' : made.text]).toEqual([path, 201, '']);
		return made.body.id as string;
	};
	/** The rows of a feed when Electric sends `ids`, by the headers' person. */
	const live = async (feed: string, ids: string[], headers = ADA) => {
		electric.says = [...ids.map(insert), UP_TO_DATE];
		const answered = await ask('GET', `/sync/shape?feed=${feed}`, undefined, headers);
		expect([answered.status, answered.status === 200 ? '' : answered.text]).toEqual([200, '']);
		expect(answered.body.map((message: Json) => message.value?.id)).toEqual([...ids, undefined]);
		return answered.body.slice(0, -1).map((message: Json) => message.value.fields as string);
	};
	const overRest = async (path: string, headers = ADA) => (await ask('GET', path, undefined, headers)).body.fields;

	beforeAll(async () => {
		app = await project.serve(container!.getConnectionUri(), signIn);
		ask = async (method, path, body, headers = ADA) => {
			const answered = await fetch(`${app.url}${path}`, { method, headers: { ...headers, ...(body && { 'content-type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }) });
			const text = await answered.text();
			return { status: answered.status, text, headers: answered.headers, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : {} };
		};
	}, 60_000);
	afterAll(() => app?.stop());

	it('compiles', () => {
		expect(project.typeErrors()).toEqual([]);
	}, 120_000);

	describe('with fields of every type', () => {
		let full = '';
		let bare = '';
		let line = '';
		let supplier = '';
		let retired = '';
		beforeAll(async () => {
			for (const [key, type, options] of [
				['remark', 'text'], ['budget', 'number'], ['gift', 'boolean'], ['due_on', 'date'], ['seen_at', 'moment'], ['bought_from', 'supplier'], ['never_set', 'text'],
				['paid_with', 'option', ['card', 'cash']], ['tags', 'options', ['food', 'travel', 'home']], ['value', 'options', ['x', 'y']],
			] as [string, string, string[]?][]) await define('purchase', key, type, options);
			retired = await define('purchase', 'old', 'text');
			await define('purchase_line', 'secret', 'text');
			await define('supplier', 'rating', 'number');
			supplier = await make('/suppliers', { name: 'Corner Bakery', fields: { rating: '4.50' } });
			full = await make('/purchases', {
				title: 'Bread',
				fields: {
					remark: 'a "quoted" word, ünïcode 🍞\nand a second line', budget: '12345678901234567.50', gift: false, due_on: '2027-04-01', seen_at: '2027-04-01T10:20:30.123+02:00',
					bought_from: supplier, paid_with: 'cash', tags: ['travel', 'food'], value: ['x', 'y'], old: 'long gone',
				},
			});
			bare = await make('/purchases', { title: 'Nothing' });
			line = await make('/purchase_lines', { purchaseId: full, note: 'one', fields: { secret: 'of the line' } });
			expect((await ask('DELETE', `/field_definitions/${retired}`)).status).toBeLessThan(300);
		}, 60_000);

		it('a live row has what REST has, for every type; a retired field and one without a value are not there', async () => {
			const [sent, none] = await live('purchases', [full, bare]);
			expect(JSON.parse(sent)).toEqual({
				remark: 'a "quoted" word, ünïcode 🍞\nand a second line', budget: '12345678901234567.50', gift: false, due_on: '2027-04-01', seen_at: '2027-04-01T08:20:30.123Z',
				bought_from: supplier, paid_with: 'cash', tags: ['food', 'travel'], value: ['x', 'y'],
			});
			expect(JSON.parse(sent)).toEqual(await overRest(`/purchases/${full}`));
			expect(JSON.parse(none)).toEqual(await overRest(`/purchases/${bare}`));
			expect((await live('purchase_lines', [line])).map((one: string) => JSON.parse(one))).toEqual([{ secret: 'of the line' }]);
		});

		it("a feed and the list of fields say one version of the workspace's fields, and a refusal says none", async () => {
			const version = (answered: { headers: Headers }) => answered.headers.get('fields-version');
			const feed = async (headers = ADA) => (electric.says = [UP_TO_DATE], version(await ask('GET', '/sync/shape?feed=purchases', undefined, headers)));
			const listed = () => ask('GET', '/purchases/custom-fields');
			const first = await listed();
			expect([first.status, version(first)]).toEqual([200, await feed()]);
			expect(version(first)).toMatch(/^[0-9a-f]{32}$/);
			// Each field and each option by its own id too.
			const tags = (first.body as unknown as Json[]).find((field) => field.key === 'tags')!;
			expect([tags.id, ...tags.options.map((option: Json) => option.id)].every((id: unknown) => typeof id === 'string')).toBe(true);
			// A workspace with no field has one too.
			const bens = await ask('GET', '/purchases/custom-fields', undefined, BEN);
			expect([bens.body, version(bens)]).toEqual([[], await feed(BEN)]);
			expect(version(bens)).not.toBe(version(first));
			roles.set('ada', 'guest');
			try {
				const refused = await listed();
				expect([refused.status, version(refused), await feed()]).toEqual([403, null, null]);
			} finally {
				roles.delete('ada');
			}
		});

		it('so has a row of a subset', async () => {
			electric.says = { metadata: { snapshot_mark: 1 }, data: [insert(supplier)] };
			const { status, body, headers } = await ask('POST', '/sync/shape?feed=suppliers', { limit: 5 });
			expect(status).toBe(200);
			expect(body).toEqual({ metadata: { snapshot_mark: 1 }, data: [{ ...insert(supplier), value: { id: supplier, fields: '{"rating": "4.50"}' } }] });
			expect(JSON.parse(headers.get('electric-schema')!)).toEqual({ id: { type: 'uuid' }, fields: { type: 'jsonb' } });
			expect(await overRest(`/suppliers/${supplier}`)).toEqual({ rating: '4.50' });
		});

		it('always the newest values, all of them', async () => {
			const id = await make('/purchases', { title: 'Tea', fields: { remark: 'first', budget: '1' } });
			expect((await ask('PATCH', `/purchases/${id}`, { fields: { remark: 'second' } })).status).toBe(200);
			expect(JSON.parse((await live('purchases', [id]))[0])).toEqual({ remark: 'second', budget: '1' });
		});

		describe('who may not see the record sees no value of it', () => {
			it('a deleted record, also one that Electric still sends', async () => {
				const id = await make('/purchases', { title: 'Soap', fields: { remark: 'unseen' } });
				expect(JSON.parse((await live('purchases', [id]))[0])).toEqual({ remark: 'unseen' });
				expect((await ask('DELETE', `/purchases/${id}`)).status).toBeLessThan(300);
				// Between two that are there.
				expect((await live('purchases', [bare, id, full])).map((one: string) => Object.keys(JSON.parse(one)).length)).toEqual([0, 0, 9]);
				expect((await ask('GET', `/purchases/${id}`)).status).toBe(404);
			});

			it('a part whose owner is deleted', async () => {
				const owner = await make('/purchases', { title: 'Paint' });
				const part = await make('/purchase_lines', { purchaseId: owner, note: 'two', fields: { secret: 'unseen' } });
				expect(await live('purchase_lines', [part])).toEqual(['{"secret": "unseen"}']);
				expect((await ask('DELETE', `/purchases/${owner}`)).status).toBeLessThan(300);
				expect(await live('purchase_lines', [part])).toEqual(['{}']);
			});

			it("another workspace's record, with the other's handle too", async () => {
				expect(await live('purchases&handle=h-1&offset=0_0', [full], BEN)).toEqual(['{}']);
				expect(await live('purchase_lines', [line], BEN)).toEqual(['{}']);
				expect((await ask('GET', `/purchases/${full}`, undefined, BEN)).status).toBe(404);
			});

			it('whoever may read purchases no more: refused, and nothing is asked', async () => {
				roles.set('ada', 'supplier_only');
				try {
					const asked = electric.asked;
					for (const feed of ['purchases', 'purchase_lines']) {
						const { status, text } = await ask('GET', `/sync/shape?feed=${feed}`);
						expect([feed, status, text.includes('fields')]).toEqual([feed, 403, false]);
					}
					expect(electric.asked).toBe(asked);
				} finally {
					roles.delete('ada');
				}
			});
		});

		it('a look-up the database refuses is an error, and no row goes out', async () => {
			electric.says = [insert(full), insert('no uuid'), UP_TO_DATE];
			const { status, body, text } = await ask('GET', '/sync/shape?feed=purchases');
			expect([status, body.code, text.includes(full)]).toEqual([502, 'feed_unavailable', false]);
		});
	});
});
