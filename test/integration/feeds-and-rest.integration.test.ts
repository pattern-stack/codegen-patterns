/**
 * A feed never gives a person what REST doesn't: every feed of a generated app holds the rows of the same person's REST list,
 * column by column and value by value, at the first read and after every change. On each HTTP target, over one real Postgres and one
 * real Electric, for five people: two who may read everything, each in a workspace of their own, and three whose role lacks something.
 *
 * REST is what a feed is compared with, and what each person reads at the start is written by hand too ({@link READS}): the
 * list and the feed's rule come from one scope, so a test lost before either is made would leave them equal, and wrong.
 *
 * What else is held where: the rule against the repository, `feed-same-rows` and `feed-follows`; what a request is answered with,
 * `feeds`; what a page shows, `live-page`. This one is the app from the outside: permissions, columns, and both answers.
 *
 * The random changes print their seed. `FEEDS_SEED=<n>` makes the same ones again.
 *
 * `just test-electric`, in CI's integration job. Without Docker it fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Pool } from 'pg';
import { getColumns } from 'drizzle-orm';

import type { RequesterOutcome } from '../../runtime/requester';
import { feedRule } from '../../runtime/sync/feed-rule';
import type { FeedDefinition, Feeds } from '../../runtime/sync/open-feed';
import { startElectric, type ElectricStack } from './_electric';
import { askElectric, Feed, type ElectricMessage, type ElectricRow, type FeedPosition, type FeedSource, type NameRow } from './_feed';
import { FEED_PROJECTS, NOT_SIGNED_IN, USER, type FeedApp } from './_feed-apps';
import { eachTestMissing } from './_same-rows';
import * as rows from './_workspaces';
import { idOf, nameOf, WORKSPACES, type Workspace } from './_workspaces';

type Target = keyof typeof FEED_PROJECTS;
const TARGETS = Object.keys(FEED_PROJECTS) as Target[];
const projects = TARGETS.map((target) => [target, FEED_PROJECTS[target]('feeds-and-rest')] as const);

// ---- Who reads.

interface Person {
	readonly at: Workspace;
	/** Left out: the role everybody has, which reads everything. */
	readonly role?: 'topics_only' | 'notes_only' | 'no_calls';
}
/** Each has a feed of everything they may read, open through every change. */
const READERS = {
	ada: { at: 'north' },
	ben: { at: 'south' },
	tom: { at: 'north', role: 'topics_only' },
	nan: { at: 'north', role: 'notes_only' },
	cal: { at: 'north', role: 'no_calls' },
} as const satisfies Record<string, Person>;
type Reader = keyof typeof READERS;
const PEOPLE: Readonly<Record<string, Person>> = {
	...READERS,
	/** A colleague of Ada's. */
	eve: { at: 'north' },
	/** The two who lose what they had. */
	max: { at: 'west' },
	lee: { at: 'west' },
};
const userIdOf = (who: string): string => `d0000000-0000-4000-8000-${String(Object.keys(PEOPLE).indexOf(who) + 1).padStart(12, '0')}`;
const requesterOf = (who: string, { at, role }: Person) => ({ userId: userIdOf(who), tenantId: WORKSPACES[at], ...(role && { roles: [role] }) });
/** Who the apps say a request is from, by the name in its `Authorization`. Both apps ask on every request. */
const signIns = new Map<string, RequesterOutcome>(Object.entries(PEOPLE).map(([who, person]) => [who, { requester: requesterOf(who, person) }]));
/** How often each has asked. */
const asked = new Map<string, number>();
function signIn(user: string | undefined): RequesterOutcome {
	asked.set(user ?? '', (asked.get(user ?? '') ?? 0) + 1);
	return signIns.get(user ?? '') ?? NOT_SIGNED_IN;
}

// ---- What there is to read.

/** What a kind's feed leaves to its base's. */
const OF_THE_BASE = ['created_at', 'deleted_at', 'subject', 'updated_at'];
/** Each entity that syncs, and what a REST list says of its rows that the feed doesn't: a part's owner, and a kind's base. A kind's list is flat: it brings no row beside its own. */
const LEFT_OUT: Readonly<Record<string, readonly string[]>> = {
	calls: OF_THE_BASE,
	communications: [],
	line_marks: ['line'],
	meetings: OF_THE_BASE,
	memos: [],
	note_lines: ['note'],
	notes: [],
	topics: [],
	visits: OF_THE_BASE,
};
const ENTITIES = Object.keys(LEFT_OUT);
/** Each link that syncs, by its ends. No route lists one, so what is right for it is worked out from the lists of its ends. */
const LINKS: Readonly<Record<string, readonly [end: string, key: string][]>> = {
	communication_topics: [['communications', 'communication_id'], ['topics', 'topic_id']],
	note_topics: [['notes', 'note_id'], ['topics', 'topic_id']],
};
const FEEDS = [...ENTITIES, ...Object.keys(LINKS)].sort();

type Names = Readonly<Record<string, readonly string[]>>;
/** What the seed gives somebody who may read everything in this workspace. By hand. */
const allOf = (at: Workspace) => {
	const its = (...names: string[]) => names.map((name) => name.split(' - ').map((one) => `${at} ${one}`).join(' - '));
	return {
		calls: its('call 2'),
		communication_topics: its('call 2 - topic 1', 'meeting 1 - topic 1', 'visit 3 - topic 1'),
		communications: its('call 2', 'meeting 1', 'visit 3'),
		line_marks: its('mark 1', 'mark 2'),
		meetings: its('meeting 1'),
		memos: its('memo 1', 'memo 2'),
		note_lines: its('line 1', 'line 2'),
		note_topics: its('note 1 - topic 1', 'note 2 - topic 2'),
		notes: its('note 1', 'note 2'),
		topics: its('topic 1', 'topic 2'),
		visits: its('visit 3'),
	} satisfies Names;
};
const NORTH = allOf('north');
/** What each reads at the start. A feed that isn't here is refused. A link is there for whoever reads one of its ends. */
const READS: Readonly<Record<Reader, Names>> = {
	ada: NORTH,
	ben: allOf('south'),
	tom: { communication_topics: NORTH.communication_topics, note_topics: NORTH.note_topics, topics: NORTH.topics },
	nan: { line_marks: NORTH.line_marks, note_lines: NORTH.note_lines, note_topics: NORTH.note_topics, notes: NORTH.notes, visits: NORTH.visits },
	cal: { communication_topics: NORTH.communication_topics, meetings: NORTH.meetings },
};
/** Where a feed is refused and REST answers: a base's list has the base's columns of every kind, its feed is for who reads each of the kinds too. */
const REST_ALONE = ['cal: communications'];

// ---- Both answers, in one form: text by SQL column.

type Held = ReadonlyMap<string, ElectricRow>;
/** Null: they may not read it. */
type Truth = Held | null;

let stack: ElectricStack | undefined;
let pool: Pool | undefined;
let feeds: Feeds;
const apps = new Map<Target, FeedApp>();
const run = (sql: string) => pool!.query(sql);

const nameFor = (feed: string): NameRow => {
	const keys = LINKS[feed]?.map(([, key]) => key) ?? ['id'];
	return (row) => keys.map((key) => nameOf(row[key]!)).join(' - ');
};
/** A moment to the second: Electric writes it as Postgres does, REST as JSON. The seed's rows are told apart by the rest. */
function textOf(column: string, value: unknown): string | null {
	if (value === null) return null;
	const text = String(value);
	if (column.endsWith('_at')) return text.replace(' ', 'T').slice(0, 19);
	// A log has a boolean's first letter, a table's rows the word.
	return column === 'is_primary' ? String(text.startsWith('t')) : text;
}
const inOneForm = (row: Readonly<Record<string, unknown>>): ElectricRow => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, textOf(column, value)]));
const heldBy = (feed: Feed): Held => new Map([...feed.rows()].map(([name, row]) => [name, inOneForm(row)]));
const snake = (property: string): string => property.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

const get = (target: Target, who: string, path: string) => fetch(`${apps.get(target)!.url}${path}`, { headers: { [USER]: who } });

/** An entity's REST list as this person gets it, without what its feed leaves out. */
async function listed(target: Target, who: string, entity: string): Promise<Truth> {
	const answer = await get(target, who, `/${entity}?pageSize=200`);
	if (answer.status === 403) return null;
	if (answer.status !== 200) throw new Error(`${target}, ${who}: GET /${entity} answered ${answer.status} ${await answer.text()}`);
	const { items, total } = (await answer.json()) as { items: Record<string, unknown>[]; total: number };
	if (items.length !== total) throw new Error(`${target}, ${who}: GET /${entity} has ${items.length} of ${total} rows`);
	return new Map(
		items.map((item) => {
			const row = Object.fromEntries(Object.entries(item).map(([property, value]) => [snake(property), value]));
			for (const column of LEFT_OUT[entity]!) {
				if (!(column in row)) throw new Error(`${target}, ${who}: GET /${entity} says nothing of ${column}, which the feed is said to leave out`);
				delete row[column];
			}
			return [nameFor(entity)(row as ElectricRow), inOneForm(row)];
		}),
	);
}

/** What is right for each reader and each feed on this target now, by `<who>: <feed>`. */
async function overRest(target: Target): Promise<ReadonlyMap<string, Truth>> {
	const truth = new Map<string, Truth>();
	const links = await Promise.all(
		Object.keys(LINKS).map(async (feed) => [feed, (await run(`SELECT to_jsonb(link) AS link FROM app_${feed} AS link`)).rows.map(({ link }) => inOneForm(link))] as const),
	);
	await Promise.all(Object.keys(READERS).flatMap((who) => ENTITIES.map(async (entity) => truth.set(`${who}: ${entity}`, await listed(target, who, entity)))));
	for (const [who, { at }] of Object.entries(READERS)) {
		// Whoever reads everything there says whether an end is in sight. For the person themselves, one end they may read is enough.
		const whole = at === 'north' ? 'ada' : 'ben';
		for (const [feed, all] of links) {
			const ends = LINKS[feed]!;
			const inSight = all.filter((link) => ends.every(([entity, key]) => truth.get(`${whole}: ${entity}`)!.has(nameOf(link[key]!))));
			const mayRead = ends.some(([entity]) => truth.get(`${who}: ${entity}`) !== null);
			truth.set(`${who}: ${feed}`, mayRead ? new Map(inSight.map((link) => [nameFor(feed)(link), link])) : null);
		}
	}
	return truth;
}

/** What a feed says that REST doesn't, and the other way round. */
function differences(feed: Held, rest: Truth): string[] {
	const say = (value: string | null | undefined) => (value === undefined ? 'not there' : JSON.stringify(value));
	return [
		...[...feed.keys()].filter((name) => !rest?.has(name)).map((name) => `holds ${name}, which REST doesn't give`),
		...[...(rest?.keys() ?? [])].filter((name) => !feed.has(name)).map((name) => `lacks ${name}`),
		...[...feed].flatMap(([name, row]) => {
			const other = rest?.get(name);
			if (other === undefined) return [];
			return [...new Set([...Object.keys(row), ...Object.keys(other)])]
				.filter((column) => row[column] !== other[column])
				.map((column) => `${name}: ${column} is ${say(row[column])} in the feed and ${say(other[column])} over REST`);
		}),
	];
}

// ---- The feeds, as the apps give them.

const source = (target: Target, who: string, feed: string): FeedSource => ({ shapeUrl: () => new URL(`${apps.get(target)!.url}/sync/shape?feed=${feed}`), headers: { [USER]: who } });
const onDemand = (feed: string): boolean => feeds[feed]!.load === 'on_demand';

/** The rows of a feed loaded on demand: a subset that is all of it. */
async function allOnDemand(target: Target, who: string, feed: string): Promise<Held> {
	const { shapeUrl, headers } = source(target, who, feed);
	const answer = await fetch(`${shapeUrl()}&offset=-1`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' });
	if (answer.status !== 200) throw new Error(`${target}, ${who}: a subset of ${feed} was answered ${answer.status} ${await answer.text()}`);
	const { data } = (await answer.json()) as { data: { value: ElectricRow }[] };
	return new Map(data.map(({ value }) => [nameFor(feed)(value), inOneForm(value)]));
}

/** A feed somebody has open, on one target. */
interface Open {
	readonly target: Target;
	/** `<who>: <feed>`. */
	readonly key: string;
	/** Undefined for one that is loaded on demand: its rows are asked for each time. */
	readonly live?: Feed;
	readonly held: () => Promise<Held>;
}
const open: Open[] = [];
/** What each target refused, as `<who>: <feed>`. */
const refused = new Map<Target, string[]>(TARGETS.map((target) => [target, []]));

async function openAll(target: Target): Promise<void> {
	await Promise.all(
		Object.keys(READERS).flatMap((who) =>
			FEEDS.map(async (feed) => {
				const key = `${who}: ${feed}`;
				const from = source(target, who, feed);
				const first = await askElectric(from, null);
				if (first.status === 403) {
					expect([target, key, (first.body as { code?: string }).code]).toEqual([target, key, 'not_granted']);
					refused.get(target)!.push(key);
				} else if (onDemand(feed)) {
					open.push({ target, key, held: () => allOnDemand(target, who, feed) });
				} else {
					const live = await Feed.open(from, null, nameFor(feed));
					open.push({ target, key, live, held: async () => heldBy(live) });
				}
			}),
		),
	);
}

/** A feed on a busy machine has this long to say what REST says at once. */
const PATIENCE_MS = 15_000;
let slowest = 0;

/** Until every open feed holds what REST gives the same person now. Then each has read past the last change, and still does. */
async function agree(when: string): Promise<ReadonlyMap<string, Truth>> {
	const truths = new Map(await Promise.all(TARGETS.map(async (target) => [target, await overRest(target)] as const)));
	const began = performance.now();
	const lives = open.flatMap(({ target, key, live }) => (live ? [{ live, rest: truths.get(target)!.get(key)! }] : []));
	await Promise.all(lives.map(({ live, rest }) => live.follow(() => differences(heldBy(live), rest).length === 0, PATIENCE_MS)));
	slowest = Math.max(slowest, performance.now() - began);
	const check = async (moment: string) => {
		const wrong = await Promise.all(open.map(async ({ target, key, held }) => differences(await held(), truths.get(target)!.get(key)!).map((what) => `${target}, ${key}: ${what}`)));
		if (wrong.flat().length > 0) throw new Error(`${when}${moment}, a feed isn't the REST list of the same person:\n${wrong.flat().slice(0, 40).join('\n')}`);
	};
	await check('');
	const past = lives.map(({ live }) => live.seen).reduce((a, b) => (a > b ? a : b));
	await Promise.all(lives.map(({ live }) => live.readPast(past)));
	await check(', read on');
	return truths.get('nest')!;
}

const namesOf = (truth: ReadonlyMap<string, Truth>, who: Reader): Record<string, string[]> =>
	Object.fromEntries(FEEDS.flatMap((feed) => (truth.get(`${who}: ${feed}`) ? [[feed, [...truth.get(`${who}: ${feed}`)!.keys()].sort()]] : [])));
/** What left somebody's sight between two moments, and what came: `ada loses notes: north note 1`. */
function moved(before: ReadonlyMap<string, Truth>, after: ReadonlyMap<string, Truth>, who: Reader): string[] {
	const [was, is] = [namesOf(before, who), namesOf(after, who)];
	const beyond = (one: Names, other: Names, says: string) => FEEDS.flatMap((feed) => (one[feed] ?? []).filter((name) => !other[feed]!.includes(name)).map((name) => `${who} ${says} ${feed}: ${name}`));
	return [...beyond(was, is, 'loses'), ...beyond(is, was, 'gains')].sort();
}

// ---- The changes, by name.

interface Change {
	readonly name: string;
	readonly make: string;
	readonly undo: string;
	/** What Ada and Ben lose and gain by it. */
	readonly moves: readonly string[];
}
const at = (kind: Parameters<typeof idOf>[1], n: number) => idOf('north', kind, n);
const loses = (feed: string, ...names: string[]) => names.map((name) => `ada loses ${feed}: ${name}`);
const gains = (feed: string, ...names: string[]) => names.map((name) => `ben gains ${feed}: ${name}`);
/** Note 1 and all that is in sight only while it is. */
const NOTE_1 = [
	...loses('notes', 'north note 1'),
	...loses('note_lines', 'north line 1'),
	...loses('line_marks', 'north mark 1'),
	...loses('note_topics', 'north note 1 - north topic 1'),
	...loses('visits', 'north visit 3'),
	...loses('communications', 'north visit 3'),
	...loses('communication_topics', 'north visit 3 - north topic 1'),
];
const CHANGES: readonly Change[] = [
	{ name: 'a note is hidden', make: rows.hide('notes', at('note', 1)), undo: rows.hide('notes', at('note', 1)), moves: NOTE_1 },
	{
		name: 'a line moves to a hidden note',
		make: rows.moveLine(at('line', 2), at('note', 3)),
		undo: rows.moveLine(at('line', 2), at('note', 2)),
		moves: [...loses('note_lines', 'north line 2'), ...loses('line_marks', 'north mark 2')],
	},
	{
		name: 'a visit moves to a hidden note',
		make: rows.moveVisit(at('communication', 3), at('note', 3)),
		undo: rows.moveVisit(at('communication', 3), at('note', 1)),
		moves: [...loses('visits', 'north visit 3'), ...loses('communications', 'north visit 3'), ...loses('communication_topics', 'north visit 3 - north topic 1')],
	},
	{
		name: 'a note goes to the other workspace, with all that hangs on it',
		make: rows.giveNoteAway(at('note', 1)),
		undo: rows.giveNoteAway(at('note', 1)),
		moves: [
			...NOTE_1,
			...gains('notes', 'north note 1'),
			...gains('note_lines', 'north line 1'),
			...gains('line_marks', 'north mark 1'),
			...gains('visits', 'north visit 3'),
			...gains('communications', 'north visit 3'),
			// Linked to a topic there all along.
			...gains('note_topics', 'north note 1 - south topic 1'),
		],
	},
	{
		name: "a call is hidden, through its base's row",
		make: rows.hide('communications', at('communication', 2)),
		undo: rows.hide('communications', at('communication', 2)),
		moves: [...loses('calls', 'north call 2'), ...loses('communications', 'north call 2'), ...loses('communication_topics', 'north call 2 - north topic 1')],
	},
	{
		name: 'a topic goes to the other workspace',
		make: rows.giveTopicAway(at('topic', 1)),
		undo: rows.giveTopicAway(at('topic', 1)),
		moves: [
			...loses('topics', 'north topic 1'),
			...loses('note_topics', 'north note 1 - north topic 1'),
			...loses('communication_topics', 'north call 2 - north topic 1', 'north meeting 1 - north topic 1', 'north visit 3 - north topic 1'),
			...gains('topics', 'north topic 1'),
			...gains('note_topics', 'south note 1 - north topic 1'),
			...gains('communication_topics', 'south meeting 1 - north topic 1'),
		],
	},
	{
		name: 'a link is cut',
		make: rows.link('note', at('note', 2), at('topic', 2)),
		undo: rows.link('note', at('note', 2), at('topic', 2)),
		moves: loses('note_topics', 'north note 2 - north topic 2'),
	},
	{ name: 'a memo is hidden', make: rows.hide('memos', at('memo', 1)), undo: rows.hide('memos', at('memo', 1)), moves: loses('memos', 'north memo 1') },
	{ name: 'words change', make: rows.reword('notes.title', at('note', 1), 'other words'), undo: rows.reword('notes.title', at('note', 1), 'note 1'), moves: [] },
];

// ---- A right that goes away. In a workspace nothing else happens in, so a request that waits is ended by the server, and by no change.

/** For the person who reads the run. */
const measured: string[] = [];
const LOSE: Readonly<Record<'max' | 'lee', { readonly how: string; readonly becomes: RequesterOutcome; readonly keeps: readonly string[] }>> = {
	max: {
		how: 'taken out of the workspace',
		becomes: { refusal: { reason: 'not-a-member', detail: 'you are not in this workspace', instead: 'ask to be added' } },
		keeps: [],
	},
	lee: { how: 'left with a role that reads less', becomes: { requester: requesterOf('lee', { at: 'west', role: 'no_calls' }) }, keeps: Object.keys(READS.cal) },
};
const hasRow = (body: unknown): boolean => JSON.stringify(body).includes('"value"');
/** What an answer says of a row that the feed didn't hold just so already. A row said again, whole and unchanged, tells nobody anything. */
const newsIn = (body: unknown, held: Held, nameRow: NameRow): ElectricMessage[] =>
	(Array.isArray(body) ? (body as ElectricMessage[]) : []).filter(
		({ headers, value }) => headers.operation !== undefined && !(headers.operation === 'insert' && value && Bun.deepEquals(held.get(nameRow(value as ElectricRow)), inOneForm(value))),
	);

async function loseRights(): Promise<void> {
	const opened = await Promise.all(
		TARGETS.flatMap((target) =>
			(['max', 'lee'] as const).flatMap((who) =>
				FEEDS.filter((feed) => !onDemand(feed)).map(async (feed) => {
					const live = await Feed.open(source(target, who, feed), null, nameFor(feed));
					// Past the rows' own writing: Electric reads a new feed's rows from the tables, and may hear of their writing after that.
					await live.readPast(written, PATIENCE_MS);
					expect([target, who, feed, live.ids()]).toEqual([target, who, feed, [...allOf('west')[feed as keyof typeof NORTH]].sort()]);
					return { target, who, feed, live };
				}),
			),
		),
	);
	/** The next change is waited for from here. */
	const ask = ({ target, who, feed }: (typeof opened)[number], from: FeedPosition, live = true) => askElectric(source(target, who, feed), null, from, { live, signal: AbortSignal.timeout(40_000) });
	const before = new Map(asked);
	const waiting = opened.map((one) => ask(one, one.live.position));
	// Each has reached its app, and been let in.
	for (const who of ['max', 'lee']) while ((asked.get(who) ?? 0) < before.get(who)! + opened.length / 2) await Bun.sleep(10);
	const lost = Date.now();
	for (const [who, { becomes }] of Object.entries(LOSE)) signIns.set(who, becomes);

	const stood: Record<string, number> = {};
	await Promise.all(
		opened.map(async (one, i) => {
			const last = await waiting[i]!;
			const keeps = LOSE[one.who].keeps.includes(one.feed);
			// Let in before, and nothing changed: it says that, or was refused already. No row they didn't hold comes with it.
			expect([one.target, one.who, one.feed, newsIn(last.body, heldBy(one.live), nameFor(one.feed))]).toEqual([one.target, one.who, one.feed, []]);
			if (hasRow(last.body)) measured.push(`${one.target}, ${one.who}: the waiting ${one.feed} feed said a held row again ${Date.now() - lost} ms after the right went: ${JSON.stringify(last.body)}`);
			if (keeps) return;
			const place = { ...one.live.position, ...(last.next.offset ? { ...last.next, offset: last.next.offset } : {}) };
			const next = [401, 403].includes(last.status) ? last : await ask(one, place);
			expect([one.target, one.who, one.feed, [401, 403].includes(next.status), hasRow(next.body)]).toEqual([one.target, one.who, one.feed, true, false]);
			const key = `${one.target}: somebody ${LOSE[one.who].how}`;
			stood[key] = Math.max(stood[key] ?? 0, Date.now() - lost);
		}),
	);
	for (const [who, ms] of Object.entries(stood)) measured.push(`${who} was refused every feed after ${(ms / 1000).toFixed(1)} s at most, with nothing changing`);

	// Now something does, in each feed. What they lost says no more of it, wherever they ask from.
	for (const sql of [rows.hide('notes', idOf('west', 'note', 1)), rows.hide('communications', idOf('west', 'communication', 2)), rows.reword('communications.subject', idOf('west', 'communication', 1), 'written after')]) await run(sql);
	await Promise.all(
		opened.map(async (one) => {
			const { target, who, feed, live } = one;
			if (LOSE[who].keeps.includes(feed)) {
				// The rest goes on.
				const expected = feed === 'meetings' ? ['west meeting 1'] : ['west meeting 1 - west topic 1'];
				await live.follow(() => live.ids().join() === expected.join(), PATIENCE_MS);
				expect([target, who, feed, live.ids()]).toEqual([target, who, feed, expected]);
				return;
			}
			for (const [from, waits] of [[{ offset: '-1' }, false], [live.position, false], [live.position, true]] as const) {
				const answer = await ask(one, from, waits);
				expect([target, who, feed, [401, 403].includes(answer.status), hasRow(answer.body)]).toEqual([target, who, feed, true, false]);
			}
		}),
	);
}
let rightsLost: Promise<void>;
/** How far into the database's log Electric was when it had heard of the first rows. */
let written: bigint;

// ---- The suite.

beforeAll(async () => {
	// Both projects are generated from one set, so their tables and their feeds are the same ones, and either's will do.
	stack = await startElectric(await projects[0]![1].database());
	feeds = await projects[0]![1].feeds();
	pool = new Pool({ connectionString: stack.databaseUrl });
	const electric = stack.shapeUrl();
	Object.assign(process.env, { ELECTRIC_URL: electric.origin, ELECTRIC_SECRET: electric.searchParams.get('secret')! });
	const first = await Feed.open(stack, { table: '"app_notes"', where: null, params: {} });
	// One transaction: a feed that has one of these rows is past the writing of them all.
	await run(['north', 'south', 'west'].flatMap((name) => rows.seedOf(name as Workspace)).concat(rows.LINKS_ACROSS).join(';\n'));
	if (!(await first.follow(() => first.ids().length > 0, PATIENCE_MS))) throw new Error('Electric never said that the first rows were written');
	written = first.seen;
	for (const who of ['ada', 'eve', 'ben']) {
		await pool.query('INSERT INTO app_diaries (workspace_id, user_id, text) VALUES ($1, $2, $3)', [WORKSPACES[PEOPLE[who]!.at], userIdOf(who), `${who}'s own`]);
	}
	for (const [target, project] of projects) apps.set(target, await project.serve(stack.databaseUrl, signIn));
	rightsLost = loseRights();
	rightsLost.catch(() => {});
	await Promise.all(TARGETS.map(openAll));
}, 240_000);

afterAll(async () => {
	for (const app of apps.values()) await app.stop();
	await pool?.end();
	await stack?.stop();
	for (const [, project] of projects) project.remove();
	measured.push(`the slowest feed held what REST gives ${(slowest / 1000).toFixed(1)} s after REST did`);
	console.info(measured.join('\n'));
}, 60_000);

describe('each feed holds the rows of the same person\'s REST list', () => {
	it('every feed the project has is compared', async () => {
		for (const [, project] of projects) expect(Object.keys(await project.feeds()).sort()).toEqual(FEEDS);
	});

	it('at the first read, and they are the rows each may read', async () => {
		const truth = await agree('at the first read');
		for (const who of Object.keys(READERS) as Reader[]) expect([who, namesOf(truth, who)]).toEqual([who, { ...READS[who], ...(who === 'cal' && { communications: NORTH.communications }) }]);
	});

	it('a feed is refused to whom REST refuses the list, and a base\'s to who may not read each of its kinds', async () => {
		for (const target of TARGETS) {
			const truth = await overRest(target);
			const notGiven = (Object.keys(READERS) as Reader[]).flatMap((who) => FEEDS.filter((feed) => !(feed in READS[who])).map((feed) => `${who}: ${feed}`));
			expect([target, refused.get(target)!.toSorted()]).toEqual([target, notGiven.toSorted()]);
			expect([target, notGiven.filter((key) => truth.get(key) !== null)]).toEqual([target, REST_ALONE]);
		}
	});

	it("rows that are each one person's own have no feed, and REST gives everybody theirs", async () => {
		for (const target of TARGETS) {
			for (const who of ['ada', 'eve', 'ben']) {
				const { items } = (await (await get(target, who, '/diaries')).json()) as { items: { text: string }[] };
				expect([target, who, items.map(({ text }) => text)]).toEqual([target, who, [`${who}'s own`]]);
				const { status, body } = await askElectric(source(target, who, 'diaries'), null);
				expect([target, who, status, (body as { code: string }).code]).toEqual([target, who, 404, 'unknown_feed']);
			}
		}
	});

	it.each(CHANGES.map((change) => [change.name, change] as const))('after %s, and after that is undone', async (name, { make, undo, moves }) => {
		const before = await overRest('nest');
		await run(make);
		const after = await agree(`after ${name}`);
		expect([...moved(before, after, 'ada'), ...moved(before, after, 'ben')].sort()).toEqual([...moves].sort());
		await run(undo);
		const again = await agree(`after ${name}, undone`);
		for (const who of ['ada', 'ben'] as const) expect(moved(before, again, who)).toEqual([]);
	}, 60_000);
});

/** Every test a rule of these feeds asks: each is taken out once. */
const RULES = [
	'calls without baseScope.softDelete',
	'calls without tenantScoped',
	'communication_topics without ends.communicationId.children.noteId.softDelete',
	'communication_topics without ends.communicationId.softDelete',
	'communication_topics without ends.communicationId.tenantScoped',
	'communication_topics without ends.topicId.tenantScoped',
	'communications without children.noteId.softDelete',
	'communications without softDelete',
	'communications without tenantScoped',
	'line_marks without ownerScope.ownerScope.softDelete',
	'line_marks without tenantScoped',
	'meetings without baseScope.softDelete',
	'meetings without tenantScoped',
	'memos without softDelete',
	'memos without tenantScoped',
	'note_lines without ownerScope.softDelete',
	'note_lines without tenantScoped',
	'note_topics without ends.noteId.softDelete',
	'note_topics without ends.noteId.tenantScoped',
	'note_topics without ends.topicId.tenantScoped',
	'notes without softDelete',
	'notes without tenantScoped',
	'topics without tenantScoped',
	'visits without baseScope.softDelete',
	'visits without ownerScope.softDelete',
	'visits without tenantScoped',
];

/**
 * The comparison above can fail: with one test of a feed's rule taken out, with a column too many, or without its permission,
 * the feed holds what REST doesn't give, for each of the two people it is asked for. Read from Electric itself, under the rule the
 * app would send.
 */
describe('a feed that gives too much is seen', () => {
	const requester = (who: Reader) => requesterOf(who, READERS[who]);
	const read = async (feed: string, who: Reader, { scope, columns }: Pick<FeedDefinition, 'scope' | 'columns'>): Promise<Held> => {
		const electric: FeedSource = {
			shapeUrl() {
				const url = stack!.shapeUrl();
				url.searchParams.set('columns', columns.map((column) => `"${column}"`).join(','));
				return url;
			},
		};
		return heldBy(await Feed.open(electric, feedRule(scope, requester(who), feed), nameFor(feed)));
	};

	it('with any test of its rule taken out', async () => {
		const truth = await overRest('nest');
		const seen = await Promise.all(
			FEEDS.flatMap((feed) =>
				eachTestMissing(feeds[feed]!.scope).flatMap(({ test, scope }) =>
					(['ada', 'ben'] as const).map(async (who) => {
						const wrong = differences(await read(feed, who, { ...feeds[feed]!, scope }), truth.get(`${who}: ${feed}`)!);
						return { rule: `${feed} without ${test}`, who, wrong };
					}),
				),
			),
		);
		expect(seen.filter(({ wrong }) => !wrong.some((what) => what.startsWith('holds '))).map(({ rule, who }) => `${rule}, read by ${who}`)).toEqual([]);
		expect([...new Set(seen.map(({ rule }) => rule))].sort()).toEqual(RULES);
		for (const { rule, who, wrong } of seen) if (who === 'ada') measured.push(`${rule}: ${wrong.join('; ')}`);
	}, 60_000);

	it('with a column that nobody gets', async () => {
		const truth = await overRest('nest');
		const tooMany = await Promise.all(
			FEEDS.flatMap((feed) => {
				const { scope, columns } = feeds[feed]!;
				const kept = Object.values(getColumns(scope.table)).map((column) => column.name).filter((column) => !columns.includes(column));
				return kept.map(async (column) => {
					const wrong = differences(await read(feed, 'ada', { scope, columns: [...columns, column] }), truth.get(`ada: ${feed}`)!);
					return [`${feed}.${column}`, wrong.length > 0 && wrong.every((what) => what.includes(`: ${column} is `) && what.endsWith('not there over REST'))] as const;
				});
			}),
		);
		// What a table has and its feed doesn't carry, all of it.
		expect(Object.fromEntries(tooMany)).toEqual({ 'memos.provider': true, 'memos.provider_metadata': true, 'notes.provider': true, 'notes.provider_metadata': true, 'topics.workspace_id': true });
	}, 60_000);

	it('without the permission it asks for', async () => {
		const truth = await overRest('nest');
		const keys = refused.get('nest')!.filter((key) => !REST_ALONE.includes(key));
		expect(keys.length).toBeGreaterThan(0);
		for (const key of keys) {
			const [who, feed] = key.split(': ') as [Reader, string];
			expect([key, differences(await read(feed, who, feeds[feed]!), truth.get(key)!).filter((what) => what.startsWith('holds ')).length]).toEqual([key, NORTH[feed as keyof typeof NORTH].length]);
		}
	}, 60_000);
});

describe('a right that goes away', () => {
	it('takes every feed with it that asked for it, at its next request, and no answer after that has a row', () => rightsLost, 90_000);
});

describe('whatever happens', () => {
	const seed = Number(process.env.FEEDS_SEED ?? Math.floor(Math.random() * 1_000_000));
	const STEPS = 25;

	it(`each feed holds the rows of the same person's REST list, after each of ${STEPS} steps of random changes`, async () => {
		measured.push(`the random changes: FEEDS_SEED=${seed}`);
		const pick = rows.numbersFrom(seed);
		for (let step = 1; step <= STEPS; step++) {
			const changes = Array.from({ length: 1 + pick(3) }, () => rows.anyChange(pick));
			// Together: one transaction.
			await run(changes.join(';\n'));
			await agree(`FEEDS_SEED=${seed}, step ${step}:\n${changes.join(';\n')}\nAfter it`);
		}
	}, 240_000);
});
