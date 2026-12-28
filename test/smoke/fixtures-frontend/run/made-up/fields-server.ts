/**
 * A page and a made-up server with its Electric, for the scripts where a workspace changes its custom fields. Not a script:
 * the smoke runs the files of `run/` only.
 */
import { Window } from 'happy-dom';

/** Makes the page at `origin` the one this process is, and answers its requests from the made-up server. */
export function madeUp(origin: string) {
	const page = new Window({ url: origin });
	for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
		Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
	}
	Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });

	// The page waits a random part of 5 s before it opens a feed anew. Here the script says which part.
	let draws = 0;
	Math.random = () => server.part + (draws++ % 1000) / 1e9;
	const printed: string[] = [];
	console.error = (...args: unknown[]) => void printed.push(args.map(String).join(' '));
	console.warn = console.error;

	const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
	function same(what: string, got: unknown, expected: unknown): void {
		if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
	}

	/** What the script changes and reads of the server, and of the page's chance. */
	const server = {
		part: 0.02,
		/** Electric's handle of the table, which a new shape changes. */
		handle: 'h1',
		/** What the next answer of a feed says the version is, where it isn't what the fields say: a change that is gone again. */
		claimed: null as string | null,
		/** While true, the fields can't be read. */
		unreadable: false,
		/** While true, the list of fields comes without `fields-version`: the page may read the header on a feed only. */
		unversioned: false,
		/** Holds back every answer about the fields while it is there. */
		slow: null as Promise<void> | null,
		/** How often the fields of the purchases were asked for. */
		fieldsAsked: 0,
		/** The saves the server has, and what holds their answer back. */
		saves: [] as string[],
		held: null as Promise<void> | null,
	};

	// ---- The server: what the workspace's fields are, and the rows each feed has, whose values go by the fields' keys.
	interface Field {
		id: string;
		key: string;
		label?: string;
		type: string;
	}
	let version = 'v1';
	let fields: Field[] = [{ id: 'f1', key: 'budget', type: 'number' }];
	const defined = (next: string, ...now: Field[]): void => {
		version = next;
		fields = now;
	};
	const rows = (): { id: string }[] =>
		['1', '2'].map((id) => ({ id, account_id: '1', title: `row ${id}`, fields: JSON.stringify(Object.fromEntries(fields.map((field) => [field.key, id]))) }));

	/** One feed: what was asked of it, and the request that waits for a change, if there is one. */
	interface Feed {
		readonly asked: URLSearchParams[];
		waiting: ((instead?: Response) => void) | null;
	}
	const feeds: Record<string, Feed> = {};
	const feedOf = (name: string): Feed => (feeds[name] ??= { asked: [], waiting: null });
	/** How often a feed was read from its start. */
	const openings = (name = 'purchases'): number => feedOf(name).asked.filter((query) => query.get('offset') === '-1').length;
	/** How long the second part of a feed's first read takes: a big table over a slow network. */
	const SLOW = 150;

	/**
	 * As Electric does: a feed read from its start gives its rows in parts, and only a later answer says that it is up to date. Here
	 * the first part has one row, and the second, which takes a while, the other.
	 */
	async function answer(live: boolean, from: number): Promise<Response> {
		const said = server.claimed ?? version;
		server.claimed = null;
		const first = from === 0;
		const second = !live && from === 1;
		if (second) await wait(SLOW);
		const sent = first ? rows().slice(0, 1) : second ? rows().slice(1) : [];
		const messages = sent.map((value) => ({ key: (value as { id: string }).id, value, headers: { operation: 'insert' } }));
		return new Response(JSON.stringify([...messages, ...(first ? [] : [{ headers: { control: 'up-to-date' } }])]), {
			headers: {
				'content-type': 'application/json',
				// Electric keeps a table's handle while the table is the same.
				'electric-handle': server.handle,
				'electric-offset': `${first ? 0 : from}_0`,
				...(live && { 'electric-cursor': '1' }),
				'electric-schema': JSON.stringify({ fields: { type: 'jsonb' } }),
				...(!first && { 'electric-up-to-date': '' }),
				'fields-version': said,
			},
		});
	}

	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input), origin);
		if (url.pathname.endsWith('/custom-fields')) {
			if (url.pathname.endsWith('/purchases/custom-fields')) server.fieldsAsked += 1;
			await server.slow;
			if (server.unreadable) return new Response('later', { status: 500 });
			return new Response(JSON.stringify(fields), { headers: { 'content-type': 'application/json', ...(!server.unversioned && { 'fields-version': version }) } });
		}
		if (init?.method === 'PATCH') {
			server.saves.push(`${url.pathname} ${String(init.body)}`);
			await server.held;
			return Response.json({ id: '1', accountId: '1', title: 'saved', fields: {} });
		}
		if (!url.pathname.endsWith('/shape')) return Response.json({ items: [], page: 1, pageCount: 1, total: 0, pageSize: 50, nextCursor: null });
		const query = url.searchParams;
		const feed = feedOf(query.get('feed')!);
		feed.asked.push(query);
		const offset = query.get('offset')!;
		const from = offset === '-1' ? 0 : Number(offset.split('_')[0]) + 1;
		if (query.get('live') !== 'true') return answer(false, from);
		return new Promise<Response>((resolve, reject) => {
			feed.waiting = (instead) => {
				feed.waiting = null;
				resolve(instead ?? answer(true, from));
			};
			init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
		});
	}) as typeof fetch;

	async function until(what: string, holds: () => boolean, ms = 4_000): Promise<void> {
		for (let at = 0; at < ms && !holds(); at += 10) await wait(10);
		if (!holds()) {
			const asked = Object.entries(feeds).map(([name, feed]) => `${name}: ${feed.asked.map(String).join('\n  ')}`);
			throw new Error(`never: ${what}\nasked: ${asked.join('\n')}\nprinted: ${printed.join('\n') || 'nothing'}`);
		}
	}
	/** A change the server has to say: the request that waits is answered, with no row changed. */
	async function answered(name = 'purchases', instead?: Response): Promise<void> {
		await until(`a request of ${name} waits for a change`, () => feedOf(name).waiting !== null);
		feedOf(name).waiting!(instead);
	}

	return { page, server, printed, wait, same, defined, feeds, feedOf, openings, until, answered };
}
