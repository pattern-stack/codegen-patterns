/**
 * SYNC-2, end to end: a generated app on each HTTP target, a real Postgres and a real Electric. A browser asks for its
 * tokens and opens its feeds through the app; it never reaches Electric, and what it says of tables and filters changes
 * nothing. Two workspaces, each with rows of its own and a deleted one, the parts of those, and links between them.
 *
 * Every feed here is opened with {@link LIE}: a request that also names another table, no filter and other columns, as a
 * hostile client would. So each row list below is also that being ignored.
 *
 * `just test-electric`, in CI's integration job. Without Docker it fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Pool } from 'pg';

import type { FeedRule } from '../../runtime/sync/feed-rule';
import { startElectric, type ElectricStack } from './_electric';
import { askElectric, Feed, type ElectricMessage, type FeedSource, type NameRow } from './_feed';
import { FEED_PROJECTS, USER, WORKSPACE, type FeedApp, type FeedProject } from './_feed-apps';

const projects = Object.entries(FEED_PROJECTS).map(([target, make]) => [target, make()] as const);

const NORTH = 'aaaaaaaa-0000-4000-8000-000000000000';
const SOUTH = 'bbbbbbbb-0000-4000-8000-000000000000';
const ADA = { [USER]: 'ada', [WORKSPACE]: NORTH };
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

beforeAll(async () => {
	// Both projects are generated from one set, so their tables and their feeds are the same ones, and either's file will do.
	stack = await startElectric(await projects[0]![1].database());
	pool = new Pool({ connectionString: stack.databaseUrl });
	const electric = stack.shapeUrl();
	Object.assign(process.env, {
		ELECTRIC_URL: electric.origin,
		ELECTRIC_SECRET: electric.searchParams.get('secret')!,
		SYNC_TOKEN_SECRET: 'the-feeds-suite-signs-with-this-one-00',
	});
	await pool.query(
		`INSERT INTO app_notes (id, title, stage, workspace_id, deleted_at) VALUES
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
	await pool.query(`UPDATE app_notes SET external_id = 'x-1', provider = 'elsewhere', provider_metadata = '{"token":"private"}' WHERE id = '${NOTE.n1}'`);
	await pool.query(`INSERT INTO app_audit_lines (text, workspace_id) VALUES ('private', $1), ('private', $2)`, [NORTH, SOUTH]);
	for (const [target, project] of projects) apps.set(target, await (project as FeedProject).serve(stack.databaseUrl));
}, 240_000);

afterAll(async () => {
	for (const app of apps.values()) await app.stop();
	await pool?.end();
	await stack?.stop();
	for (const [, project] of projects) project.remove();
}, 60_000);

interface Minted {
	tokens: Record<string, { token: string; url: string; expiresAt: string }>;
	refused: Record<string, { reason: string }>;
}

describe.each(projects.map(([target]) => target))('%s: the feeds of a generated app', (target) => {
	const url = () => apps.get(target)!.url;
	const send = (path: string, who: Record<string, string>, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
		fetch(`${url()}${path}`, {
			method,
			headers: { ...who, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const mint = async (who: Record<string, string>, ...feeds: string[]): Promise<Minted> => {
		const response = await send('/sync/tokens', who, { feeds });
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		return (await response.json()) as Minted;
	};
	/** The feed as this caller's browser reaches it. */
	const source = async (who: Record<string, string>, feed: string): Promise<FeedSource> => {
		const { token, url: path } = (await mint(who, feed)).tokens[feed]!;
		return { shapeUrl: () => new URL(`${url()}${path}&columns=text&replica=full`), headers: { authorization: `Bearer ${token}` } };
	};
	const open = async (who: Record<string, string>, feed: string, nameRow?: NameRow) => Feed.open(await source(who, feed), LIE, nameRow);

	/** A subset, asked in the body or in the query. */
	const subset = async (who: Record<string, string>, given: Record<string, unknown>, how: 'body' | 'query' = 'body', feed = 'notes') => {
		const from = await source(who, feed);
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

	it('nobody signed in gets no token, and no token opens nothing', async () => {
		const nobody = await send('/sync/tokens', {}, { feeds: ['notes'] });
		expect([nobody.status, ((await nobody.json()) as { code: string }).code]).toEqual([401, 'unauthenticated']);
		const { url: path } = (await mint(ADA, 'notes')).tokens['notes']!;
		for (const headers of [{}, ADA, { authorization: 'Bearer x.y.z' }]) expect((await send(`${path}&offset=-1`, headers as Record<string, string>)).status).toBe(401);
	});

	it('answers for every feed asked for: a token, or why not', async () => {
		const asked = await mint(ADA, 'notes', 'topics', 'audit_lines');
		expect(Object.keys(asked.tokens)).toEqual(['notes', 'topics']);
		expect(asked.refused).toMatchObject({ audit_lines: { reason: 'unknown_feed' } });
		const nowhere = await mint({ [USER]: 'ada' }, 'notes');
		expect(nowhere).toMatchObject({ tokens: {}, refused: { notes: { reason: 'workspace_required' } } });
		const bad = await send('/sync/tokens', ADA, { feeds: [] });
		expect([bad.status, ((await bad.json()) as { code: string }).code]).toEqual([400, 'bad_feed_list']);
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
		expect((await mint({ [USER]: 'ada' }, 'note_topics')).refused).toMatchObject({ note_topics: { reason: 'workspace_required' } });
	});

	it('a row carries what the output schema has: not where it came from, nor the tenant column codegen added', async () => {
		const carried = async (feed: string) => {
			const { body } = await askElectric(await source(ADA, feed), LIE);
			const rows = (body as ElectricMessage[]).flatMap((message) => (message.value === undefined ? [] : [Object.keys(message.value).sort()]));
			expect(rows.length).toBeGreaterThan(0);
			expect(JSON.stringify(body)).not.toMatch(/elsewhere|private/);
			return rows[0];
		};
		expect(await carried('notes')).toEqual(['created_at', 'deleted_at', 'external_id', 'id', 'stage', 'title', 'updated_at', 'workspace_id']);
		expect(await carried('topics')).toEqual(['id', 'name']);
	});

	it("another caller's place in a feed, sent with one's own token, reads none of their rows", async () => {
		const ben = await open(BEN, 'notes');
		const { status, body } = await askElectric(await source(ADA, 'notes'), LIE, ben.position);
		expect(status).not.toBe(200);
		expect(JSON.stringify(body)).not.toContain(NOTE.s1);
	});

	it.each(['body', 'query'] as const)('a subset (in the %s) narrows the feed', async (how) => {
		const ask = (given: Record<string, unknown>) => subset(ADA, given, how);
		expect(await ask({ where: '"title" = $1', params: { 1: 'one' } })).toEqual(rows(NOTE.n1));
		expect(await ask({ where: '"id" = ANY($1)', params: { 1: `{"${NOTE.n2}","${NOTE.s1}"}` } })).toEqual(rows(NOTE.n2));
		expect(await ask({ where: 'true = true', order_by: '"title" DESC NULLS LAST,"id"', limit: 1 })).toEqual(rows(NOTE.n2));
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
