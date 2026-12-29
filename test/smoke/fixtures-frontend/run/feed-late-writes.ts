/**
 * What comes of a feed after it is over is not the page's: after the session changed, and after the feed was refused.
 *
 * The library that asks for a feed goes quiet once it is let go, so these can't be made to happen through it. A stand-in
 * that goes on writing takes its place here; `sync/live.ts` itself is the generated one.
 */
import { plugin } from 'bun';

interface Page {
	begin(): void;
	write(change: unknown): void;
	commit(): void;
	truncate(): void;
	markReady(): void;
}
interface Opened {
	page: Page;
	shape: { fetchClient: typeof fetch; onError: (error: Error) => void; url: string };
}
const opened: Opened[] = [];
plugin({
	name: 'a library that goes on writing',
	setup(build) {
		build.module('@tanstack/electric-db-collection', () => ({
			loader: 'object',
			exports: {
				electricCollectionOptions: ({ shapeOptions }: { shapeOptions: Opened['shape'] }) => ({
					utils: {},
					sync: { sync: (page: Page) => void opened.push({ page, shape: shapeOptions }) },
				}),
			},
		}));
	},
});
Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });

const { liveCollection, feedProblem } = await import('../apps/frontend/src/generated/sync/live');
const { setSession } = await import('../apps/frontend/src/generated/session');

function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}

/** What reached the page, in order. */
let reached: string[] = [];
const step = (name: string) => () => void reached.push(name);
const page: Page = { begin: step('begin'), write: step('write'), commit: step('commit'), truncate: step('truncate'), markReady: step('markReady') };
const writes = (to: Page): string[] => {
	reached = [];
	to.begin();
	to.write({});
	to.truncate();
	to.commit();
	to.markReady();
	return reached;
};
const EVERY = ['begin', 'write', 'truncate', 'commit', 'markReady'];
const refused = (): Response => Response.json({ code: 'not_granted', message: 'no' }, { status: 403 });
let answer: () => Promise<Response> = async () => refused();
let sent = 0;
globalThis.fetch = (async () => {
	sent += 1;
	return answer();
}) as unknown as typeof fetch;

const feed = liveCollection<{ id: string }>('opportunities', { getKey: (row) => row.id });
setSession('ada');
/** What of the collection a change of the session writes to: whether it is ready. */
const collection = { _lifecycle: { status: 'ready', hasBeenReady: true }, _sync: { preloadPromise: Promise.resolve() as Promise<void> | null } };
const leave = feed.sync.sync({ ...page, collection } as never) as () => void;
const [ada] = opened;
same('what an open feed writes', writes(ada!.page), EVERY);

// ---- The person changes, with an answer of the first one's still on its way.
let letGo = (): void => {};
answer = () => new Promise((resolve) => (letGo = () => resolve(refused())));
const late = ada!.shape.fetchClient(`${ada!.shape.url}?offset=-1`);
setSession('bo');
same('a feed opened anew, at an address of its own', [opened.length, opened[1]!.shape.url === ada!.shape.url], [2, false]);
same('the collection is loading again', collection, { _lifecycle: { status: 'loading', hasBeenReady: false }, _sync: { preloadPromise: null } });
same('what the feed of before still writes', writes(ada!.page), []);
reached = [];
letGo();
await late;
ada!.shape.onError(new Error('no feed'));
same('what a refusal of the feed of before does to the page', [reached, feedProblem('opportunities')], [[], null]);
const before = sent;
await ada!.shape.fetchClient(`${ada!.shape.url}?offset=-1`).catch(() => {});
same('the feed of before is not asked for again', sent - before, 0);
const bo = opened[1]!;
same('what the feed of now writes', writes(bo.page), EVERY);

// ---- Refused: its rows go, and nothing puts one back. It is still said to be ready, so that nothing waits for it.
answer = async () => refused();
reached = [];
await bo.shape.fetchClient(`${bo.shape.url}?offset=-1`);
same('a refused feed is emptied', reached, ['begin', 'truncate', 'commit']);
same('what a refused feed still writes', writes(bo.page), ['markReady']);
same('its problem', feedProblem('opportunities')?.reason, 'not_granted');

leave();

// ---- A library that keeps its own things under other names: the rows go all the same, and nothing fails.
const other = liveCollection<{ id: string }>('tags', { getKey: (row) => row.id });
const leaveOther = other.sync.sync({ ...page, collection: {} } as never) as () => void;
reached = [];
setSession('cy');
same('what a change does to a collection it knows nothing of', reached, ['begin', 'truncate', 'commit']);
leaveOther();
console.log('feed late writes OK: what comes of a feed that is over, or refused, does not reach the page');
process.exit(0);
