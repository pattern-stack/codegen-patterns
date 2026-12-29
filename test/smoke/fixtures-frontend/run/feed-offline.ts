/**
 * A page that loses its connection and gets it back, as a phone does in a lift: the emitted live collection with the real packages,
 * over a fake server. The library asks again after a pause that grows to half a minute; the page mustn't wait it out. And a page whose
 * server is on the same machine, which is there while the browser says that it is offline.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'https://app.test/' });
let onLine = false;
Object.defineProperty(page.navigator, 'onLine', { get: () => onLine, configurable: true });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
/** How many wait to hear that the browser is online. */
const listening = new Set<unknown>();
const [add, remove] = [page.addEventListener.bind(page), page.removeEventListener.bind(page)];
page.addEventListener = ((event: string, heard: never) => {
	// The query client listens all the time; what is counted is what comes while the page is offline.
	if (event === 'online' && !onLine) listening.add(heard);
	add(event as never, heard);
}) as typeof page.addEventListener;
page.removeEventListener = ((event: string, heard: never) => {
	listening.delete(heard);
	remove(event as never, heard);
}) as typeof page.removeEventListener;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// The library waits a random part of 1 s, 2 s, 4 s … before it asks again. Here nearly all of it.
Math.random = () => 0.95;

// ---- The server: one feed, whose changes come one after the other.
const names = ['one'];
let asked = 0;
/** The server is on the same machine as the browser: no network is needed. */
let here = true;
/** What ends the request that waits: its connection, or a change. */
let cut = (): void => {};
let changed = (): void => {};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : String(input), 'http://app.test');
	if (!url.pathname.endsWith('/shape')) return Response.json({ items: [], page: 1, pageCount: 1, total: 0, pageSize: 50, nextCursor: null });
	asked += 1;
	if (!onLine && !here) throw new TypeError('Failed to fetch');
	const from = Math.max(0, Number(url.searchParams.get('offset')!.split('_')[0]));
	const live = url.searchParams.get('live') === 'true';
	if (live && from === names.length) {
		await new Promise<void>((resolve, reject) => {
			cut = () => reject(new TypeError('Failed to fetch'));
			changed = resolve;
			init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
		});
	}
	const rows = names.slice(from).map((name, i) => ({ key: String(from + i), value: { id: String(from + i), name }, headers: { operation: 'insert' } }));
	return Response.json([...rows, { headers: { control: 'up-to-date' } }], {
		headers: { 'electric-handle': 'h1', 'electric-offset': `${names.length}_0`, 'electric-schema': '{}', ...(live && { 'electric-cursor': '1' }) },
	});
}) as typeof fetch;

// ---- The page. Imported after the globals above: a collection reads `window` as it is made.
const { createElement: h } = await import('react');
const { createRoot } = await import('react-dom/client');
const { useLiveQuery } = await import('@tanstack/react-db');
(await import('../apps/frontend/src/generated/session')).setSession('ada');
const { accountCollection } = await import('../apps/frontend/src/generated/collections/account');
const { useFeedProblem } = await import('../apps/frontend/src/generated/sync/live');

let shown = '';
function Accounts(): null {
	const { data } = useLiveQuery((q) => q.from({ account: accountCollection }));
	shown = `${data.map((row) => row.name).sort().join(' ') || 'no rows'}; ${useFeedProblem('accounts')?.reason ?? 'no problem'}`;
	return null;
}
const app = createRoot(page.document.createElement('div') as unknown as Element);
app.render(h(Accounts));
async function until(what: string, expected: string, ms: number): Promise<void> {
	const began = Date.now();
	while (shown !== expected && Date.now() - began < ms) await wait(10);
	if (shown !== expected) throw new Error(`${what}: the page should show '${expected}' within ${ms} ms, and shows '${shown}'`);
}

const goes = (state: 'online' | 'offline'): void => {
	onLine = state === 'online';
	page.dispatchEvent(new page.Event(state));
};

// Offline from the start, with the server on this machine: the page has its rows, and hears of changes.
await until('a page opened offline, its server on the same machine', 'one; no problem', 5_000);
names.push('two');
changed();
await until('a change there', 'one two; no problem', 3_000);
goes('online');

// The network goes, and the server with it. The request that waits only hangs: nobody ends it but the page.
here = false;
goes('offline');
await until('offline, the page keeps its rows and says that they may be old', 'one two; unavailable', 3_000);
const before = asked;
names.push('three');
// Long enough for the library to have come to a pause of several seconds, had it been let.
await wait(4_000);
if (asked - before > 1) throw new Error(`a page that knows it is offline asked ${asked - before} times in 4 seconds`);
goes('online');
await until('online again', 'one three two; no problem', 300);

// Closed while it is offline: nothing is asked when the connection is back.
onLine = false;
cut();
await until('offline once more, the request cut', 'one three two; unavailable', 3_000);
app.unmount();
await accountCollection.cleanup();
await wait(20);
if (listening.size > 0) throw new Error('a feed that was closed while offline still waits to be online');
const closed = asked;
goes('online');
await wait(100);
if (asked !== closed) throw new Error('a feed that was closed while offline was asked for again');

console.log('feed offline OK: a page keeps its rows while offline, says that they may be old, and is right again as soon as it is online; a server on the same machine is heard all along');
process.exit(0);
