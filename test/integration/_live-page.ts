/**
 * The page `live-page` opens, a process of its own for each: everything a generated frontend shows rows with, mounted in
 * React under StrictMode, once inside `<Session>` and once beside it. It is run in a folder that has the packages a
 * generated frontend installs, with that project's generated frontend in `generated/`.
 *
 * It decides nothing. It keeps what every render held, and says so over IPC; the suite says what may be in one.
 */
import { Window } from 'happy-dom';

/** Who the page is told of, and which of their rows it asks for by id. */
export interface Person {
	/** What requests are sent with as `Authorization`. */
	readonly signIn: string;
	/** What the app gives `<Session>`: the person and the workspace. Null: nobody. */
	readonly of: string | null;
	/** As many for one person as for another: each is a hook. */
	readonly notes: readonly string[];
	readonly topic: string;
	readonly line: string;
}
/** What one place of the page held: the ids of its rows. A link is its two ids, with a colon between. */
export type Rows = Readonly<Record<string, readonly string[]>>;
export interface Render {
	readonly at: number;
	readonly where: 'inside' | 'beside';
	/** Whose render it was, as the app had said by then. */
	readonly of: string | null;
	readonly rows: Rows;
	/** The places that said they were loading. */
	readonly loading: readonly string[];
	/** What a feed's hook or graph said was wrong: `<place>: <reason>`. */
	readonly problems: readonly string[];
}
/** A request the page made. */
export interface Asked {
	readonly path: string;
	readonly feed: string | null;
	/** It waits for the next change. */
	readonly waits: boolean;
	readonly signIn: string;
	readonly from: number;
	/** When it was over: answered, or ended by the page. */
	to?: number;
	/** Of an answer. */
	status?: number;
}
export type Command =
	| { readonly do: 'become'; readonly person: Person }
	/** Becomes this person when the feed's request that waits is answered, so many steps of the promises' queue after its last byte. */
	| { readonly do: 'become on the next answer'; readonly person: Person; readonly feed: keyof typeof COLLECTIONS; readonly steps: number }
	/** Has the app's queries asked anew, as a page does that is looked at again. */
	| { readonly do: 'ask again' }
	| { readonly do: 'say' };
export interface Said {
	/** Every render since the page began that differs from the one before it in the same place. */
	readonly renders: readonly Render[];
	readonly asked: readonly Asked[];
	/** When the page was last told who it is. */
	readonly became: number;
	/** The rows of each live collection now, whatever shows them. */
	readonly collections: Rows;
	/** For each change of person that came on an answer: whether the answer's rows were on the page by then. */
	readonly landed: readonly boolean[];
	/** What went wrong that nobody heard of. */
	readonly unheard: readonly string[];
}

/** `origin`: the page's own. The generated code takes an `https:` one for HTTP/2, and has the feeds of an `http:` one take turns. */
const { url, origin } = JSON.parse(process.argv[2]!) as { url: string; origin: string };

const browser = new Window({ url: `${origin}/` });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: browser[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: browser, configurable: true, writable: true });
const unheard: string[] = [];
process.on('unhandledRejection', (error) => void unheard.push(String((error as Error)?.stack ?? error)));

const asked: Asked[] = [];
let whenAnswered: { feed: string; run: () => void } | null = null;
/** The app's own server is reached at `/api` of the page's origin, as behind a proxy. */
const network = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const at = new URL(String(input), origin);
	if (!at.pathname.startsWith('/api/')) throw new Error(`the page asked for ${at}, which is no request of the app's`);
	const path = at.pathname.slice('/api'.length);
	const feed = at.searchParams.get('feed');
	const waits = at.searchParams.get('live') === 'true';
	const one: Asked = { path, feed, waits, signIn: new Headers(init?.headers).get('authorization') ?? '', from: Date.now() };
	asked.push(one);
	let answer: Response;
	let body: ArrayBuffer;
	try {
		answer = await network(`${url}${path}${at.search}`, init);
		// All of it is here before the page hears of it, so what comes next is counted from the answer's last byte.
		body = await answer.arrayBuffer();
		one.status = answer.status;
	} finally {
		one.to = Date.now();
	}
	if (waits && answer.status === 200 && whenAnswered?.feed === feed) {
		const { run } = whenAnswered!;
		whenAnswered = null;
		run();
	}
	return new Response([204, 304].includes(answer.status) ? null : body, { status: answer.status, statusText: answer.statusText, headers: answer.headers });
}) as typeof fetch;

const generated = await import('./generated/index');
const { currentSession } = await import('./generated/session');
const auth = await import('./auth');
const { createElement, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { useLiveQuery } = await import('@tanstack/react-db');
const { QueryClientProvider } = await import('@tanstack/react-query');

type Row = { readonly id?: string | null; readonly noteId?: string; readonly topicId?: string };
const nameOf = (row: Row): string => row.id ?? `${row.noteId}:${row.topicId}`;
const names = (rows: Iterable<Row> | undefined | null): string[] => [...(rows ?? [])].map(nameOf).sort();

const COLLECTIONS = {
	notes: generated.noteCollection,
	note_lines: generated.noteLineCollection,
	topics: generated.topicCollection,
	note_topics: generated.noteTopicCollection,
	tickets: generated.ticketCollection,
};

const landed: boolean[] = [];
let now: Person = { signIn: '', of: null, notes: [], topic: '', line: '' };
let became = 0;
const renders: Render[] = [];
const last = new Map<string, string>();

interface Shown {
	readonly rows: readonly string[];
	readonly loading?: boolean;
	readonly problem?: { readonly reason?: string } | null;
}
const list = (said: { data?: unknown; isLoading: boolean; error: unknown }): Shown => ({
	rows: names(Array.isArray(said.data) ? said.data : said.data ? [said.data as Row] : []),
	loading: said.isLoading,
	problem: said.error as Shown['problem'],
});

/** One object for all renders: the list hook asks anew for each other one. */
const FIRST_TWO = { pageSize: 2, orderBy: { field: 'title', direction: 'asc' } } as const;

/** Each hook, graph and query over a live entity, and inside `<Session>` what is read over REST. */
function Everything({ where, person }: { where: 'inside' | 'beside'; person: Person }): ReturnType<typeof createElement> {
	const shown: Record<string, Shown> = {
		'the list of notes': list(generated.useNoteList()),
		'the first two notes by title': list(generated.useNoteList(FIRST_TWO)),
		'the list of lines': list(generated.useNoteLineList()),
		'the list of topics': list(generated.useTopicList()),
		'a topic': list(generated.useTopic(person.topic)),
		'a line': list(generated.useNoteLine(person.line)),
	};
	person.notes.forEach((id, i) => {
		shown[`note ${i + 1}`] = list(generated.useNote(id));
		const { data, isLoading, problem } = generated.useNoteGraph(id, { lines: true, noteTopics: true, topics: true });
		shown[`the graph of note ${i + 1}`] = {
			rows: data ? names([data, ...data.lines, ...data.noteTopics, ...data.topics]) : [],
			loading: isLoading,
			problem,
		};
	});
	for (const [name, collection] of Object.entries(COLLECTIONS)) {
		shown[`a query over ${name}`] = { rows: names(useLiveQuery((q) => q.from({ row: collection as typeof generated.noteCollection })).data) };
	}
	// The custom field of each ticket, which only the feed's server put there.
	const tickets = useLiveQuery((q) => q.from({ row: generated.ticketCollection })).data;
	shown['the values of the tickets'] = { rows: tickets.map((row) => String(row.fields?.['mark'] ?? `${row.id} without its value`)).sort() };
	if (where === 'inside') {
		shown['the list of memos, over REST'] = list(generated.useMemoList());
		shown['a query over memos, over REST'] = { rows: names(useLiveQuery((q) => q.from({ row: generated.memoCollection })).data) };
	}
	const render = {
		where,
		// The render that hands `<Session>` its next person comes before the change, and what is beside it is in that render too.
		of: where === 'inside' ? now.of : currentSession(),
		rows: Object.fromEntries(Object.entries(shown).map(([place, { rows }]) => [place, rows])),
		loading: Object.entries(shown).flatMap(([place, { loading }]) => (loading ? [place] : [])),
		problems: Object.entries(shown).flatMap(([place, { problem }]) => (problem ? [`${place}: ${problem.reason ?? String(problem)}`] : [])),
	};
	const text = JSON.stringify(render);
	if (last.get(where) !== text) {
		last.set(where, text);
		renders.push({ at: Date.now(), ...render });
	}
	return createElement('p', null, text);
}

const root = createRoot(browser.document.createElement('div') as unknown as Element);
function become(person: Person): void {
	// The sign-in first, then whose rows the page holds, as the guide says.
	auth.signIn(person.signIn);
	now = person;
	became = Date.now();
	root.render(
		createElement(
			StrictMode,
			null,
			createElement(
				QueryClientProvider,
				{ client: generated.queryClient },
				createElement(Everything, { key: 'beside', where: 'beside', person }),
				createElement(generated.Session, { of: person.of }, createElement(Everything, { where: 'inside', person })),
			),
		),
	);
}

const COMMANDS: { readonly [K in Command['do']]: (command: Extract<Command, { do: K }>) => void } = {
	become: ({ person }) => become(person),
	'become on the next answer': ({ person, feed, steps }) => {
		whenAnswered = {
			feed,
			run: () => {
				const before = COLLECTIONS[feed].size;
				let left = steps;
				const step = (): void => {
					if (left-- > 0) return void Promise.resolve().then(step);
					landed.push(COLLECTIONS[feed].size > before);
					become(person);
				};
				step();
			},
		};
	},
	'ask again': () => void generated.queryClient.refetchQueries(),
	say: () => {},
};
process.on('message', (command: Command) => {
	(COMMANDS[command.do] as (command: Command) => void)(command);
	process.send!({
		renders,
		asked,
		became,
		collections: Object.fromEntries(Object.entries(COLLECTIONS).map(([name, rows]) => [name, names(rows.values() as Iterable<Row>)])),
		landed,
		unheard,
	} satisfies Said);
});
process.send!('ready');
