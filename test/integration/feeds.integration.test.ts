/**
 * SYNC-2, end to end: a generated app on each HTTP target, a real Postgres and a real Electric. A browser opens its
 * feeds through the app, signed in as for every other route; it never reaches Electric, and what it says of tables and filters
 * changes nothing. Two workspaces, each with rows of its own and a deleted one, the parts of those, and links between them. And a second
 * person in one of them, who comes later: what was deleted before they came is in no answer they can get.
 *
 * Every feed here is opened with {@link LIE}: a request that also names another table, no filter and other columns, as a
 * hostile client would. So each row list below is also that being ignored.
 *
 * `just test-electric`, in CI's integration job. Without Docker it fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { AddressInfo } from 'node:net';
import { Client, Pool } from 'pg';

import { pgTable, uuid } from 'drizzle-orm/pg-core';

import { TENANT_LEVEL } from '../../runtime/access/names';
import { tableScope, UNSCOPED } from '../../runtime/base-classes/scope-filters';
import { feedRule, type FeedRule } from '../../runtime/sync/feed-rule';
import { createFeedServer, LOOK_UP_HOLDS_MS } from '../../runtime/sync/feed-server';
import { createShapeGateway } from '../../runtime/sync/gateway';
import { FEED_WINDOW_MS, ownFeedWhere, type Feeds } from '../../runtime/sync/open-feed';
import { ELECTRIC_PUBLICATION, ELECTRIC_ROLE } from '../../src/derived/sync/names';
import { startElectric, type ElectricStack } from './_electric';
import { askElectric, Feed, type ElectricMessage, type FeedPosition, type FeedSource, type NameRow } from './_feed';
import { FEED_PROJECTS, USER, WORKSPACE, type FeedApp, type FeedProject } from './_feed-apps';
import { readBack, sharedFeed } from './_openings';

const projects = Object.entries(FEED_PROJECTS).map(([target, make]) => [target, make()] as const);

const NORTH = 'aaaaaaaa-0000-4000-8000-000000000000';
const SOUTH = 'bbbbbbbb-0000-4000-8000-000000000000';
const ADA = { [USER]: 'ada', [WORKSPACE]: NORTH };
/** A colleague of Ada's, whose feeds have the same rules. */
const CAM = { [USER]: 'cam', [WORKSPACE]: NORTH };
const BEN = { [USER]: 'ben', [WORKSPACE]: SOUTH };
const NOTE = {
	n1: 'a0000000-0000-4000-8000-000000000001',
	n2: 'a0000000-0000-4000-8000-000000000002',
	nGone: 'a0000000-0000-4000-8000-000000000003',
	s1: 'b0000000-0000-4000-8000-000000000001',
	sGone: 'b0000000-0000-4000-8000-000000000002',
};
const LINE = {
	n1: 'e0000000-0000-4000-8000-000000000001',
	nGone: 'e0000000-0000-4000-8000-000000000002',
	s1: 'e0000000-0000-4000-8000-000000000003',
};
const TOPIC = { n: 'c0000000-0000-4000-8000-000000000001', s: 'c0000000-0000-4000-8000-000000000002' };
const LIE: FeedRule = { table: '"app_audit_lines"', where: `"workspace_id" = $1 OR true`, params: { 1: SOUTH } };

let stack: ElectricStack | undefined;
let pool: Pool | undefined;
const apps = new Map<string, FeedApp>();
/** Started with the suite, since it takes Electric up to a minute, and awaited by its test. */
let newColumn: Promise<number[]> | undefined;

/**
 * What the gateway answers a client that has read a feed while a migration adds a column and the app asks for it at once: each
 * status until the feed can be read again, one after the other. Electric may look at the table in the very moment between, so
 * a second column is added when the first was never refused.
 */
async function whileAColumnComes(databaseUrl: string, electric: URL): Promise<number[]> {
	const db = new Pool({ connectionString: databaseUrl });
	try {
		await db.query(`CREATE TABLE app_deployed (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
			ALTER TABLE app_deployed REPLICA IDENTITY FULL; GRANT SELECT ON app_deployed TO ${ELECTRIC_ROLE}; ALTER PUBLICATION ${ELECTRIC_PUBLICATION} ADD TABLE app_deployed;
			INSERT INTO app_deployed DEFAULT VALUES`);
		const gateway = createShapeGateway({ electricUrl: electric.origin, electricSecret: electric.searchParams.get('secret')! });
		const ask = (columns: string[], from: string) =>
			gateway(new Request(`http://app.test/sync/shape?${from}`), { id: 'deployed', table: '"app_deployed"', where: 'true', params: {}, columns, log: 'full' });
		const columns = ['id'];
		for (;;) {
			const before = await ask(columns, 'offset=-1');
			const read = `offset=${before.headers.get('electric-offset')}&handle=${before.headers.get('electric-handle')}`;
			columns.push(`added_${columns.length}`);
			await db.query(`ALTER TABLE app_deployed ADD COLUMN ${columns.at(-1)} text`);
			const answers: number[] = [];
			for (const giveUp = Date.now() + 100_000; Date.now() < giveUp && (answers.length === 0 || answers.at(-1) === 503); await Bun.sleep(1_000)) {
				const { status } = await ask(columns, read);
				if (answers.at(-1) !== status) answers.push(status);
			}
			if (answers.length > 1 || columns.length > 3) return answers;
		}
	} finally {
		await db.end();
	}
}

beforeAll(async () => {
	// Both projects are generated from one set, so their tables and their feeds are the same ones, and either's file will do.
	stack = await startElectric(await projects[0]![1].database());
	pool = new Pool({ connectionString: stack.databaseUrl });
	const electric = stack.shapeUrl();
	newColumn = whileAColumnComes(stack.databaseUrl, electric);
	newColumn.catch(() => {});
	Object.assign(process.env, {
		ELECTRIC_URL: electric.origin,
		ELECTRIC_SECRET: electric.searchParams.get('secret')!,
	});
	// The memos are the same rows, in a feed that is loaded on demand.
	for (const table of ['app_notes', 'app_memos']) await pool.query(
		`INSERT INTO ${table} (id, title, stage, workspace_id, deleted_at) VALUES
			('${NOTE.n1}', 'one', 'open', $1, NULL), ('${NOTE.n2}', 'two', 'done', $1, NULL), ('${NOTE.nGone}', 'gone', 'open', $1, now()),
			('${NOTE.s1}', 'one', 'open', $2, NULL), ('${NOTE.sGone}', 'gone', 'open', $2, now())`,
		[NORTH, SOUTH],
	);
	await pool.query(`INSERT INTO app_topics (id, name, workspace_id) VALUES ('${TOPIC.n}', 'n', $1), ('${TOPIC.s}', 's', $2)`, [NORTH, SOUTH]);
	await pool.query(
		`INSERT INTO app_note_lines (id, text, note_id, workspace_id) VALUES
			('${LINE.n1}', 'of one', '${NOTE.n1}', $1), ('${LINE.nGone}', 'of gone', '${NOTE.nGone}', $1), ('${LINE.s1}', 'of one', '${NOTE.s1}', $2)`,
		[NORTH, SOUTH],
	);
	// The third joins two workspaces, which no key prevents. The fourth joins a deleted note.
	await pool.query(
		`INSERT INTO app_note_topics (note_id, topic_id) VALUES
			('${NOTE.n1}', '${TOPIC.n}'), ('${NOTE.s1}', '${TOPIC.s}'), ('${NOTE.n2}', '${TOPIC.s}'), ('${NOTE.nGone}', '${TOPIC.n}')`,
	);
	for (const table of ['app_notes', 'app_memos']) await pool.query(`UPDATE ${table} SET external_id = 'x-1', provider = 'elsewhere', provider_metadata = '{"token":"private"}' WHERE id = '${NOTE.n1}'`);
	await pool.query(`INSERT INTO app_audit_lines (text, workspace_id) VALUES ('private', $1), ('private', $2)`, [NORTH, SOUTH]);
	for (const [target, project] of projects) apps.set(target, await (project as FeedProject).serve(stack.databaseUrl));
}, 240_000);

afterAll(async () => {
	for (const app of apps.values()) await app.stop();
	await pool?.end();
	await stack?.stop();
	for (const [, project] of projects) project.remove();
}, 60_000);

describe.each(projects.map(([target]) => target))('%s: the feeds of a generated app', (target) => {
	const url = () => apps.get(target)!.url;
	const send = (path: string, who: Record<string, string>, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
		fetch(`${url()}${path}`, {
			method,
			headers: { ...who, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	/** The feed as this caller's browser reaches it. */
	const source = (who: Record<string, string>, feed: string): FeedSource => ({ shapeUrl: () => new URL(`${url()}/sync/shape?feed=${feed}&columns=text&replica=full`), headers: who });
	/** What a request for a feed is refused with. */
	const refused = async (who: Record<string, string>, feed: string, more = '') => {
		const response = await send(`/sync/shape?feed=${feed}&offset=-1${more}`, who);
		expect(response.headers.get('cache-control')).toBe('no-store');
		return [response.status, ((await response.json()) as { code?: string }).code];
	};
	const open = async (who: Record<string, string>, feed: string, nameRow?: NameRow) => Feed.open(source(who, feed), LIE, nameRow);

	/** A subset, asked in the body or in the query. */
	const subset = async (who: Record<string, string>, given: Record<string, unknown>, how: 'body' | 'query' = 'body', feed = 'memos') => {
		const from = source(who, feed);
		const at = from.shapeUrl();
		at.searchParams.set('offset', '-1');
		if (how === 'query') for (const [key, value] of Object.entries(given)) at.searchParams.set(`subset__${key}`, typeof value === 'object' ? JSON.stringify(value) : String(value));
		const response = await fetch(at, {
			headers: { ...from.headers, 'content-type': 'application/json' },
			...(how === 'body' ? { method: 'POST', body: JSON.stringify(given) } : {}),
		});
		const body = (await response.json()) as { data?: { value: { id: string } }[]; code?: string };
		return { status: response.status, code: body.code, ids: body.data?.map((row) => row.value.id), caching: response.headers.get('cache-control') };
	};
	const rows = (...ids: string[]) => ({ status: 200, code: undefined, ids, caching: 'no-store' });

	it('nobody signed in reads nothing, and each refusal says why', async () => {
		for (const id of ['notes', 'topics', 'audit_lines']) expect(await refused({}, id)).toEqual([401, 'unauthenticated']);
		expect(await refused(ADA, 'audit_lines')).toEqual([404, 'unknown_feed']);
		expect(await refused({ [USER]: 'ada' }, 'notes')).toEqual([400, 'workspace_required']);
		expect(await refused(ADA, 'notes', '&feed=topics')).toEqual([400, 'feed_required']);
		expect(await refused(ADA, 'notes', '&live=true&live_sse=true')).toEqual([400, 'no_event_stream']);
		expect(await refused({ ...ADA, origin: 'https://some-site.example' }, 'notes')).toEqual([403, 'foreign_page']);
		expect((await send('/sync/shape?feed=notes&offset=-1', { ...ADA, origin: url() })).status).toBe(200);
	});

	it('a request of a feed, the first, a later one and a waiting one, asks the database nothing of its own: who is asking is all that is looked up', async () => {
		const { handle, offset } = (await open(ADA, 'notes')).position;
		const waits = { ...source(ADA, 'notes') };
		const statements: string[] = [];
		const { query } = Client.prototype;
		Client.prototype.query = function (this: unknown, ...args: unknown[]) {
			statements.push(typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text);
			return (query as (...a: unknown[]) => unknown).apply(this, args);
		} as never;
		try {
			// The apps' sign-in here is two headers, so nothing is looked up for it.
			await askElectric(waits, LIE);
			await askElectric(waits, LIE, { handle, offset });
			await askElectric(waits, LIE, { handle, offset }, { live: true, signal: AbortSignal.timeout(1_000) }).catch(() => undefined);
			expect(statements).toEqual([]);
			// The app's statements do pass here.
			expect((await send('/notes', ADA)).status).toBe(200);
			expect(statements.length).toBeGreaterThan(0);
		} finally {
			Client.prototype.query = query;
		}
	});

	it('each workspace reads its own rows, whatever its requests say', async () => {
		expect((await open(ADA, 'notes')).ids()).toEqual([NOTE.n1, NOTE.n2]);
		expect((await open(BEN, 'notes')).ids()).toEqual([NOTE.s1]);
		expect((await open(ADA, 'topics')).ids()).toEqual([TOPIC.n]);
		expect((await open(BEN, 'topics')).ids()).toEqual([TOPIC.s]);
	});

	it('a row made over REST arrives on the open feed, and leaves it when it is deleted; the other workspace hears nothing', async () => {
		const [ada, ben] = [await open(ADA, 'notes'), await open(BEN, 'notes')];
		const made = await send('/notes', ADA, { title: 'three', stage: 'open' });
		expect(made.status).toBe(201);
		const { id } = (await made.json()) as { id: string };
		expect(await ada.follow(() => ada.ids().includes(id))).toBe(true);
		expect((await send(`/notes/${id}`, ADA, undefined, 'DELETE')).status).toBe(204);
		expect(await ada.follow(() => !ada.ids().includes(id))).toBe(true);
		await ben.readPast(ada.seen);
		expect(ben.ids()).toEqual([NOTE.s1]);
		await pool!.query('DELETE FROM app_notes WHERE id = $1', [id]);
	}, 30_000);

	it('a part is read while its note is: it leaves with it, comes back with it, and is never the other workspace\'s', async () => {
		const [ada, ben] = [await open(ADA, 'note_lines'), await open(BEN, 'note_lines')];
		expect([ada.ids(), ben.ids()]).toEqual([[LINE.n1], [LINE.s1]]);
		expect((await send(`/notes/${NOTE.n1}`, ADA, undefined, 'DELETE')).status).toBe(204);
		expect(await ada.follow(() => ada.ids().length === 0)).toBe(true);
		await pool!.query('UPDATE app_notes SET deleted_at = NULL WHERE id = $1', [NOTE.n1]);
		expect(await ada.follow(() => ada.ids().includes(LINE.n1))).toBe(true);
		await ben.readPast(ada.seen);
		expect([ada.ids(), ben.ids()]).toEqual([[LINE.n1], [LINE.s1]]);
	}, 30_000);

	it('a link is read by whoever reads both its ends, on a target with a frontend and on one without', async () => {
		const ends: NameRow = (row) => `${row.note_id} ${row.topic_id}`;
		// The test before this one hid n1 and brought it back, and waited for its lines. Electric keeps the feed of its links apart from
		// theirs, and may be some milliseconds behind on it.
		const ada = await open(ADA, 'note_topics', ends);
		expect(await ada.follow(() => ada.ids().length > 0)).toBe(true);
		expect(ada.ids()).toEqual([`${NOTE.n1} ${TOPIC.n}`]);
		expect((await open(BEN, 'note_topics', ends)).ids()).toEqual([`${NOTE.s1} ${TOPIC.s}`]);
		expect(await refused({ [USER]: 'ada' }, 'note_topics')).toEqual([400, 'workspace_required']);
	});

	it('a row carries what the output schema has: not where it came from, nor the tenant column codegen added', async () => {
		const carried = async (feed: string) => {
			const { body } = await askElectric(source(ADA, feed), LIE);
			const rows = (body as ElectricMessage[]).flatMap((message) => (message.value === undefined ? [] : [Object.keys(message.value).sort()]));
			expect(rows.length).toBeGreaterThan(0);
			expect(JSON.stringify(body)).not.toMatch(/elsewhere|private/);
			return rows[0];
		};
		expect(await carried('notes')).toEqual(['created_at', 'deleted_at', 'external_id', 'id', 'stage', 'title', 'updated_at', 'workspace_id']);
		expect(await carried('topics')).toEqual(['id', 'name']);
	});

	it("somebody else's place in a feed gives nothing: Electric says to start over, a colleague's place too", async () => {
		for (const other of [BEN, CAM]) {
			const { position } = await open(other, 'notes');
			for (const from of [position, { ...position, offset: '0_0' }, { ...position, offset: '0_inf' }]) {
				const { status, body, next } = await askElectric(source(ADA, 'notes'), LIE, from);
				expect([status, body]).toEqual([409, [{ headers: { control: 'must-refetch' } }]]);
				expect(next.handle).not.toBe(position.handle);
			}
			// From the start Electric takes no notice of a handle: it is one's own feed that begins.
			const { status, body, next } = await askElectric(source(ADA, 'notes'), LIE, { ...position, offset: '-1' });
			expect([status, next.handle]).toEqual([200, (await open(ADA, 'notes')).position.handle!]);
			expect((body as ElectricMessage[]).flatMap(({ value }) => (value ? [value.id] : [])).sort()).toEqual([NOTE.n1, NOTE.n2]);
		}
	});

	it("a feed has one log, by how it is loaded: saying it is the same feed, and the other one is refused", async () => {
		for (const [feed, own, other] of [['notes', 'full', 'changes_only'], ['memos', 'changes_only', 'full']] as const) {
			const handleOf = async (more: string) => (await send(`/sync/shape?feed=${feed}&offset=-1${more}`, ADA)).headers.get('electric-handle');
			const handle = await handleOf('');
			expect(handle).toBeString();
			expect(await handleOf(`&log=${own}`)).toBe(handle);
			expect(await refused(ADA, feed, `&log=${other}`)).toEqual([400, 'wrong_log']);
		}
	});

	it('nothing of Electric\'s own about who may read across origins is passed on', async () => {
		// Electric says that any page may.
		const direct = stack!.shapeUrl();
		direct.searchParams.set('table', '"app_topics"');
		direct.searchParams.set('offset', '-1');
		const says = (headers: Headers) => [...headers.keys()].filter((name) => name.startsWith('access-control-'));
		expect(says((await fetch(direct, { headers: { origin: 'https://some-site.example' } })).headers).length).toBeGreaterThan(0);
		for (const headers of [ADA, { ...ADA, origin: url() }, { ...ADA, origin: 'https://some-site.example' }]) expect(says((await send('/sync/shape?feed=notes&offset=-1', headers)).headers)).toEqual([]);
	});

	it('what was deleted, changed, moved away or hidden before somebody opened a feed is in no answer they can get', async () => {
		const id = (n: number) => `f0000000-0000-4000-8000-${String(n).padStart(12, target === 'nest' ? '1' : '2')}`;
		const words = (name: string) => `${name}-words-${target}`;
		const link: NameRow = (row) => `${row.note_id} ${row.topic_id}`;
		// Ada was there from the start. Beside each of her feeds, the one everybody with her rule would share.
		const feeds = { notes: undefined, memos: undefined, note_lines: undefined, note_topics: link } as const;
		const generated = await new Map(projects).get(target as 'nest' | 'hono')!.feeds();
		const opened: Record<string, { ada: Feed; shared: Feed; sharedAt: FeedSource; from: FeedPosition }> = {};
		for (const [feed, name] of Object.entries(feeds)) {
			const definition = generated[feed]!;
			const sharedAt = sharedFeed(stack!, feedRule(definition.scope, { userId: 'ada', tenantId: NORTH }, feed), definition);
			const shared = await Feed.open(sharedAt, null, name);
			// `from`: where it was read to before any of what follows, since the feed itself is read on.
			opened[feed] = { ada: await open(ADA, feed, name), shared, sharedAt, from: shared.position };
		}

		/** Until everybody's feed holds it: a row that is hidden before Electric has asked for it is in no log at all. */
		const isHeld = async (feed: string, name: string) => expect([feed, await opened[feed]!.shared.follow(() => opened[feed]!.shared.ids().includes(name))]).toEqual([feed, true]);
		// Each statement is a change of its own, as an app's are.
		const run = (sql: string, ...values: string[]) => pool!.query(sql, values);
		const add = (table: string, n: number, title: string) => run(`INSERT INTO ${table} (id, title, stage, workspace_id) VALUES ($1, $2, 'open', $3)`, id(n), title, NORTH);
		try {
			for (const table of ['app_notes', 'app_memos']) {
				await add(table, 1, words('deleted'));
				await run(`DELETE FROM ${table} WHERE id = $1`, id(1));
				await add(table, 2, words('put-away'));
				await run(`UPDATE ${table} SET deleted_at = now() WHERE id = $1`, id(2));
				await add(table, 3, words('changed'));
				await run(`UPDATE ${table} SET title = 'as it is now' WHERE id = $1`, id(3));
				await add(table, 4, words('moved'));
				await run(`UPDATE ${table} SET workspace_id = $2 WHERE id = $1`, id(4), SOUTH);
			}
			const note = (n: number, title: string) => add('app_notes', n, title);
			await note(5, 'an owner');
			await run('INSERT INTO app_note_lines (id, text, note_id, workspace_id) VALUES ($1, $2, $3, $4)', id(6), words('hidden'), id(5), NORTH);
			await isHeld('note_lines', id(6));
			await run('UPDATE app_notes SET deleted_at = now() WHERE id = $1', id(5));
			await note(7, 'was linked');
			await run('INSERT INTO app_note_topics (note_id, topic_id) VALUES ($1, $2)', id(7), TOPIC.n);
			await isHeld('note_topics', `${id(7)} ${TOPIC.n}`);
			await run('DELETE FROM app_note_topics WHERE note_id = $1', id(7));
			const titles = ['deleted', 'put-away', 'changed', 'moved'].map(words);
			const gone = { notes: titles, memos: titles, note_lines: [words('hidden')], note_topics: [id(7)] };

			for (const [feed, words] of Object.entries(gone)) {
				const { ada, sharedAt, from } = opened[feed]!;
				const subsets = generated[feed]!.load === 'on_demand';
				// Electric has written all of it into its log by the time all of it can be read there.
				let heard: string[] = [];
				for (let i = 0; i < 20 && heard.length < words.length; i++) {
					if (i > 0) await Bun.sleep(100);
					heard = Object.keys(await readBack(sharedAt, words, { 'the shared place': from }));
				}
				expect(heard).toEqual(words);

				// Somebody of the same workspace who opens it now for the first time.
				const newcomer = { ...ADA, [USER]: `new-to-${target}` };
				const theirs = await open(newcomer, feed, feeds[feed as keyof typeof feeds]);
				expect(theirs.position.handle).not.toBe(ada.position.handle);
				const places = { "Ada's place": ada.position, 'the shared place': from, 'their own place': theirs.position };
				expect([feed, await readBack(source(newcomer, feed), words, places, { subsets })]).toEqual([feed, {}]);
				// Ada, who had it open all along, can read it back out of her own, for as long as her window lasts.
				expect([feed, Object.keys(await readBack(source(ADA, feed), words, { 'her own place': ada.position }))]).toEqual([feed, words]);

				// The same questions do read it in the feed everybody would share, or the line above says nothing.
				const read = await readBack(sharedAt, words, { 'the shared place': from }, { subsets });
				const [log, ...more] = subsets ? ['changes_only', 'an empty subset'] : ['full'];
				const readers = ['0_0', '0_inf', 'its own offset'].flatMap((at) => ['', ', waiting', `, log=${log}`, ...more.map((way) => `, ${way}`)].map((how) => `the shared place, ${at}${how}`));
				for (const word of words) expect([feed, word, read[word]?.sort()]).toEqual([feed, word, expect.arrayContaining(readers)]);
			}
		} finally {
			await run('DELETE FROM app_note_lines WHERE id = $1', id(6));
			for (const table of ['app_notes', 'app_memos']) await run(`DELETE FROM ${table} WHERE id = ANY($1::uuid[])`, `{${[1, 2, 3, 4, 5, 7].map(id).join(',')}}`);
		}
	}, 60_000);

	it.each(['body', 'query'] as const)('a subset (in the %s) narrows the feed', async (how) => {
		const ask = (given: Record<string, unknown>) => subset(ADA, given, how);
		expect(await ask({ where: '"title" = $1', params: { 1: 'one' } })).toEqual(rows(NOTE.n1));
		expect(await ask({ where: '"id" = ANY($1)', params: { 1: `{"${NOTE.n2}","${NOTE.s1}"}` } })).toEqual(rows(NOTE.n2));
		expect(await ask({ where: 'true = true', order_by: '"title" DESC NULLS LAST,"id"', limit: 1 })).toEqual(rows(NOTE.n2));
		// No filter is every row. A query says that it asks for a subset by another of its keys, a body by being one.
		expect(await ask({ order_by: '"title" DESC NULLS LAST,"id"', limit: 1 })).toEqual(rows(NOTE.n2));
		if (how === 'body') expect(await ask({})).toEqual(await ask({ where: 'true = true' }));
		expect(await ask({ where: 'true = true', order_by: '"title" DESC', limit: 1, offset: 1 })).toEqual(rows(NOTE.n1));
		expect(await ask({ where: 'NOT ("title" ILIKE $1) AND "updated_at" IS NOT NULL', params: { 1: 'ONE' } })).toEqual(rows(NOTE.n2));
		expect(await ask({ where: '$1 < "title"', params: { 1: 'p' } })).toEqual(rows(NOTE.n2));
		expect(await ask({ where: 'false' })).toEqual(rows());
	});

	it("and can't widen it: not by naming the other workspace, not by an OR that is always so, not for a deleted row", async () => {
		const own = [NOTE.n1, NOTE.n2];
		const ids = async (given: Record<string, unknown>) => (await subset(ADA, given)).ids?.sort();
		expect(await ids({ where: '"workspace_id" = $1', params: { 1: SOUTH } })).toEqual([]);
		expect(await ids({ where: '"workspace_id" = $1 OR true', params: { 1: SOUTH } })).toEqual(own);
		expect(await ids({ where: '"deleted_at" IS NOT NULL OR "id" IS NOT NULL' })).toEqual(own);
		expect(await ids({ where: '"id" = $1', params: { 1: NOTE.nGone } })).toEqual([]);
	});

	it('says no to what is no subset, and to any subset of a feed that is read whole', async () => {
		for (const given of [
			{ where: '1=1' },
			{ where: '"password" = $1', params: { 1: 'x' } },
			// The table has it, and the feed doesn't carry it.
			{ where: '"provider" = $1', params: { 1: 'elsewhere' } },
			{ where: 'true = true', table: '"app_audit_lines"' },
			{ where: 'true = true', subset: { where: '"workspace_id" IS NOT NULL' } },
			{ order_by_expr: [], where: 'true = true' },
			{ order_by: 'random()' },
		]) {
			expect(await subset(ADA, given)).toMatchObject({ status: 400, code: 'subset_refused' });
		}
		for (const how of ['body', 'query'] as const) expect(await subset(ADA, { where: 'true = true' }, how, 'topics')).toMatchObject({ status: 400, code: 'subset_not_allowed' });
	});

	it("a subset is read under the gateway's own limit, not the app's 100 kB", async () => {
		const many = Array.from({ length: 5_000 }, (_, i) => `"d0000000-0000-4000-8000-${String(i).padStart(12, '0')}"`);
		const big = { where: '"id" = ANY($1)', params: { 1: `{${[...many, `"${NOTE.n1}"`].join(',')}}` } };
		expect(JSON.stringify(big).length).toBeGreaterThan(150_000);
		expect(await subset(ADA, big)).toEqual(rows(NOTE.n1));
		// The app's other routes keep theirs.
		expect((await send('/notes', ADA, { title: 'x'.repeat(150_000), stage: 'open' })).status).toBe(413);
	});

	it('a subset may compare an enum column', async () => {
		expect(await subset(ADA, { where: '"stage" = $1', params: { 1: 'open' } })).toEqual(rows(NOTE.n1));
	});

	it('compiles', () => {
		expect(new Map(projects).get(target as 'nest' | 'hono')!.typeErrors()).toEqual([]);
	}, 120_000);
});

/**
 * The runtime's own server of feeds over the same Electric, with a clock that can be turned. `labels` has no rule at all: every
 * row is everybody's.
 */
describe("a feed is one person's own, for a while", () => {
	const FEEDS: Feeds = {
		labels: { id: 'labels', scope: tableScope(pgTable('app_topics', { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id', 'name'], load: 'whole', permissions: ['label.read'] },
	};
	const READS_LABELS = new Map([['label.read', new Set([TENANT_LEVEL])]]);
	const clock = { now: new Date('2026-01-01T00:00:00Z') };
	/** Who is in no workspace any more. */
	const takenOut = new Set<string>();
	const HALF_AN_HOUR = 30 * 60_000;
	let served: { origin: string; stop(): void } | undefined;
	beforeAll(async () => {
		const electric = stack!.shapeUrl();
		const serveFeed = createFeedServer({
			feeds: FEEDS,
			settings: { electricUrl: electric.origin, electricSecret: electric.searchParams.get('secret')!, electricInsecure: undefined },
			now: () => clock.now,
		});
		// As the generated Hono app is served: its server's own `Request` and `Response` are this process's by now.
		const { serve } = await import('@hono/node-server');
		const answer = (request: Request) => {
			const userId = request.headers.get(USER)!;
			const requester = () => (takenOut.has(userId) ? undefined : { userId, tenantId: NORTH, grants: READS_LABELS });
			return serveFeed(request, { requester: requester(), again: async () => ({ requester: requester() }) });
		};
		const http = await new Promise<ReturnType<typeof serve>>((ready) => {
			const started: ReturnType<typeof serve> = serve({ fetch: answer, port: 0, hostname: '127.0.0.1' }, () => ready(started));
		});
		served = {
			origin: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
			stop() {
				(http as { closeAllConnections?: () => void }).closeAllConnections?.();
				http.close();
			},
		};
	});
	afterAll(() => served?.stop());

	const source = (userId: string, feed: string): FeedSource => ({ shapeUrl: () => new URL(`${served!.origin}/sync/shape?feed=${feed}`), headers: { [USER]: userId } });
	const topic = (id: string, name: string) => pool!.query('INSERT INTO app_topics (id, name, workspace_id) VALUES ($1, $2, $3)', [id, name, SOUTH]);
	const at = (n: number) => `f1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

	/** If a later Electric reads `'n' = 'n'` as true, two people share one feed again, and nothing else would say so. */
	it('two different marks are two feeds to Electric, with a rule and without one; the same mark is the same feed', async () => {
		const handle = async (where: string | null, mark: string) =>
			(await askElectric(stack!, { table: '"app_topics"', where: ownFeedWhere(where, mark), params: {} })).next.handle;
		for (const where of [null, '"name" IS NOT NULL']) {
			const [one, again, other] = [await handle(where, 'one-persons-mark'), await handle(where, 'one-persons-mark'), await handle(where, 'another-persons_')];
			expect(one).toBeString();
			expect(again).toBe(one);
			expect(other).not.toBe(one);
		}
	});

	it('a feed with no rule: a colleague who opens it later reads nothing of what was deleted', async () => {
		const ada = await Feed.open(source('ada', 'labels'), null);
		const sharedAt = sharedFeed(stack!, { table: '"app_topics"', where: null, params: {} }, FEEDS['labels']!);
		const shared = await Feed.open(sharedAt, null);
		await topic(at(1), 'words-of-no-rule');
		expect(await shared.follow(() => shared.ids().includes(at(1)))).toBe(true);
		await pool!.query('DELETE FROM app_topics WHERE id = $1', [at(1)]);
		expect(await shared.follow(() => !shared.ids().includes(at(1)))).toBe(true);
		const cam = await Feed.open(source('cam', 'labels'), null);
		expect(await readBack(source('cam', 'labels'), ['words-of-no-rule'], { "Ada's place": ada.position, 'the shared place': shared.position, 'their own place': cam.position })).toEqual({});
		expect(Object.keys(await readBack(sharedAt, ['words-of-no-rule'], { 'the shared place': shared.position }))).toEqual(['words-of-no-rule']);
	}, 30_000);

	it('inside the window it is the same feed, and a page that was away gets only what it missed; after it, a new one that holds nothing of before', async () => {
		const handleOf = async () => (await askElectric(source('ada', 'labels'), null)).next.handle;
		// To the start of a window: the first half hour whose feed is not the one before it.
		const before = await handleOf();
		for (let i = 0; i < 9 && (await handleOf()) === before; i++) clock.now = new Date(clock.now.getTime() + HALF_AN_HOUR);
		const page = await Feed.open(source('ada', 'labels'), null);
		const { handle } = page.position;
		expect(handle).not.toBe(before);
		await topic(at(2), 'words-of-this-window');
		expect(await page.follow(() => page.ids().includes(at(2)))).toBe(true);
		const away = page.position;

		// Three hours later.
		clock.now = new Date(clock.now.getTime() + 6 * HALF_AN_HOUR);
		await topic(at(3), 'missed-while-away');
		await pool!.query('DELETE FROM app_topics WHERE id = $1', [at(2)]);
		expect(await page.follow(() => page.ids().includes(at(3)) && !page.ids().includes(at(2)))).toBe(true);
		const missed = await askElectric(source('ada', 'labels'), null, away);
		expect([missed.status, missed.next.handle]).toEqual([200, handle]);
		expect((missed.body as ElectricMessage[]).flatMap(({ headers, value }) => (headers.operation ? [[headers.operation, value?.id]] : []))).toEqual([['insert', at(3)], ['delete', at(2)]]);

		// The window has turned.
		clock.now = new Date(clock.now.getTime() + FEED_WINDOW_MS);
		const next = source('ada', 'labels');
		const turned = await askElectric(next, null, away);
		expect(turned.status).toBe(409);
		expect(turned.next.handle).not.toBe(handle);
		const anew = await Feed.open(next, null);
		expect(anew.ids()).toContain(at(3));
		expect(anew.position.handle).toBe(turned.next.handle!);
		expect(await readBack(next, ['words-of-this-window'], { 'the place of before': away, 'the new place': anew.position })).toEqual({});
		await pool!.query('DELETE FROM app_topics WHERE id = $1', [at(3)]);
	}, 60_000);

	it('a window that turns while a page waits: one "start over", and then the whole list, a change of just that moment in it', async () => {
		const inTheTable = async () => (await pool!.query('SELECT id FROM app_topics ORDER BY id')).rows.map((row: { id: string }) => row.id);
		const turn = () => (clock.now = new Date(clock.now.getTime() + FEED_WINDOW_MS));
		const moments: Record<string, (write: () => Promise<unknown>) => Promise<unknown>> = {
			'written just before it turns': async (write) => { await write(); turn(); },
			'written as it turns': async (write) => { const written = write(); turn(); await written; },
			'written just after it turned': async (write) => { turn(); await write(); },
		};
		for (const [n, [when, happens]] of Object.entries(moments).entries()) {
			const page = await Feed.open(source('ada', 'labels'), null);
			const id = at(10 + n);
			// The page waits meanwhile, in a request of the window before.
			const arrives = page.follow(() => page.ids().includes(id));
			await Bun.sleep(200);
			await happens(() => topic(id, when));
			expect([when, await arrives]).toEqual([when, true]);
			// Whatever the waiting request brought, the page goes on, and is told once.
			await page.catchUp();
			expect([when, page.refetches, page.ids()]).toEqual([when, 1, await inTheTable()]);
			await page.catchUp();
			expect(page.refetches).toBe(1);
		}
		await pool!.query('DELETE FROM app_topics WHERE id = ANY($1::uuid[])', [`{${[10, 11, 12].map(at).join(',')}}`]);
	}, 60_000);

	it('somebody taken out while their request waits is refused when the next change comes, and from then on', async () => {
		const page = await Feed.open(source('dan', 'labels'), null);
		const waiting = askElectric(source('dan', 'labels'), null, page.position, { live: true, signal: AbortSignal.timeout(10_000) });
		await Bun.sleep(LOOK_UP_HOLDS_MS + 200);
		takenOut.add('dan');
		await topic(at(20), 'written after they went');
		const last = await waiting;
		expect([last.status, (last.body as { code: string }).code]).toEqual([401, 'unauthenticated']);
		expect(JSON.stringify(last.body)).not.toContain('written after they went');
		await topic(at(21), 'after that');
		for (const how of [{}, { live: true }]) {
			const refusedNow = await askElectric(source('dan', 'labels'), null, page.position, how);
			expect([refusedNow.status, (refusedNow.body as { code: string }).code]).toEqual([401, 'unauthenticated']);
			expect(JSON.stringify(refusedNow.body)).not.toContain('after that');
		}
		await pool!.query('DELETE FROM app_topics WHERE id = ANY($1::uuid[])', [`{${[20, 21].map(at).join(',')}}`]);
	}, 30_000);
});

describe('a migration adds a column to a table that streams', () => {
	it('the client that had read the feed hears "not ready yet", never that it asked wrongly, and then to start over', async () => {
		expect(await newColumn!).toEqual([503, 409]);
	}, 240_000);
});
