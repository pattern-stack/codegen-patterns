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

/** Two tags for each reader, over REST and from the feed. What waits on the feed is answered by `tell`. */
let tell: ((answer: Response) => void) | undefined;
const headers = { 'electric-handle': 'h', 'electric-offset': '1_0', 'electric-cursor': '1', 'electric-schema': '{}', 'electric-up-to-date': '' };
const upToDate = { headers: { control: 'up-to-date' } };
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(input), 'http://app.test');
	const who = new Headers(init?.headers).get('authorization') ?? '';
	const rows = ['1', '2'].map((id) => ({ id, name: `${who} ${id}` }));
	await wait(5);
	if (!url.pathname.endsWith('/sync/shape')) return Response.json({ items: rows, page: 1, pageCount: 1, total: 2, pageSize: 50, nextCursor: null });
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
same('nothing reads the feed: what REST answered', [tagCollection.size, names()], [0, both]);
const reading = tagCollection.subscribeChanges(() => {});
await until('the feed is loaded and waits', () => tagCollection.size === 2 && tell !== undefined);
same('the feed is loaded', names(), both);

const next = tell!;
tell = undefined;
next(Response.json([{ key: '1', value: { id: '1' }, headers: { operation: 'delete' } }, upToDate], { headers: { ...headers, 'electric-offset': '2_0' } }));
await until('the row left the feed', () => tagCollection.size === 1 && tell !== undefined);
same('a row that left the feed', names(), [[[null, null, false], ['ada 2', 'ada 2', true]], 1, ['2'], 1]);

tell!(Response.json({ code: 'not_granted', message: 'no' }, { status: 403 }));
await until('the feed is refused', () => tagCollection.size === 0);
same('a feed that is refused', names(), [[[null, null, false], [null, null, false]], 0, [], 0]);
reading.unsubscribe();

const server = spawnSync('bun', ['--tsconfig-override=tsconfig.frontend.json', 'run/names-gone.ts', 'server'], { encoding: 'utf8' });
same('two people ask a server at once', server.stdout.trim().split('\n').at(-1), JSON.stringify(['ada 1', 'bo 1']));
console.log('names gone OK: a row that left its feed is found by no id, and a server hands nobody somebody else’s');
process.exit(0);
