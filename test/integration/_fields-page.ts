/**
 * The page `live-fields` opens, a process of its own for each: the generated collections and REST client of a generated frontend,
 * read through a live query as a component reads them. It is run in a folder that has the packages a generated frontend installs,
 * with that project's generated frontend in `generated/`.
 *
 * It decides nothing. It keeps every answer it got, its body included, and says over IPC what it holds.
 */
import { Window } from 'happy-dom';

export type Live = 'purchases' | 'purchase_lines' | 'vouchers' | 'parcels' | 'shops';
export type Api = 'purchase' | 'purchaseLine' | 'voucher' | 'parcel';

/** A request the page made, and what it was answered with. */
export interface Asked {
	readonly method: string;
	readonly path: string;
	readonly feed: string | null;
	/** Where a feed was asked from: `-1` is its start. */
	readonly offset: string | null;
	readonly waits: boolean;
	readonly from: number;
	/** When it was over: answered, or ended by the page. */
	to?: number;
	status?: number;
}
export interface Holds {
	readonly rows: readonly Readonly<Record<string, unknown>>[];
	readonly ready: boolean;
	/** What the feed's hook would say is wrong. */
	readonly problem: string | null;
}
export interface Commands {
	/** Opens each feed, as a component that reads it does. */
	open: { take: { feeds: readonly Live[] }; give: null };
	holds: { take: { feed: Live }; give: Holds };
	/** How many rows, and how many of them have any custom field: for feeds too big to send over. */
	count: { take: { feed: Live }; give: { rows: number; withFields: number; ready: boolean } };
	asked: { take: Record<never, never>; give: readonly Asked[] };
	/** The answers so far whose bytes hold this text. */
	answered: { take: { text: string }; give: readonly Asked[] };
	/** A call of the generated REST client. */
	call: { take: { api: Api; method: 'create' | 'update' | 'delete' | 'get'; args: readonly unknown[] }; give: unknown };
	/** An update by the generated client, and how many milliseconds passed until the page's row holds `value` under `key`. */
	saveAndSee: { take: { api: Api; feed: Live; id: string; data: object; key: string; value: unknown }; give: number };
}
export type Command = { [K in keyof Commands]: { readonly n: number; readonly do: K } & Commands[K]['take'] }[keyof Commands];
export interface Reply {
	readonly n: number;
	readonly value?: unknown;
	readonly failed?: string;
}

/** `spread`: which part of its wait before it opens a feed anew the page takes; left alone when absent. */
const { url, origin, as, spread } = JSON.parse(process.argv[2]!) as { url: string; origin: string; as: string; spread?: number };

const browser = new Window({ url: `${origin}/` });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: browser[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: browser, configurable: true, writable: true });
if (spread !== undefined) {
	// As `fixtures-frontend/run/fields-live.ts` does: the draws stay different from one another.
	let draws = 0;
	Math.random = () => spread + (draws++ % 1000) / 1e9;
}

const asked: Asked[] = [];
const bodies: string[] = [];
const network = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const at = new URL(String(input), origin);
	if (!at.pathname.startsWith('/api/')) throw new Error(`the page asked for ${at}, which is no request of the app's`);
	const path = at.pathname.slice('/api'.length);
	const one: Asked = {
		method: init?.method ?? 'GET',
		path,
		feed: at.searchParams.get('feed'),
		offset: at.searchParams.get('offset'),
		waits: at.searchParams.get('live') === 'true',
		from: Date.now(),
	};
	const n = asked.push(one) - 1;
	let answer: Response;
	let body: ArrayBuffer;
	try {
		answer = await network(`${url}${path}${at.search}`, init);
		body = await answer.arrayBuffer();
		one.status = answer.status;
		bodies[n] = new TextDecoder().decode(body);
	} finally {
		one.to = Date.now();
	}
	return new Response([204, 304].includes(answer.status) ? null : body, { status: answer.status, statusText: answer.statusText, headers: answer.headers });
}) as typeof fetch;

const generated = await import('./generated/index');
const auth = await import('./auth');
const { createLiveQueryCollection } = await import('@tanstack/react-db');

const COLLECTIONS = {
	purchases: generated.purchaseCollection,
	purchase_lines: generated.purchaseLineCollection,
	vouchers: generated.voucherCollection,
	parcels: generated.parcelCollection,
	shops: generated.shopCollection,
};
const APIS = { purchase: generated.purchaseApi, purchaseLine: generated.purchaseLineApi, voucher: generated.voucherApi, parcel: generated.parcelApi };

auth.signIn(as);
generated.setSession(as);

type Row = Record<string, unknown> & { id: string };
const open = new Map<Live, { values(): Iterable<unknown>; isReady(): boolean }>();
const rowsOf = (feed: Live): Row[] => [...open.get(feed)!.values()] as Row[];

const COMMANDS: { [K in keyof Commands]: (take: Commands[K]['take']) => Commands[K]['give'] | Promise<Commands[K]['give']> } = {
	open: ({ feeds }) => {
		for (const feed of feeds) {
			const rows = createLiveQueryCollection({ query: (q) => q.from({ row: COLLECTIONS[feed] as typeof generated.purchaseCollection }), startSync: true });
			open.set(feed, rows);
		}
		return null;
	},
	holds: ({ feed }) => ({
		rows: rowsOf(feed),
		ready: open.get(feed)!.isReady(),
		problem: generated.feedProblem(feed)?.reason ?? null,
	}),
	count: ({ feed }) => {
		const rows = rowsOf(feed);
		return { rows: rows.length, withFields: rows.filter((row) => Object.keys((row.fields as object | undefined) ?? {}).length > 0).length, ready: open.get(feed)!.isReady() };
	},
	asked: () => asked,
	answered: ({ text }) => asked.filter((_, n) => bodies[n]?.includes(text)),
	call: ({ api, method, args }) => (APIS[api][method] as (...args: unknown[]) => Promise<unknown>)(...args),
	saveAndSee: async ({ api, feed, id, data, key, value }) => {
		const want = JSON.stringify(value);
		const from = performance.now();
		const saved = APIS[api].update(id, data as never);
		for (const giveUp = from + 10_000; JSON.stringify((rowsOf(feed).find((row) => row.id === id)?.fields as Record<string, unknown> | undefined)?.[key]) !== want; ) {
			if (performance.now() > giveUp) throw new Error(`the page never showed ${key}=${want} of ${id}`);
			await new Promise((next) => setTimeout(next, 1));
		}
		const took = performance.now() - from;
		await saved;
		return took;
	},
};

process.on('message', async ({ n, do: what, ...take }: Command) => {
	try {
		process.send!({ n, value: await (COMMANDS[what] as (take: unknown) => unknown)(take) } satisfies Reply);
	} catch (error) {
		process.send!({ n, failed: String((error as Error)?.stack ?? error) } satisfies Reply);
	}
});
process.send!({ n: -1 } satisfies Reply);
