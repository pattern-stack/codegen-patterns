/**
 * A feed's first question that gets no answer. Real packages over the route an app serves its feeds on (`runtime/sync/hono.ts`),
 * and a made-up Electric with the fault of the real one: whoever asks while it makes a feed is forgotten, unless they were first.
 *
 * First what React's strict mode does on a page that takes a moment to draw: a feed is asked for, let go of and asked for again.
 * Then an Electric that needs long to make a feed, whoever asks and however often; a server that answers nothing at all; and one
 * whose answer begins and takes long.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'https://app.test/' });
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
const { ASK_AGAIN_MS } = await import(`${root}/runtime/sync/gateway.ts`);
const { pgTable, uuid } = await import(Bun.resolveSync('drizzle-orm/pg-core', root));

// The gateway's limit and the page's two, each a hundredth of what it is.
const timer = globalThis.setTimeout;
const LATE = 20_000;
const LOST = 60_000;
globalThis.setTimeout = ((run: () => void, ms?: number) => timer(run, ms !== undefined && [ASK_AGAIN_MS, LATE, LOST].includes(ms) ? ms / 100 : ms)) as typeof setTimeout;
const wait = (ms: number): Promise<void> => new Promise((resolve) => timer(resolve, ms));

const FEEDS = { tags: { id: 'tags', scope: tableScope(pgTable('tags', { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'whole', permissions: ['tags.read'] } };
const grants = { member: { 'tags.read': ['tenant'] as const } };
const step = requesterStep(
	{ resolve: async (facts: { header(name: string): string | undefined }) => ({ requester: { userId: facts.header('authorization') ?? 'nobody' } }) },
	createGrantResolver({ source: 'config', grants, defaultRole: 'member', tenants: false }),
);
const route = feedRoutes({ feeds: FEEDS, settings: { electricUrl: 'http://electric.test', electricSecret: undefined, electricInsecure: 'true' } }, step);

const ROW = '{"key":"1","value":{"id":"1","name":"one"},"headers":{"operation":"insert"}}';
const HEADERS = { 'content-type': 'application/json', 'electric-handle': 'h1', 'electric-offset': '1_0', 'electric-schema': '{}', 'electric-up-to-date': '', 'electric-cursor': '1' };
const answer = (body: BodyInit): Response => new Response(body, { headers: HEADERS });
const loaded = (): Response => answer(`[${ROW},{"headers":{"control":"up-to-date"}}]`);
const never = new Promise<never>(() => {});

/** The feeds Electric is making, and those it has made, by their rule. */
const making = new Map<string, boolean>();
const askedElectric: string[] = [];
/** Until somebody was forgotten. A quick feed is made then, and not after some milliseconds: a slow machine asks later than that. */
let somebodyForgotten = (): void => {};
const forgotten = new Promise<void>((resolve) => (somebodyForgotten = resolve));
/** A big table's feed, until Electric has made it: whoever asks waits for that. Null for a quick one, whose askers it forgets. */
let bigTable: Promise<void> | null = null;
async function electric(url: URL): Promise<Response> {
	const rule = url.searchParams.get('where')!;
	const made = making.get(rule);
	if (bigTable !== null) {
		askedElectric.push('a big table');
		await bigTable;
		return loaded();
	}
	askedElectric.push(made === undefined ? 'makes it' : made ? 'answered' : 'forgotten');
	if (made === undefined) {
		making.set(rule, false);
		// It goes on when whoever asked has left.
		await forgotten.then(() => making.set(rule, true));
	} else if (!made) {
		somebodyForgotten();
		return never;
	}
	return loaded();
}

/** What stands between the page and Electric: the app, a server that says nothing, or one whose answer begins and goes on for long. */
let server: 'the app' | 'silent' | 'slow' = 'the app';
let toServer = 0;
/** The questions the silent server had that the page has ended. */
let ended = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const request = new Request(new URL(input instanceof Request ? input.url : String(input), 'https://app.test'), init);
	const url = new URL(request.url);
	const left = new Promise<never>((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
	left.catch(() => {});
	if (url.searchParams.get('live') === 'true') return left;
	if (url.host === 'electric.test') return Promise.race([left, electric(url)]);
	if (!url.pathname.endsWith('/shape')) return Response.json({ items: [], page: 1, pageCount: 1, total: 0, pageSize: 50, nextCursor: null });
	toServer += 1;
	if (server === 'silent') return left.finally(() => void (ended += 1));
	if (server === 'slow') {
		const text = new TextEncoder();
		return answer(
			new ReadableStream({
				async start(body) {
					body.enqueue(text.encode(`[${ROW},`));
					await wait((LOST / 100) * 1.3);
					if (request.signal.aborted) return body.error(request.signal.reason);
					body.enqueue(text.encode('{"headers":{"control":"up-to-date"}}]'));
					body.close();
				},
			}),
		);
	}
	url.pathname = url.pathname.replace('/api', '');
	return Promise.race([left, Promise.resolve(route.fetch(new Request(url, request)))]);
}) as typeof fetch;

const { Session, setSession, tagCollection, useFeedProblem } = await import('../apps/frontend/src/generated/index');
const { useFeedLoading } = await import('../apps/frontend/src/generated/sync/live');
const auth = await import('../consumer/auth');
const { createElement: h, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { useLiveQuery } = await import('@tanstack/react-db');

function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}
let seen: string[] = [];
function Page(): null {
	const { data } = useLiveQuery((q) => q.from({ row: tagCollection }));
	const problem = useFeedProblem('tags');
	const loading = useFeedLoading('tags');
	const now = `${data.length} rows, ${problem?.reason ?? (loading ? 'loading' : 'fine')}`;
	if (seen.at(-1) !== now) seen.push(now);
	return null;
}
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 250 && !holds(); i += 1) await wait(10);
	if (!holds()) throw new Error(`never: ${what}. The page said: ${seen.join('; ')}`);
}
const mounted = createRoot(page.document.createElement('div') as unknown as Element);
const draw = (who: string): void => mounted.render(h(StrictMode, null, h(Session, { of: who }, h(Page))));
/** The page of somebody new, over this server. */
function open(who: string, over: typeof server): void {
	seen = [];
	toServer = 0;
	askedElectric.length = 0;
	server = over;
	auth.signIn(who);
	draw(who);
}

// ---- Asked for, let go of, asked for again.
setSession(null);
open('ada', 'the app');
await until('the first question at Electric', () => askedElectric.length === 1);
mounted.render(null);
await until('nobody to read the feed', () => tagCollection.subscriberCount === 0);
await tagCollection.cleanup();
draw('ada');
await until('the rows, though Electric forgot who asked', () => seen.at(-1) === '1 rows, fine');
same('what Electric was asked', askedElectric.slice(0, 3), ['makes it', 'forgotten', 'answered']);
same('what the page said of it', seen.filter((now) => now.includes('unavailable')), []);

// ---- A big table: the app asks a second time, that takes long as well, and the page waits until the rows are there.
bigTable = wait((LATE / 100) * 1.5);
open('bea', 'the app');
await until('the page to say that it takes long', () => seen.at(-1) === '0 rows, unavailable');
same('the questions by then, of the page and of the app', [toServer, askedElectric.length], [1, 2]);
await until('the rows of a big table', () => seen.at(-1) === '1 rows, fine');
same('the questions for them', [toServer, askedElectric.length], [1, 2]);
bigTable = null;

// ---- A server that says nothing: the page says so, still waits, and asks anew.
open('ben', 'silent');
await until('the page to say so', () => seen.at(-1) === '0 rows, unavailable');
same('the questions by then, and those it has ended', [toServer, ended], [1, 0]);
server = 'the app';
await until('the rows, asked for anew', () => seen.at(-1) === '1 rows, fine');
same('the questions in all', toServer >= 2, true);

// ---- An answer that has begun takes as long as it takes.
open('cam', 'slow');
await until('the rows of a long answer', () => seen.at(-1) === '1 rows, fine');
same('the questions for it', toServer, 1);
same('what the page said meanwhile', seen.filter((now) => now.includes('unavailable')), []);

console.log('feed late OK: a question that is lost is asked again, and the page says so when it lasts; an answer that has begun is never cut');
process.exit(0);
