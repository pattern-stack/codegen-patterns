/**
 * Frontend emitter: `sync/live.ts`, the only code in the browser that talks to a feed (SYNC-3, `docs/specs/SYNC-3.md`).
 *
 * Emitted when at least one collection is live. Its own body is the same for every project: only the feeds' names are not.
 */

import { join } from 'node:path';
import type { DateKind } from '../../derived/rows/index.js';
import { resolveSync } from '../../derived/sync/mode';
import type { FrontendEmitContext } from './types';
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
	const body = `import type { EntityHooks } from '@pattern-stack/frontend-patterns';
import { useSyncExternalStore } from 'react';

// "The library" below is @electric-sql/client, which asks for a feed and goes on asking. It tells a page nothing while a feed
// can't be reached, and shows one that is refused as an empty list.

/** A live feed, by the name the server gives it. */
export type FeedId =
${feeds.map((feed) => `\t| '${feed}'`).join('\n')};

/**
 * Why a feed's rows are missing or may be old. It is an Error, so a hook's \`error\` can be it.
 *
 * \`reason\` is what code can tell apart:
 *   - 'unavailable': the feed can't be reached. It is asked for again until it can.
 *   - 'unreadable': something answered, and not with a feed. The feed has stopped.
 *   - anything else: the server refused, and this is its own code ('refused' when it gave none). The feed has stopped.
 *
 * A feed that has stopped keeps its problem until the page is loaded anew or the feed is opened anew.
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
const listeners = new globalThis.Set<() => void>();

/** What is wrong with a feed right now, or null. */
export function feedProblem(feed: FeedId): FeedProblem | null {
	return problems.get(feed) ?? null;
}

/** The first problem among these feeds, or null. One that is false, null or undefined is left out. */
export function useFeedProblem(...feeds: (FeedId | false | null | undefined)[]): FeedProblem | null {
	const first = (): FeedProblem | null => {
		const found = feeds.find((feed) => feed && problems.has(feed));
		return found ? feedProblem(found) : null;
	};
	return useSyncExternalStore(subscribe, first, () => null);
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** The same problem again is no news: a feed that stays away is asked for again and again. */
function record(feed: FeedId, problem: FeedProblem | null): void {
	const before = feedProblem(feed);
	if (before?.reason === problem?.reason && before?.status === problem?.status && before?.message === problem?.message) return;
	if (problem) problems.set(feed, problem);
	else problems.delete(feed);
	for (const listener of listeners) listener();
}

/** What the server said when it refused. A proxy's answer may be no JSON, or have neither. */
async function refusal(feed: FeedId, status: number, body: globalThis.Blob): Promise<FeedProblem> {
	const said = await body.text().then(globalThis.JSON.parse).catch(() => null);
	const text = (value: unknown, otherwise: string): string => (typeof value === 'string' && value !== '' ? value : otherwise);
	return new FeedProblem(feed, text(said?.code, 'refused'), text(said?.message, \`the server refused the feed (\${status})\`), status);
}

/** The feeds whose last request came to nothing. */
const missed = new globalThis.Set<FeedId>();

/**
 * The feeds the library has stopped. A tab shown again has it ask one once more, and it drops the answer: so the answer says
 * nothing of the page. A stopped feed never asks with \`live=true\`, and one opened anew does as soon as it has its rows.
 */
const stopped = new globalThis.Set<FeedId>();

/**
 * A request that came to nothing, and is made again. A feed already read past its start is let off the first time: else a
 * network that drops for a second, or isn't back yet when a computer wakes, shows an error on every open page.
 */
function miss(feed: FeedId, status: number | null, begun: boolean): void {
	if (!stopped.has(feed) && (!begun || missed.has(feed))) {
		record(feed, new FeedProblem(feed, 'unavailable', "the feed can't be reached right now, and is being asked for again", status));
	}
	missed.add(feed);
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

/**
 * Asks for a feed, and records what came of it. It throws only what the network throws: whatever is thrown here, the library
 * asks again, without end.
 */
async function ask(feed: FeedId, ...[input, init]: globalThis.Parameters<typeof globalThis.fetch>): Promise<globalThis.Response> {
	const url = new globalThis.URL(globalThis.String(input));
	// Once up to date, the library has the server wait for the next change, for up to 20 seconds. After a miss the question is
	// whether the feed is back, so that request doesn't wait, and no cache may answer it.
	const live = url.searchParams.get('live') === 'true';
	// A tab shown again asks without \`live\`, from where it had come to: the place says whether the feed has begun.
	const begun = url.searchParams.get('offset') !== '-1';
	const atOnce = live && missed.has(feed);
	if (live && stopped.delete(feed)) record(feed, null);
	if (atOnce) url.searchParams.delete('live');

	let answer: globalThis.Response;
	let body: globalThis.Blob;
	try {
		answer = await globalThis.fetch(url.toString(), atOnce ? { ...init, cache: 'no-store' } : init);
		// To its end, here: an answer cut half way is no answer, and past this point the library would call the feed loaded.
		body = await answer.blob();
		if (answer.status === 200 && (await isCut(body))) throw new globalThis.Error(\`The answer of the feed \${feed} ended half way.\`);
	} catch (error) {
		// The library ends a request itself when the tab is hidden, or when nothing reads the feed any more: no problem of the
		// feed's. It also ends one that waited too long for an answer, and that is one. The reason is its own, not exported.
		if (!init?.signal?.aborted || init.signal.reason === 'live-request-timeout') miss(feed, null, begun);
		throw error;
	}
	const { status } = answer;
	const refused = status >= 400 && status < 500 && status !== 429 && status !== 409; // 429: later. 409: start over.
	if (answer.ok || status === 409 || refused) {
		missed.delete(feed);
		if (refused) record(feed, await refusal(feed, status, body));
		else if (!stopped.has(feed)) record(feed, null);
	} else miss(feed, status, begun);

	if (answer.body === null) return answer;
	const headers = new globalThis.Headers(answer.headers);
	// The library takes it for the answer to the request that waits, and that one has a cursor.
	if (atOnce) headers.set('electric-cursor', url.searchParams.get('cursor') ?? '');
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

/** What a live collection's \`shapeOptions\` take: how its feed is asked for, and who is told when it can't be read. */
export function feedOptions(feed: FeedId): { fetchClient: typeof globalThis.fetch; onError: (error: globalThis.Error) => void } {
	return {
		fetchClient: ((...args: globalThis.Parameters<typeof globalThis.fetch>) => ask(feed, ...args)) as typeof globalThis.fetch,
		// The library has stopped. A refusal is recorded already; anything else is an answer that is no feed.
		onError: (error) => {
			stopped.add(feed);
			if (problems.has(feed)) return;
			globalThis.console.error(\`The feed \${feed} can't be read.\`, error);
			record(feed, new FeedProblem(feed, 'unreadable', "the feed's answer can't be read", 200));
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
		useList: (options) => told(hooks.useList(options), useFeedProblem(options?.enabled !== false && feed)),
		useGet: (id, options) => told(hooks.useGet(id, options), useFeedProblem(id && options?.enabled !== false ? feed : null)),
	};
}

/** Not loading either: a page that asks \`isLoading\` first would never come to the error. */
function told<TResult extends { isLoading: boolean; isError: boolean; error: globalThis.Error | null }>(
	result: TResult,
	problem: FeedProblem | null,
): TResult {
	return problem ? { ...result, isLoading: false, isError: true, error: result.error ?? problem } : result;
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
