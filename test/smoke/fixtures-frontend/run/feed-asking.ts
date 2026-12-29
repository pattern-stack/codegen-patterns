/**
 * How a generated page asks for a live feed: by its name, at the REST client's address, with the sign-in that client sends,
 * and only while the app has said whose rows the page holds. Real packages over the route an app serves its feeds on
 * (`runtime/sync/hono.ts`); only the Electric behind it is made up.
 *
 * `opportunities` is read through its collection alone, and `tags` with it by a graph.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });

const root = process.env.CODEGEN_ROOT;
if (!root) throw new Error('CODEGEN_ROOT must be the repository, for runtime/sync/hono.ts');
const { createGrantResolver } = await import(`${root}/runtime/access/grant-resolver.ts`);
const { tableScope, UNSCOPED } = await import(`${root}/runtime/base-classes/scope-filters.ts`);
const { requesterStep } = await import(`${root}/runtime/http/hono.ts`);
const { feedRoutes } = await import(`${root}/runtime/sync/hono.ts`);
const { pgTable, uuid } = await import(Bun.resolveSync('drizzle-orm/pg-core', root));

// ---- The app: it knows people by their sign-in, and each has rows of their own in every feed.
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const feedNames = ['opportunities', 'tags', 'opportunity_tags', 'accounts'];
const FEEDS = Object.fromEntries(
	feedNames.map((id) => [id, { id, scope: tableScope(pgTable(id, { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'whole', permissions: [`${id}.read`] }]),
);
const grants = { member: Object.fromEntries(feedNames.map((id) => [`${id}.read`, ['tenant'] as const])) };
/** Whoever asks of Electric now: a feed's rule says it in an app, and here the made-up Electric reads it. */
let asking = '';
const step = requesterStep(
	{ resolve: async (facts: { header(name: string): string | undefined }) => ({ requester: { userId: (asking = facts.header('authorization') ?? 'nobody') } }) },
	createGrantResolver({ source: 'config', grants, defaultRole: 'member', tenants: false }),
);
const route = feedRoutes({ feeds: FEEDS, settings: { electricUrl: 'http://electric.test', electricSecret: undefined, electricInsecure: 'true' } }, step);

/** Every request of the page's for a feed. */
const asked: { feed: string | null; path: string; params: string[]; signIn: string | null; method: string }[] = [];
/** What each row says, behind more than 64 plain letters: the page looks at an answer's two ends before the library reads it. */
const SAID = 'Brötchen für Zoë 🍞';
/** Holds back the answers with rows until it is let go. */
let held: Promise<void> | null = null;
/** What the page wrote over REST. */
const written: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const request = new Request(new URL(input instanceof Request ? input.url : String(input), 'http://app.test'), init);
	const url = new URL(request.url);
	const left = new Promise<never>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
	left.catch(() => {});
	if (url.host === 'electric.test') {
		if (url.searchParams.get('live') === 'true') return left;
		const name = asking;
		const from = url.searchParams.get('offset') === '-1';
		const value = { id: '1', name, account_id: '1', opportunity_id: '1', tag_id: '1', role: 'main', said: SAID };
		return Response.json([...(from ? [{ key: '1', value, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }], {
			headers: { 'electric-handle': 'h1', 'electric-offset': '1_0', 'electric-schema': '{}', 'electric-up-to-date': '' },
		});
	}
	if (!url.pathname.endsWith('/shape')) {
		if (request.method !== 'GET') written.push(await request.text());
		return Response.json(request.method === 'GET' ? { items: [], page: 1, pageCount: 1, total: 0, pageSize: 50, nextCursor: null } : { id: '1' });
	}
	const { searchParams } = url;
	asked.push({ feed: searchParams.get('feed'), path: url.pathname, params: [...searchParams.keys()], signIn: request.headers.get('authorization'), method: request.method });
	url.pathname = url.pathname.replace('/api', '');
	const answer = Promise.resolve(route.fetch(new Request(url, request)));
	// Held, it comes though the page has let go of it: an answer that was on its way.
	return held ? held.then(() => answer) : Promise.race([left, answer]);
}) as typeof fetch;

const generated = await import('../apps/frontend/src/generated/index');
const auth = await import('../consumer/auth');
const { createElement, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { useLiveQuery } = await import('@tanstack/react-db');

function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 250; i += 1) {
		if (holds()) return;
		await wait(10);
	}
	throw new Error(`never: ${what}`);
}
const { opportunityCollection } = generated;
const names = (): string[] => [...opportunityCollection.values()].map((row) => (row as unknown as { name: string }).name);

// ---- Nobody has been said to be signed in: no feed is asked for, and that is the feed's problem.
const reading = opportunityCollection.subscribeChanges(() => {});
await wait(50);
same('the feeds asked for without a session', asked, []);
same('what is wrong with a feed then', [generated.feedProblem('opportunities')?.reason, generated.feedProblem('opportunities')?.status], ['no_session', null]);
same('one problem, not a new one each time', generated.feedProblem('opportunities') === generated.feedProblem('opportunities'), true);
// A text that names nobody is nobody.
generated.setSession('');
await wait(20);
same('the feeds asked for in a session of nobody', asked, []);

// ---- Said: the feed is asked for by its name and nothing else, as REST asks.
auth.signIn('ada');
generated.setSession('ada');
await until('the rows of whoever signed in', () => names().length === 1);
same('whose rows', names(), ['ada']);
same('letters outside ASCII', [...opportunityCollection.values()].map((row) => (row as unknown as { said: string }).said), [SAID]);
same('nothing is wrong with the feed', generated.feedProblem('opportunities'), null);
const [first] = asked;
same('the first request', { ...first, params: first!.params.sort() }, { feed: 'opportunities', path: '/api/sync/shape', params: ['feed', 'log', 'offset'], signIn: 'ada', method: 'GET' });
const PROTOCOL = ['cache-buster', 'cursor', 'expired_handle', 'feed', 'handle', 'live', 'log', 'offset'];
await until('a request that waits', () => asked.length > 1);
same('what a request says beside the feed and how far it was read', asked.flatMap(({ params }) => params).filter((name) => !PROTOCOL.includes(name)), []);
const stored = Object.keys(localStorage).map((key) => localStorage.getItem(key) ?? '');
same('what the library keeps of it names no server', stored.filter((value) => value.includes('app.test')), []);

// The same said again is no news.
const before = asked.length;
generated.setSession('ada');
await wait(30);
same('the requests after the same session is said again', asked.length, before);

// ---- An answer that was on its way when the session ended is nobody's.
let letGo = (): void => {};
held = new Promise((resolve) => (letGo = resolve));
auth.signIn('bo');
generated.setSession('bo');
same('the rows when the session changes, at once', names(), []);
await until('bo to be asked for', () => asked.some(({ signIn }) => signIn === 'bo'));
generated.setSession(null);
letGo();
held = null;
await wait(60);
same('the rows once nobody is signed in', names(), []);
same('what is wrong then', generated.feedProblem('opportunities')?.reason, 'no_session');
const quiet = asked.length;
await wait(60);
same('the requests once nobody is signed in', asked.length, quiet);
reading.unsubscribe();

// ---- The sign-in is asked for anew for each request, as REST does.
auth.signIn('cy, first');
generated.setSession('cy');
const seen: string[][] = [];
let row: Record<string, unknown> | undefined;
function Page(): null {
	const { data } = useLiveQuery((q) => q.from({ row: generated.tagCollection }));
	const problem = generated.useFeedProblem('tags');
	seen.push([problem?.reason ?? 'fine', ...data.map(({ name }) => String(name))]);
	row = data[0] as Record<string, unknown> | undefined;
	return null;
}
const mounted = createRoot(page.document.createElement('div') as unknown as Element);
mounted.render(createElement(StrictMode, null, createElement(generated.Session, { of: 'cy' }, createElement(Page))));
await until('the page to have its row', () => seen.at(-1)?.length === 2);
same('a page inside <Session> never says that there is none', seen.filter(([reason]) => reason !== 'fine'), []);

// ---- What a query adds to a row stays out of a write, though the page spreads the row into it.
same('a query adds to a row', Object.keys(row!).filter((key) => key.startsWith('$')).sort(), ['$collectionId', '$key', '$origin', '$synced']);
const { id: _id, ...rest } = row!;
await generated.tagApi.update('1', { ...rest, name: 'new' } as never);
same('the body of a write', Object.keys(JSON.parse(written[0]!)).filter((key) => key.startsWith('$')), []);
same('its columns are there', JSON.parse(written[0]!).name, 'new');
mounted.unmount();

console.log('feed asking OK: a feed is asked for by its name, with the sign-in of now, and only while the page is somebody\'s');
process.exit(0);
