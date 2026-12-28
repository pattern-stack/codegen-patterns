/**
 * A page with no list on it: a form for a new contact, or one contact opened by its id. The library behind a collection read over
 * REST throws when a hook puts a row into one that nothing has opened, so a hook said that a save failed which the server had
 * made, and a person would save twice. Here a create, an update, a delete and a receipt with its lines end as the server answered, a page with one record
 * draws it, and a list opened afterwards has the rows. A live account is written the same way, and its hooks never
 * touch the collection. An error that isn't this one still reaches the page.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });

const contacts: Record<string, unknown>[] = [];
const accounts: Record<string, unknown>[] = [];
const receipts: Record<string, unknown>[] = [];
const lines: Record<string, unknown>[] = [];
const tables: Record<string, Record<string, unknown>[]> = { contacts, accounts, receipts, receipt_lines: lines };
const asked: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : String(input), 'http://app.test');
	if (url.pathname.endsWith('/shape')) return new Promise<Response>(() => {});
	const [, , table = '', id] = url.pathname.split('/');
	const rows = tables[table]!;
	const method = init?.method ?? 'GET';
	if (method === 'GET') {
		asked.push(id ?? 'the list');
		if (id) return Response.json(rows.find((row) => row.id === id));
		return Response.json({ items: rows, page: 1, pageCount: 1, total: rows.length, pageSize: 50, nextCursor: null });
	}
	if (method === 'DELETE') {
		rows.splice(rows.findIndex((row) => row.id === id), 1);
		return new Response(null, { status: 204 });
	}
	const { lines: sent = [], ...body } = JSON.parse(String(init!.body)) as { lines?: object[] };
	if (method === 'PATCH') return Response.json(Object.assign(rows.find((row) => row.id === id)!, body));
	const row = { ...body, id: `${table[0]}${rows.length + 1}` };
	rows.push(row);
	if (table !== 'receipts') return Response.json(row, { status: 201 });
	const saved = sent.map((line, i) => ({ ...line, id: `l${i + 1}`, receiptId: row.id }));
	lines.push(...saved);
	return Response.json({ ...row, lines: saved, notes: [] }, { status: 201 });
}) as typeof fetch;

const errors: unknown[] = [];
console.error = (...args: unknown[]) => void errors.push(args);

const {
	accountCollection,
	contactCollection,
	contactKeys,
	queryClient,
	receiptLineCollection,
	Session,
	setSession,
	useContact,
	useContactList,
	useCreateAccount,
	useCreateContact,
	useCreateReceipt,
	useDeleteAccount,
	useDeleteContact,
	useReceiptLineList,
	useUpdateAccount,
	useUpdateContact,
} = await import('../apps/frontend/src/generated/index');
const { createElement: h } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClientProvider } = await import('@tanstack/react-query');

function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}; errors: ${errors.join(' ')}`);
}
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !holds(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
	if (!holds()) throw new Error(`${what}: never; errors: ${errors.join(' ')}`);
}

const write = () => ({ create: useCreateContact(), change: useUpdateContact(), remove: useDeleteContact(), receipt: useCreateReceipt() });
const writeLive = () => ({ create: useCreateAccount(), change: useUpdateAccount(), remove: useDeleteAccount() });
let hooks: ReturnType<typeof write> | undefined;
let live: ReturnType<typeof writeLive> | undefined;
const Form = (): null => {
	hooks = write();
	live = writeLive();
	return null;
};
let drawn: string | undefined;
const One = (): null => {
	drawn = useContact('c1').data?.name;
	return null;
};
let listed = '';
const List = (): null => {
	listed = [...useContactList().data.map((row) => row.name), ...useReceiptLineList().data.map((row) => row.description)].join(' ');
	return null;
};
const thrown: unknown[] = [];
const root = createRoot(page.document.createElement('div') as unknown as Element, { onUncaughtError: (error) => void thrown.push(error) });
const show = (...what: ReturnType<typeof h>[]): void => root.render(h(QueryClientProvider, { client: queryClient }, h(Session, { of: 'ada' }, h('div', null, ...what))));

setSession('ada');
show(h(Form));
await until('the form is there', () => hooks !== undefined);
const said = (saving: Promise<{ id: string } | undefined>): Promise<string> => saving.then((row) => `saved ${row?.id}`, (error: Error) => `${error.name}: ${error.message}`);
same('a create', await said(hooks!.create.mutateAsync({ name: 'one' })), 'saved c1');
same('an update', await said(hooks!.change.mutateAsync({ id: 'c1', data: { name: 'two' } })), 'saved c1');
await hooks!.create.mutateAsync({ name: 'not for long' });
same('a delete', await hooks!.remove.mutateAsync('c2').then(() => contacts.length, String), 1);
same('a create with its parts', await said(hooks!.receipt.mutateAsync({ merchant: 'shop', boughtAt: new Date(0), lines: [{ description: 'bread' }] })), 'saved r1');
await until('no hook says that it failed', () => Object.values(hooks!).every((hook) => hook.isSuccess));
same('a live create', await said(live!.create.mutateAsync({ name: 'one' })), 'saved a1');
same('a live update', await said(live!.change.mutateAsync({ id: 'a1', data: { name: 'two' } })), 'saved a1');
same('a live delete', await live!.remove.mutateAsync('a1').then(() => accounts.length, String), 0);
same('nothing was opened, or asked for', [contactCollection.status, accountCollection.status, receiptLineCollection.status, asked], ['idle', 'idle', 'idle', []]);

// ---- One record, and no list. Its hook opens the collection as it draws, so this never failed: read before, or asked for now.
const open = async (what: string): Promise<void> => {
	drawn = undefined;
	show(h('p', { key: what }, h(One)));
	await until(what, () => drawn === 'two' || thrown.length > 0);
	same(what, [drawn, thrown.map(String)], ['two', []]);
	show(h(Form));
	await until('the page is left', () => contactCollection.subscriberCount === 0);
	await contactCollection.cleanup(); // As the library does itself some minutes after the last reader has gone.
};
queryClient.setQueryData(contactKeys.detail('c1'), { ...contacts[0] });
await open('a record that was read before');
queryClient.removeQueries({ queryKey: contactKeys.all });
await open('a record that is asked for');

show(h(Form), h(List));
await until('a list opened afterwards has the rows', () => listed === 'two bread');

// ---- Another error of the collection's is the page's to hear of.
const writeUpsert = (): void => {
	throw new Error('another');
};
Object.defineProperty(contactCollection, 'utils', { value: { ...contactCollection.utils, writeUpsert } });
same('another error', await said(hooks!.create.mutateAsync({ name: 'three' })), 'Error: another');
same('errors', [errors, thrown], [[], []]);
console.log('save-unopened OK: a page with only a form saves, and says so; one with a record alone draws it; a list opened afterwards has the rows');
process.exit(0);
