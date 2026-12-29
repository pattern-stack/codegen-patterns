/**
 * What is left on a page of the person before, once the session has changed: nothing. One page with everything a generated
 * frontend holds rows in, once inside `<Session>` and once beside it, under StrictMode, over the route an app serves its
 * feeds on (`runtime/sync/hono.ts`). Only the Electric behind it is made up, and the app's REST routes.
 *
 * Every value the server gives names whoever it is for: a row, a name, and each total by a number of its own. Each render of
 * the page is kept, and none from a change on may hold a value of a session before it.
 */
import { Window } from 'happy-dom';

// Over TLS every feed waits: the made-up Electric gives a change only to a request that does. `feed-turns.ts` is HTTP/1.1.
const page = new Window({ url: 'https://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
// The feed's library waits a random part of 1 s, 2 s, 4 s … before it asks again. Here, always a small part.
let draws = 0;
Math.random = () => 0.03 + (draws++ % 1000) / 1e6;
const printed: string[] = [];
console.error = (...args: unknown[]) => void printed.push(args.map(String).join(' '));
console.warn = console.error;
/** What failed with nobody to hear of it: a browser reports each, and a change of person is no fault. */
const unheard: string[] = [];
process.on('unhandledRejection', (error) => void unheard.push(String((error as Error)?.stack ?? error)));

const root = process.env.CODEGEN_ROOT;
if (!root) throw new Error('CODEGEN_ROOT must be the repository, for runtime/sync/hono.ts');
const { createGrantResolver } = await import(`${root}/runtime/access/grant-resolver.ts`);
const { tableScope, UNSCOPED } = await import(`${root}/runtime/base-classes/scope-filters.ts`);
const { requesterStep } = await import(`${root}/runtime/http/hono.ts`);
const { feedRoutes } = await import(`${root}/runtime/sync/hono.ts`);
const { pgTable, uuid } = await import(Bun.resolveSync('drizzle-orm/pg-core', root));

// ---- The app. It knows people by their sign-in, and gives each rows of their own, under ids that others' rows have too.
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** What a person's rows say now, when it isn't their sign-in: somebody who comes back may find other rows than before. */
const saying = new Map<string, string>();
const nameOf = (who: string): string => saying.get(who) ?? who;
/** What the rows of whoever has signed in say, each with the number their totals are. */
const people = new Map<string, number>();
let numbers = 70_000;
const totalOf = (who: string): number => people.get(who) ?? people.set(who, ++numbers).get(who)!;
const rowOf = (who: string, id = '1') => ({ id, name: nameOf(who), email: nameOf(who), account_id: '1', accountId: '1', opportunity_id: '1', tag_id: '1', role: 'main', body: nameOf(who) });

const feedNames = ['tags', 'accounts', 'account_notes', 'opportunities', 'meetings', 'communications'];
const FEEDS = Object.fromEntries(
	feedNames.map((id) => [id, { id, scope: tableScope(pgTable(id, { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'whole', permissions: [`${id}.read`] }]),
);
const grants = { member: Object.fromEntries(feedNames.map((id) => [`${id}.read`, ['tenant'] as const])) };
/** Whoever asks of Electric now: a feed's rule says it in an app, and here the made-up Electric reads it. */
let asking = '';
const step = requesterStep(
	{
		resolve: async (facts: { header(name: string): string | undefined }) => {
			const who = facts.header('authorization');
			asking = who ?? '';
			return who ? { requester: { userId: who } } : { refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in' } };
		},
	},
	createGrantResolver({ source: 'config', grants, defaultRole: 'member', tenants: false }),
);
const route = feedRoutes({ feeds: FEEDS, settings: { electricUrl: 'http://electric.test', electricSecret: undefined, electricInsecure: 'true' } }, step);

const asked: { method: string; path: string; who: string; body: string }[] = [];
const askedBy = (who: string, method: string): string[] => asked.filter((request) => request.who === who && request.method === method).map(({ path, body }) => `${path} ${body}`);
/** While true, no request gets through. */
let away = false;
/** What the server says to a write, when it isn't that it was made. */
let writesFail = false;
/** Holds back every answer to what is asked while it is there, though the page may have let go of it. */
let held: Promise<void> | null = null;
/** Electric's requests that wait for a change, by person: each is answered with one more row. */
const waiting = new Map<string, (() => void)[]>();
const electric = (url: URL, who: string, signal?: AbortSignal | null): Response | Promise<Response> => {
	const answer = (id: string, offset: string, live: boolean): Response =>
		Response.json([{ key: id, value: rowOf(who, id), headers: { operation: 'insert' } }, { headers: { control: 'up-to-date' } }], {
			headers: { 'electric-handle': `h ${who}`, 'electric-offset': offset, ...(live && { 'electric-cursor': '1' }), 'electric-schema': '{}', 'electric-up-to-date': '' },
		});
	if (url.searchParams.get('live') !== 'true') return answer('1', '1_0', false);
	return new Promise((resolve, reject) => {
		waiting.set(who, [...(waiting.get(who) ?? []), () => resolve(answer('2', '2_0', true))]);
		signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
	});
};
const rest = async (request: Request, path: string, query: URLSearchParams, who: string, body: string): Promise<Response> => {
	if (who === '') return Response.json({ message: 'nobody is signed in' }, { status: 401 });
	if (request.method !== 'GET') return writesFail ? new Response('later', { status: 503 }) : Response.json({ ...rowOf(who), email: `${nameOf(who)} wrote ${body}` });
	if (/\/1$/.test(path)) return Response.json(rowOf(who));
	// A page has one row, and there is another on the next, which only what reads every page has.
	const items = path === '/contacts' && query.get('page') === '2' ? [rowOf(who, '6')] : [rowOf(who)];
	return Response.json({ items, page: Number(query.get('page') ?? 1), pageCount: path === '/contacts' ? 2 : 1, total: totalOf(nameOf(who)), pageSize: 50, nextCursor: null });
};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const request = new Request(new URL(input instanceof Request ? input.url : String(input), 'http://app.test'), init);
	const url = new URL(request.url);
	if (url.host === 'electric.test') return electric(url, asking, init?.signal);
	const who = request.headers.get('authorization') ?? '';
	const path = url.pathname.replace('/api', '');
	const body = request.method === 'GET' ? '' : await request.clone().text();
	asked.push({ method: request.method, path: `${path}${url.searchParams.get('feed') ?? ''}`, who, body });
	if (away) throw new TypeError('Failed to fetch');
	const mine = held;
	url.pathname = path;
	const left = new Promise<never>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
	left.catch(() => {});
	const answer = Promise.resolve(path === '/sync/shape' ? route.fetch(new Request(url, request)) : rest(request, path, url.searchParams, who, body));
	return mine ? mine.then(() => answer) : Promise.race([left, answer]);
}) as typeof fetch;

const generated = await import('../apps/frontend/src/generated/index');
const { currentSession } = await import('../apps/frontend/src/generated/session');
const auth = await import('../consumer/auth');
const { createElement, StrictMode, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { createTransaction, useLiveQuery } = await import('@tanstack/react-db');
const { onlineManager, QueryClient, QueryClientProvider, useMutation, useQuery } = await import('@tanstack/react-query');
const { store, contactApi, contactCollection, tagCollection } = generated;
const resolvers = generated.createResolvers();

function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 400; i += 1) {
		if (holds()) return;
		await wait(10);
	}
	throw new Error(`never: ${what}\nthe last renders: ${JSON.stringify(last, null, 1).slice(0, 6000)}`);
}

// ---- The page.
/** What each place said at its last render, by the name of what it read. */
const last: Record<string, Record<string, unknown>> = {};
/** What no render may hold, with what held it. */
const leaks: string[] = [];
/** A list that says it has loaded and has no rows, while the rows are still to come. */
const untrue: string[] = [];
/** Whoever the page was told of last. */
let now = '';
const ofOthers = (text: string, whose = now): string[] => [...people].filter(([who, total]) => who !== nameOf(whose) && (text.includes(who) || text.includes(String(total)))).map(([who]) => who);

interface Said {
	data?: unknown;
	isLoading?: boolean;
	isError?: boolean;
}
/** Kept of each write hook, to write with it. */
const writers: Record<string, { own: (email: string) => void; generated: (email: string) => void }> = {};
let form: { write: (text: string) => void } | undefined;

function Everything({ at }: { at: string }): ReturnType<typeof createElement> {
	const contacts = store.contacts.useData();
	const contact = generated.useContact('1');
	const tags = generated.useTagList();
	const tag = generated.useTag('1');
	const graph = generated.useAccountGraph('1', { notes: true, opportunities: true });
	const meetings = generated.useMeetingsWithBase();
	const liveTags = useLiveQuery((q) => q.from({ row: tagCollection }));
	const liveContacts = useLiveQuery((q) => q.from({ row: contactCollection }));
	const update = generated.useUpdateContact();
	const own = useMutation({ mutationFn: (email: string) => contactApi.update('1', { email }), retry: 5, retryDelay: 100 });
	const me = useQuery({ queryKey: ['me'], queryFn: () => contactApi.get('1') });
	const [draft, setDraft] = useState('');
	writers[at] = { own: own.mutate, generated: (email) => update.mutate({ id: '1', data: { email } }) };
	if (at === 'inside') form = { write: setDraft };

	const says = (said: Said, more: object = {}): object => ({ data: said.data ?? null, loading: said.isLoading ?? false, error: said.isError ?? false, ...more });
	const said: Record<string, unknown> = {
		contacts: says({ ...contacts, data: contacts.rows }, { total: contacts.total }),
		contact: says(contact),
		tags: says(tags, { total: tags.total }),
		tag: says(tag),
		graph: says(graph),
		meetings: says(meetings),
		liveTags: says(liveTags),
		liveContacts: says(liveContacts),
		update: { sent: update.variables ?? null, data: update.data ?? null },
		own: { sent: own.variables ?? null, data: own.data ?? null },
		me: says(me),
		lookups: { hydrated: [...(contacts.lookups?.contacts.values() ?? [])], built: Object.values(store.lookups.current ?? {}).flatMap((rows) => [...rows.values()]) },
		resolved: [resolvers.contact('1') ?? null, resolvers.tag('1') ?? null],
		offThePage: [resolvers.contact('6') ?? null, contacts.lookups?.contacts.get('6') ?? null],
		// Its own state is the page's to empty, but inside <Session> it goes with whoever wrote it.
		...(at === 'inside' && { draft }),
	};
	last[at] = said;
	// The render that gives <Session> its next person comes before the change: what is beside it renders in the same go, and
	// again before the browser paints.
	const whose = at === 'inside' ? now : (currentSession() ?? '');
	for (const [what, value] of Object.entries(said)) {
		for (const who of ofOthers(JSON.stringify(value), whose)) leaks.push(`${at}, ${what} holds what is ${who}'s, for ${whose || 'nobody'}: ${JSON.stringify(value)}`);
		const list = value as { data?: unknown; loading?: boolean; error?: boolean };
		const none = list.data === null || (Array.isArray(list.data) && list.data.length === 0);
		// A query written by hand that was there before the change says that it is ready, since it once was: the guide says so.
		const watched = ['tags', 'graph', 'meetings', ...(at === 'inside' ? ['liveTags', 'liveContacts'] : [])];
		// Nor does the library call a request loading that it holds back while the browser is offline, a page's first one too.
		if (onlineManager.isOnline() && watched.includes(what) && none && !list.loading && !list.error) untrue.push(`${at}, ${what} says there is none, for ${whose || 'nobody'}`);
	}
	return createElement('p', null, JSON.stringify(said));
}

/** Says what was saved last, and reads no rows. */
let save = (_email: string): void => {};
function Saved(): ReturnType<typeof createElement> {
	const { data, variables, mutate } = generated.useUpdateContact();
	save = (email) => mutate({ id: '1', data: { email } });
	return createElement('p', { id: 'saved' }, JSON.stringify([variables ?? null, data ?? null]));
}
const saved = (): string => box.querySelector('#saved')?.textContent ?? '';

/** The app's own client, as many have one: the generated hooks go through it, the collections through the generated one. */
const ownClient = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
const box = page.document.createElement('div') as unknown as Element;
const screen = (): string => box.textContent ?? '';
const mounted = createRoot(box);
function App({ of, session = true }: { of: string | null; session?: boolean }): ReturnType<typeof createElement> {
	return createElement(
		StrictMode,
		null,
		createElement(QueryClientProvider, { client: ownClient }, createElement(Everything, { at: 'beside' }), createElement(Saved)),
		createElement(QueryClientProvider, { client: generated.queryClient }, session ? createElement(generated.Session, { of }, createElement(Everything, { at: 'inside' })) : null),
	);
}

/** Every value of the page is this person's, and there is one of each. */
const has = (who: string, places = ['inside', 'beside']): boolean =>
	places.every((at) => {
		const said = last[at];
		if (!said) return false;
		return ['contacts', 'contact', 'tags', 'tag', 'graph', 'meetings', 'liveTags', 'liveContacts', 'me', 'resolved'].every((what) => JSON.stringify(said[what]).includes(nameOf(who))) && JSON.stringify(said.contacts).includes(String(totalOf(nameOf(who))));
	});
/** Somebody else signs in, and the app says so by what it gives `<Session>`, or alone. */
function become(who: string | null, how: () => void = () => mounted.render(createElement(App, { of: who }))): void {
	auth.signIn(who ?? '');
	if (who) totalOf(nameOf(who));
	now = who ?? '';
	delete last.inside;
	how();
}
const holds = (what: string): void => {
	same(`${what}: values of somebody before`, leaks.slice(0, 4), []);
	same(`${what}: lists that say there is none`, untrue.slice(0, 4), []);
	same(`${what}: on the screen`, ofOthers(screen()), []);
	same(`${what}: in a collection`, ofOthers(JSON.stringify([...contactCollection.values(), ...tagCollection.values()])), []);
};
/** Holds back what is asked from here on, until it is let go. */
const holdAnswers = (): (() => void) => {
	let letGo = (): void => {};
	held = new Promise((resolve) => (letGo = resolve));
	return () => {
		held = null;
		letGo();
	};
};

// ---- The first person: all there is, a filled form, a write made, every lookup filled.
become('ada-1');
await until("ada's page", () => has('ada-1'));
void generated.hydrateResolverCache();
await until("ada's lookups", () => store.lookups.build() !== null && resolvers.contact('1') !== undefined);
form!.write('draft of ada-1');
writers.inside!.generated('ada-1 kept');
writers.beside!.generated('ada-1 kept');
await until("what ada wrote, on the page", () => ['inside', 'beside'].every((at) => JSON.stringify(last[at]!.update).includes('ada-1 wrote')));
holds('while nothing changed');

// ---- ada to bo, while a read, a write and a feed's request of ada's are under way.
const release = holdAnswers();
void generated.queryClient.refetchQueries();
void ownClient.refetchQueries();
writers.inside!.generated('ada-1 late');
writers.beside!.generated('ada-1 late');
const late = contactApi.list().then(() => 'an answer', (error: Error) => error.name);
const lateAll = contactApi.listAll().then(() => 'an answer', (error: Error) => error.name);
for (const answer of waiting.get('ada-1') ?? []) answer();
// And two changes the app has made to the rows itself: one is on its way to the server, one isn't sent.
let serverTook = (): void => {};
const onItsWay = createTransaction({ mutationFn: () => new Promise<void>((resolve) => (serverTook = resolve)) });
onItsWay.mutate(() => {
	contactCollection.update('1', (row) => void (row.name = 'ada-1 at once'));
	tagCollection.insert({ ...tagCollection.get('1')!, id: '2', name: 'ada-1 at once' });
});
let unsentWasSent = false;
const unsent = createTransaction({ autoCommit: false, mutationFn: async () => void (unsentWasSent = true) });
unsent.mutate(() => void tagCollection.insert({ ...tagCollection.get('1')!, id: '9', name: 'ada-1 unsent' }));
await until("ada's own changes, on the page", () => ['inside', 'beside'].every((at) => /at once.*ada-1 unsent/.test(JSON.stringify(last[at]!.liveTags))));
held = null;
become('bo-2');
await wait(0);
same('the screen, as soon as bo is there', ofOthers(screen()), []);
await until("bo's page", () => has('bo-2'));
release();
same("ada's list, asked for by the app itself", [await late, await lateAll], ['SessionOver', 'SessionOver']);
serverTook();
same("ada's change that wasn't sent, sent after all", [await unsent.commit().then(() => 'sent', () => 'refused'), unsentWasSent], ['refused', false]);
await wait(60);
holds('ada to bo');
same("the rows, once ada's own change is answered", [contactCollection, tagCollection].map((rows) => [...rows.keys()]), [['1'], ['1']]);
same("the writes of ada's, each made once", askedBy('ada-1', 'PATCH').length, 4);
same("what bo sent of ada's", askedBy('bo-2', 'PATCH'), []);
same('the form bo sees', last.inside!.draft, '');
same('a feed is asked for once by whoever holds it', askedBy('bo-2', 'GET').filter((path) => path.startsWith('/sync/shapetags')).length <= 4, true);

// bo changes a row too, and while that is under way the feed brings the one that ada had put there.
const endBos: (() => void)[] = [];
const bos = (id: string): void =>
	void createTransaction({ mutationFn: () => new Promise<void>((resolve) => void endBos.push(resolve)) }).mutate(() => void tagCollection.insert({ ...tagCollection.get('1')!, id, name: 'bo-2 at once' }));
bos('5');
for (const answer of waiting.get('bo-2') ?? []) answer();
await wait(20);
bos('6');
await wait(20);
holds("a change of bo's, after one of ada's");
for (const end of endBos) end();
await wait(20);
same('the rows after that', [...tagCollection.values()].map((row) => `${row.id} ${row.name}`).sort(), ['1 bo-2', '2 bo-2']);

// ---- bo to ada and back to bo, with answers of bo's first time still on their way. bo's rows are others by now.
const releaseFirst = holdAnswers();
void generated.queryClient.refetchQueries();
void ownClient.refetchQueries();
void generated.hydrateResolverCache();
const first = contactApi.list().then(() => 'an answer', (error: Error) => error.name);
for (const answer of waiting.get('bo-2') ?? []) answer();
// And a write of bo's that was refused, and is to be sent once more in a moment.
await wait(20);
held = null;
writesFail = true;
const sentBefore = askedBy('bo-2', 'PATCH').length;
writers.inside!.own('bo-2 once more');
await until("bo's write, refused", () => askedBy('bo-2', 'PATCH').length > sentBefore);
await wait(5);
become('ada-3');
await until('ada, between', () => currentSession() === 'ada-3');
writesFail = false;
await until("ada's page, between", () => has('ada-3'));
await wait(120);
same("what ada sent of bo's, that was to be sent again", askedBy('ada-3', 'PATCH'), []);
mounted.render(createElement(App, { of: 'ada-3' }));
await until("ada's rows that are on no page", () => ['inside', 'beside'].every((at) => JSON.stringify(last[at]!.offThePage).split('"ada-3"').length > 6));
saying.set('bo-2', 'bo-9');
become('bo-2');
await until("bo's page, once more", () => has('bo-2'));
releaseFirst();
same("bo's list of the first time", await first, 'SessionOver');
await wait(60);
holds('bo to ada to bo');

// ---- A write that waits to be sent, or to be sent again, is not sent for the next person.
writesFail = true;
const already = askedBy('bo-2', 'PATCH').length;
writers.inside!.own('bo-9 again');
await until("bo's write, refused once", () => askedBy('bo-2', 'PATCH').length > already);
onlineManager.setOnline(false);
writers.beside!.own('bo-9 queued');
await wait(5);
become('ada-3');
// Back between the new sign-in and the change of the session, the network would send it as ada's: an app says the session at once.
await until('ada, once more', () => currentSession() === 'ada-3');
onlineManager.setOnline(true);
writesFail = false;
const tried = askedBy('bo-2', 'PATCH').length;
await until("ada's page, once more", () => has('ada-3'));
await wait(150);
holds('bo to ada, who was here before');
same("what ada sent of bo's", askedBy('ada-3', 'PATCH'), []);
same("bo's writes after that", askedBy('bo-2', 'PATCH').length, tried);

// ---- The same person in another workspace, said by `setSession` first and by <Session> after.
save('ada-3 kept');
await until('what ada saved', () => saved().includes('ada-3 wrote'));
await Promise.all([contactCollection.preload(), tagCollection.preload()]); // The library keeps what this gave.
become('ada-3 w2', () => generated.setSession('ada-3 w2'));
for (let step = 0; step < 5; step += 1) await null;
same('what was saved, before anything else happens', saved(), '[null,null]');
const firstRows = Promise.all([contactCollection.toArrayWhenReady(), tagCollection.toArrayWhenReady()]);
people.delete('ada-3');
same('what waited for the rows from the change on', (await firstRows).map((rows) => rows.map((row) => row.name)), [['ada-3 w2'], ['ada-3 w2']]);
await wait(30);
same('inside <Session> while it is of another session', last.inside, undefined);
mounted.render(createElement(App, { of: 'ada-3 w2' }));
await until("the other workspace's page", () => has('ada-3 w2'));
holds('another workspace');

// ---- While the server is away: the rows go, and the next person's come when it is back.
away = true;
become('cy-4');
await wait(80);
holds('a change while the server is away');
same('the rows meanwhile', [contactCollection.size, tagCollection.size], [0, 0]);
away = false;
void generated.queryClient.refetchQueries();
void ownClient.refetchQueries();
await until("cy's page", () => has('cy-4'));
holds('and once it is back');

// ---- Nobody.
become(null);
await until('the page of nobody', () => (last.inside?.tags as Said & { error: boolean })?.error === true);
await wait(50);
holds('cy to nobody');
same('what is wrong with a feed then', generated.feedProblem('tags')?.reason, 'no_session');

// ---- A row the page itself puts into a collection goes to the query that fills it now, and not to one of a session before.
become('di-5');
await until("di's page, to write to", () => has('di-5'));
contactCollection.utils.writeUpsert({ ...contactCollection.get('1')!, id: '7' });
const filledBy = generated.queryClient.getQueryCache().findAll({ queryKey: ['contacts'] });
same('the rows the queries hold', filledBy.map((query) => (query.state.data as { id: string }[]).map((row) => row.id)), [['1', '7']]);

// ---- <Session> leaves the page: it is nobody's.
now = '';
mounted.render(createElement(App, { of: 'di-5', session: false }));
auth.signIn('');
await until('nobody, without <Session>', () => currentSession() === null);
await wait(50);
holds('without <Session>');

// This page holds more than six feeds, and says so (run/feed-six.ts).
const broken = printed.filter((line) => !/^\[QueryCollection\] Error observing query|SessionOver|401|Failed to fetch|^This page holds \d+ live feeds open/.test(line));
same('what the page printed', broken.slice(0, 3), []);
same('what failed unheard', unheard.slice(0, 3), []);
mounted.unmount();
console.log(`person changes OK: ${people.size} sessions on one page, and nothing of one of them was on it in another's`);
process.exit(0);
