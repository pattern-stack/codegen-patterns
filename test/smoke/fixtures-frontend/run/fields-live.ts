/**
 * A workspace changes its custom fields under an open page. The page's own generated feed, hooks and collections, with the real
 * packages; the server and its Electric are made up here.
 *
 * A change shows only in the `fields-version` of an answer. Rows that are no longer right are read anew, and no reader sees the
 * collection without rows meanwhile. `purchases` can ask what the fields are now; `memos` has no REST routes, and cannot.
 */
import { madeUp } from './made-up/fields-server';

// Over TLS every feed waits: an answer to a change is given only to a request that does.
const { page, server, printed, wait, same, defined, feeds, feedOf, openings, until, answered } = madeUp('https://app.test/');

// ---- The page. Imported after the globals above: a collection reads `window` as it is made.
const { createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { useLiveQuery } = await import('@tanstack/react-db');
const generated = await import('../apps/frontend/src/generated/index');
const { memoCollection, purchaseCollection, usePurchaseCustomFields, useUpdatePurchase, useFeedProblem } = generated;

/** Every render of a reader of the collection: what it showed. */
const renders: { rows: number; keys: string; isLoading: boolean; problem: string | null }[] = [];
/** The same after each change the collection tells of, and for a reader that asks at any moment. */
const sizes = new Set<number>();
let form: string[] = [];
let memos = 0;
let save: ReturnType<typeof useUpdatePurchase> | undefined;
const keysOf = (row: { fields?: object }): string => Object.keys(row.fields ?? {}).join(',');

function Reader(): null {
	const live = useLiveQuery((q) => q.from({ row: purchaseCollection }));
	const problem = useFeedProblem('purchases');
	memos = useLiveQuery((q) => q.from({ row: memoCollection })).data.length;
	save = useUpdatePurchase();
	renders.push({ rows: live.data.length, keys: [...new Set(live.data.map(keysOf))].join(';'), isLoading: live.isLoading, problem: problem?.reason ?? null });
	return null;
}
function Form(): null {
	form = (usePurchaseCustomFields().data ?? []).map((field) => field.key);
	return null;
}

const root = createRoot(page.document.createElement('div') as unknown as Element);
const client = new QueryClient();
const signedIn = (of: string): void =>
	root.render(createElement(QueryClientProvider, { client }, createElement(generated.Session, { of }, createElement(Reader), createElement(Form))));
signedIn('ada');

const shows = (keys: string): boolean => renders.at(-1)?.rows === 2 && renders.at(-1)!.keys === keys;
await until('the page shows the rows', () => shows('budget'));
await until('the form shows the fields, asked for once for the hook and the feed', () => form.join() === 'budget' && feedOf('purchases').waiting !== null);
await until('the memos too', () => memos === 2 && feedOf('memos').waiting !== null);
same('the fields asked for with the first rows', server.fieldsAsked, 1);
purchaseCollection.subscribeChanges(() => void sizes.add(purchaseCollection.size));
const sampled = setInterval(() => sizes.add(purchaseCollection.size), 1);
let from = renders.length;
/** Since the last look: no render and no moment without the rows, and nothing said of loading or of a problem. */
function never(what: string): void {
	const since = renders.slice(from);
	same(`${what}: the rows of every render`, [...new Set(since.map((said) => said.rows))].filter((n) => n !== 2), []);
	same(`${what}: the collection, whenever it was looked at`, [...sizes].filter((n) => n !== 2), []);
	same(`${what}: loading`, since.filter((said) => said.isLoading).length, 0);
	same(`${what}: a problem`, since.filter((said) => said.problem !== null).length, 0);
	same(`${what}: what was printed`, printed, []);
	from = renders.length;
}

// ---- A field is renamed: the rows' own keys are wrong now.
defined('v2', { id: 'f1', key: 'spend', type: 'number' });
await answered();
await until('the rows are read anew, by the new key', () => shows('spend'));
await until('the form shows the new key', () => form.join() === 'spend');
same('the feed was opened once more', openings(), 2);
await until('the new opening waits for a change', () => feedOf('purchases').waiting !== null);
never('a renamed field');

// ---- Two changes in short order: the last one counts, and one opening serves both.
server.part = 0.1;
defined('v3', { id: 'f1', key: 'amount', type: 'number' });
await answered();
await until('the form hears of the first of the two', () => form.join() === 'amount');
await wait(150);
defined('v4', { id: 'f1', key: 'total', type: 'number' });
await answered();
await until('the rows have the last key', () => shows('total'));
await until('the form too', () => form.join() === 'total');
await wait(1_200);
same('one opening for the two', openings(), 3);
never('two changes in short order');

// ---- And a third, after two openings: the handle the library was last told is left behind again.
server.part = 0.02;
defined('v5', { id: 'f1', key: 'sum', type: 'number' });
await answered();
await until('the rows have the key after it', () => shows('sum'));
same('one opening more', openings(), 4);
never('a third change');

// ---- Changes while the fields are slow to be read, the last one not heard of before the feed is opened anew: one opening, and
// what was heard of before it opens nothing more.
server.part = 0.1;
let so_far = openings();
defined('w1', { id: 'f1', key: 'one', type: 'number' });
await answered();
await until('the form hears of the first', () => form.join() === 'one');
let release = (): void => {};
server.slow = new Promise((resolve) => (release = resolve));
for (const [name, key] of [['w2', 'two'], ['w3', 'three']] as const) {
	defined(name, { id: 'f1', key, type: 'number' });
	await answered();
}
defined('w4', { id: 'f1', key: 'four', type: 'number' });
await until('the rows have the last key', () => shows('four'));
server.slow = null;
release();
await until('the form too', () => form.join() === 'four');
await wait(1_200);
same('one opening for them all', openings(), so_far + 1);
never('changes while the fields are slow');
server.part = 0.02;

// ---- A label and a new option change no row: the form shows them, and the feed stays as it is.
defined('v6', { id: 'f1', key: 'four', label: 'The four', type: 'number' });
let before = server.fieldsAsked;
so_far = openings();
await answered();
await until('the fields are asked for', () => server.fieldsAsked > before);
await wait(400);
same('a label opens nothing anew', openings(), so_far);
never('a label');

// ---- The fields can't be read: the rows stay, and they are asked for again with the next answer.
server.unreadable = true;
before = server.fieldsAsked;
defined('v7', { id: 'f1', key: 'due', type: 'number' });
await answered();
await until('the fields are asked for', () => server.fieldsAsked > before);
await wait(400);
same('unreadable fields open nothing', openings(), so_far);
never('fields that cannot be read');
server.unreadable = false;
await answered();
await until('the rows are read anew once the fields can be read', () => shows('due'));
same('one opening', openings(), so_far + 1);
never('fields that can be read again');

// ---- Changed, and changed back before the page reads them: a row saved in between has the other key, so the rows are read anew.
so_far = openings();
await answered();
server.claimed = 'vB';
await answered();
await until('the feed is opened anew', () => openings() === so_far + 1);
await wait(400);
same('once', openings(), so_far + 1);
never('a change that is gone again');

// ---- The same while the fields can't be read: what the unread answer said is not forgotten.
server.unreadable = true;
so_far = openings();
before = server.fieldsAsked;
server.claimed = 'vC';
await answered();
await until('the fields are asked for', () => server.fieldsAsked > before);
await wait(100);
server.unreadable = false;
await answered();
await until('the feed is opened anew', () => openings() === so_far + 1);
await wait(400);
same('once', openings(), so_far + 1);
never('a change that was never read');

// ---- A save is under way while the feed is opened anew: it is sent once, and ends as it would have.
let let_go = (): void => {};
server.held = new Promise((resolve) => (let_go = resolve));
const saved = save!.mutateAsync({ id: '1', data: { title: 'saved' } });
await until('the save is on its way', () => server.saves.length === 1);
defined('v8', { id: 'f1', key: 'owed', type: 'number' });
await answered();
await until('the rows are read anew', () => shows('owed'));
let_go();
same('the save ends with the answer of the server', (await saved)?.title, 'saved');
await wait(200);
same('it was sent once', server.saves.length, 1);
server.held = null;
never('a save under way');

// ---- A real 409 after made-up ones: Electric has a new shape, and the page follows it. A change after that still opens anew.
const told = openings();
server.handle = 'h2';
await answered('purchases', new Response('[{"headers":{"control":"must-refetch"}}]', { status: 409, headers: { 'electric-handle': 'h2' } }));
await until('the feed is read from its start by the new handle', () => openings() === told + 1 && feedOf('purchases').waiting !== null);
same('the rows are as they were', shows('owed'), true);
never('a real 409');
defined('v9', { id: 'f1', key: 'paid', type: 'number' });
await answered();
await until('a change after it', () => shows('paid'));
same('one opening', openings(), told + 2);
never('a change after a real 409');

// ---- A feed whose fields can't be asked for is opened anew by any change, and never asks.
const memoOpenings = openings('memos');
before = server.fieldsAsked;
defined('v10', { id: 'f1', key: 'paid', label: 'Paid', type: 'number' });
await answered('memos');
await until('the memos are read anew', () => openings('memos') === memoOpenings + 1 && feedOf('memos').waiting !== null);
same('they stay on the page', memos, 2);
same('no route was asked', server.fieldsAsked, before);
await answered('memos');
await wait(400);
same('the same version again opens nothing', openings('memos'), memoOpenings + 1);
never('an entity with no routes');

// ---- What the server was sent: its own handles, never the page's count of openings, and nothing of the made-up one.
const handles = Object.values(feeds).flatMap((feed) => feed.asked).flatMap((query) => [query.get('handle'), query.get('expired_handle')]);
same('the handles the server was sent', [...new Set(handles)].filter((sent) => sent !== null).sort(), ['h1', 'h2']);

// ---- Another person signs in while a change waits to be acted on: nothing of the person before is opened anew.
server.part = 0.1;
defined('v11', { id: 'f1', key: 'last', type: 'number' });
await answered();
await until('the fields are read', () => form.join() === 'last');
let at = openings();
signedIn('bo');
await until('the new person has rows and the new fields', () => shows('last') && form.join() === 'last' && feedOf('purchases').waiting !== null);
await wait(1_200);
same('one opening for the new person, and none of the change before', openings(), at + 1);
server.part = 0.02;
from = renders.length;
sizes.clear();
defined('v12', { id: 'f1', key: 'after', type: 'number' });
await answered();
await until('a change after the sign-in', () => shows('after'));
same('one opening', openings(), at + 2);
never('a change after another sign-in');

// ---- The page can read `fields-version` on a feed and not on the list of fields, as when a server of another origin shows the
// header there only, or a proxy drops it: the fields came with no version, so it is as if they could not be asked. The first load
// opens nothing anew, and each change one feed.
server.unversioned = true;
at = openings();
signedIn('cy');
await until('the next person has rows and fields', () => shows('after') && form.join() === 'after' && feedOf('purchases').waiting !== null);
await wait(200);
from = renders.length;
sizes.clear();
before = server.fieldsAsked;
await answered();
await answered();
await wait(400);
same('nothing opened anew but for the person', openings(), at + 1);
same('the same version asks for no fields', server.fieldsAsked, before);
defined('v13', { id: 'f1', key: 'bare', type: 'number' });
await answered();
await until('the rows are read anew', () => shows('bare'));
await until('the form shows the new field', () => form.join() === 'bare' && feedOf('purchases').waiting !== null);
await answered();
await wait(200);
before = server.fieldsAsked;
await answered();
await wait(1_200);
same('one opening for the change', openings(), at + 2);
same('and nothing more is asked', server.fieldsAsked, before);
never('a version that cannot be read');

// ---- The header is back on the list with a change: the rows came with a list that had none, so nothing says they are right.
server.unversioned = true;
at = openings();
signedIn('di');
await until('the person after has rows and fields', () => shows('bare') && form.join() === 'bare' && feedOf('purchases').waiting !== null);
await wait(200);
from = renders.length;
sizes.clear();
server.unversioned = false;
defined('v14', { id: 'f1', key: 'back', type: 'number' });
await answered();
await until('the rows have the new key', () => shows('back'));
await until('the form too', () => form.join() === 'back' && feedOf('purchases').waiting !== null);
await wait(1_200);
same('one opening for the person, one for the change', openings(), at + 2);
never('a version that can be read again');
// The fields are judged by again: a label opens nothing.
before = server.fieldsAsked;
defined('v15', { id: 'f1', key: 'back', label: 'Back', type: 'number' });
await answered();
await until('the fields are asked for', () => server.fieldsAsked > before);
await wait(1_200);
same('a label opens nothing anew', openings(), at + 2);
never('a label, after the version is back');

clearInterval(sampled);
console.log('fields live OK: rows read anew after the fields changed, never without rows; one opening for two changes');
process.exit(0);
