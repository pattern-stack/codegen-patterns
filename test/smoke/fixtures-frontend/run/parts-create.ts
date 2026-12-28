/**
 * PART-4: a create of an owner with its parts, against a stand-in server. What is sent, what the answer's dates become, that
 * the lines of a part read over REST are in its collection at once and the owner's row has no lists, that a collection
 * nobody opened doesn't fail the save, and that an answer for one person puts nothing in the next one's collections.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const at = '2027-01-02T03:04:05.000Z';
const day = '2027-03-12';
const bodies: unknown[] = [];
const asked: string[] = [];
let made = 0;
let slow = 0;
const pageOf = (items: unknown[]) => Response.json({ items, page: 1, pageCount: 1, total: items.length, pageSize: 50, nextCursor: null });
const lines: Record<string, unknown>[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : String(input), 'http://app.test');
	const name = url.pathname.split('/')[2]!;
	if (url.pathname.endsWith('/shape')) return new Promise<Response>(() => {});
	if ((init?.method ?? 'GET') === 'GET') {
		asked.push(name);
		return pageOf(name === 'receipt_lines' ? lines : []);
	}
	const body = JSON.parse(String(init!.body)) as { lines?: object[]; notes?: object[] };
	bodies.push(body);
	await wait(slow);
	const id = `r${++made}`;
	const { lines: sent = [], notes = [], ...own } = body;
	const added = sent.map((line, i) => ({ usedAt: null, bestBefore: null, ...line, id: `${id}-l${i}`, receiptId: id }));
	lines.push(...added);
	return Response.json({ ...own, id, lines: added, notes: notes.map((note, i) => ({ ...note, id: `${id}-n${i}`, receiptId: id })) }, { status: 201 });
}) as typeof fetch;

const errors: unknown[] = [];
console.error = (...args: unknown[]) => void errors.push(args);

const generated = await import('../apps/frontend/src/generated/index');
const { receiptApi, receiptCollection, receiptLineCollection, receiptNoteCollection, setSession, useCreateReceipt, useReceiptLineList, queryClient, Session } = generated;
const { createElement: h } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClientProvider } = await import('@tanstack/react-query');

function check(what: string, holds: boolean): void {
	if (!holds) throw new Error(`${what}; errors: ${errors.join(' ')}`);
}
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !holds(); i += 1) await wait(10);
	check(`never: ${what}`, holds());
}

let create: ReturnType<typeof useCreateReceipt>;
let listed = '';
const Saver = (): null => {
	create = useCreateReceipt();
	return null;
};
const Lines = (): null => {
	listed = useReceiptLineList().data.map((line) => line.description).join(' ');
	return null;
};
const root = createRoot(page.document.createElement('div') as unknown as Element);
const show = (of: string, ...what: ReturnType<typeof h>[]): void =>
	root.render(h(QueryClientProvider, { client: queryClient }, h(Session, { of }, h('div', null, ...what))));
const receipt = { merchant: 'Corner shop', boughtAt: new Date(at) };

// ---- Nothing has opened the collections of the parts: the save succeeds all the same.
setSession('ada');
show('ada', h(Saver));
await until('the hook', () => create !== undefined);
receiptCollection.subscribeChanges(() => {});
await until('the receipts are open', () => asked.includes('receipts'));
await wait(20);
const first = await create!.mutateAsync({ ...receipt, lines: [{ description: 'bread', usedAt: new Date(at) }], notes: [{ body: 'lunch' }] });
check('a save succeeds though the part collection was never opened', first.id === 'r1' && errors.length === 0);
check('what the hook resolves with has no lists', !('lines' in first) && !('notes' in first));
await wait(20);
const row = receiptCollection.get('r1') as object | undefined;
check('the receipt is in its collection, without lists', row !== undefined && !('lines' in row) && !('notes' in row));
check('nothing is written to the parts no screen shows', receiptLineCollection.size === 0 && receiptNoteCollection.status !== 'error');

// ---- What is sent, and what the dates become.
const { $synced: _, ...copied } = { $synced: true, description: 'milk' };
const answer = await receiptApi.create({ ...receipt, lines: [{ ...copied, $synced: true, $key: 'l1' } as typeof copied] });
check('the query props are off the lines', JSON.stringify(bodies.at(-1)) === JSON.stringify({ merchant: 'Corner shop', boughtAt: at, lines: [{ description: 'milk' }] }));
const jam = (await receiptApi.create({ ...receipt, lines: [{ description: 'jam', usedAt: new Date(at), bestBefore: day }] })).lines[0]!;
check('a line’s moment and its day are sent as their text', JSON.stringify((bodies.at(-1) as { lines: unknown[] }).lines) === JSON.stringify([{ description: 'jam', usedAt: at, bestBefore: day }]));
const promised: string | null = jam.bestBefore;
check('in the answer’s lines a moment is a Date, and a day is the day that was sent', jam.usedAt instanceof Date && promised === day);
check('the receipt’s own too', answer.boughtAt instanceof Date);

// ---- A screen that shows lines has them right after the save: before the part is asked again.
show('ada', h(Saver), h(Lines));
await until('the lines', () => listed.includes('bread'));
const before = asked.filter((name) => name === 'receipt_lines').length;
let seen = false;
const watching = receiptLineCollection.subscribeChanges((changes) => {
	if (changes.some((change) => (change.value as { description: string }).description === 'eggs')) seen ||= asked.filter((name) => name === 'receipt_lines').length === before;
});
await create!.mutateAsync({ ...receipt, lines: [{ description: 'eggs', usedAt: new Date(at), bestBefore: day }] });
check('the line is in its collection', [...receiptLineCollection.values()].some((line) => line.description === 'eggs' && line.usedAt instanceof Date && line.bestBefore === day));
check('and was there before the server was asked for lines again', seen);
await until('the list of lines is asked again, and shows it', () => asked.filter((name) => name === 'receipt_lines').length > before && listed.includes('eggs'));
watching.unsubscribe();

// ---- The person changes while a save is on its way: nothing of it in the next person's collections.
slow = 40;
const saving = create!.mutateAsync({ ...receipt, lines: [{ description: 'secret' }] }).then(() => 'resolved', (error: Error) => error.name);
await wait(10);
lines.length = 0;
show('bo', h(Saver), h(Lines));
check('the save ends as one of a session that is over', (await saving) === 'SessionOver');
await wait(80);
check('no line of the last person’s', ![...receiptLineCollection.values()].some((line) => line.description === 'secret') && !listed.includes('secret'));
check('no receipt of theirs', ![...receiptCollection.values()].some((r) => r.merchant === 'Corner shop'));
check('no errors', errors.length === 0);
console.log('parts-create OK: an owner is saved with its parts, and they are on the page');
process.exit(0);
