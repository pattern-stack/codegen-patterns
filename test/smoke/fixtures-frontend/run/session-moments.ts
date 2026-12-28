/**
 * The session changes at any moment while an answer is being read, a list's second page is about to be asked for, or a row is
 * on its way into the page's cache, or the lines of a saved receipt into theirs: whoever is here from then on gets nothing of the one before.
 *
 * Between an answer and the page lie some steps of the JavaScript queue, and an app may change the session in each. So the same
 * reads are made again and again, and each time the change comes one step later.
 */
import { QueryClient, QueryObserver } from '@tanstack/react-query';

Object.defineProperty(globalThis, 'window', { value: globalThis, configurable: true, writable: true });

/** Steps from an answer's text to the change: past the last step in which anything of the first person moves. */
const STEPS = 60;
let signedIn = '';
/** The lists asked for as a collection asks for its own. */
let asked: string[] = [];
let onRequest: (() => void) | null = null;
/** Runs once, some steps after the next answer's text is there. */
let after: { steps: number; run: () => void } | null = null;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const row = (id: string, who: string) => ({ id, name: who, email: who, accountId: null });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(input), 'http://app.test');
	const who = signedIn;
	const live = url.searchParams.get('live') === 'true';
	if (url.search === '' && !url.pathname.endsWith('/1')) asked.push(url.pathname.replace('/api', ''));
	if (url.searchParams.has('feed') && !live) asked.push(url.searchParams.get('feed')!);
	onRequest?.();
	// The next person's answers take a while, so what the page holds until then can be seen.
	if (who.startsWith('bo')) await wait(4);
	if (live) return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
	if (url.searchParams.has('feed')) {
		return Response.json([{ key: '1', value: row('1', who), headers: { operation: 'insert' } }, { headers: { control: 'up-to-date' } }], {
			headers: { 'electric-handle': `h ${who}`, 'electric-offset': '1_0', 'electric-schema': '{}', 'electric-up-to-date': '' },
		});
	}
	const page = Number(url.searchParams.get('page') ?? 1);
	const said = JSON.stringify(init?.method === 'POST' ? { ...row('9', who), lines: [{ id: '9', receiptId: '9', description: who }] } : /\/\w+$/.test(url.pathname) && url.pathname.endsWith('/1') ? row('1', who) : { items: [row(String(page), who)], page, pageCount: 2, total: 2, pageSize: 1, nextCursor: null });
	return {
		ok: true,
		status: 200,
		text: () => {
			const text = Promise.resolve(said);
			const then = after;
			after = null;
			if (then) {
				let left = then.steps;
				const next = (): void => void (left-- > 0 ? Promise.resolve().then(next) : then.run());
				next();
			}
			return text;
		},
	};
}) as unknown as typeof fetch;

const { contactApi, contactCollection, contactHooks, createResolvers, emptyWithSession, hydrateResolverCache, partyCollection, queryClient, setSession } = await import(
	'../apps/frontend/src/generated/index'
);
const { receiptApi, receiptLineCollection, receiptLineKeys } = await import('../apps/frontend/src/generated/index');
const { savedWithParts } = await import('../apps/frontend/src/generated/session-holders');
const { currentSession } = await import('../apps/frontend/src/generated/session');
const { createLookups } = await import('../apps/frontend/src/generated/store/lookups');

function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}

// ---- What a page holds rows in: `contacts` over REST, `parties` from a feed. No generated hook runs here, so the app's own client is told of by the app.
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
emptyWithSession(client);
const query = new QueryObserver(client, { queryKey: contactHooks.keys.detail('1'), queryFn: () => contactApi.get('1') });
const onGenerated = new QueryObserver(queryClient, { queryKey: ['me'], queryFn: () => contactApi.get('1') });
const watching = [query.subscribe(() => {}), onGenerated.subscribe(() => {})];
const rows = [contactCollection, partyCollection, receiptLineCollection].map((collection) => collection.subscribeChanges(() => {}));
const lookups = createLookups();
const resolvers = createResolvers();
/** Its second row is on no page: it comes from what reads every page. */
const places = (): Record<string, unknown> => ({
	'the query': query.getCurrentResult().data,
	"a query on the generated client, of the app's own": onGenerated.getCurrentResult().data,
	'the collection': [...contactCollection.values()],
	'the lines of receipts': [...receiptLineCollection.values()],
	'the lookups': [...(lookups.current?.contacts.values() ?? [])],
	'the resolver cache': resolvers.contact('2'),
});

const wrong: string[] = [];
let people = 0;
for (const [what, read] of Object.entries({
	'every page of a list': async () => JSON.stringify(await contactApi.listAll()),
	'a query': () => query.refetch(),
	"a query of the app's own": () => onGenerated.refetch(),
	'a receipt saved with its lines': () =>
		savedWithParts(receiptApi.create({ merchant: 'shop', boughtAt: new Date(0), lines: [{ description: 'bread' }] }), {
			lines: { lists: receiptLineKeys.lists(), collection: receiptLineCollection },
		}),
	'a collection': () => contactCollection.utils.refetch(),
	'the lookups': () => {
		lookups.clear();
		return lookups.hydrate();
	},
	'the resolver cache': () => hydrateResolverCache(),
})) {
	let during = 0;
	for (let steps = 0; steps < STEPS; steps += 1) {
		people += 1;
		const [before, next] = [`ada-${people}`, `bo-${people}`];
		signedIn = before;
		setSession(before);
		await wait(1);
		let done = false;
		after = {
			steps,
			run: () => {
				if (!done) during += 1;
				signedIn = next;
				setSession(next);
			},
		};
		const came = await read().catch(() => 'nothing');
		done = true;
		// Two people's rows in one list. The whole list of one may be handed over a step after the change: it was read before it.
		if (typeof came === 'string' && came.includes(before) && came.includes(next)) wrong.push(`${what}, ${steps} steps after: ${came}`);
		await wait(1);
		for (const [where, holds] of Object.entries(places())) {
			if (JSON.stringify(holds ?? null).includes(before)) wrong.push(`${where}, after ${what} and ${steps} steps: ${JSON.stringify(holds)}`);
		}
		// What was emptied is on its way for the next person, or there.
		if ([query, onGenerated].some((shown) => shown.getCurrentResult().data === undefined && !shown.getCurrentResult().isFetching)) wrong.push(`nothing, and not asked for, after ${what} and ${steps} steps`);
	}
	same(`${what}: some changes came while it was being read, and some after`, during > 2 && during < STEPS, true);
}
same('what a session held of the one before', wrong.slice(0, 6), []);

// ---- Everything is the next person's in the end, the rows on no page too.
await wait(40);
for (const [where, holds] of Object.entries(places())) same(where, JSON.stringify(holds ?? null).includes(signedIn), true);

// ---- Somebody else is said while everybody still lets go, or starts anew: the last word stands, and each list is asked for once.
const names = (): string[][] => [contactCollection, partyCollection].map((collection) => [...collection.values()].map((row) => (row as unknown as { name: string }).name));
for (const [when, whenever] of Object.entries({
	'as the rows go': (say: () => void) => contactCollection.subscribeChanges(say),
	'as they are asked for': (say: () => void) => {
		onRequest = say;
		return { unsubscribe: () => (onRequest = null) };
	},
})) {
	signedIn = 'ada';
	setSession(`ada ${when}`);
	await wait(30);
	const heard = whenever(() => {
		heard.unsubscribe();
		signedIn = 'cy';
		setSession(`cy ${when}`);
	});
	signedIn = 'bo';
	setSession(`bo ${when}`);
	await wait(30);
	same(`said again ${when}`, [currentSession(), names()], [`cy ${when}`, [['cy'], ['cy']]]);
	asked = [];
	signedIn = 'di';
	setSession(`di ${when}`);
	await wait(30);
	same(`after somebody was said ${when}`, [asked.sort(), names()], [['/contacts', '/receipt_lines', 'parties'], [['di'], ['di']]]);
}

// ---- What an app does as the rows go fails: it hears of it, and the rest is the next person's.
const failing = partyCollection.subscribeChanges(() => {
	throw new Error("the app's own");
});
signedIn = 'ed';
let said = '';
try {
	setSession('ed');
} catch (error) {
	said = (error as Error).message;
}
failing.unsubscribe();
await wait(30);
same("after a listener of the app's failed", [said, names()[0], query.getCurrentResult().data?.name], ["the app's own", ['ed'], 'ed']);

setSession('');
same('nobody, said as an empty text', currentSession(), null);
for (const stop of watching) stop();
for (const watched of rows) watched.unsubscribe();
console.log(`session moments OK: the session changed at each of ${STEPS} steps after an answer, and nothing of it came through`);
process.exit(0);
