/**
 * The Back button, after somebody else has signed in. The browser may bring a page back as it was when it was left: it holds
 * no row then, and asks for its rows with the sign-in of now. Or it loads the page anew and answers its requests from what it
 * kept on disk: so it is told to keep nothing.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One contact each, over REST, and one account each, by its feed. */
const kept: string[] = [];
let asked = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(input), 'http://app.test');
	const who = new Headers(init?.headers).get('authorization') ?? '';
	asked += 1;
	if (url.pathname.endsWith('/sync/shape')) {
		if (url.searchParams.get('live') === 'true') return new Promise<never>((_, no) => init?.signal?.addEventListener('abort', () => no(new DOMException('aborted', 'AbortError'))));
		const first = url.searchParams.get('offset') === '-1' && url.searchParams.get('feed') === 'accounts';
		const row = { key: who, value: { id: `${who}-account`, name: who }, headers: { operation: 'insert' } };
		return Response.json([...(first ? [row] : []), { headers: { control: 'up-to-date' } }], {
			headers: { 'electric-handle': `h-${who}`, 'electric-offset': '1_0', 'electric-schema': '{}', 'electric-up-to-date': '' },
		});
	}
	if (init?.cache !== 'no-store') kept.push(`${init?.method} ${url.pathname}`);
	return Response.json({ items: [{ id: `${who}-contact`, name: who, email: who }], page: 1, pageCount: 1, total: 1, pageSize: 50, nextCursor: null });
}) as typeof fetch;

const { accountCollection, contactCollection, queryClient, Session, setSession, useContactList } = await import('../apps/frontend/src/generated/index');
const { currentSession } = await import('../apps/frontend/src/generated/session');
const auth = await import('../consumer/auth');
const { createElement: h, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClientProvider } = await import('@tanstack/react-query');
const { useLiveQuery } = await import('@tanstack/react-db');

const root = page.document.createElement('div');
const drawn = (): string => root.textContent;
function Rows(): ReturnType<typeof h> {
	const contacts = useContactList().data.map((row) => row.id);
	const accounts = useLiveQuery((q) => q.from({ account: accountCollection })).data.map((row) => row.id);
	const [first] = useState(() => auth.getAuthorizationHeader());
	return h('p', null, `${[...contacts, ...accounts].join(' ')} by ${first}`);
}
const holds = (): string => [...contactCollection.keys(), ...accountCollection.keys()].join(' ');
async function until(what: string, is: string, got: () => string): Promise<void> {
	for (let i = 0; i < 200 && got() !== is; i += 1) await wait(10);
	if (got() !== is) throw new Error(`${what}: expected ${JSON.stringify(is)}, got ${JSON.stringify(got())}`);
}
function same(what: string, got: unknown, is: unknown): void {
	if (got !== is) throw new Error(`${what}: expected ${JSON.stringify(is)}, got ${JSON.stringify(got)}`);
}
/** The browser says that the page is left or shown, and whether it is to be, or was, frozen. */
async function says(event: 'pagehide' | 'pageshow', persisted: boolean): Promise<void> {
	page.dispatchEvent(Object.assign(new page.Event(event), { persisted }));
	// What the browser still lets a page finish before it freezes it.
	await Promise.resolve();
	await Promise.resolve();
}

const other = page.document.createElement('div');
const root2 = createRoot(other as unknown as Element);
auth.signIn('ada');
createRoot(root as unknown as Element).render(h(QueryClientProvider, { client: queryClient }, h(Session, { of: 'ada' }, h(Rows))));
await until('ada reads', 'ada-contact ada-account by ada', drawn);

// ---- Left for good, it isn't brought back, and nothing need go.
await says('pagehide', false);
same('a page that is left for good', drawn(), 'ada-contact ada-account by ada');

// ---- Frozen, with no row on it or in it, and nothing its components kept.
await says('pagehide', true);
same('what a frozen page shows', drawn(), '');
same('what a frozen page holds', holds(), '');
// The browser lets it go on for a moment, and what is answered then would be there when it is back.
asked = 0;
await wait(60);
same('what a page asks for as it is frozen', asked, 0);
same('what a frozen page holds after a moment', holds(), '');

// ---- Back again, and bo has signed in.
auth.signIn('bo');
await says('pageshow', true);
await until('the page that came back', 'bo-contact bo-account by bo', drawn);
same('whose the page says it is, until the app says another', currentSession(), 'ada');

// ---- An app that says itself who it is, as soon as the page is back or just after, is the one that is heard: nobody, too.
for (const who of ['bo', null, 'cy']) {
	auth.signIn('ada');
	setSession('ada');
	page.addEventListener('pageshow', () => setSession(who), { once: true });
	await says('pagehide', true);
	await says('pageshow', true);
	same(`whose the page is when the app says ${who}`, currentSession(), who);
	setSession('ada');
	await says('pagehide', true);
	setSession(who);
	await says('pageshow', true);
	same(`whose the page is when the app said ${who} before it was back`, currentSession(), who);
}

same('requests the browser may keep the answers of', kept.join(', '), '');
// ---- Nobody is signed in when it is back, and the app says so: what may be read without a sign-in is asked for, and no more.
root2.render(h(QueryClientProvider, { client: queryClient }, h(Rows)));
auth.signIn('ada');
setSession('ada');
await until('ada reads', 'ada-contact ada-account by ada', () => other.textContent.replace(/by .*/, 'by ada'));
page.addEventListener('pageshow', () => (auth.signIn('anyone'), setSession(null)), { once: true });
await says('pagehide', true);
await says('pageshow', true);
await until('nobody', 'anyone-contact', holds);
await wait(60);
same('nobody, after a moment', holds(), 'anyone-contact');
console.log('page back OK: a page that is brought back holds nobody else’s rows, and no answer is kept on disk');
process.exit(0);
