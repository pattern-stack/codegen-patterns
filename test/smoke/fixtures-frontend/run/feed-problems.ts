/**
 * Runs the emitted hooks and graph accessors over live feeds that are refused, can't be reached or come back, with the real
 * packages, and holds them to what a page is told.
 *
 * The page asks the route an app serves its feeds on (`runtime/sync/hono.ts`, found by `CODEGEN_ROOT`), and only the Electric
 * behind it is made up. So every status and body here is one a browser really gets.
 *
 * Each feed has one thing wrong with it, and one page reads them all: a feed's problem must not show on another's list.
 */
import { Window } from 'happy-dom';

// Over TLS every feed waits: the made-up Electric gives a change only to a request that does. `feed-turns.ts` is HTTP/1.1.
const page = new Window({ url: 'https://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
// The tab is hidden and shown again below. The library reads this as it is told of the change.
let hidden = false;
Object.defineProperty(page.document, 'hidden', { get: () => hidden, configurable: true });
const show = (shown: boolean): void => {
	hidden = !shown;
	page.document.dispatchEvent(new page.Event('visibilitychange'));
};
// The library gives a request that waits 45 s to be answered. Shrunk below, where a server stops answering.
let waitLimit = 45_000;
const timer = globalThis.setTimeout;
globalThis.setTimeout = ((run: () => void, ms?: number) => timer(run, ms === 45_000 ? waitLimit : ms)) as typeof setTimeout;

// The library waits a random part of 1 s, 2 s, 4 s … before it asks again. Here, always a small part.
let draws = 0;
Math.random = () => 0.03 + (draws++ % 1000) / 1e6;
const printed: string[] = [];
console.error = (...args: unknown[]) => void printed.push(args.map(String).join(' '));
// The route writes a line for each request of Electric's that failed, which here are many and meant.
console.warn = () => {};

const root = process.env.CODEGEN_ROOT;
if (!root) throw new Error('CODEGEN_ROOT must be the repository, for runtime/sync/hono.ts');
const { createGrantResolver } = await import(`${root}/runtime/access/grant-resolver.ts`);
const { tableScope, UNSCOPED } = await import(`${root}/runtime/base-classes/scope-filters.ts`);
const { requesterStep } = await import(`${root}/runtime/http/hono.ts`);
const { feedRoutes } = await import(`${root}/runtime/sync/hono.ts`);
// The runtime's own copy.
const { pgTable, uuid } = await import(Bun.resolveSync('drizzle-orm/pg-core', root));

// ---- Electric, and the rows each feed has. Every feed has a row 1 that refers to row 1 of the others.
const row = { id: '1', name: 'one', price_list_id: '1', communication_id: '1', role_id: '1', account_id: '1', opportunity_id: '1', tag_id: '1' };
const second = { ...row, id: '2', name: 'two' };
/** A feed's changes, in order. A place in it is how many were read. */
const changes: Record<string, (typeof row)[]> = { message_communication_parts: [row, second] };
const changesOf = (feed: string): (typeof row)[] => (changes[feed] ??= [row]);
/** How many of a feed's next answers with rows are cut, and finished as if they were whole. */
const halved: Record<string, number> = {};
/** Where an answer is cut, when not half way. */
const cutAt: Record<string, (whole: string) => string> = {
	// Nothing of it arrives.
	communication_parts: () => '',
	// Just after a whole row.
	email_communication_parts: (whole) => whole.slice(0, whole.indexOf(',{"headers":{"control"')),
};
/** The places each feed was read from. */
const places: Record<string, string[]> = {};
/** The requests that wait for a change, each with what answers it. */
const waiting = new Map<string, () => void>();

function answerFrom(feed: string, from: number, live: boolean): Response {
	const rows = changesOf(feed);
	const messages = rows.slice(from).map((value) => ({ key: value.id, value, headers: { operation: 'insert' } }));
	const whole = JSON.stringify([...messages, { headers: { control: 'up-to-date' } }]);
	const cutNow = messages.length > 0 && (halved[feed] ?? 0) > 0;
	if (cutNow) halved[feed]! -= 1;
	const cut = cutAt[feed] ?? ((all: string) => all.slice(0, all.length / 2));
	return new Response(cutNow ? cut(whole) : whole, {
		// As Electric does: a cursor on the answer to a request that waits, and on no other.
		headers: { 'content-type': 'application/json', 'electric-handle': 'h1', 'electric-offset': `${rows.length}_0`, ...(live && { 'electric-cursor': '1' }), 'electric-schema': '{}', 'electric-up-to-date': '' },
	});
}
/** A feed as Electric gives it: its rows, then an answer to each change. */
function electric(feed: string, url: URL, signal: AbortSignal | null | undefined): Response | Promise<Response> {
	const offset = url.searchParams.get('offset')!;
	const from = offset === '-1' ? 0 : Number(offset.split('_')[0]);
	(places[feed] ??= []).push(offset);
	const live = url.searchParams.get('live') === 'true';
	if (!live || from < changesOf(feed).length) return answerFrom(feed, from, live);
	return new Promise((resolve, reject) => {
		waiting.set(feed, () => resolve(answerFrom(feed, from, live)));
		signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
	});
}
/** The connection breaks half way through the answer. */
const broken = (): Response => {
	const body = new ReadableStream({
		start(stream) {
			stream.enqueue(new TextEncoder().encode('[{"key":"1","val'));
			setTimeout(() => stream.error(new Error('cut')), 5);
		},
	});
	return new Response(body, { headers: { 'electric-handle': 'h1', 'electric-offset': '0_0', 'electric-schema': '{}' } });
};

// ---- The app's feeds, and what is wrong with each. One that isn't here works.
const FEEDS = Object.fromEntries(
	[
		'accounts', 'audit_entries', 'communication_notes', 'communication_participant_roles', 'communications', 'email_threads', 'emails', 'meeting_transcripts', 'meetings',
		'message_communication_parts', 'opportunities', 'opportunity_tags', 'price_list_versions', 'price_lists', 'tags',
		'communication_parts', 'communication_participants', 'email_communication_parts', 'transcript_communication_parts',
	].map((id) => [id, { id, scope: tableScope(pgTable(id, { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'whole', permissions: [`${id}.read`] }]),
);
/** Whoever is signed in may read every feed: what is refused here is refused by the sign-in. */
const GRANTS = { member: Object.fromEntries(Object.keys(FEEDS).map((id) => [`${id}.read`, ['tenant'] as const])) };
type Asks = (request: Request) => Response | Promise<Response>;
/** The app's route, behind a sign-in that answers like this. */
const served = (signIn: unknown): Asks => {
	const step = requesterStep({ resolve: async () => signIn }, createGrantResolver({ source: 'config', grants: GRANTS, defaultRole: 'member', tenants: false }));
	const app = feedRoutes({ feeds: FEEDS, settings: { electricUrl: 'http://electric.test', electricSecret: undefined, electricInsecure: 'true' } }, step);
	return (request) => app.fetch(request);
};
const works = served({ requester: { userId: 'ada' } });
const unknown = served({ refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in' } });
const offline: Asks = () => Promise.reject(new TypeError('Failed to fetch'));
/** Until the asker leaves, as `fetch` does then. */
const silent: Asks = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
const wrong: Record<string, Asks> = {
	price_lists: served({ refusal: { reason: 'not-a-member', detail: 'you may not read price lists', instead: 'ask to be added' } }),
	email_threads: unknown,
	// A proxy's own page.
	parties: () => new Response('<h1>Not found</h1>', { status: 404, headers: { 'content-type': 'text/html' } }),
	communication_participant_roles: offline,
	emails: silent,
	// A development server that answers every path it doesn't know with the page itself.
	audit_entries: () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }),
};
/** What is wrong with Electric, by feed. */
const down: Record<string, (answer: () => Response | Promise<Response>) => Response | Promise<Response>> = {
	tags: () => new Response('{"message":"the database is starting"}', { status: 503 }),
	meeting_transcripts: () => Promise.reject(new Error('refused')),
	meetings: broken,
	// Too many requests: the client asks again.
	communication_participants: () => new Response('{"message":"slow down"}', { status: 429 }),
	// The client is to start the feed over, once. The answer after it is slow, so that the page is seen in between.
	transcript_communication_parts: () => {
		down.transcript_communication_parts = async (answer) => {
			await wait(100);
			delete down.transcript_communication_parts;
			return answer();
		};
		return new Response('[{"headers":{"control":"must-refetch"}}]', { status: 409, headers: { 'electric-handle': 'h1' } });
	},
};
halved.message_communication_parts = Infinity;
halved.communication_parts = Infinity;
halved.email_communication_parts = Infinity;

const asked: Record<string, number> = {};
/** What each of a feed's requests said of caches. */
const caching: Record<string, (string | undefined)[]> = {};
/** Ends the request a feed has open, as a network that drops does. */
const drop = new Map<string, () => void>();
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const request = new Request(new URL(input instanceof Request ? input.url : String(input), 'http://app.test'), init);
	const url = new URL(request.url);
	if (url.host === 'electric.test') {
		// Quoted there, as Electric takes a table's name.
		const table = url.searchParams.get('table')!.replaceAll('"', '');
		const answer = (): Response | Promise<Response> => electric(table, url, init?.signal);
		return down[table]?.(answer) ?? answer();
	}
	if (!url.pathname.endsWith('/shape')) return Response.json({ items: [{ id: '1', name: 'one' }], page: 1, pageCount: 1, total: 1, pageSize: 50, nextCursor: null });
	const feed = url.searchParams.get('feed')!;
	url.pathname = url.pathname.replace('/api', '');
	asked[feed] = (asked[feed] ?? 0) + 1;
	(caching[feed] ??= []).push(init?.cache);
	const dropped = new Promise<never>((_, reject) => drop.set(feed, () => reject(new TypeError('Failed to fetch'))));
	// The route runs in this process, and would answer a request the asker has left. `fetch` throws then.
	const left = new Promise<never>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
	return Promise.race([dropped, left, (wrong[feed] ?? works)(new Request(url, request))]);
}) as typeof fetch;

// ---- The page. Imported after the globals above: a collection reads `window` as it is made.
const { createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { useLiveQuery } = await import('@tanstack/react-db');
const generated = await import('../apps/frontend/src/generated/index');
type FeedId = import('../apps/frontend/src/generated/index').FeedId;
type FeedProblem = import('../apps/frontend/src/generated/index').FeedProblem;

/** What one place on the page says. */
interface Said {
	isLoading: boolean;
	isError: boolean;
	problem: FeedProblem | null;
	rows: number;
}
const shown: Record<string, Said> = {};
/** A place that is neither loading nor in error says "these are the rows". Every feed has one, so "none" is the lie. */
const lies = new Set<string>();
/** Every reason a place has given, for what must never have been said. */
const NONE = 'no problem';
const ever: Record<string, Set<string>> = {};
function say(place: string, said: Said): void {
	shown[place] = said;
	(ever[place] ??= new Set()).add(said.problem?.reason ?? NONE);
	if (!said.isLoading && !said.isError && said.rows === 0) lies.add(place);
}
const fromHook = (place: string, { isLoading, isError, error, data }: { isLoading: boolean; isError: boolean; error: Error | null; data: unknown }): void => {
	if (isError !== (error !== null)) throw new Error(`${place}: isError is ${isError}, and error is ${String(error)}`);
	say(place, { isLoading, isError, problem: error as FeedProblem | null, rows: Array.isArray(data) ? data.length : data ? 1 : 0 });
};
const fromGraph = (place: string, { data, ...said }: { isLoading: boolean; isError: boolean; problem: FeedProblem | null; data: unknown }): void =>
	say(place, { ...said, rows: Array.isArray(data) ? data.length : data ? 1 : 0 });

const { store } = generated;
/** Its list, one row, and a live query of the app's own with the feed's problem beside it. */
const read = (feed: FeedId, hooks: { useList: typeof store.accounts.useList; useGet: typeof store.accounts.useGet; collection: typeof store.accounts.collection }) =>
	function Read(): null {
		fromHook(`${feed} list`, hooks.useList());
		fromHook(`${feed} row`, hooks.useGet('1'));
		const live = useLiveQuery((q) => q.from({ row: hooks.collection }));
		const problem = generated.useFeedProblem(feed);
		say(`${feed} query`, { isLoading: problem === null && live.isLoading, isError: problem !== null, problem, rows: live.data.length });
		alone[feed] = `${live.status}, ${live.isError ? 'an error' : 'no error'}, ${live.data.length} rows`;
		return null;
	};
/** The same live query without it. */
const alone: Record<string, string> = {};

const feeds: Partial<Record<FeedId, unknown>> = {
	accounts: generated.accountHooks,
	price_lists: generated.priceListHooks,
	parties: generated.partyHooks,
	email_threads: generated.emailThreadHooks,
	tags: generated.tagHooks,
	meeting_transcripts: generated.meetingTranscriptHooks,
	communication_participant_roles: generated.communicationParticipantRoleHooks,
	meetings: generated.meetingHooks,
	audit_entries: generated.auditEntryHooks,
	emails: generated.emailHooks,
	message_communication_parts: generated.messageCommunicationPartHooks,
	communication_parts: generated.communicationPartHooks,
	communication_participants: generated.communicationParticipantHooks,
	email_communication_parts: generated.emailCommunicationPartHooks,
	transcript_communication_parts: generated.transcriptCommunicationPartHooks,
};
function Others(): null {
	fromGraph('opportunity, its account', generated.useOpportunityGraph('1', { account: true }));
	fromGraph('opportunity, its tags', generated.useOpportunityGraph('1', { tags: true }));
	// A hop that is refused and wasn't asked for.
	fromGraph('version', generated.usePriceListVersionGraph('1', {}));
	fromGraph('version, its price list', generated.usePriceListVersionGraph('1', { priceList: true }));
	// `role` was not asked for either, but it is joined and has never loaded, so there is nothing to show.
	fromGraph('note', generated.useCommunicationNoteGraph('1', {}));
	fromGraph('meetings with their base', generated.useMeetingsWithBase());
	fromGraph('meeting with its base', generated.useMeetingWithBase('1'));
	fromGraph('tag, its opportunities', generated.useTagGraph('1', { opportunities: true }));
	// A hop inside a branch.
	fromGraph('tag, its opportunities and their accounts', generated.useTagGraph('1', { opportunities: { with: { account: true } } }));
	fromHook('store.price_lists', (({ rows, ...said }) => ({ ...said, data: rows }))(store.price_lists.useData()));
	off = [generated.usePriceList(null).isError, generated.usePriceListList({ enabled: false }).isError, generated.usePriceListGraph(null, { versions: true }).isError, generated.useMeetingWithBase(null).isError];
	return null;
}
let off: boolean[] = [];

const mounted = createRoot(page.document.createElement('div') as unknown as Element);
mounted.render(
	createElement(
		QueryClientProvider,
		{ client: new QueryClient() },
		createElement(generated.Session, { of: 'ada' }, ...Object.entries(feeds).map(([feed, hooks]) => createElement(read(feed as FeedId, hooks as Parameters<typeof read>[1]), { key: feed })), createElement(Others, { key: 'others' })),
	),
);

// ---- What it must say.
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(holds: () => boolean): Promise<boolean> {
	for (let i = 0; i < 250 && !holds(); i += 1) await wait(20);
	return holds();
}
function as({ isLoading, isError, problem, rows: n }: Said): string {
	const wrong = problem && `${isError && !isLoading ? '' : 'NOT IN ERROR: '}${problem.feed}: ${problem.reason} ${problem.status}, "${problem.message}"`;
	return `${wrong ?? (isLoading ? 'loading' : isError ? 'in error' : 'fine')}, ${n} rows`;
}
/** How each place's words begin. While a hop hasn't loaded, the library may show the accessor's row or not: there they stop before the rows. */
async function says(places: string[], expected: string): Promise<void> {
	for (const place of places) {
		const says = (): string => (shown[place] ? as(shown[place]) : 'nothing');
		if (!(await until(() => says().startsWith(expected)))) throw new Error(`${place} should say: ${expected}\n${' '.repeat(place.length)}    and says: ${says()}`);
	}
}
function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}
const everywhere = (feed: FeedId): string[] => [`${feed} list`, `${feed} row`, `${feed} query`];
/** What a feed's three places have said since they were last forgotten, and that without the times nothing was wrong. */
const heard = (feed: FeedId): string[] => everywhere(feed).flatMap((place) => [...(ever[place] ?? [])]);
const wrongs = (feed: FeedId): string[] => heard(feed).filter((reason) => reason !== NONE);
const forget = (feed: FeedId): void => everywhere(feed).forEach((place) => ever[place]?.clear());

// A feed that works.
await says(everywhere('accounts'), 'fine, 1 rows');
await says(['opportunity, its account'], 'fine, 1 rows');
// One that is only slow.
await says(everywhere('emails'), 'loading, 0 rows');

// A refusal, with the server's own reason or without one.
const forbidden = 'price_lists: not-a-member 403, "you may not read price lists: ask to be added", 0 rows';
await says([...everywhere('price_lists'), 'store.price_lists'], forbidden);
await says(everywhere('email_threads'), 'email_threads: signed_out 401, "nobody is signed in: sign in", 0 rows');
await says(everywhere('parties'), 'parties: refused 404, "the server refused the feed (404)", 0 rows');
await says(['version'], 'fine, 1 rows');
await says(['version, its price list'], forbidden.replace('0 rows', '1 rows'));
same('hooks that are off say nothing is wrong', off, [false, false, false, false]);

// An answer that is no feed.
await says(everywhere('audit_entries'), `audit_entries: unreadable 200, "the feed's answer can't be read", 0 rows`);
if (!printed.some((line) => line.includes("The feed audit_entries can't be read.") && line.includes('electric-offset'))) {
	throw new Error(`the console should say what is wrong with the answer, and has: ${printed.join('\n') || 'nothing'}`);
}

// A feed that can't be reached: Electric is starting, Electric is down, there is no network, or the answer is cut half way, as a
// broken connection or as a 200 that ends early.
const away = {
	tags: 503,
	meeting_transcripts: 502,
	communication_participant_roles: null,
	meetings: null,
	message_communication_parts: null,
	communication_participants: 429,
	communication_parts: null,
	email_communication_parts: null,
};
const outOfReach = (feed: keyof typeof away | 'accounts', status: number | null): string => `${feed}: unavailable ${status}, "the feed can't be reached right now, and is being asked for again"`;
for (const feed of Object.keys(away) as (keyof typeof away)[]) await says(everywhere(feed), `${outOfReach(feed, away[feed])}, 0 rows`);
await says(['opportunity, its tags'], outOfReach('tags', 503));
await says(['note'], outOfReach('communication_participant_roles', null));
await says(['meetings with their base', 'meeting with its base'], outOfReach('meetings', null));

// Told to start over: nothing is wrong, before or after.
await says(everywhere('transcript_communication_parts'), 'fine, 1 rows');
same('a feed that starts over was told to', down.transcript_communication_parts, undefined);
same('a feed that starts over never says anything is wrong', wrongs('transcript_communication_parts'), []);

// What the library alone tells a query of the app's own, which is why it needs `useFeedProblem`.
same('a query of a refused feed, alone', alone.price_lists, 'ready, no error, 0 rows');
same('a query of a feed out of reach, alone', alone.tags, 'loading, no error, 0 rows');

// Each is asked for again, and comes back by itself, with every row it has.
for (const feed of Object.keys(away)) {
	const before = asked[feed]!;
	if (!(await until(() => asked[feed]! > before))) throw new Error(`${feed} should be asked for again, and was asked for ${before} times and no more`);
	delete wrong[feed];
	delete down[feed];
	delete halved[feed];
}
await says([...(Object.keys(away) as FeedId[]).flatMap(everywhere).filter((place) => place !== 'message_communication_parts query'), 'opportunity, its tags', 'note', 'meetings with their base', 'meeting with its base', 'tag, its opportunities and their accounts'], 'fine, 1 rows');
await says(['message_communication_parts query'], 'fine, 2 rows');
same('the places the halved feed was asked from', [...new Set(places.message_communication_parts!.slice(0, -1))], ['-1']);

// A change to an open feed arrives half: no row is lost, and a page that was up to date shows nothing of it.
halved.accounts = 1;
const readBefore = places.accounts!.length;
changesOf('accounts').push(second);
waiting.get('accounts')!();
await says(['accounts query'], 'fine, 2 rows');
same('the change is asked for, cut, and asked for from the same place', places.accounts!.slice(readBefore - 1, readBefore + 2), ['1_0', '1_0', '2_0']);
same('the half answer was given', halved.accounts, 0);

// An open page whose network drops once shows nothing of it. The feed is asked for at once, not told to wait for a change.
const seen: string[] = [];
const watch = setInterval(() => seen.push(as(shown['accounts list']!)), 2);
const asks = asked.accounts!;
drop.get('accounts')!();
await until(() => asked.accounts! - asks >= 2);
await wait(100);
clearInterval(watch);
same('an open list, while one request is dropped', [...new Set(seen)], ['fine, 1 rows']);
same('the asks after a dropped one: one that does not wait, then one that does', asked.accounts! - asks, 2);
same('the one that does not wait is answered by no cache', caching.accounts!.slice(asks), ['no-store', undefined]);
// Dropped again and again, it says so and keeps its rows. Back, it stops saying so, though nothing has changed.
wrong.accounts = offline;
drop.get('accounts')!();
await says(['accounts list', 'accounts row', 'opportunity, its account'], `${outOfReach('accounts', null)}, 1 rows`);
await says(['accounts query'], `${outOfReach('accounts', null)}, 2 rows`);
await says(['opportunity, its tags', 'tag, its opportunities'], 'fine, 1 rows');
await says(['tag, its opportunities and their accounts'], `${outOfReach('accounts', null)}, 1 rows`);
delete wrong.accounts;
await says(['accounts list', 'accounts row'], 'fine, 1 rows');
await says(['accounts query'], 'fine, 2 rows');

// Shown again, a tab has the library ask a stopped feed once more, so this is counted before the tab is hidden.
for (const feed of ['price_lists', 'parties', 'audit_entries']) same(`${feed} is asked for once`, asked[feed], 1);
same('a feed whose sign-in is not known is asked for once more', asked.email_threads, 2);

// A tab shown again (or a computer that wakes) asks without waiting, from where it had come to. Its first request may fail.
show(false);
await wait(50);
const hiddenAt = asked.accounts!;
forget('accounts');
// The feeds the library has stopped: two were refused, one is no feed. Each now answers, but for one, which finds no network.
const stopped = { price_lists: 'not-a-member', email_threads: 'signed_out', audit_entries: 'unreadable' } as const;
const refusing = wrong.price_lists!;
delete wrong.price_lists;
delete wrong.audit_entries;
wrong.email_threads = offline;
const askedStopped = Object.keys(stopped).map((feed) => asked[feed]!);
(Object.keys(stopped) as FeedId[]).forEach(forget);
wrong.accounts = (request) => {
	delete wrong.accounts;
	return offline(request);
};
show(true);
await until(() => asked.accounts! - hiddenAt >= 2);
await wait(100);
same('the first request of a tab shown again was made, and failed', [asked.accounts! - hiddenAt >= 2, wrong.accounts], [true, undefined]);
same('a tab shown again, one request of which fails, says nothing', wrongs('accounts'), []);
// The library drops what a stopped feed is answered, so what was wrong with it still is.
for (const [i, [feed, reason]] of Object.entries(stopped).entries()) {
	if (!(await until(() => asked[feed]! > askedStopped[i]!))) throw new Error(`${feed} should be asked once more by a tab shown again, or nothing is held here`);
	await wait(100);
	same(`what ${feed}, stopped, says once it has been asked again`, heard(feed as FeedId).filter((said) => said !== reason), []);
	for (const place of everywhere(feed as FeedId)) same(`${place}, stopped`, [shown[place]!.problem?.reason, shown[place]!.rows], [reason, 0]);
}

// A server that takes a request and never answers: the library ends it after a while, and asks again.
waitLimit = 300;
wrong.accounts = silent;
waiting.get('accounts')!();
await says(['accounts list', 'accounts row'], `${outOfReach('accounts', null)}, 1 rows`);
await says(['accounts query'], `${outOfReach('accounts', null)}, 2 rows`);
delete wrong.accounts;
waitLimit = 45_000;
await says(['accounts list', 'accounts row'], 'fine, 1 rows');
await says(['accounts query'], 'fine, 2 rows');

// A link's feed that is refused: a graph that reads through it says so, not "no tags".
wrong.opportunity_tags = refusing;
waiting.get('opportunity_tags')!();
await says(['opportunity, its tags', 'tag, its opportunities'], 'opportunity_tags: not-a-member 403');

same('the rows of a feed that is refused', generated.opportunityTagCollection.size, 0);

// A sign-in that isn't known once: a server that can't look it up says so too. The page keeps its rows, and says nothing.
const signedOut: FeedId = 'transcript_communication_parts';
const lookedUp = asked[signedOut]!;
forget(signedOut);
const kept = new Set<number>();
const watchRows = setInterval(() => kept.add(generated.transcriptCommunicationPartCollection.size), 5);
wrong[signedOut] = (request) => {
	delete wrong[signedOut];
	return unknown(request);
};
waiting.get(signedOut)!();
if (!(await until(() => asked[signedOut]! - lookedUp >= 2))) throw new Error('a feed whose sign-in is not known once should be asked for once more');
await wait(100);
clearInterval(watchRows);
same('what it says meanwhile', wrongs(signedOut), []);
same('how many rows it holds meanwhile', [...kept], [1]);
// Not known twice, nobody is signed in: its rows go.
wrong[signedOut] = unknown;
waiting.get(signedOut)!();
await says(everywhere(signedOut), `${signedOut}: signed_out 401, "nobody is signed in: sign in", 0 rows`);
same('the rows of a feed nobody is signed in for', generated.transcriptCommunicationPartCollection.size, 0);

// What answers in the feed's place stops it, and a feed that is asked for no more keeps no rows.
wrong.meeting_transcripts = () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } });
waiting.get('meeting_transcripts')!();
await says(everywhere('meeting_transcripts'), `meeting_transcripts: unreadable 200, "the feed's answer can't be read", 0 rows`);
same('the rows of a feed that has stopped', generated.meetingTranscriptCollection.size, 0);

// The library ends a request itself when nothing reads the feed any more. That is no problem of the feed's.
await says(everywhere('emails'), 'loading, 0 rows');
generated.setSession('ada'); // The page stays hers without <Session>.
mounted.unmount();
await Promise.all([generated.accountCollection.cleanup(), generated.emailCollection.cleanup()]);
await wait(50);
same('feeds nobody reads any more', [generated.feedProblem('accounts'), generated.feedProblem('emails')], [null, null]);

// A feed that was refused, opened anew by a reader that comes to it after its collection was let go.
await generated.priceListCollection.cleanup();
for (const place of everywhere('price_lists')) delete shown[place];
const again = createRoot(page.document.createElement('div') as unknown as Element);
again.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(read('price_lists', generated.priceListHooks as Parameters<typeof read>[1]))));
await says(everywhere('price_lists'), 'fine, 1 rows');
again.unmount();

same('no place said it had everything while it had nothing', [...lies], []);

console.log('feed problems OK: a feed that is refused, out of reach, cut or no feed at all says so in its hooks, its graph and beside a query, and nowhere else; one that comes back stops');
process.exit(0);
