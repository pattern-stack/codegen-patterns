/**
 * The names a page finds by an id, through the resolvers and the lookups. Both are filled once over REST, and a live entity's
 * rows may leave its feed later: a row the reader may no longer see isn't found by its id either.
 *
 * Run with `server` it is a server that renders two people's pages at once.
 */
import { spawnSync } from 'node:child_process';
import { Window } from 'happy-dom';

const isServer = process.argv.includes('server');
if (!isServer) {
	const page = new Window({ url: 'http://app.test/' });
	for (const name of ['document', 'navigator', 'localStorage'] as const) Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
	Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
}
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Two tags for each reader (REST may have others later), and the same from the feed. What waits on the feed is answered by `tell`. */
let tell: ((answer: Response) => void) | undefined;
let laterOverRest: { id: string; name: string }[] | undefined;
const headers = { 'electric-handle': 'h', 'electric-offset': '1_0', 'electric-cursor': '1', 'electric-schema': '{}', 'electric-up-to-date': '' };
const upToDate = { headers: { control: 'up-to-date' } };
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(input), 'http://app.test');
	const who = new Headers(init?.headers).get('authorization') ?? '';
	const rows = ['1', '2'].map((id) => ({ id, name: `${who} ${id}` }));
	const answer = laterOverRest ?? rows;
	await wait(5);
	if (!url.pathname.endsWith('/sync/shape')) return Response.json({ items: answer, page: 1, pageCount: 1, total: answer.length, pageSize: 50, nextCursor: null });
	if (url.searchParams.get('offset') === '-1') return Response.json([...rows.map((value) => ({ key: value.id, value, headers: { operation: 'insert' } })), upToDate], { headers });
	return new Promise<Response>((resolve, reject) => {
		tell = resolve;
		init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
	});
}) as typeof fetch;

const { createLookups, createResolvers, hydrateResolverCache, setSession, tagCollection } = await import('../apps/frontend/src/generated/index');
const auth = await import('../consumer/auth');
function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}
const lookups = createLookups();

if (isServer) {
	auth.signIn('ada');
	const ada = lookups.hydrate();
	auth.signIn('bo');
	const bo = lookups.hydrate();
	console.log(JSON.stringify([await ada, await bo].map((rows) => rows.tags.get('1')?.name)));
	process.exit(0);
}

const resolvers = createResolvers();
const names = (): unknown => {
	const { tags } = lookups.current!;
	const byId = ['1', '2'].map((id) => [resolvers.tag(id)?.name ?? null, tags.get(id)?.name ?? null, tags.has(id)]);
	return [byId, tags.size, [...tags.keys()].sort(), [...tags].length];
};
const both = [[['ada 1', 'ada 1', true], ['ada 2', 'ada 2', true]], 2, ['1', '2'], 2];
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 300 && !holds(); i += 1) await wait(10);
	if (!holds()) throw new Error(`never: ${what}`);
}

auth.signIn('ada');
setSession('ada');
await Promise.all([lookups.hydrate(), hydrateResolverCache()]);
if (!process.argv.includes('late')) same('nothing reads the feed: what REST answered', [tagCollection.size, names()], [0, both]);
let reading = tagCollection.subscribeChanges(() => {});
if (process.argv.includes('late')) {
	await until('the feed waits', () => tagCollection.size === 2 && tell !== undefined);
	tell!(Response.json([{ key: '1', value: { id: '1' }, headers: { operation: 'delete' } }, upToDate], { headers: { ...headers, 'electric-offset': '2_0' } }));
	await until('the row left the feed', () => tagCollection.size === 1);
	reading.unsubscribe();
	await tagCollection.cleanup();
	console.log(JSON.stringify(names()));
	process.exit(0);
}
await until('the feed is loaded and waits', () => tagCollection.size === 2 && tell !== undefined);
same('the feed is loaded', names(), both);

const next = tell!;
tell = undefined;
next(Response.json([{ key: '1', value: { id: '1' }, headers: { operation: 'delete' } }, upToDate], { headers: { ...headers, 'electric-offset': '2_0' } }));
await until('the row left the feed', () => tagCollection.size === 1 && tell !== undefined);
same('a row that left the feed', names(), [[[null, null, false], ['ada 2', 'ada 2', true]], 1, ['2'], 1]);

// ---- Nothing on the page reads the feed for a while, and the library closes it. (It waits five minutes, and then does this.)
async function closes(): Promise<void> {
	reading.unsubscribe();
	await tagCollection.cleanup();
}
const left = [[[null, null, false], ['ada 2', 'ada 2', true]], 1, ['2'], 1];
await closes();
same('a feed that was closed, without the row that had left it', names(), left);
reading = tagCollection.subscribeChanges(() => {});
tell = undefined;
same('until it is loaded anew', names(), left);
await until('the feed is loaded again and waits', () => tagCollection.size === 2 && tell !== undefined);
await closes();
// What REST answers after that is newer.
laterOverRest = [{ id: '2', name: 'ada new' }];
lookups.clear();
await Promise.all([lookups.hydrate(), hydrateResolverCache()]);
same('asked for over REST since', names(), [[[null, null, false], ['ada new', 'ada new', true]], 1, ['2'], 1]);
laterOverRest = undefined;

// ---- And somebody else's page has none of what a closed feed had.
reading = tagCollection.subscribeChanges(() => {});
tell = undefined;
await until('the feed waits', () => tagCollection.size === 2 && tell !== undefined);
await closes();
same('closed again', names(), both);
setSession(null);
same('nobody', [resolvers.tag('1')?.name, lookups.current], [undefined, null]);
setSession('ada');
await until('hydrated anew', () => lookups.current !== null && resolvers.tag('1') !== undefined);

// ---- Closed before it had any rows, a feed says nothing of what is there.
reading = tagCollection.subscribeChanges(() => {});
await closes();
same('closed before it was loaded', names(), both);

// ---- The session changes while the page reads the feed.
reading = tagCollection.subscribeChanges(() => {});
tell = undefined;
await until('the feed waits', () => tagCollection.size === 2 && tell !== undefined);
setSession(null);
same('nobody, on a page that reads the feed', resolvers.tag('1')?.name, undefined);
tell = undefined;
setSession('ada');
await until('hydrated anew', () => lookups.current !== null && resolvers.tag('1') !== undefined);
await until('the feed waits', () => tagCollection.size === 2 && tell !== undefined);
tell!(Response.json({ code: 'not_granted', message: 'no' }, { status: 403 }));
await until('the feed is refused', () => tagCollection.size === 0);
same('a feed that is refused', names(), [[[null, null, false], [null, null, false]], 0, [], 0]);
await closes();
same('and closed after that', names(), [[[null, null, false], [null, null, false]], 0, [], 0]);

// ---- The first name is looked up when the feed is closed already.
if (!process.argv.includes('late')) {
	const late = spawnSync('bun', ['--tsconfig-override=tsconfig.frontend.json', 'run/names-gone.ts', 'late'], { encoding: 'utf8' });
	same('looked up for the first time after that', late.stdout.trim().split('\n').at(-1), JSON.stringify(left));
}

const server = spawnSync('bun', ['--tsconfig-override=tsconfig.frontend.json', 'run/names-gone.ts', 'server'], { encoding: 'utf8' });
same('two people ask a server at once', server.stdout.trim().split('\n').at(-1), JSON.stringify(['ada 1', 'bo 1']));
console.log('names gone OK: a row that left its feed is found by no id, and a server hands nobody somebody else’s');
process.exit(0);
