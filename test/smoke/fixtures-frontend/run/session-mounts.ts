/**
 * `<Session>` where an app may put it: on a page a server rendered, under a Suspense boundary, and more than once.
 *
 * Run with `server` it is that server: it prints the page as rendered for two people, one after the other.
 */
import { spawnSync } from 'node:child_process';
import { Window } from 'happy-dom';

const isServer = process.argv.includes('server');
const page = new Window({ url: 'http://app.test/' });
if (!isServer) {
	for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
		Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
	}
	Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
}
const warned: string[] = [];
console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(' '));
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Who asked for what. Every row says who it is for. */
const asked: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(input), 'http://app.test');
	const who = new Headers(init?.headers).get('authorization') ?? '';
	asked.push(`${who} ${url.pathname}${url.searchParams.get('feed') ?? ''}${url.searchParams.get('live') === 'true' ? ' waits' : ''}`);
	const row = { id: '1', name: who, email: who };
	if (!url.pathname.endsWith('/sync/shape')) return Response.json({ items: [row], page: 1, pageCount: 1, total: 1, pageSize: 50, nextCursor: null });
	if (url.searchParams.get('live') === 'true') return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
	return Response.json([{ key: '1', value: row, headers: { operation: 'insert' } }, { headers: { control: 'up-to-date' } }], {
		headers: { 'electric-handle': `h ${who}`, 'electric-offset': '1_0', 'electric-schema': '{}', 'electric-up-to-date': '' },
	});
}) as typeof fetch;

const { contactCollection, createResolvers, hydrateResolverCache, queryClient, Session, setSession, tagCollection, useContactList, useTagList } = await import('../apps/frontend/src/generated/index');
const { createLookups } = await import('../apps/frontend/src/generated/store/lookups');
const { currentSession, sessionNumber } = await import('../apps/frontend/src/generated/session');
const auth = await import('../consumer/auth');
const { createElement: h, Suspense, use, useEffect, useState } = await import('react');
const { QueryClientProvider } = await import('@tanstack/react-query');

function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}

// ---- The page: a list over REST and one from a feed, a field somebody writes in, and a part that may have to wait.
function Lists(): ReturnType<typeof h> {
	return h('p', null, JSON.stringify([useContactList().data, useTagList().data].map((rows) => rows.map((row) => row.name))));
}
const mounts: string[] = [];
let write = (_text: string): void => {};
let partWaits: ((promise: Promise<void> | null) => void) | undefined;
function Part(): ReturnType<typeof h> | null {
	const [promise, set] = useState<Promise<void> | null>(null);
	partWaits = set;
	if (promise) use(promise);
	return null;
}
function Page({ of }: { of: string }): ReturnType<typeof h> {
	const [draft, setDraft] = useState('');
	write = setDraft;
	useEffect(() => void mounts.push(of), [of]);
	return h('section', { id: 'page' }, h('b', null, `draft: ${draft}`), h(Suspense, { fallback: h('i', null, 'the lists wait') }, h(Lists)), h(Part));
}
const app = (of: string): ReturnType<typeof h> => h(QueryClientProvider, { client: queryClient }, h(Session, { of }, h(Page, { of })));

if (isServer) {
	const { renderToString } = await import('react-dom/server');
	auth.signIn('ada');
	setSession('ada'); // Says nothing here: the next reader's page is rendered by the same modules.
	const ada = renderToString(app('ada'));
	await wait(20);
	auth.signIn('bo');
	const bo = renderToString(app('bo'));
	const rows = [contactCollection.size, tagCollection.size];
	const asks = [...asked];
	// An app may fill these itself: what comes is for whoever asked, and is not kept.
	const lookups = createLookups();
	await Promise.all([hydrateResolverCache(), lookups.hydrate()]);
	const held = [...rows, lookups.current, createResolvers().contact('1')?.name ?? 'nobody'];
	console.log(JSON.stringify({ ada, bo, asked: asks, held, session: currentSession() }));
	process.exit(0);
}

const { createRoot, hydrateRoot } = await import('react-dom/client');
const ROWS = (who: string): string => JSON.stringify([[who], [who]]);
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 300; i += 1) {
		if (holds()) return;
		await wait(10);
	}
	throw new Error(`never: ${what}\n${box.innerHTML}\n${asked.join('\n')}`);
}
const newBox = (): Element => page.document.body.appendChild(page.document.createElement('div')) as unknown as Element;
let box = newBox();
/** Every text the page had, one after the other. */
let texts: string[] = [];
const watch = new page.MutationObserver(() => void texts.push(box.textContent ?? ''));
watch.observe(page.document.body as never, { childList: true, characterData: true, subtree: true });

// ---- A page a server rendered: it holds no rows, of nobody, and is taken over as it is.
const server = spawnSync(process.execPath, [...process.execArgv, import.meta.path, 'server'], { encoding: 'utf8' });
if (server.status !== 0) throw new Error(`the server: ${server.stderr}`);
const sent = JSON.parse(server.stdout.trim().split('\n').pop()!) as { ada: string; bo: string; asked: string[]; held: unknown[]; session: string | null };
same('whose page the server holds', sent.session, null);
same('what a server renders for bo after ada', sent.bo.includes('ada'), false);
same('what rendering has the server ask for, and what it holds', [sent.asked, sent.held], [[], [0, 0, null, 'nobody']]);
same('what is inside is there already', sent.ada.includes('draft: '), true);
box.innerHTML = sent.ada;
const section = box.querySelector('#page');
const recovered: string[] = [];
auth.signIn('ada');
let root = hydrateRoot(box, app('ada'), { onRecoverableError: (error) => void recovered.push(String(error)) });
await until("ada's rows, on the page the server sent", () => (box.textContent ?? '').includes(ROWS('ada')));
same('the page is the one the server sent', [box.querySelector('#page') === section, mounts], [true, ['ada']]);
// The library's lists have nothing to say on a server, so React renders them here.
same('what React had to mend', recovered.filter((error) => !/getServerSnapshot|server could not finish/i.test(error)), []);

// ---- Under Suspense: while a part of the page loads, React hides the rest, and the page is ada's all the same.
root.unmount();
await until('nobody', () => currentSession() === null);
box = newBox();
root = createRoot(box);
const hidden = (of: string): ReturnType<typeof h> => h(Suspense, { fallback: h('i', null, 'the page waits') }, app(of));
root.render(hidden('ada'));
await until("ada's page", () => (box.textContent ?? '').includes(ROWS('ada')));
write('of ada');
await until("ada's draft", () => (box.textContent ?? '').includes('draft: of ada'));
let session = sessionNumber();
let before = asked.length;
let gone = 0;
const watching = [contactCollection, tagCollection].map((rows) => rows.subscribeChanges((changes) => void (gone += changes.filter((change) => change.type === 'delete').length)));
let loaded = (): void => {};
partWaits!(new Promise((resolve) => (loaded = resolve)));
await until('the page is hidden', () => (box.textContent ?? '').includes('the page waits'));
await wait(30);
same('while the page is hidden', [currentSession(), sessionNumber() - session, gone, asked.length - before], ['ada', 0, 0, 0]);
loaded();
await until('the page is back', () => !(box.textContent ?? '').includes('the page waits'));
await wait(10);
same('once it is back', [currentSession(), sessionNumber() - session, gone, (box.textContent ?? '').includes('draft: of ada')], ['ada', 0, 0, true]);
// The person changes while it is hidden.
partWaits!(new Promise(() => {}));
await until('the page is hidden again', () => (box.textContent ?? '').includes('the page waits'));
auth.signIn('bo');
root.render(hidden('bo'));
await until("bo's page", () => (box.textContent ?? '').includes(ROWS('bo')));
texts = texts.slice(texts.findLastIndex((text) => text.includes('ada')) + 1);
same("the page, once it is bo's", [box.textContent!.includes('ada'), box.textContent!.includes('draft: of'), texts.length > 0], [false, false, true]);
for (const watched of watching) watched.unsubscribe();
// An app that says it itself as well, in one go with what it gives <Session>: React never renders the page empty between.
root.render(hidden('ada'));
auth.signIn('ada');
await until("ada's page, before the two at once", () => (box.textContent ?? '').includes(ROWS('ada')));
write('of ada once more');
await until("ada's second draft", () => (box.textContent ?? '').includes('draft: of ada once more'));
auth.signIn('bo');
setSession('bo');
root.render(hidden('bo'));
await until("bo's page, said twice", () => (box.textContent ?? '').includes(ROWS('bo')));
same("the form, once it is bo's", box.textContent!.includes('draft: of'), false);
root.unmount();
await until('nobody again', () => currentSession() === null);

// ---- Two on one page.
box = newBox();
root = createRoot(box);
const two = (left: string | null, right: string | null): ReturnType<typeof h> => h('div', null, h('div', { key: 'left' }, left && app(left)), h('div', { key: 'right' }, right && app(right)));
const shown = (who: string): number => (box.textContent ?? '').split(ROWS(who)).length - 1;
session = sessionNumber();
auth.signIn('ada');
root.render(two('ada', 'ada'));
await until('ada twice', () => shown('ada') === 2);
same('one session for both', sessionNumber() - session, 1);
before = asked.length;
root.render(two('ada', null)); // The right one said it: the left one was there as well.
await wait(30);
same('one is left', [currentSession(), sessionNumber() - session, shown('ada'), asked.length - before], ['ada', 1, 1, 0]);
root.render(two(null, 'ada')); // One goes as another comes, as on a change of route.
await wait(30);
same('the other in its place', [currentSession(), sessionNumber() - session, shown('ada')], ['ada', 1, 1]);
root.render(two('ada', 'ada'));
await until('ada twice again', () => shown('ada') === 2);
auth.signIn('bo');
root.render(two('bo', 'bo'));
await until('bo twice', () => shown('bo') === 2);
same('one change for both', [sessionNumber() - session, box.textContent!.includes('ada')], [2, false]);
root.render(two('bo', null));
await wait(30);
same('one is left of the two that changed', [currentSession(), shown('bo')], ['bo', 1]);
root.render(two(null, null));
await until('nobody at the end', () => currentSession() === null);
same('the rows then', [contactCollection.size, tagCollection.size], [0, 0]);

// ---- One leaves after the app has said somebody else itself: that stands.
auth.signIn('ada');
root.render(two('ada', null));
await until("ada's page once more", () => shown('ada') === 1);
auth.signIn('cy');
setSession('cy');
same('<Session> of somebody else, meanwhile', (await wait(10), box.textContent), '');
root.render(two(null, null));
await wait(30);
same('whose page it is', currentSession(), 'cy');

same('what the page warned of', warned, []);
console.log('session mounts OK: a page a server rendered is taken over as it is, a hidden one stays its reader\'s, and two <Session>s are one session');
process.exit(0);
