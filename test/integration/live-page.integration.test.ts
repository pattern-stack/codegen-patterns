/**
 * A generated page shows its reader's rows and nobody else's: the generated frontend of `test/fixtures/feeds`, in React, on
 * the generated app it belongs to, once for each HTTP target, over a real Postgres and a real Electric. The page's packages
 * are the frontend's own list, installed from npm.
 *
 * Each case has a page of its own (`_live-page.ts`), which keeps what every render held, and workspaces of its own, so all of
 * them run at once: they are started together, and each test waits for its case. Every case has a page whose feeds all wait for
 * their next change, as over HTTP/2; four have one whose feeds take turns too, as an app has over HTTP/1.1.
 *
 * What the feeds' rules allow is `feed-follows`'s subject, what a request is answered with `feeds`'s, and what a page does with
 * every kind of answer the frontend smoke's, over an Electric that is made up. This one's is all of it together.
 *
 * `just test-electric`, in CI's integration job. Without Docker it fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';

import type { RequesterOutcome } from '../../runtime/requester';
import { mergeFrontendDeps } from '../../src/cli/shared/init-scaffold';
import { startElectric, type ElectricStack } from './_electric';
import { FEED_PROJECTS, NOT_SIGNED_IN, type FeedApp } from './_feed-apps';
import type { Asked, Command, Person, Render, Rows, Said } from './_live-page';

type Target = keyof typeof FEED_PROJECTS;
const TARGETS = Object.keys(FEED_PROJECTS) as Target[];
const projects = TARGETS.map((target) => [target, FEED_PROJECTS[target]()] as const);
const FEEDS = ['notes', 'note_lines', 'topics', 'note_topics', 'tickets'] as const;

let stack: ElectricStack | undefined;
let pool: Pool | undefined;
let folder: string | undefined;
const apps = new Map<Target, FeedApp>();
const pages: { close(): void }[] = [];

// ---- The rows. Each number is a note with a line of its own, a topic it is linked to, and a ticket with a custom field.

/** What there is to read of a workspace now, by number. */
interface Holds {
	/** In the order of their titles. */
	notes: number[];
	lines: number[];
	links: number[];
	topics: number[];
	tickets: number[];
}
interface Workspace {
	readonly id: string;
	readonly name: string;
	holds: Holds;
	/** When its rows last changed. */
	changed: number;
}
const FIRST = [1, 2, 3];
const MEMOS = [1, 2];
let workspaces = 0;
/** What a row is called in a failure, and by it whose it is: `south: note 2`. */
const called = new Map<string, string>();
const KINDS = { note: 1, line: 2, topic: 3, memo: 4, ticket: 5, field: 6 } as const;
const uuid = (kind: number, workspace: string, n: number): string => `${String(kind).padStart(8, '0')}-0000-4000-8000-${workspace.slice(-6)}${String(n).padStart(6, '0')}`;
function idOf({ id, name }: Workspace, kind: keyof typeof KINDS, n: number): string {
	const row = uuid(KINDS[kind], id, n);
	called.set(row, `${name}: ${kind} ${n}`);
	return row;
}
const linkOf = (at: Workspace, n: number): string => {
	const link = `${idOf(at, 'note', n)}:${idOf(at, 'topic', n)}`;
	called.set(link, `${at.name}: link ${n}`);
	return link;
};

const insertLine = (at: Workspace, n: number) => `INSERT INTO app_note_lines (id, text, note_id, workspace_id) VALUES ('${idOf(at, 'line', n)}', 'any', '${idOf(at, 'note', n)}', '${at.id}')`;
const insertLink = (at: Workspace, n: number) => {
	const [note, topic] = linkOf(at, n).split(':');
	return `INSERT INTO app_note_topics (note_id, topic_id) VALUES ('${note}', '${topic}')`;
};
const insertTopic = (at: Workspace, n: number) => `INSERT INTO app_topics (id, name, workspace_id) VALUES ('${idOf(at, 'topic', n)}', 'any', '${at.id}')`;
const titleOf = (n: number): string => String(n).padStart(3, '0');
/** What a ticket's custom field says: it names its workspace, as every row's name does. */
const markOf = (at: Workspace, n: number): string => `${at.name}: ticket ${n} says`;
const insertTicket = (at: Workspace, n: number): string =>
	[
		`INSERT INTO app_tickets (id, title, workspace_id) VALUES ('${idOf(at, 'ticket', n)}', 'any', '${at.id}')`,
		`INSERT INTO app_ticket_field_values (ticket_id, field_id, workspace_id, type, text_value) VALUES ('${idOf(at, 'ticket', n)}', '${idOf(at, 'field', 1)}', '${at.id}', 'text', '${markOf(at, n)}')`,
	].join('; ');
/** A note with all that hangs on it, and a ticket, in one transaction: each of the five feeds has a change. */
const insertAll = (at: Workspace, n: number): string =>
	[`INSERT INTO app_notes (id, title, stage, workspace_id) VALUES ('${idOf(at, 'note', n)}', '${titleOf(n)}', 'open', '${at.id}')`, insertLine(at, n), insertTopic(at, n), insertLink(at, n), insertTicket(at, n)].join('; ');

async function change(at: Workspace, ...statements: string[]): Promise<void> {
	await pool!.query(statements.join('; '));
	at.changed = Date.now();
}
async function add(at: Workspace, n: number): Promise<void> {
	const { notes, lines, links, topics, tickets } = at.holds;
	at.holds = { notes: [...notes, n], lines: [...lines, n], links: [...links, n], topics: [...topics, n], tickets: [...tickets, n] };
	await change(at, insertAll(at, n));
}
async function workspace(name: string): Promise<Workspace> {
	workspaces += 1;
	const at: Workspace = { id: uuid(0, '000000', workspaces), name, holds: { notes: FIRST, lines: FIRST, links: FIRST, topics: FIRST, tickets: FIRST }, changed: 0 };
	const field = `INSERT INTO app_field_definitions (id, workspace_id, entity_type, key, label, type) VALUES ('${idOf(at, 'field', 1)}', '${at.id}', 'ticket', 'mark', 'Mark', 'text')`;
	await change(at, field, ...FIRST.map((n) => insertAll(at, n)), ...MEMOS.map((n) => `INSERT INTO app_memos (id, title, stage, workspace_id) VALUES ('${idOf(at, 'memo', n)}', 'any', 'open', '${at.id}')`));
	return at;
}

/** What each place of a page shows of a workspace. */
function shownOf(at: Workspace): Rows {
	const { notes, lines, links, topics, tickets } = at.holds;
	const rows = (kind: keyof typeof KINDS, numbers: number[]) => numbers.map((n) => `${at.name}: ${kind} ${n}`);
	const both = (one: number[], other: number[]) => one.filter((n) => other.includes(n));
	const linked = links.map((n) => `${at.name}: link ${n}`);
	return {
		'the list of notes': rows('note', notes),
		'the first two notes by title': rows('note', notes.slice(0, 2)),
		'the list of lines': rows('line', lines),
		'the list of topics': rows('topic', topics),
		'a topic': rows('topic', both(topics, [1])),
		'a line': rows('line', both(lines, [1])),
		...Object.fromEntries(
			FIRST.flatMap((n) => {
				const there = notes.includes(n);
				const hangsOn = [...rows('line', both(lines, [n])), ...linked.filter((link) => link.endsWith(` ${n}`)), ...rows('topic', both(both(links, topics), [n]))];
				return [
					[`note ${n}`, there ? rows('note', [n]) : []],
					[`the graph of note ${n}`, there ? [...rows('note', [n]), ...hangsOn] : []],
				];
			}),
		),
		'a query over notes': rows('note', notes),
		'a query over note_lines': rows('line', lines),
		'a query over topics': rows('topic', topics),
		'a query over note_topics': linked,
		'a query over tickets': rows('ticket', tickets),
		'the values of the tickets': tickets.map((n) => markOf(at, n)),
		...REST(at),
	};
}
const REST = (at: Workspace): Rows => {
	const memos = MEMOS.map((n) => `${at.name}: memo ${n}`);
	return { 'the list of memos, over REST': memos, 'a query over memos, over REST': memos };
};
const NOTHING: Holds = { notes: [], lines: [], links: [], topics: [], tickets: [] };

// ---- Who signs in. Both apps ask this on every request.

/** By what `Authorization` holds. */
const members = new Map<string, RequesterOutcome | (() => RequesterOutcome)>();
/** The workspace each signs in to. */
const homes = new Map<string, Workspace>();
function member(name: string, at: Workspace): Person {
	const signIn = `${name} in ${at.name}`;
	members.set(signIn, { requester: { userId: name, tenantId: at.id } });
	homes.set(signIn, at);
	return { signIn, of: signIn, notes: FIRST.map((n) => idOf(at, 'note', n)), topic: idOf(at, 'topic', 1), line: idOf(at, 'line', 1) };
}
const nobody = (before: Person): Person => ({ ...before, signIn: '', of: null });
function signIn(user: string | undefined): RequesterOutcome {
	const known = members.get(user ?? '') ?? NOT_SIGNED_IN;
	return typeof known === 'function' ? known() : known;
}
/** Nobody for half a second from the first time it is asked, then this. By the clock of who asks, so a busy machine makes it no longer. */
function failingFirst(then: RequesterOutcome): () => RequesterOutcome {
	let until: number | undefined;
	return () => (Date.now() < (until ??= Date.now() + 500) ? NOT_SIGNED_IN : then);
}

// ---- The pages.

/** How a page's feeds hear of a change. `waiting`: the most of its five that wait at once. */
const WAYS = {
	/** Each has a request that waits. */
	'all wait': { origin: 'https://app.test', waiting: FEEDS.length },
	/** Two wait: this page's browser has no locks. The others are asked every 5 seconds. */
	'they take turns': { origin: 'http://app.test', waiting: 2 },
} as const;
type Way = keyof typeof WAYS;
/** How long a feed that has no place to wait in isn't asked. */
const TURN = 5_000;
/** One run of a case. `who` is in the names of its people, so that no other run has them. */
interface Run {
	readonly target: Target;
	readonly way: Way;
	readonly who: string;
}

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
	copyFileSync(join(import.meta.dir, '_live-page.ts'), join(at, 'page.ts'));
	writeFileSync(join(at, 'auth.ts'), "let header = '';\nexport const signIn = (as: string): void => void (header = as);\nexport const getAuthorizationHeader = (): string => header;\n");
	writeFileSync(join(at, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/lib/collections/auth': ['./auth.ts'] } } }));
}

/** Rows by their names. */
const named = (rows: Rows): Rows => Object.fromEntries(Object.entries(rows).map(([place, ids]) => [place, ids.map((id) => called.get(id) ?? id).sort()]));

class Page {
	private constructor(
		private readonly child: ReturnType<typeof Bun.spawn>,
		private readonly answers: ((said: Said) => void)[],
		private readonly gone: Promise<never>,
		private readonly way: Way,
	) {}

	static async open({ target, way }: Run, person: Person): Promise<Page> {
		const answers: ((said: Said) => void)[] = [];
		const child = Bun.spawn(['bun', 'run', 'page.ts', JSON.stringify({ url: apps.get(target)!.url, origin: WAYS[way].origin })], {
			cwd: join(folder!, target),
			stdout: 'inherit',
			stderr: 'inherit',
			ipc: (message) => answers.shift()!(message as Said),
		});
		const gone = child.exited.then((code): never => {
			throw new Error(`the page of ${person.signIn} on ${target} ended (${code})`);
		});
		gone.catch(() => {});
		pages.push({ close: () => child.kill() });
		await Promise.race([new Promise((ready) => answers.push(ready)), gone]);
		const page = new Page(child, answers, gone, way);
		await page.tell({ do: 'become', person });
		return page;
	}

	async tell(command: Command): Promise<Said> {
		const answered = new Promise<Said>((resolve) => this.answers.push(resolve));
		this.child.send(command);
		const said = await Promise.race([answered, this.gone]);
		return { ...said, collections: named(said.collections), renders: said.renders.map((render) => ({ ...render, rows: named(render.rows) })) };
	}

	/** Asks until `missing` finds nothing wrong, and answers with what the page said then. */
	async until(missing: (said: Said) => string[], seconds = 20): Promise<Said> {
		for (const giveUp = Date.now() + seconds * 1000; ; await Bun.sleep(50)) {
			const said = await this.tell({ do: 'say' });
			const wrong = missing(said);
			if (wrong.length === 0) return said;
			if (Date.now() > giveUp) throw new Error(`after ${seconds} seconds the page still differs:\n${wrong.slice(0, 20).join('\n')}\nIt says: ${lastOf(said, 'inside')?.problems.join(', ') || 'no problem'}\nLoading: ${lastOf(said, 'inside')?.loading.join(', ') || 'nothing'}\nWithout an answer: ${said.asked.filter((one) => one.to === undefined && !one.waits).map((one) => `${one.feed ?? one.path} for ${Date.now() - one.from} ms`).join(', ') || 'no question'}`);
		}
	}

	/** Until it shows this, inside `<Session>` and beside it, and each feed is ready for its next change. */
	async shows(person: Person, rows: Rows): Promise<Said> {
		const said = await this.until((now) => [...differences(now, person, rows), ...notReady(now, person, this.way)]);
		const most = mostWaiting(said);
		if (most > WAYS[this.way].waiting) throw new Error(`${most} feeds waited at once, where ${this.way}`);
		return said;
	}
	close = () => this.child.kill();
}

const WHERE = ['inside', 'beside'] as const;
const lastOf = (said: Said, where: Render['where']) => said.renders.findLast((render) => render.where === where);
/** What the page's last renders for this person hold beyond `rows`, and what they lack. What is read over REST is inside only. */
function differences(said: Said, { of }: Person, rows: Rows, where: readonly Render['where'][] = WHERE): string[] {
	return where.flatMap((at) => {
		const render = lastOf(said, at);
		if (render?.of !== of) return [`${at}: no render for ${of ?? 'nobody'} yet`];
		return Object.entries(rows).flatMap(([place, expected]) => {
			const held = render.rows[place];
			if (held === undefined) return at === 'beside' && place.endsWith('over REST') ? [] : [`${at}: there is no place called ${place}`];
			return [
				...held.filter((row) => !expected.includes(row)).map((row) => `${at}, ${place} holds ${row}, which it may not`),
				...expected.filter((row) => !held.includes(row)).map((row) => `${at}, ${place} lacks ${row}`),
			];
		});
	});
}
const lastAsked = (said: Said, feed: string, { signIn: who }: Person) => said.asked.findLast((one) => one.feed === feed && one.signIn === who);
const isWaiting = (one: Asked | undefined): boolean => one?.waits === true && one.to === undefined;
/**
 * The feeds that wouldn't hear of the next change as the page's way has it. All wait, or, where they take turns, as many as may,
 * and each of the others has asked since the last change, and since the page was told who it is, and was answered.
 */
function notReady(said: Said, person: Person, way: Way): string[] {
	const last = FEEDS.map((feed) => [feed, lastAsked(said, feed, person)] as const);
	const since = Math.max(said.became, homes.get(person.signIn)!.changed);
	const { waiting } = WAYS[way];
	const count = last.filter(([, one]) => isWaiting(one)).length;
	return [
		...(count === waiting ? [] : [`${count} feeds wait for a change, not ${waiting}`]),
		...last.flatMap(([feed, one]) => {
			if (isWaiting(one)) return [];
			if (waiting === FEEDS.length) return [`the feed ${feed} doesn't wait for a change`];
			return one !== undefined && one.from >= since && one.status === 200 ? [] : [`the feed ${feed} doesn't wait, and hasn't been answered since the last change`];
		}),
	];
}
/** The most requests that waited at one moment, whoever they were for. */
function mostWaiting({ asked }: Said): number {
	const waits = asked.filter((one) => one.waits);
	return Math.max(0, ...waits.map(({ from }) => waits.filter((one) => one.from <= from && (one.to === undefined || one.to > from)).length));
}

const since = (said: Said, at: number) => said.renders.filter((render) => render.at >= at);
/** The rows that a render held of a workspace other than its person's. */
const ofOthers = (renders: readonly Render[], whose: Readonly<Record<string, Workspace>>): string[] => [
	...new Set(
		renders.flatMap(({ of, where, rows }) =>
			Object.entries(rows).flatMap(([place, held]) => held.filter((row) => of === null || !row.startsWith(`${whose[of]!.name}: `)).map((row) => `${where}, for ${of ?? 'nobody'}, ${place} held ${row}`)),
		),
	),
];

// ---- The cases.

const NOT_A_MEMBER: RequesterOutcome = { refusal: { reason: 'not-a-member', detail: 'you are not in this workspace', instead: 'ask to be added' } };
/** What a feed says to somebody who was taken out. Nest's sign-in has no word for it, so there they are nobody. */
const TAKEN_OUT = { nest: { status: 401, reason: 'signed_out' }, hono: { status: 403, reason: 'not-a-member' } } as const satisfies Record<Target, object>;
/** Long enough for a page on a busy machine to take the rows away once it has the answer. */
const SOON = 1_000;
/** For the person who reads the run: how long rows stood. */
const measured: string[] = [];

/** When a place had no more rows, in milliseconds after `at`: every render from then on has none. */
function goneAfter(said: Said, place: string, at: number): number {
	const inside = said.renders.filter((render) => render.where === 'inside');
	const last = inside.findLastIndex((render) => (render.rows[place] ?? []).length > 0);
	return Math.max(0, (inside[last + 1]?.at ?? Number.POSITIVE_INFINITY) - at);
}

const CASES: Readonly<Record<string, (run: Run) => Promise<void>>> = {
	'a note that is hidden goes with its line and its link, and a line, a link and a hidden ticket go; undone, all of it is back': async (run) => {
		const north = await workspace('north');
		const ada = member(`ada-1-${run.who}`, north);
		const page = await Page.open(run, ada);
		await page.shows(ada, shownOf(north));

		const all = north.holds;
		north.holds = { notes: [2, 3], lines: [3], links: [2], topics: FIRST, tickets: [2, 3] };
		const [note, topic] = linkOf(north, 3).split(':');
		await change(
			north,
			`UPDATE app_notes SET deleted_at = now() WHERE id = '${idOf(north, 'note', 1)}'`,
			`DELETE FROM app_note_lines WHERE id = '${idOf(north, 'line', 2)}'`,
			`DELETE FROM app_note_topics WHERE note_id = '${note}' AND topic_id = '${topic}'`,
			`UPDATE app_tickets SET deleted_at = now() WHERE id = '${idOf(north, 'ticket', 1)}'`,
		);
		await page.shows(ada, shownOf(north));

		north.holds = all;
		const restored = [`UPDATE app_notes SET deleted_at = NULL WHERE id = '${idOf(north, 'note', 1)}'`, `UPDATE app_tickets SET deleted_at = NULL WHERE id = '${idOf(north, 'ticket', 1)}'`];
		await change(north, ...restored, insertLine(north, 2), insertLink(north, 3));
		const said = await page.shows(ada, shownOf(north));
		expect(said.renders.filter(({ of }) => of !== null).flatMap(({ problems }) => problems)).toEqual([]);
		expect(said.unheard).toEqual([]);
	},

	'what one person adds, renames and deletes is on the page of another, in its lists as in its queries': async (run) => {
		const north = await workspace('north');
		const [ada, cam] = [member(`ada-8-${run.who}`, north), member(`cam-8-${run.who}`, north)];
		const both = await Promise.all([ada, cam].map(async (person) => ({ person, page: await Page.open(run, person) })));
		const bothShow = () => Promise.all(both.map(({ page, person }) => page.shows(person, shownOf(north))));
		await bothShow();

		/** What Ada sends, and which notes there are then. */
		const send = async (method: string, path: string, body: object | undefined, notes: number[]): Promise<{ id?: string }> => {
			const answer = await fetch(`${apps.get(run.target)!.url}${path}`, { method, headers: { authorization: ada.signIn, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
			const text = await answer.text();
			if (!answer.ok) throw new Error(`${method} ${path} on ${run.target}: ${answer.status} ${text}`);
			north.holds = { ...north.holds, notes };
			north.changed = Date.now();
			return text === '' ? {} : (JSON.parse(text) as { id?: string });
		};
		const { id } = await send('POST', '/notes', { title: titleOf(0), stage: 'open' }, [0, 1, 2, 3]);
		called.set(id!, 'north: note 0');
		await bothShow();
		// Behind all others by its title, so the page of two has another in its place.
		await send('PATCH', `/notes/${idOf(north, 'note', 1)}`, { title: titleOf(9) }, [0, 2, 3, 1]);
		await bothShow();
		await send('DELETE', `/notes/${id}`, undefined, [2, 3, 1]);
		for (const said of await bothShow()) {
			expect(said.renders.filter(({ of }) => of !== null).flatMap(({ problems }) => problems)).toEqual([]);
			expect(said.unheard).toEqual([]);
		}
	},

	'one person goes to another workspace and comes back: no render holds a row of the other': async (run) => {
		const [north, south] = [await workspace('north'), await workspace('south')];
		const [inNorth, inSouth] = [member(`ada-2-${run.who}`, north), member(`ada-2-${run.who}`, south)];
		const page = await Page.open(run, inNorth);
		await page.shows(inNorth, shownOf(north));
		await page.tell({ do: 'become', person: inSouth });
		await page.shows(inSouth, shownOf(south));
		// Changed while nobody looks.
		await add(north, 4);
		await page.tell({ do: 'become', person: inNorth });
		const said = await page.shows(inNorth, shownOf(north));
		expect(ofOthers(said.renders, { [inNorth.of!]: north, [inSouth.of!]: south })).toEqual([]);
		expect(said.unheard).toEqual([]);
	},

	'somebody who is taken out of the workspace keeps no row of a feed once its next request is refused': async (run) => {
		const north = await workspace('north');
		const ada = member(`ada-3-${run.who}`, north);
		const page = await Page.open(run, ada);
		await page.shows(ada, shownOf(north));

		// Nothing tells the page. The topics change once more, so their request is answered; the others wait until the server ends them.
		const out = Date.now();
		members.set(ada.signIn, NOT_A_MEMBER);
		await change(north, insertTopic(north, 4));
		const gone = { ...shownOf({ ...north, holds: NOTHING }), ...REST(north) };
		const said = await page.until((now) => differences(now, ada, gone), 40);

		const { status, reason } = TAKEN_OUT[run.target];
		const stood: Record<string, number> = {};
		for (const feed of FEEDS) {
			const refused = lastAsked(said, feed, ada)!;
			expect([feed, refused.status]).toEqual([feed, status]);
			stood[feed] = goneAfter(said, `a query over ${feed}`, out);
			expect(stood[feed]! - (refused.to! - out)).toBeLessThan(SOON);
			// One that didn't wait then is asked when its pause ends, and a 401 once more a second after.
			const waited = said.asked.some((one) => one.feed === feed && one.signIn === ada.signIn && one.waits && one.from <= out && one.to! > out);
			if (!waited) expect(stood[feed]!).toBeLessThan(TURN + 1_000 + 2 * SOON);
		}
		const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
		measured.push(`${run.target}, ${run.way}: somebody taken out saw the feeds' rows for up to ${seconds(Math.max(...Object.values(stood)))}, and ${seconds(stood.topics!)} where a row changed at once`);
		expect(said.collections).toEqual({ notes: [], note_lines: [], topics: [], note_topics: [], tickets: [] });
		expect([...new Set(lastOf(said, 'inside')!.problems.map((problem) => problem.split(': ')[1]))]).toEqual([reason]);

		// What was read over REST is no feed's: asked again it is refused, and the page keeps what it has until the app says that it is nobody's.
		await page.tell({ do: 'ask again' });
		const again = await page.until((now) => (now.asked.some((one) => one.path === '/memos' && one.from > out && one.status === status) ? [] : ['the memos were not refused']));
		expect(differences(again, ada, REST(north), ['inside'])).toEqual([]);
		const left = nobody(ada);
		await page.tell({ do: 'become', person: left });
		const over = await page.until((now) => differences(now, left, shownOf({ ...north, holds: NOTHING }), ['beside']));
		expect(ofOthers(over.renders.filter(({ of }) => of === null), {})).toEqual([]);
	},

	'a role that may no longer read notes loses them and their lines, and goes on with the topics and what links to them': async (run) => {
		const north = await workspace('north');
		const ada = member(`ada-4-${run.who}`, north);
		const page = await Page.open(run, ada);
		await page.shows(ada, shownOf(north));

		members.set(ada.signIn, { requester: { userId: `ada-4-${run.who}`, tenantId: north.id, roles: ['topics_only'] } });
		// A change in each feed, so none waits for the server to end its request.
		await add(north, 4);
		// A link is there for whoever may read one of its ends, as over REST. The memos are what the page read before.
		north.holds = { ...north.holds, notes: [], lines: [], tickets: [] };
		await page.until((now) => differences(now, ada, shownOf(north)));
		await change(north, insertTopic(north, 5));
		north.holds = { ...north.holds, topics: [...north.holds.topics, 5] };
		const said = await page.until((now) => differences(now, ada, shownOf(north)));

		expect(FEEDS.map((feed) => [feed, lastAsked(said, feed, ada)!.status])).toEqual([['notes', 403], ['note_lines', 403], ['topics', undefined], ['note_topics', undefined], ['tickets', 403]]);
		const { problems } = lastOf(said, 'inside')!;
		expect([...new Set(problems.map((problem) => problem.split(': ')[1]))]).toEqual(['not_granted']);
		expect(problems.filter((problem) => /^(a topic|the list of topics)/.test(problem))).toEqual([]);
	},

	'a sign-in that fails for half a second shows on no render, and what changed meanwhile arrives': async (run) => {
		const north = await workspace('north');
		const ada = member(`ada-5-${run.who}`, north);
		const page = await Page.open(run, ada);
		await page.shows(ada, shownOf(north));

		const failed = Date.now();
		members.set(ada.signIn, failingFirst({ requester: { userId: `ada-5-${run.who}`, tenantId: north.id } }));
		const held = north.holds;
		await add(north, 4);
		// The page asks once more a second after a 401. By then the sign-in works again.
		await page.until((now) => (now.asked.some((one) => one.status === 401) ? [] : ['no request was answered 401']));
		await add(north, 5);
		const said = await page.shows(ada, shownOf(north));

		const during = since(said, failed);
		const before = shownOf({ ...north, holds: held });
		expect(during.flatMap((render) => differences({ ...said, renders: [render] }, ada, before, [render.where]).filter((what) => what.includes(' lacks ')))).toEqual([]);
		expect(during.flatMap(({ problems, loading }) => [...problems, ...loading])).toEqual([]);
	},

	'somebody else signs in at the very moment a change is on its way to the page: no render holds a row of the one before': async (run) => {
		const [north, south] = [await workspace('north'), await workspace('south')];
		const [cam, ben] = [member(`cam-6-${run.who}`, north), member(`ben-6-${run.who}`, south)];
		const page = await Page.open(run, cam);
		let [here, next] = [{ person: cam, at: north }, { person: ben, at: south }];
		await page.shows(cam, shownOf(north));
		for (const [i, steps] of MOMENTS.entries()) {
			// The first answer after the change has their new row; a part's or a link's may come an answer later.
			const feed = (['notes', 'topics'] as const)[i % 2]!;
			await page.tell({ do: 'become on the next answer', person: next.person, feed, steps });
			await add(here.at, 10 + i);
			[here, next] = [next, here];
			await page.shows(here.person, shownOf(here.at));
		}
		const said = await page.tell({ do: 'say' });
		expect(ofOthers(said.renders, { [cam.of!]: north, [ben.of!]: south })).toEqual([]);
		// Some changes came before the answer's row was on the page, and some after.
		expect(new Set(said.landed)).toEqual(new Set([false, true]));
		expect(said.unheard).toEqual([]);
	},
	'an app that never says somebody else signed in: each feed goes over to them by itself, and what was read over REST stays': async (run) => {
		const [north, south] = [await workspace('north'), await workspace('south')];
		const [ada, ben] = [member(`ada-7-${run.who}`, north), member(`ben-7-${run.who}`, south)];
		const page = await Page.open(run, ada);
		await page.shows(ada, shownOf(north));

		// The page is Ada's as before, and what it sends is Ben's.
		const since = Date.now();
		await page.tell({ do: 'become', person: { ...ada, signIn: ben.signIn } });
		const queries = (rows: Rows): Rows => Object.fromEntries(FEEDS.map((feed) => [`a query over ${feed}`, rows[`a query over ${feed}`]!]));
		const said = await page.until((now) => differences(now, ada, { ...queries(shownOf(south)), ...REST(north) }), 40);

		// One feed goes over at once, and never row by row; two feeds go each in their own time.
		const others = said.renders.flatMap(({ where, rows }) =>
			Object.entries(queries(rows)).filter(([, held]) => new Set(held.map((row) => row.split(': ')[0])).size > 1).map(([place, held]) => `${where}, ${place} held ${held.join(', ')}`),
		);
		expect(others).toEqual([]);
		const stood = FEEDS.map((feed) => {
			const hers = said.renders.findLastIndex(({ where, rows }) => where === 'inside' && rows[`a query over ${feed}`]!.some((row) => row.startsWith('north: ')));
			return said.renders.slice(hers + 1).find(({ where }) => where === 'inside')!.at - since;
		});
		const mixed = said.renders.filter(({ rows }) => ['north: ', 'south: '].every((whose) => Object.values(queries(rows)).flat().some((row) => row.startsWith(whose)))).length;
		measured.push(`${run.target}, ${run.way}: where the app says nothing, the rows of the one before stood for up to ${(Math.max(...stood) / 1000).toFixed(1)} s, and ${mixed} renders had rows of both, in different feeds`);
	},
};
/** When the change of person comes, in steps of the promises' queue after an answer's last byte: from the first to past the one in which its row is on the page. */
const MOMENTS = [0, 1, 2, 3, 4, 6, 8, 10, 12, 14, 16, 18, 20, 24, 40] as const;

/** The cases that have a page whose feeds take turns as well: rows that come and go, what another person writes, somebody else, and one who is refused. */
const TAKING_TURNS = [
	'what one person adds, renames and deletes is on the page of another, in its lists as in its queries',
	'a note that is hidden goes with its line and its link, and a line, a link and a hidden ticket go; undone, all of it is back',
	'one person goes to another workspace and comes back: no render holds a row of the other',
	'somebody who is taken out of the workspace keeps no row of a feed once its next request is refused',
];
const RUNS: Readonly<Record<Way, readonly string[]>> = { 'all wait': Object.keys(CASES), 'they take turns': TAKING_TURNS };

const running = new Map<string, Promise<void>>();

beforeAll(async () => {
	folder = mkdtempSync(join(tmpdir(), 'codegen-live-page-'));
	const installed = install(folder);
	installed.catch(() => {});
	stack = await startElectric(await projects[0]![1].database());
	pool = new Pool({ connectionString: stack.databaseUrl });
	const electric = stack.shapeUrl();
	Object.assign(process.env, { ELECTRIC_URL: electric.origin, ELECTRIC_SECRET: electric.searchParams.get('secret')! });
	for (const [target, project] of projects) {
		apps.set(target, await project.serve(stack.databaseUrl, signIn));
		writeFrontend(target, project.frontend);
	}
	await installed;
	for (const target of TARGETS) {
		for (const [i, way] of (Object.keys(RUNS) as Way[]).entries()) {
			for (const name of RUNS[way]) {
				const started = CASES[name]!({ target, way, who: `${target}-${i}` });
				started.catch(() => {});
				running.set(`${target} ${way} ${name}`, started);
			}
		}
	}
}, 240_000);

afterAll(async () => {
	for (const page of pages) page.close();
	for (const app of apps.values()) await app.stop();
	await pool?.end();
	await stack?.stop();
	for (const [, project] of projects) project.remove();
	if (folder) rmSync(folder, { recursive: true, force: true });
	if (measured.length > 0) console.info(measured.join('\n'));
}, 60_000);

describe.each(TARGETS)('%s: a generated page, on its own app', (target) => {
	describe.each(Object.keys(RUNS) as Way[])('its feeds: %s', (way) => {
		for (const name of RUNS[way]) it(name, () => running.get(`${target} ${way} ${name}`)!, 120_000);
	});
});
