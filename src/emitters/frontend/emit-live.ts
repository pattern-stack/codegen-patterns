/**
 * Frontend emitter: `sync/live.ts`, the only code in the browser that talks to a feed (SYNC-3, `docs/specs/SYNC-3.md`).
 *
 * Emitted when at least one collection is live. Its own body is the same for every project: only the feeds' names are not.
 */

import { join } from 'node:path';
import type { DateKind } from '../../derived/rows/index.js';
import { resolveSync } from '../../derived/sync/mode';
import type { FrontendEmitContext } from './types';
import { SERVER_MODULE } from './emit-server';
import { SESSION_MODULE } from './emit-session';
import { SESSION_HOLDERS_MODULE } from './emit-session-holders';
import { withBanner, writeFile, type WriteFile } from './emit-utils';
import type { ClientGraph } from './graph-model';

export const LIVE_MODULE = 'sync/live';

/** For each kind of date: the feed's name for the column type, and the function of `sync/live.ts` that reads it. */
export const FEED_DATES: Readonly<Record<DateKind, { type: string; reader: string }>> = {
	timestamptz: { type: 'timestamptz', reader: 'zonedDate' },
	timestamp: { type: 'timestamp', reader: 'zonelessDate' },
	day: { type: 'date', reader: 'dayDate' },
};

/** The names of the feeds the browser reads, sorted: each live entity's and each live link's, as the server's feeds are named. */
export function liveFeeds(ctx: FrontendEmitContext, graph: ClientGraph | null): string[] {
	return [
		...ctx.entities.filter((e) => resolveSync(e.sync, ctx.config.globalSyncMode).mode === 'electric').map((e) => e.plural),
		...(graph?.junctions ?? []).map((j) => j.plural),
	].sort((a, b) => a.localeCompare(b));
}

export function buildLiveFile(feeds: readonly string[]): string {
	const body = `import type { Row, ShapeStreamOptions } from '@electric-sql/client';
import type { EntityHooks } from '@pattern-stack/frontend-patterns';
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import type { CollectionConfig } from '@tanstack/react-db';
import { useSyncExternalStore } from 'react';
import { toServer } from '../${SERVER_MODULE}';
import { currentSession, onSession, sessionNumber } from '../${SESSION_MODULE}';
import { eachSession } from '../${SESSION_HOLDERS_MODULE}';

// "The library" below is @electric-sql/client, which asks for a feed and goes on asking. It tells a page nothing while a feed
// can't be reached. When one is refused it stops, says the feed is ready, and leaves its rows where they are.

/** A live feed, by the name the server gives it. */
export type FeedId =
${feeds.map((feed) => `\t| '${feed}'`).join('\n')};

/**
 * Why a feed's rows are missing or may be old. It is an Error, so a hook's \`error\` can be it.
 *
 * \`reason\` is what code can tell apart:
 *   - 'no_session': the app hasn't said whose rows this page holds, or said nobody's. The feed isn't asked for.
 *   - 'unavailable': the feed can't be reached. It keeps its rows, and is asked for again until it can.
 *   - 'signed_out': the server knows nobody by the sign-in that was sent, and was asked twice. The feed has stopped.
 *   - 'unreadable': something answered, and not with a feed. The feed has stopped.
 *   - anything else: the server refused, and this is its own code ('refused' when it gave none). The feed has stopped.
 *
 * A feed that has stopped holds no rows, and keeps its problem until the page is loaded anew or the feed is opened anew.
 */
export class FeedProblem extends globalThis.Error {
	override readonly name = 'FeedProblem';
	readonly feed: FeedId;
	readonly reason: string;
	/** The answer's HTTP status; null when there was no answer. */
	readonly status: number | null;

	constructor(feed: FeedId, reason: string, message: string, status: number | null) {
		super(message);
		this.feed = feed;
		this.reason = reason;
		this.status = status;
	}
}

const problems = new globalThis.Map<FeedId, FeedProblem>();
/** For each feed, the one problem it has while there is no session: always the same object, as React asks of what it reads. */
const unasked = new globalThis.Map<FeedId, FeedProblem>();
/** The feeds that have given their rows in the session of now, or were refused. */
const loaded = new globalThis.Set<FeedId>();
const listeners = new globalThis.Set<() => void>();
/** The rows a feed had when it was closed, by \`closings\`, for the names a page still looks up. They are the session's of now. */
const closed = new globalThis.Map<string, { rows: globalThis.ReadonlyMap<string | number, unknown>; closing: number }>();
let closings = 0;
/** The feeds whose rows a page has over REST too, to look names up: what they had is kept for no others. */
const lookedUp = new globalThis.Set<string>();
onSession(() => closed.clear());

/** What is wrong with a feed right now, or null. */
export function feedProblem(feed: FeedId): FeedProblem | null {
	if (currentSession() !== null) return problems.get(feed) ?? null;
	const none = unasked.get(feed) ?? new FeedProblem(feed, 'no_session', NO_SESSION, null);
	unasked.set(feed, none);
	return none;
}

const NO_SESSION = "nobody's rows are shown: the app has not said who is signed in (<Session of={…}> or setSession), or says nobody is";

/** The first problem among these feeds, or null. One that is false, null or undefined is left out. */
export function useFeedProblem(...feeds: (FeedId | false | null | undefined)[]): FeedProblem | null {
	const first = (): FeedProblem | null => {
		const found = feeds.find((feed) => feed && feedProblem(feed) !== null);
		return found ? feedProblem(found) : null;
	};
	return useSyncExternalStore(subscribe, first, () => null);
}

/** Whether one of these feeds hasn't given its rows yet. A query over it, once it has, says \`isReady\` for every session after. */
export function useFeedLoading(...feeds: (FeedId | false | null | undefined)[]): boolean {
	const waits = (): boolean => feeds.some((feed) => feed && !loaded.has(feed));
	return useSyncExternalStore(subscribe, waits, () => true);
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	const leave = onSession(listener);
	return () => {
		listeners.delete(listener);
		leave();
	};
}

/** The same problem again is no news: a feed that stays away is asked for again and again. */
function record(feed: FeedId, problem: FeedProblem | null): void {
	const before = problems.get(feed);
	if (before?.reason === problem?.reason && before?.status === problem?.status && before?.message === problem?.message) return;
	if (problem) problems.set(feed, problem);
	else problems.delete(feed);
	for (const listener of listeners) listener();
}

/** What the server said when it refused. A proxy's answer may be no JSON, or have neither. */
async function refusal(feed: FeedId, status: number, body: globalThis.Blob): Promise<FeedProblem> {
	const said = await body.text().then(globalThis.JSON.parse).catch(() => null);
	const text = (value: unknown, otherwise: string): string => (typeof value === 'string' && value !== '' ? value : otherwise);
	const reason = status === 401 ? 'signed_out' : text(said?.code, 'refused');
	return new FeedProblem(feed, reason, text(said?.message, \`the server refused the feed (\${status})\`), status);
}

/** A feed from when a collection opens it until the collection lets it go or the session changes. */
interface Opening {
	readonly feed: FeedId;
	/** Takes the feed's rows off the page. */
	readonly empty: () => void;
	/** Its last request came to nothing. */
	missed: boolean;
	/** The library has stopped it. A tab shown again has it ask once more, and it drops the answer: so that says nothing here. */
	stopped: boolean;
	/** Nothing that still comes of it is for this page. */
	over: boolean;
}

/** The feeds the page holds a request open for: each opening from its start until it is closed or has stopped. */
const held = new globalThis.Set<Opening>();
/** The page has been told that they are too many. */
let warned = false;

/**
 * Watches the browser's record of the requests that end from now on, to say which protocol an answer came over. The record
 * that \`performance\` keeps is no use: it holds 250 requests and drops every later one, and a page can have made that many
 * before its first feed. An observer is given each.
 *
 * Where there is no observer, as in a test's page, or it refuses, the browser doesn't say: a warning never costs a feed.
 */
function watchAnswers() {
	const ended: (globalThis.PerformanceEntry & { nextHopProtocol?: string })[] = [];
	let observer: globalThis.PerformanceObserver | undefined;
	try {
		observer = new globalThis.PerformanceObserver((list) => ended.push(...list.getEntries()));
		observer.observe({ type: 'resource' });
	} catch {
		// Nothing is recorded.
	}
	return {
		/** 'http/1.1', 'h2' and so on, once the answer's body is read; null when the browser doesn't say, as of another origin. */
		protocolOf: ({ url }: globalThis.Response): string | null => {
			ended.push(...(observer?.takeRecords() ?? []));
			return ended.filter((entry) => entry.name === url).at(-1)?.nextHopProtocol || null;
		},
		stop: (): void => observer?.disconnect(),
	};
}

/** Over HTTP/1.1 a browser holds this many connections to one address, and a feed that waits for a change takes one. */
const CONNECTIONS = 6;

/** Says once that the page's feeds hold every connection, unless the protocol is one that has no such limit. */
function warnIfFull(protocol: string | null): void {
	if (warned || held.size < CONNECTIONS || protocol === 'h2' || protocol === 'h3') return;
	warned = true;
	const known = protocol?.startsWith('http/1');
	const feeds = [...held].map((opening) => opening.feed).sort().join(', ');
	globalThis.console.warn(
		\`This page holds \${held.size} live feeds open (\${feeds}), \` +
			(known
				? 'and they come over HTTP/1.1, where a browser holds only six connections to one address. So every other request of the page waits, saves too, for up to 20 seconds. '
				: "and the browser doesn't say over which protocol. Over HTTP/1.1 it holds only six connections to one address, so every other request of the page may wait, saves too, for up to 20 seconds. ") +
			'Two ways out: serve the app with HTTP/2 in front of it, or put \`load: on_demand\` on a big table.',
	);
}

/** Records what is wrong with a feed, or that nothing is, while that is still about the page. */
function tell(opening: Opening, problem: FeedProblem | null): void {
	if (!opening.stopped && !opening.over) record(opening.feed, problem);
}

/** A feed that isn't asked for any more holds no rows: nobody would hear that one of them is no longer the reader's. */
function stop(opening: Opening, problem: FeedProblem): void {
	if (opening.stopped || opening.over) return;
	opening.empty();
	record(opening.feed, problem);
	opening.stopped = true;
	held.delete(opening);
}

/**
 * A request that came to nothing, and is made again. A feed already read past its start is let off the first time: else a
 * network that drops for a second, or isn't back yet when a computer wakes, shows an error on every open page.
 */
function miss(opening: Opening, status: number | null, begun: boolean): void {
	const { feed } = opening;
	if (!begun || opening.missed) {
		tell(opening, new FeedProblem(feed, 'unavailable', "the feed can't be reached right now, and is being asked for again", status));
	}
	opening.missed = true;
}

/**
 * Whether a 200 is half an answer. A server or a proxy that loses its own source part way can end the answer as if it were
 * whole, and the library moves its place on before it reads the rows, so they would be lost. A feed's answer is a list of
 * objects: it ends \`}]\`, or is \`[]\`. Only the two ends are read, so a big feed isn't parsed twice.
 *
 * What this can't see: an answer that stops just after a \`}]\` inside a row's own value (a JSON column, or a text).
 * Anything that doesn't begin like a list is left to the library, which refuses it as no feed.
 */
async function isCut(body: globalThis.Blob): Promise<boolean> {
	if (body.size === 0) return true;
	if (!(await body.slice(0, 64).text()).trimStart().startsWith('[')) return false;
	const end = await body.slice(-64).text();
	return !/(\\}|^\\s*\\[)\\s*\\]\\s*$/.test(end);
}

/** Before a sign-in that wasn't known is sent once more. */
const SIGN_IN_PAUSE = 1_000;

/**
 * Asks for a feed, and records what came of it. It throws only what the network throws, and when the session it was opened in
 * is over: whatever is thrown here, the library asks again, without end, until the feed is closed.
 */
async function ask(opening: Opening, ...[input, init]: globalThis.Parameters<typeof globalThis.fetch>): Promise<globalThis.Response> {
	const { feed } = opening;
	// The library's address is no server's (\`liveCollection\`): from it come only how far the feed was read, and how to wait.
	const query = new globalThis.URL(globalThis.String(input)).searchParams;
	query.set('feed', feed);
	// Once up to date, the library has the server wait for the next change, for up to 20 seconds. After a miss the question is
	// whether the feed is back, so that request doesn't wait, and no cache may answer it.
	const atOnce = query.get('live') === 'true' && opening.missed;
	// A tab shown again asks without \`live\`, from where it had come to: the place says whether the feed has begun.
	const begun = query.get('offset') !== '-1';
	if (atOnce) query.delete('live');
	const send = (): globalThis.Promise<globalThis.Response> => {
		if (opening.over) throw new globalThis.Error(\`The feed \${feed} was closed.\`);
		const { url, headers } = toServer(\`/sync/shape?\${query}\`);
		return globalThis.fetch(url, { ...init, headers, ...(atOnce && { cache: 'no-store' }) });
	};

	let answer: globalThis.Response;
	let body: globalThis.Blob;
	const watched = warned ? null : watchAnswers();
	let protocol: string | null = null;
	try {
		answer = await send();
		if (answer.status === 401) {
			// A server that can't look the sign-in up for a moment says the same as one that doesn't know it.
			await new globalThis.Promise((resolve) => setTimeout(resolve, SIGN_IN_PAUSE));
			answer = await send();
		}
		// To its end, here: an answer cut half way is no answer, and past this point the library would call the feed loaded.
		body = await answer.blob();
		protocol = watched?.protocolOf(answer) ?? null;
		if (answer.status === 200 && (await isCut(body))) throw new globalThis.Error(\`The answer of the feed \${feed} ended half way.\`);
	} catch (error) {
		// The library ends a request itself when the tab is hidden, or when nothing reads the feed any more: no problem of the
		// feed's. It also ends one that waited too long for an answer, and that is one. The reason is its own, not exported.
		if (!init?.signal?.aborted || init.signal.reason === 'live-request-timeout') miss(opening, null, begun);
		throw error;
	} finally {
		watched?.stop();
	}
	const { status } = answer;
	if (status >= 400 && status < 500 && status !== 429 && status !== 409) stop(opening, await refusal(feed, status, body)); // 429: later. 409: start over.
	else if (answer.ok || status === 409) {
		opening.missed = false;
		tell(opening, null);
	} else miss(opening, status, begun);
	// After a refusal has taken this feed out of the count.
	if (watched) warnIfFull(protocol);

	if (answer.body === null) return answer;
	const headers = new globalThis.Headers(answer.headers);
	// The library takes it for the answer to the request that waits, and that one has a cursor.
	if (atOnce) headers.set('electric-cursor', query.get('cursor') ?? '');
	return new globalThis.Response(body, { status, statusText: answer.statusText, headers });
}

// How a feed's dates are read: each as the REST client reads the same value, wherever the browser is. A feed writes
// \`2026-01-31 10:00:00.5+00\`, \`2026-01-31 10:00:00.5\` and \`2026-01-31\`.

/** A moment with its time zone. */
export function zonedDate(value: string): Date {
	return new Date(value.replace(' ', 'T').replace(/([+-]\\d\\d)$/, '$1:00'));
}

/** A moment with none is in UTC, as the server writes and reads it. \`new Date\` alone would take it as local time. */
export function zonelessDate(value: string): Date {
	return new Date(\`\${value.replace(' ', 'T')}Z\`);
}

/** A day is its midnight in UTC. */
export function dayDate(value: string): Date {
	return new Date(value);
}

/** What of a feed is its own: how its dates and its columns' names are read, its key, and the collection's indexes. */
type FeedRead<TRow extends Row<unknown>> = globalThis.Pick<ShapeStreamOptions<never>, 'columnMapper'> & {
	parser?: globalThis.Record<string, (value: string) => Date>;
	getKey: (row: TRow) => string;
} & globalThis.Pick<CollectionConfig<TRow, string | number>, 'autoIndex' | 'defaultIndexType'>;

/**
 * The options of a live collection. The feed is asked for by its name while there is a session, and what the page holds is
 * that session's: when the session changes, its rows go, whatever is still under way is dropped, and the feed is opened anew.
 */
export function liveCollection<TRow extends Row<unknown>>(feed: FeedId, { parser, columnMapper, ...read }: FeedRead<TRow>) {
	const optionsOf = (opening: Opening) =>
		electricCollectionOptions<TRow>({
			id: feed,
			...read,
			shapeOptions: {
				// No server's address, since \`ask\` makes the real one. The library remembers by it, in the browser, how far it has read
				// a feed, and nothing it remembers of one opening may be taken for another's.
				url: \`https://feed.invalid/\${feed}/\${Date.now().toString(36)}\${globalThis.Math.random().toString(36).slice(2)}\`,
				parser: parser as ShapeStreamOptions<never>['parser'],
				columnMapper,
				fetchClient: ((...args: globalThis.Parameters<typeof globalThis.fetch>) => ask(opening, ...args)) as typeof globalThis.fetch,
				// The library has stopped. A refusal is recorded already; anything else is an answer that is no feed.
				onError: (error) => {
					if (opening.stopped || opening.over) return;
					globalThis.console.error(\`The feed \${feed} can't be read.\`, error);
					stop(opening, new FeedProblem(feed, 'unreadable', "the feed's answer can't be read", 200));
				},
			},
		});
	const openingOf = (empty: () => void): Opening => ({ feed, empty, missed: false, stopped: false, over: false });
	let library = optionsOf(openingOf(() => {}));

	return {
		...library,
		// Each opening has its own.
		utils: {
			awaitTxId: (...args: globalThis.Parameters<typeof library.utils.awaitTxId>) => library.utils.awaitTxId(...args),
			awaitMatch: (...args: globalThis.Parameters<typeof library.utils.awaitMatch>) => library.utils.awaitMatch(...args),
		},
		sync: {
			...library.sync,
			sync: (page: globalThis.Parameters<typeof library.sync.sync>[0]) => {
				const empty = (): void => {
					page.begin();
					page.truncate();
					page.commit();
				};
				const open = (): (() => void) => {
					if (currentSession() === null) return () => {};
					const session = sessionNumber();
					const opening = openingOf(empty);
					held.add(opening);
					library = optionsOf(opening);
					/** What the library writes reaches the page while the feed is this page's and hasn't stopped. */
					const whileOpen =
						<TArgs extends unknown[]>(step: (...args: TArgs) => void) =>
						(...args: TArgs): void => {
							if (!opening.stopped && !opening.over) step(...args);
						};
					const left = library.sync.sync({
						...page,
						begin: whileOpen(page.begin),
						write: whileOpen(page.write),
						commit: whileOpen(page.commit),
						truncate: whileOpen(page.truncate),
						markReady: () => {
							if (opening.over) return;
							page.markReady();
							loaded.add(feed);
							for (const listener of listeners) listener();
						},
					});
					return () => {
						closings += 1;
						if (lookedUp.has(feed) && session === sessionNumber() && page.collection.status === 'ready') closed.set(feed, { rows: page.collection.state, closing: closings });
						opening.over = true;
						held.delete(opening);
						if (typeof left === 'function') left();
						else left?.cleanup?.();
						loaded.delete(feed);
						record(feed, null);
					};
				};
				return eachSession(page, open);
			},
		},
	};
}

/**
 * A live entity's hooks: its list and its single row say what is wrong with the feed as they say what is wrong with a
 * request. What the request itself failed with comes first.
 */
export function withFeedProblem<TEntity extends object & { id?: string | null }, TCreate, TUpdate>(
	feed: FeedId,
	hooks: EntityHooks<TEntity, TCreate, TUpdate>,
): EntityHooks<TEntity, TCreate, TUpdate> {
	return {
		...hooks,
		useList: (options) => useTold(hooks.useList(options), options?.enabled !== false && feed),
		useGet: (id, options) => useTold(hooks.useGet(id, options), id && options?.enabled !== false ? feed : null),
	};
}

/**
 * A live entity's rows by id. Once its feed is loaded they are the feed's, so a row that has left it is found no more,
 * whatever was fetched before. Until then they are what REST answered. The library closes a feed five minutes after the last of
 * the page has stopped reading it: from then on they are the ones it had, unless REST has answered since.
 */
export function feedRows<TRow extends object>(
	feed: { readonly id: string; readonly status: string; readonly state: globalThis.ReadonlyMap<string | number, TRow>; get(id: string): TRow | undefined },
	fetched: globalThis.Map<string, TRow>,
): globalThis.Map<string, TRow> {
	const fetchedAt = closings;
	if (fetched.size > 0) lookedUp.add(feed.id);
	return new globalThis.Proxy(fetched, {
		get: (_, name) => {
			if (name === 'clear') return () => fetched.clear();
			// One row is looked up as it is: \`state\` copies them all.
			if (name === 'get' && feed.status === 'ready') return (id: string) => feed.get(id);
			const had = closed.get(feed.id);
			const rows = feed.status === 'ready' ? feed.state : had && had.closing > fetchedAt ? had.rows : fetched;
			const own: unknown = globalThis.Reflect.get(rows, name, rows);
			return typeof own === 'function' ? own.bind(rows) : own;
		},
	});
}

/** With a problem it isn't loading either: a page that asks \`isLoading\` first would never come to the error. */
function useTold<TResult extends { isLoading: boolean; isError: boolean; error: globalThis.Error | null }>(
	result: TResult,
	feed: FeedId | false | null,
): TResult {
	const problem = useFeedProblem(feed);
	if (problem) return { ...result, isLoading: false, isError: true, error: result.error ?? problem };
	return result;
}
`;
	return withBanner('the entity set', body);
}

/** Emit `sync/live.ts` into `outDir` when the browser reads a feed. Returns written paths. */
export function emitLive(ctx: FrontendEmitContext, outDir: string, graph: ClientGraph | null, write: WriteFile = writeFile): string[] {
	const feeds = liveFeeds(ctx, graph);
	if (feeds.length === 0) return [];
	const path = join(outDir, `${LIVE_MODULE}.ts`);
	write(path, buildLiveFile(feeds));
	return [path];
}
