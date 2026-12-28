/**
 * What stands beside `<Session>` and reads the same rows as what is inside. A hook puts what REST answered into the entity's
 * collection once the page is drawn: by then the session may be the next person's, and the collection with it. The next person here may read none of these rows, so one that is put in would stay for good.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Contacts over REST: one in the list, and any by its id. `bo` may read none. */
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(input), 'http://app.test');
	const who = new Headers(init?.headers).get('authorization') ?? '';
	if (who === 'bo') return Response.json({ message: 'no' }, { status: 403 });
	const id = url.pathname.split('/').at(-1)!;
	const row = (own: string) => ({ id: own, name: who, email: who });
	if (id === 'contacts') return Response.json({ items: [row(`${who}-1`)], page: 1, pageCount: 1, total: 1, pageSize: 50, nextCursor: null });
	// After the list: the collection drops what it was given before its own rows came.
	await wait(20);
	return Response.json(row(id));
}) as typeof fetch;

const { contactCollection, queryClient, Session, setSession, useContact, useContactList } = await import('../apps/frontend/src/generated/index');
const auth = await import('../consumer/auth');
const { createElement: h, StrictMode, useLayoutEffect } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClientProvider } = await import('@tanstack/react-query');
const { useLiveQuery } = await import('@tanstack/react-db');

type Drawn = ReturnType<typeof h> | null;
function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 300 && !holds(); i += 1) await wait(10);
	if (!holds()) throw new Error(`never: ${what}; held: ${held()}`);
}
const held = (): string => [...contactCollection.keys()].sort().join(' ');

/** Every set of rows that was drawn inside, since it was last emptied. */
let drawn: string[] = [];
function Inside(): Drawn {
	const { data } = useLiveQuery((q) => q.from({ contact: contactCollection }));
	drawn.push(data.map((row) => row.id).sort().join(' '));
	return null;
}
const List = (): Drawn => (useContactList(), null);
// Not in the list: it is in the collection only if the hook puts it there.
const One = (): Drawn => (useContact('far'), null);
let drawnNow: (() => void) | undefined;
/** Runs `drawnNow` after the page is drawn and before what the hooks do then. */
function Between({ on }: { on: string }): Drawn {
	useLayoutEffect(() => void queueMicrotask(() => drawnNow?.()), [on]);
	return null;
}

const root = createRoot(page.document.createElement('div') as unknown as Element);
const show = (of: string, beside: Drawn): void =>
	root.render(h(StrictMode, null, h(QueryClientProvider, { client: queryClient }, beside, h(Session, { of }, h(Inside)))));
/** Nothing of ada's is there once the page is bo's: not now, and not after the hooks have asked again. */
async function isBos(what: string): Promise<void> {
	await wait(60);
	same(`${what}: what the collection holds for bo`, held(), '');
	same(`${what}: what was drawn for bo`, drawn.filter((rows) => rows !== ''), []);
}
async function asAda(beside: Drawn, rows: string): Promise<void> {
	auth.signIn('ada');
	show('ada', beside);
	await until(`ada has ${rows}`, () => held() === rows && drawn.at(-1) === rows);
	drawn = [];
}

// ---- What is beside is made anew with the person, or comes only with the next one. It is drawn first with what was asked for before.
for (const [name, part, rows] of [['a list', List, 'ada-1'], ['a record', One, 'ada-1 far']] as const) {
	await asAda(h(part, { key: 'ada' }), rows);
	auth.signIn('bo');
	show('bo', h(part, { key: 'bo' }));
	await isBos(`${name} beside, made anew`);
}

// ---- The session is said from outside the page, after it is drawn and before the hooks put in what came.
await asAda(h(One, { key: 'first' }), 'ada-1 far');
drawnNow = () => {
	auth.signIn('bo');
	setSession('bo');
	drawn = [];
};
show('ada', h('div', null, h(One, { key: 'second' }), h(Between, { on: 'second' })));
await wait(5);
drawnNow = undefined;
await isBos('said between the drawing and what follows it');

// ---- The hooks do put rows in while the session is theirs, one that was there all along too, and for whoever comes back.
show('nobody', h(One));
await wait(20);
await asAda(h(One), 'ada-1 far');
auth.signIn('bo');
show('bo', h(One));
await isBos('a record beside, there all along');
await asAda(h(One), 'ada-1 far');
console.log('session-beside OK: nothing beside <Session> puts the last person’s rows into the next one’s collection');
process.exit(0);
