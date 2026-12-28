/**
 * A deploy that adds a column to a live entity, as an open page lives through it: the emitted hooks with the real packages, on the
 * route an app serves its feeds on (found by `CODEGEN_ROOT`), and an Electric that is made up and answers as the real one was seen to.
 * Until it has looked at its tables anew, which takes up to a minute, it refuses the new column.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'https://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// The library waits a random part of 1 s, 2 s, 4 s … before it asks again. Here, always a small part.
Math.random = () => 0.03;
/** The page's clock, put forward below. */
let later = 0;
const clock = Date.now;
Date.now = () => clock() + later;
const logged: string[] = [];
console.warn = (...args: unknown[]) => void logged.push(args.map(String).join(' '));

const root = process.env.CODEGEN_ROOT;
if (!root) throw new Error('CODEGEN_ROOT must be the repository, for runtime/sync/hono.ts');
const { createGrantResolver } = await import(`${root}/runtime/access/grant-resolver.ts`);
const { tableScope, UNSCOPED } = await import(`${root}/runtime/base-classes/scope-filters.ts`);
const { requesterStep } = await import(`${root}/runtime/http/hono.ts`);
const { feedRoutes } = await import(`${root}/runtime/sync/hono.ts`);
const { pgTable, uuid } = await import(Bun.resolveSync('drizzle-orm/pg-core', root));

const FEEDS = { accounts: { id: 'accounts', scope: tableScope(pgTable('accounts', { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'whole', permissions: ['accounts.read'] } };
const route = feedRoutes(
	{ feeds: FEEDS, settings: { electricUrl: 'http://electric.test', electricSecret: undefined, electricInsecure: 'true' } },
	requesterStep({ resolve: async () => ({ requester: { userId: 'ada' } }) }, createGrantResolver({ source: 'config', grants: { member: { 'accounts.read': ['tenant'] } }, defaultRole: 'member', tenants: false })),
);

// ---- Electric: the feed of before (`h1`), then one that refuses the column, then the feed that replaces it (`h2`).
let knows: 'as before' | 'not the column' | 'the column' = 'as before';
let refused = 0;
let release = (): void => {};
const rowsOf = (handle: string, live: boolean, value: object): Response =>
	new Response(JSON.stringify([{ key: '1', value, headers: { operation: 'insert' } }, { headers: { control: 'up-to-date' } }]), {
		headers: { 'content-type': 'application/json', 'electric-handle': handle, 'electric-offset': '1_0', ...(live && { 'electric-cursor': '1' }), 'electric-schema': '{}' },
	});
function electric(url: URL, signal: AbortSignal | null | undefined): Response | Promise<Response> {
	if (knows === 'not the column') {
		refused += 1;
		return new Response('{"message":"Invalid request","errors":{"columns":["The following columns are not found on the table: notes"]}}', { status: 400 });
	}
	const handle = knows === 'the column' ? 'h2' : 'h1';
	const from = url.searchParams.get('offset')!;
	if (from !== '-1' && url.searchParams.get('handle') !== handle) return new Response('[{"headers":{"control":"must-refetch"}}]', { status: 409, headers: { 'electric-handle': handle } });
	if (from === '-1') return rowsOf(handle, false, { id: '1', name: knows === 'the column' ? 'one, with notes' : 'one' });
	return new Promise((resolve, reject) => {
		release = () => resolve(new Response('restarting', { status: 503 }));
		signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
	});
}
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : String(input), 'http://app.test');
	if (url.host === 'electric.test') return electric(url, init?.signal);
	if (!url.pathname.endsWith('/shape')) return Response.json({ items: [{ id: '1', name: 'one' }], page: 1, pageCount: 1, total: 1, pageSize: 50, nextCursor: null });
	url.pathname = url.pathname.replace('/api', '');
	return route.fetch(new Request(url, init));
}) as typeof fetch;

// ---- The page. Imported after the globals above: a collection reads `window` as it is made.
const { createElement: h } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { useLiveQuery } = await import('@tanstack/react-db');
(await import('../apps/frontend/src/generated/session')).setSession('ada');
const { accountCollection } = await import('../apps/frontend/src/generated/collections/account');
const { useFeedProblem } = await import('../apps/frontend/src/generated/sync/live');

let shown = '';
/** Everything the page has shown, in order. */
const all: string[] = [];
function Accounts(): null {
	const { data } = useLiveQuery((q) => q.from({ account: accountCollection }));
	const problem = useFeedProblem('accounts');
	shown = `${data.map((row) => row.name).join(' ') || 'no rows'}; ${problem?.reason ?? 'no problem'}`;
	if (all.at(-1) !== shown) all.push(shown);
	return null;
}
const app = createRoot(page.document.createElement('div') as unknown as Element);
app.render(h(QueryClientProvider, { client: new QueryClient() }, h(Accounts)));
async function until(what: string, met: () => boolean): Promise<void> {
	for (let i = 0; i < 500 && !met(); i += 1) await wait(10);
	if (!met()) throw new Error(`${what}: the page shows '${shown}', after ${JSON.stringify(all)}`);
}

await until('the page opens', () => shown === 'one; no problem');
all.length = 0;
knows = 'not the column';
release();
await until('Electric is asked again and again', () => refused >= 4);
if (all.length > 0) throw new Error(`in the first minute an open page should show its rows and no problem, and showed ${JSON.stringify(all)}`);

later = 61_000;
await until('after a minute the page says so, and keeps its rows', () => shown === 'one; unavailable');

knows = 'the column';
await until('Electric knows the column', () => shown === 'one, with notes; no problem');
if (all.some((one) => one.startsWith('no rows'))) throw new Error(`the page was without rows at some moment: ${JSON.stringify(all)}`);
const lines = logged.filter((line) => line.includes("doesn't know its table"));
if (lines.length !== 1 || !lines[0]!.includes('notes')) throw new Error(`the server should name the column once, and logged ${JSON.stringify(logged)}`);

app.unmount();
console.log('feed not ready OK: a column that Electric doesn’t know yet takes no row off an open page, which says so after a minute and then has the new rows');
process.exit(0);
