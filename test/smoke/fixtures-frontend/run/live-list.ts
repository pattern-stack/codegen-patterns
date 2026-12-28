/**
 * The generated list of a live entity (`account`, `sync: electric`) while OTHERS write: the real packages, over a fake server.
 *
 * The list is a page that the server sorted and counted, asked for over REST and shown with the feed's rows. So a row somebody
 * else adds has to have the page asked for again: without that, the feed has it and no open list shows it. Nothing here writes
 * through the page's own hooks, since those ask again by themselves (`write-hooks.ts`).
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the list hook's pause between two requests, so that one it held back is counted as well. */
const settled = (): Promise<void> => wait(650);

interface Row {
	id: string;
	name: string;
}

// ---- The server: lists sorted by name, and one feed that hands out each change once.
const rows = new Map<string, Row>();
const changes: { operation: 'insert' | 'update' | 'delete'; value: Row }[] = [];
let moved = (): void => {};
let lists = 0;
let atOnce = 0;
let mostAtOnce = 0;
/** How long a list takes; its rows are those from before it. */
let listTakes = 0;
let feedOpens: Promise<void> = Promise.resolve();

function change(operation: 'insert' | 'update' | 'delete', id: string, name = id): void {
	if (operation === 'delete') rows.delete(id);
	else rows.set(id, { id, name });
	changes.push({ operation, value: { id, name } });
	moved();
}
async function feed(url: URL, signal: AbortSignal | null | undefined): Promise<Response> {
	const from = Math.max(0, Number(url.searchParams.get('offset')?.split('_')[0] ?? -1));
	if (from === 0) await feedOpens;
	if (from === changes.length && from > 0) {
		await new Promise<void>((resolve, reject) => {
			moved = resolve;
			signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
		});
	}
	const messages = changes.slice(from).map(({ operation, value }) => ({ key: value.id, value, headers: { operation } }));
	return Response.json([...messages, { headers: { control: 'up-to-date' } }], {
		headers: {
			'electric-handle': 'feed-1',
			'electric-offset': `${changes.length}_0`,
			'electric-cursor': String(changes.length),
			'electric-schema': JSON.stringify({ id: { type: 'uuid' }, name: { type: 'text' } }),
		},
	});
}
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : String(input), 'http://app.test');
	if (url.pathname.endsWith('/shape')) return feed(url, init?.signal);
	lists += 1;
	atOnce += 1;
	mostAtOnce = Math.max(mostAtOnce, atOnce);
	const [number, size] = [Number(url.searchParams.get('page') ?? 1), Number(url.searchParams.get('pageSize') ?? 50)];
	const sorted = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
	await wait(listTakes);
	atOnce -= 1;
	return Response.json({ items: sorted.slice((number - 1) * size, number * size), page: number, pageCount: Math.max(1, Math.ceil(sorted.length / size)), total: sorted.length, pageSize: size, nextCursor: null });
}) as typeof fetch;

// ---- The page. Imported after the globals above: a collection reads `window` as it is made.
const { createElement: h } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
(await import('../apps/frontend/src/generated/session')).setSession('ada');
const { useAccountList } = await import('../apps/frontend/src/generated/entities/account');

let shown = '';
function List({ enabled = true }: { enabled?: boolean }): null {
	const list = useAccountList({ pageSize: 3, enabled });
	shown = `${list.data.map((row) => row.name).join(' ')} of ${list.total}`;
	return null;
}
const root = createRoot(page.document.createElement('div') as unknown as Element);
const client = new QueryClient();
const draw = (list: ReturnType<typeof h> | null): void => root.render(h(QueryClientProvider, { client }, list));
async function shows(when: string, expected: string): Promise<void> {
	for (let i = 0; i < 200 && shown !== expected; i += 1) await wait(10);
	if (shown !== expected) throw new Error(`${when}: the list should show '${expected}', and shows '${shown}'`);
}
function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}

// ---- A row that came between the list's answer and the feed's first rows.
change('insert', 'b');
let open = (): void => {};
feedOpens = new Promise((resolve) => (open = resolve));
draw(h(List));
for (let i = 0; i < 100 && lists === 0; i += 1) await wait(10);
await wait(20);
change('insert', 'd');
open();
await shows('a row added while the page was loading', 'b d of 2');
same('the lists asked for by then', lists, 2);

// ---- Others add, rename and delete: the page has the rows, the order and the count the server has.
change('insert', 'c');
await shows('somebody else added a row', 'b c d of 3');
change('insert', 'a');
await shows('one that belongs before them, on a page of three', 'a b c of 4');
change('update', 'b', 'z');
await shows('one renamed, so it is on the next page', 'a c d of 4');
change('delete', 'a');
await shows('one deleted, so the page has room', 'c d z of 3');
await settled();
const quiet = lists;
for (let i = 0; i < 3; i += 1) {
	// A request that waited its time out: Electric's answer has no row, only that the feed is up to date.
	moved();
	await wait(40);
}
await settled();
same('lists asked for while nothing changes', lists - quiet, 0);

// ---- Many changes at once don't become as many requests.
await settled();
listTakes = 40;
mostAtOnce = 0;
const before = lists;
for (let i = 0; i < 20; i += 1) {
	change('insert', `e${String(i).padStart(2, '0')}`);
	await wait(5);
}
await shows('twenty added, one after the other', 'c d e00 of 23');
same('no two of its lists under way at once', mostAtOnce, 1);
if (lists - before > 2) throw new Error(`twenty changes in some 100 ms were ${lists - before} lists`);
listTakes = 0;

// ---- A list that nobody looked at meanwhile, drawn again: not the page it had.
draw(null);
await wait(20);
change('insert', '0');
await wait(50);
draw(h(List));
await shows('a list drawn again after a change', '0 c d of 24');

// ---- A list that is switched off asks for nothing.
draw(h(List, { enabled: false, key: 'off' }));
await settled();
const off = lists;
change('insert', '1');
await settled();
same('lists asked for by one that is switched off', lists - off, 0);

// ---- A page that opens asks for its list once: the feed's first load, all of its rows, is no change.
draw(null);
await wait(20);
const { accountCollection } = await import('../apps/frontend/src/generated/collections/account');
await accountCollection.cleanup();
client.clear();
const opened = lists;
draw(h(List, { key: 'opened' }));
await shows('a page that opens', '0 1 c of 25');
for (let i = 0; i < 100 && accountCollection.size !== rows.size; i += 1) await wait(10);
await settled();
same('the lists asked for as it opened', lists - opened, 1);

// ---- A tab in the background asks for nothing, and is right again once it is looked at.
function look(visibilityState: 'hidden' | 'visible'): void {
	Object.defineProperty(page.document, 'visibilityState', { value: visibilityState, configurable: true });
	Object.defineProperty(page.document, 'hidden', { value: visibilityState === 'hidden', configurable: true });
	page.document.dispatchEvent(new page.Event('visibilitychange', { bubbles: true }));
}
look('hidden');
await settled();
const unseen = lists;
for (const id of ['x1', 'x2', 'x3']) {
	change('insert', id, `00${id}`);
	await wait(30);
}
await settled();
same('lists asked for by a tab in the background', lists - unseen, 0);
look('visible');
await shows('a tab that is looked at again', '0 00x1 00x2 of 28');

root.unmount();
console.log('live list OK: what others add, rename and delete is on an open page, in the server’s order and count, and many changes are few requests');
process.exit(0);
