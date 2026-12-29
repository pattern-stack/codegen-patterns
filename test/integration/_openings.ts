/**
 * Every way there is to ask a feed for what happened in it earlier (SYNC-2). Electric keeps one log for each rule and gives it to
 * whoever asks from the start, or from any place in it, so what was deleted is read back out of the log and not out of the rows.
 */
import type { ElectricStack } from './_electric';
import type { FeedRule } from '../../runtime/sync/feed-rule';
import { ASK_AGAIN_MS } from '../../runtime/sync/gateway';
import type { FeedDefinition } from '../../runtime/sync/open-feed';
import type { FeedPosition, FeedSource } from './_feed';

/** What one request says beside the feed. */
interface Way {
	readonly query: Readonly<Record<string, string>>;
	/** A subset, in the body. */
	readonly body?: Readonly<Record<string, unknown>>;
}

/** How long a request that waits for a change is waited for. Nothing changes meanwhile, so what it says it says at once. Any other has to answer. */
const WAIT_MS = 1_500;
const ANSWER_MS = 20_000;

/** The ways into the log of the feed whose handles are `places`, by name. `subsets`: for a feed that takes them. */
function ways(places: Readonly<Record<string, FeedPosition>>, subsets: boolean): Record<string, Way> {
	const found: Record<string, Way> = { 'from the start': { query: { offset: '-1' } }, 'no handle, 0_0': { query: { offset: '0_0' } } };
	for (const [whose, { handle, offset }] of Object.entries(places)) {
		for (const [name, at] of Object.entries({ '-1': '-1', '0_0': '0_0', '0_inf': '0_inf', 'its own offset': offset, now: 'now' })) {
			const place = { handle: handle!, offset: at };
			found[`${whose}, ${name}`] = { query: place };
			found[`${whose}, ${name}, waiting`] = { query: { ...place, live: 'true' } };
			found[`${whose}, ${name}, log=full`] = { query: { ...place, log: 'full' } };
			found[`${whose}, ${name}, log=changes_only`] = { query: { ...place, log: 'changes_only' } };
			if (!subsets) continue;
			found[`${whose}, ${name}, a subset`] = { query: place, body: { where: 'true = true' } };
			found[`${whose}, ${name}, an empty subset`] = { query: place, body: {} };
			found[`${whose}, ${name}, a subset in the query`] = { query: { ...place, subset__where: 'true = true' } };
		}
		found[`${whose}, said to have expired`] = { query: { offset: '-1', expired_handle: handle! } };
	}
	return found;
}

async function said(source: FeedSource, { query, body }: Way): Promise<string> {
	const url = source.shapeUrl();
	for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
	const waits = query.live === 'true';
	const signal = AbortSignal.timeout(waits ? WAIT_MS : ANSWER_MS);
	const ask = (until: AbortSignal) =>
		fetch(url, {
			signal: until,
			headers: { ...source.headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
			...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
		});
	try {
		const response = await (source.direct && !waits ? askTwice(ask, signal) : ask(signal));
		// What an answer says in its headers is said too.
		return `${JSON.stringify([...response.headers])} ${await response.text()}`;
	} catch (error) {
		if (waits && signal.aborted) return '';
		throw error;
	}
}

/**
 * Electric can forget a question that comes in the moment it makes a feed, and all the ways are asked at once. The gateway lets go
 * of such a question and asks once more; asked of Electric itself, the test does it. A feed behind the gateway is asked once, so a
 * gateway that forgets as well is still a red.
 */
async function askTwice(ask: (until: AbortSignal) => Promise<Response>, signal: AbortSignal): Promise<Response> {
	const first = new AbortController();
	const letGo = setTimeout(() => first.abort(), ASK_AGAIN_MS);
	try {
		return await ask(AbortSignal.any([first.signal, signal]));
	} catch (error) {
		if (!first.signal.aborted || signal.aborted) throw error;
		console.warn(`[test] Electric had not begun to answer a question of the test's own after ${ASK_AGAIN_MS} ms and is asked once more`);
		return await ask(signal);
	} finally {
		// An answer that has begun is never cut.
		clearTimeout(letGo);
	}
}

/** Which of `words` are read back, and by which ways: `{ word: [way, …] }`, with only the words somebody read. */
export async function readBack(
	source: FeedSource,
	words: readonly string[],
	places: Readonly<Record<string, FeedPosition>>,
	{ subsets = false }: { subsets?: boolean } = {},
): Promise<Record<string, string[]>> {
	const answers = await Promise.all(Object.entries(ways(places, subsets)).map(async ([name, way]) => [name, await said(source, way)] as const));
	const read = words.map((word) => [word, answers.filter(([, text]) => text.includes(word)).map(([name]) => name)] as const);
	return Object.fromEntries(read.filter(([, by]) => by.length > 0));
}

/**
 * The control: a feed asked of Electric itself with its rule as it is, without what makes it one person's own. It is the one feed
 * everybody with that rule would share.
 */
export function sharedFeed(stack: ElectricStack, { table, where, params }: FeedRule, { columns, load }: Pick<FeedDefinition, 'columns' | 'load'>): FeedSource {
	return {
		direct: true,
		shapeUrl() {
			const url = stack.shapeUrl();
			url.searchParams.set('table', table);
			if (load === 'on_demand') url.searchParams.set('log', 'changes_only');
			if (where !== null) url.searchParams.set('where', where);
			for (const [n, value] of Object.entries(params)) url.searchParams.set(`params[${n}]`, value);
			url.searchParams.set('columns', columns.map((name) => `"${name}"`).join(','));
			return url;
		},
	};
}
