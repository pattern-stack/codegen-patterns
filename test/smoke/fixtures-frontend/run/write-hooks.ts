/**
 * Runs the emitted write hooks of a live entity (`account`, `sync: electric`) with the real packages, over a fake server.
 *
 * Compiling them proves nothing here: hooks that changed the collection first compiled, threw `MissingHandlerError` and sent
 * no request. So this mounts them, writes, and asks: the request was sent, the hook resolved with the server's answer, and the
 * change reached the page, in a live query and in the generated list. And when the server refuses: the hook has the error, and
 * no refused change was ever on the page.
 *
 * The server's answers are the generated routes': a delete has NO body. It is a 200 today, and may as well be a 204.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });

interface Row {
	id: string;
	name: string;
}

// ---- The server: its rows over REST, and one feed that hands out each change once.
const sent: string[] = [];
const rows = new Map<string, Row>([['1', { id: '1', name: 'one' }]]);
const changes: { operation: 'insert' | 'update' | 'delete'; value: Row }[] = [{ operation: 'insert', value: { id: '1', name: 'one' } }];
let moved = (): void => {};
let deletes = 0;

function change(operation: 'insert' | 'update' | 'delete', value: Row): void {
	if (operation === 'delete') rows.delete(value.id);
	else rows.set(value.id, value);
	changes.push({ operation, value });
	moved();
}

async function feed(url: URL, signal: AbortSignal | null | undefined): Promise<Response> {
	const from = Number(url.searchParams.get('offset')?.split('_')[0] ?? -1);
	const seen = from < 0 ? 0 : from;
	if (seen === changes.length) {
		await new Promise<void>((resolve, reject) => {
			moved = resolve;
			signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
		});
	}
	const messages = changes.slice(seen).map(({ operation, value }) => ({ key: value.id, value, headers: { operation } }));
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
	const method = init?.method ?? 'GET';
	if (url.pathname.endsWith('/shape')) return feed(url, init?.signal);
	if (method === 'GET') return Response.json({ items: [...rows.values()], page: 1, pageCount: 1, total: rows.size, pageSize: 50, nextCursor: null });
	const body = init?.body ? (JSON.parse(String(init.body)) as Partial<Row>) : {};
	const id = url.pathname.split('/')[3] ?? '';
	sent.push(`${method} ${url.pathname}`);
	if (body.name === 'refused' || id === 'kept') return Response.json({ statusCode: 422, error: 'Unprocessable Entity', code: 'not_this_one', message: 'this one is refused' }, { status: 422, statusText: 'Unprocessable Entity' });
	if (method === 'DELETE') {
		change('delete', { id, name: rows.get(id)?.name ?? '' });
		deletes += 1;
		return new Response(null, { status: deletes === 1 ? 200 : 204 });
	}
	const row = { id: method === 'POST' ? '2' : id, name: body.name ?? '' };
	change(method === 'POST' ? 'insert' : 'update', row);
	return Response.json(row, { status: method === 'POST' ? 201 : 200 });
}) as typeof fetch;

// ---- The page. Imported after the globals above: a collection reads `window` as it is made.
const { createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { useLiveQuery } = await import('@tanstack/react-db');
(await import('../apps/frontend/src/generated/session')).setSession('ada');
const { RequestProblem } = await import('../apps/frontend/src/generated/index');
const { accountCollection } = await import('../apps/frontend/src/generated/collections/account');
const { useAccountList, useCreateAccount, useDeleteAccount, useUpdateAccount } = await import('../apps/frontend/src/generated/entities/account');

let hooks: { create: ReturnType<typeof useCreateAccount>; update: ReturnType<typeof useUpdateAccount>; remove: ReturnType<typeof useDeleteAccount> } | undefined;
let shown = { live: '', list: '' };
const everShown = new Set<string>();
const text = (accounts: readonly { id: string; name: string }[]): string => accounts.map((a) => `${a.id}:${a.name}`).sort().join(' ');
function Page(): null {
	hooks = { create: useCreateAccount(), update: useUpdateAccount(), remove: useDeleteAccount() };
	const { data } = useLiveQuery((q) => q.from({ account: accountCollection }));
	shown = { live: text(data), list: text(useAccountList().data) };
	everShown.add(shown.live).add(shown.list);
	return null;
}
const root = createRoot(page.document.createElement('div') as unknown as Element);
root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Page)));

const until = async (holds: () => boolean): Promise<boolean> => {
	for (let i = 0; i < 100 && !holds(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
	return holds();
};
async function shows(expected: string): Promise<void> {
	if (await until(() => shown.live === expected && shown.list === expected)) return;
	throw new Error(`the page should show '${expected}'; a live query shows '${shown.live}', the list '${shown.list}'; the server was sent: ${sent.join(', ') || 'nothing'}`);
}
async function refuses(what: 'create' | 'update' | 'remove', write: () => Promise<unknown>): Promise<void> {
	const error = await write().then(() => null, (e: Error) => e);
	const said = (problem: unknown): string => (problem instanceof RequestProblem ? `${problem.status} ${problem.code} ${problem.message}` : String(problem));
	const expected = '422 not_this_one this one is refused';
	if (said(error) !== expected) throw new Error(`a refused ${what} should reject with the server's own words, and gave ${said(error)}`);
	if (!(await until(() => said(hooks![what].error) === expected))) throw new Error(`the hook's error should say why after a refused ${what}, and says ${said(hooks![what].error)}`);
}

await shows('1:one');
const created = await hooks!.create.mutateAsync({ name: 'two' });
if (created.id !== '2') throw new Error(`useCreate should resolve with the server's row, and gave ${JSON.stringify(created)}`);
await shows('1:one 2:two');
const updated = await hooks!.update.mutateAsync({ id: '2', data: { name: 'zwei' } });
if (updated?.name !== 'zwei') throw new Error(`useUpdate should resolve with the server's row, and gave ${JSON.stringify(updated)}`);
await shows('1:one 2:zwei');
await hooks!.remove.mutateAsync('1');
await shows('2:zwei');

change('insert', { id: 'kept', name: 'kept' });
await hooks!.create.mutateAsync({ name: 'three' }); // the list asks again after a write
await hooks!.remove.mutateAsync('2');
await shows('kept:kept');
everShown.clear();
await refuses('create', () => hooks!.create.mutateAsync({ name: 'refused' }));
await refuses('update', () => hooks!.update.mutateAsync({ id: 'kept', data: { name: 'refused' } }));
await refuses('remove', () => hooks!.remove.mutateAsync('kept'));
await shows('kept:kept');
const disturbed = [...everShown].filter((accounts) => accounts !== 'kept:kept');
if (disturbed.length > 0) throw new Error(`a refused write must leave the page as it is, and it showed '${disturbed.join("', '")}'`);

const writes = ['POST', 'PATCH 2', 'DELETE 1', 'POST', 'DELETE 2', 'POST', 'PATCH kept', 'DELETE kept'];
const expected = writes.map((w) => w.split(' ')).map(([method, id]) => `${method} /api/accounts${id ? `/${id}` : ''}`).join(', ');
if (sent.join(', ') !== expected) throw new Error(`the server should have been sent '${expected}', and got '${sent.join(', ')}'`);
root.unmount();
console.log('write hooks OK: a create, an update and a delete each sent its request and reached the page; each refused one said so and never showed');
process.exit(0);
