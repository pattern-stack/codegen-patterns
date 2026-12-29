/**
 * Rows read over REST and the entity's own list. The collection asks for the first page, and drops whatever isn't in the
 * answer: a record opened by its id, or a row of the second page, is on no first page and stays all the same while something on
 * the page reads it by a request that answers with it. Then it goes.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The server's contacts, two a page, and what it takes to answer. */
let contacts = ['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => ({ id, name: 'old', email: `${id}@app.test` }));
/** What it answers a record with instead, and how long it takes for the collection's own list, another list and a record. */
let broken = 0;
let refuse = false;
let slow = { list: 0, one: 0, second: 0 };
/** The same, in steps of the promises' queue, for the collection's own list and the other. */
let later = { own: 0, other: 0 };
globalThis.fetch = (async (input: string | URL | Request) => {
	const url = new URL(String(input), 'http://app.test');
	const id = url.pathname.split('/').at(-1)!;
	const ms = id !== 'contacts' ? slow.one : url.searchParams.has('page') ? slow.second : slow.list;
	if (ms >= 0) await wait(ms);
	if (id === 'contacts') {
		if (refuse && url.searchParams.has('page')) return Response.json({ message: 'no' }, { status: 403 });
		for (let step = later[url.searchParams.has('page') ? 'other' : 'own']; step > 0; step -= 1) await undefined;
		const page = Number(url.searchParams.get('page') ?? 1);
		return Response.json({ items: contacts.slice(page * 2 - 2, page * 2), page, pageCount: Math.ceil(contacts.length / 2), total: contacts.length, pageSize: 2, nextCursor: null });
	}
	if (broken) return Response.json({ message: 'broken' }, { status: broken });
	const row = contacts.find((contact) => contact.id === id);
	return row ? Response.json(row) : Response.json({ message: 'none' }, { status: 404 });
}) as typeof fetch;
console.error = () => {};

const { contactCollection, contactKeys, queryClient, Session, useContact, useContactList } = await import('../apps/frontend/src/generated/index');
const { createElement: h } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');

const held = (): string => [...contactCollection.keys()].sort().join(' ');
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !holds(); i += 1) await wait(10);
	if (!holds()) throw new Error(`never: ${what}; held: ${held()}; one: ${one}; list: ${list}`);
}
async function stays(what: string, holds: () => boolean): Promise<void> {
	await until(what, holds);
	await wait(60);
	if (!holds()) throw new Error(`not for long: ${what}; held: ${held()}; one: ${one}; list: ${list}`);
}

let one = '';
let list = '';
const One = ({ id }: { id: string }): null => {
	const { data } = useContact(id);
	one = data ? `${data.id} ${data.name}` : '';
	return null;
};
const Second = (): null => {
	list = useContactList({ page: 2, pageSize: 2 }).data.map((row) => row.id).join(' ');
	return null;
};
const First = (): null => {
	list = useContactList().data.map((row) => row.id).join(' ');
	return null;
};
const root = createRoot(page.document.createElement('div') as unknown as Element);
const show = (of: string, what: ReturnType<typeof h> | null, client = queryClient): void => {
	one = list = '';
	root.render(h(QueryClientProvider, { client }, h(Session, { of }, what)));
};
/** The collection asks for its first page anew, as it does when the window is looked at again. */
const again = (): Promise<void> => queryClient.refetchQueries({ predicate: ({ queryKey }) => queryKey[0] === 'contacts' });

// ---- A record, and the list comes after it.
slow = { list: 40, one: 0, second: 0 };
show('ada', h(One, { id: 'c4' }));
await until('the record before the list', () => one === 'c4 old');
await stays('the record after the list', () => one === 'c4 old' && held() === 'c1 c2 c4');

// ---- And the other way round, with the collection asked again.
slow = { list: 0, one: 40, second: 0 };
show('bo', h(One, { id: 'c4' }));
await until('the record after the list', () => held() === 'c1 c2 c4');
await again();
await stays('the record when the list is asked for again', () => one === 'c4 old' && held() === 'c1 c2 c4');

// ---- The second page.
slow = { list: 0, one: 0, second: 0 };
show('cy', h(Second));
await until('the second page', () => list === 'c3 c4');
await again();
await stays('the second page when the first is asked for again', () => list === 'c3 c4' && held() === 'c1 c2 c3 c4');

// ---- What is newest stays: the row in the collection, not the older answer that says it is still read.
contactCollection.utils.writeUpsert([{ ...contactCollection.get('c4')!, name: 'new' }]);
await again();
await wait(30);
if (contactCollection.get('c4')?.name !== 'new') throw new Error('an older answer was put over a newer row');

// ---- And the list's own row is the list's, though a record on the page was answered with it before.
show('dee', h(One, { id: 'c1' }));
await until('a record of the first page', () => one === 'c1 old');
contacts[0]!.name = 'new';
await again();
await stays('the newer row', () => one === 'c1 new');

// ---- A page with a query client of its own.
show('de', h(One, { id: 'c5' }), new QueryClient());
await until('the record over the page’s own client', () => held() === 'c1 c2 c5');
await again();
await stays('it when the list is asked for again', () => one === 'c5 old' && held() === 'c1 c2 c5');

// ---- A page that is left and come back to: its rows went meanwhile, and are there again without a request for them.
show('di', h(Second));
await until('the second page', () => list === 'c3 c4');
const reading = contactCollection.subscribeChanges(() => {}); // Something else on the page reads the collection.
show('di', null);
await wait(5);
await again();
await stays('rows that nothing on the page asks for', () => held() === 'c1 c2');
show('di', h(Second));
await stays('the second page, come back to', () => list === 'c3 c4' && held() === 'c1 c2 c3 c4');
reading.unsubscribe();

// ---- A server that is broken has said nothing about a record.
const all = (): void => void queryClient.refetchQueries().catch(() => {}); // As a page does when its window is looked at again.
show('ed', h(One, { id: 'c5' }));
await until('a record', () => held() === 'c1 c2 c5');
for (const status of [500, 429, 408, 401]) {
	broken = status;
	all();
	await wait(60);
	await stays(`a record while the server answers ${status}`, () => held() === 'c1 c2 c5' && one === 'c5 old');
}
broken = 0;

// ---- Rows that were deleted, or are no longer the reader's, go as soon as the page asks, whichever answer comes first.
const five = contacts;
const orders = { 'all at once': { list: 0, one: 0, second: 0 }, 'the list first': { list: 0, one: 40, second: 40 }, 'the list last': { list: 40, one: 0, second: 0 } };
for (const [order, times] of globalThis.Object.entries(orders)) {
	contacts = five;
	slow = { list: 0, one: 0, second: 0 };
	show(order, h('div', null, h(Second), h(One, { id: 'c5' })));
	await until('all five', () => held() === 'c1 c2 c3 c4 c5');
	contacts = five.filter(({ id }) => id !== 'c3' && id !== 'c5');
	slow = times;
	all();
	await wait(50);
	await stays(`what the server no longer answers with is gone, ${order}`, () => held() === 'c1 c2 c4' && list === 'c4' && one === '');
}
// ---- The same where no request is refused: the second page answers without the row, after the list.
contacts = five;
slow = { list: 0, one: 0, second: 0 };
show('fay', h(Second));
await until('the second page', () => held() === 'c1 c2 c3 c4');
contacts = five.filter(({ id }) => id !== 'c3');
slow = { list: 0, one: 0, second: 40 };
all();
await stays('a second page without it', () => held() === 'c1 c2 c4 c5' && list === 'c4 c5');
// ---- Both answers in one moment, the one so many steps of the promises' queue after the other: a list's answer that was put
// together before the other came brings back what the other took out.
slow = { list: -1, one: -1, second: -1 }; // At once.
for (const part of [First, Second]) {
	const [whole, without] = part === First ? ['c1 c2', 'c2 c3'] : ['c1 c2 c3 c4', 'c1 c2 c4 c5'];
	for (const steps of [-12, -8, -6, -4, -3, -2, -1, 0, 1, 2, 3, 4, 6, 8, 12]) {
		contacts = five;
		show(`${part.name} ${steps}`, h(part));
		await until('the page', () => held() === whole && list !== '');
		contacts = five.filter(({ id }) => id !== (part === First ? 'c1' : 'c3'));
		later = { own: Math.max(0, steps), other: Math.max(0, -steps) };
		all();
		await wait(25);
		if (held() !== without) throw new Error(`${part.name}, the collection's own answer ${steps} steps after the other: held ${held()}, expected ${without}`);
		later = { own: 0, other: 0 };
	}
}

// ---- A record that was refused and is answered again as it was before. A server that breaks in between has not answered it.
contacts = five;
slow = { list: 0, one: 0, second: 0 };
show('gil', h(One, { id: 'c5' }));
await until('a record', () => held() === 'c1 c2 c5');
broken = 403;
all();
await until('it is refused', () => held() === 'c1 c2' && one === '');
broken = 500;
all();
await wait(60);
await stays('it is refused, and the server broken since', () => held() === 'c1 c2' && one === '');
broken = 0;
all();
await stays('it is answered again', () => held() === 'c1 c2 c5' && one === 'c5 old');

// ---- A page that is come back to shows what it was answered with before, and asks anew: a row that is gone meanwhile goes.
let other = contactCollection.subscribeChanges(() => {}); // Something else on the page reads the collection.
show('hal', h(Second));
await until('the second page', () => held() === 'c1 c2 c3 c4');
show('hal', null);
await wait(5);
await again();
await until('its rows are gone with it', () => held() === 'c1 c2');
contacts = five.filter(({ id }) => id !== 'c3');
show('hal', h(Second));
await until('the second page as it was', () => held() === 'c1 c2 c3 c4');
await queryClient.refetchQueries({ queryKey: contactKeys.all });
await stays('the second page as it is', () => held() === 'c1 c2 c4 c5' && list === 'c4 c5');
other.unsubscribe();

// ---- A record that is refused goes, though the second page was answered with it before.
other = contactCollection.subscribeChanges(() => {});
contacts = five;
show('ivy', h(Second));
await until('the second page', () => list === 'c3 c4' && held() === 'c1 c2 c3 c4');
contacts = five.filter(({ id }) => id !== 'c4');
show('ivy', h(One, { id: 'c4' }));
await stays('a record that is refused', () => held() === 'c1 c2 c3' && one === '');
other.unsubscribe();
contacts = five;
show('jo', h(Second));
await stays('the second page', () => held() === 'c1 c2 c3 c4');

// ---- A list that stays on the page was answered with a row before its record was refused, and the record is closed again.
contacts = five;
show('lea', h('div', null, h(Second), h(One, { id: 'c1' })));
await stays('the second page', () => held() === 'c1 c2 c3 c4');
contacts = five.filter(({ id }) => id !== 'c4');
show('lea', h('div', null, h(Second), h(One, { id: 'c4' })));
await until('the record is refused', () => held() === 'c1 c2 c3' && one === '');
show('lea', h('div', null, h(Second)));
await queryClient.refetchQueries({ queryKey: contactKeys.detail('c1') });
queryClient.setQueryData(['another entity'], 1);
await stays('it, once its record is closed', () => held() === 'c1 c2 c3');

// ---- Refused before, and in a list that was answered since: it may be read again.
contacts = five;
await queryClient.refetchQueries({ queryKey: contactKeys.lists() });
await stays('the second page with it again', () => held() === 'c1 c2 c3 c4' && list === 'c3 c4');

// ---- A list that was refused for one person is the next one's.
show('max', h(Second));
await stays('the second page', () => held() === 'c1 c2 c3 c4');
refuse = true;
void queryClient.refetchQueries({ queryKey: contactKeys.lists() });
await until('the second page is refused', () => held() === 'c1 c2');
refuse = false;
show('nia', h(Second));
await stays('the next person’s second page', () => held() === 'c1 c2 c3 c4' && list === 'c3 c4');
await again();
await stays('and once the first page is asked for again', () => held() === 'c1 c2 c3 c4');

// ---- The first page is the collection's own, though a list of the page was answered with the same rows before it: they stay
// when that list is refused, and when it is left and forgotten.
for (const [order, times] of globalThis.Object.entries({ 'the list first': { list: 40, one: 0, second: 0 }, 'the list last': { list: 0, one: 0, second: 40 } })) {
	slow = times;
	show(`oz, ${order}`, h(First));
	await stays(`the first page, ${order}`, () => held() === 'c1 c2' && list === 'c1 c2');
	await wait(60);
	refuse = true;
	void queryClient.refetchQueries({ queryKey: contactKeys.lists() });
	await wait(60);
	await stays(`the first page, its list refused, ${order}`, () => held() === 'c1 c2');
	refuse = false;

	other = contactCollection.subscribeChanges(() => {});
	show(`pam, ${order}`, h(First));
	await stays(`the first page, ${order}`, () => held() === 'c1 c2' && list === 'c1 c2');
	await wait(60);
	show(`pam, ${order}`, null);
	await wait(5);
	queryClient.removeQueries({ queryKey: contactKeys.lists() }); // As the library does five minutes after.
	queryClient.setQueryData(['another entity'], order);
	await wait(20);
	await stays(`the first page, its list forgotten, ${order}`, () => held() === 'c1 c2');
	other.unsubscribe();
}
slow = { list: 0, one: 0, second: 0 };
show('quin', h(Second));
await stays('a second page', () => held() === 'c1 c2 c3 c4');

// ---- A row an app takes out by its own hand stays out.
contactCollection.utils.writeDelete('c4');
await stays('a row the app took out', () => held() === 'c1 c2 c3');
console.log('rest-rows OK: a row stays in a REST collection while an answer the page reads has it, and no longer');
process.exit(0);
