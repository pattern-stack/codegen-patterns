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
import { CUSTOM_FIELDS_MODULE } from './emit-custom-fields';
import { entityRoutes, hasCustomFields, withBanner, writeFile, type WriteFile } from './emit-utils';
import type { ClientGraph } from './graph-model';

export const LIVE_MODULE = 'sync/live';

/**
 * For each kind of moment: the feed's name for the column type, and the function of `sync/live.ts` that reads it. A `date`
 * column has no parser, so a feed's day stays the text `2027-03-12`.
 */
export const FEED_DATES: Readonly<Record<DateKind, { type: string; reader: string }>> = {
	timestamptz: { type: 'timestamptz', reader: 'zonedDate' },
	timestamp: { type: 'timestamp', reader: 'zonelessDate' },
};

/** The names of the feeds the browser reads, sorted: each live entity's and each live link's, as the server's feeds are named. */
export function liveFeeds(ctx: FrontendEmitContext, graph: ClientGraph | null): string[] {
	return [
		...ctx.entities.filter((e) => resolveSync(e.sync, ctx.config.globalSyncMode).mode === 'electric').map((e) => e.plural),
		...(graph?.junctions ?? []).map((j) => j.plural),
	].sort((a, b) => a.localeCompare(b));
}

/** A live entity with custom fields: its feed, and whether its fields can be read over REST. */
export interface FeedWithFields {
	readonly feed: string;
	readonly asks: boolean;
}

/** What \`sync/live.ts\` says beside the rest for the feeds of entities with custom fields. With none it says nothing of them. */
function fieldSlots(withFields: readonly FeedWithFields[]) {
	if (withFields.length === 0) return { imports: '', list: '', opening: '', opened: '', fetch: 'ask(opening, ...args)', closed: '' };
	const rows = withFields.map(({ feed, asks }) => `\n\t['${feed}', { plural: '${feed}', asks: ${asks} }],`).join('');
	return {
		imports: `\nimport { watchCustomFields } from '../${CUSTOM_FIELDS_MODULE}';`,
		list: `\n/** The feeds whose rows have custom fields, and whether the fields can be read. */\nconst WITH_FIELDS = new globalThis.Map<FeedId, { plural: string; asks: boolean }>([${rows}\n]);\n`,
		opening: `\n\t/** For a feed with custom fields: it opens the feed anew when the workspace's fields change what its rows say. */\n\tfields?: ReturnType<typeof watchCustomFields>;`,
		opened: `\n\t\t\t\t\tconst own = WITH_FIELDS.get(feed);\n\t\t\t\t\tif (own) opening.fields = watchCustomFields(own.plural, own.asks);`,
		fetch: 'opening.fields ? opening.fields.ask((input, init) => ask(opening, input, init), ...args) : ask(opening, ...args)',
		closed: `\n\t\t\t\t\t\topening.fields?.close();`,
	};
}

export function buildLiveFile(feeds: readonly string[], withFields: readonly FeedWithFields[] = []): string {
	const fields = fieldSlots(withFields);
	const body = `import type { Row, ShapeStreamOptions } from '@electric-sql/client';
import type { EntityHooks } from '@pattern-stack/frontend-patterns';
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import type { CollectionConfig } from '@tanstack/react-db';
import { type QueryClient, type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { toServer } from '../${SERVER_MODULE}';
import { currentSession, onSession, sessionNumber } from '../${SESSION_MODULE}';
import { eachSession } from '../${SESSION_HOLDERS_MODULE}';${fields.imports}

// "The library" below is @electric-sql/client, which asks for a feed and goes on asking. It tells a page nothing while a feed
// can't be reached. When one is refused it stops, says the feed is ready, and leaves its rows where they are.

/** A live feed, by the name the server gives it. */
export type FeedId =
${feeds.map((feed) => `\t| '${feed}'`).join('\n')};
${fields.list}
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
/** How often each feed's rows have changed on this page, and which of those times was its first load. */
const turns = new globalThis.Map<FeedId, { now: number; loaded: number }>();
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
	/** Since when the server says that the feed isn't ready yet, or null. */
	unready: number | null;
	/** Its last answer didn't bring it up to date: there is more, and it is asked for at once. */
	behind: boolean;
	/** It found no place to wait in when it last looked: it is asked every few seconds. */
	turning: boolean;
	/** The library has stopped it. A tab shown again has it ask once more, and it drops the answer: so that says nothing here. */
	stopped: boolean;
	/** Nothing that still comes of it is for this page. */
	over: boolean;${fields.opening}
}

/** The feeds the page holds a request open for: each opening from its start until it is closed or has stopped. */
const held = new globalThis.Set<Opening>();
/** The page has been told how its feeds share the connections. */
let warned = false;
/** What the browser last said an answer came over, or null while it hasn't said. */
let spoke: string | null = null;

/** The browser's record of a request that has ended. */
interface Ended {
	readonly name: string;
	readonly nextHopProtocol?: string;
}

/**
 * What this file asks of a browser, in types of its own: a server's type check of the generated files may know none of it
 * (Node 18's types have no \`navigator\`), and none of it is there on a server or in a test's page.
 */
const browser = globalThis as unknown as {
	readonly window?: {
		readonly location?: { readonly href: string };
		addEventListener?(event: 'online' | 'offline', heard: () => void): void;
		removeEventListener?(event: 'online' | 'offline', heard: () => void): void;
	};
	readonly navigator?: {
		readonly onLine?: boolean;
		readonly locks?: {
			request(name: string, options: { ifAvailable: true }, run: (lock: unknown) => globalThis.Promise<void> | void): globalThis.Promise<unknown>;
		};
	};
	readonly PerformanceObserver?: new (seen: (list: { getEntries(): Ended[] }) => void) => {
		observe(what: { type: 'resource' }): void;
		takeRecords(): Ended[];
		disconnect(): void;
	};
};

/**
 * Watches the browser's record of the requests that end from now on, to say which protocol an answer came over. The record
 * that \`performance\` keeps is no use: it holds 250 requests and drops every later one, and a page can have made that many
 * before its first feed. An observer is given each.
 *
 * Where there is no observer, as in a test's page, or it refuses, the browser doesn't say: a warning never costs a feed.
 */
function watchAnswers() {
	const ended: Ended[] = [];
	let observer: globalThis.InstanceType<globalThis.NonNullable<typeof browser.PerformanceObserver>> | undefined;
	try {
		observer = new browser.PerformanceObserver!((list) => ended.push(...list.getEntries()));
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

// Over HTTP/1.1 a browser holds six connections to one address, and a feed that waits for a change takes one. So there only
// some of the feeds wait at once, and each of the others pauses, asks without waiting, and pauses again.

/** Over HTTP/1.1 a browser holds this many connections to one address. */
const CONNECTIONS = 6;
/** How many feeds of an address wait at once, in all of its windows. Lists, saves and the short questions have the other two. */
const WAITING = 4;
/** And in one page where it can't see the other windows: \`navigator.locks\` is there over TLS and on localhost only. */
const WAITING_ALONE = 2;
/** How long a feed without a place pauses before it asks, without waiting. */
const TURN_PAUSE = 5_000;
/** The places this page has taken where it counts them itself. */
let taken = 0;
/** It has counted them itself: there are no locks, or they were refused. */
let alone = false;

/**
 * Whether each request that waits holds a connection of its own. Browsers speak HTTP/2 only over TLS. Over TLS it is what the
 * browser says, with a feed's first answer, which never waits; of another origin it may say nothing, and that is taken for HTTP/2.
 */
function oneByOne(address: string): boolean {
	return address.startsWith('http:') || spoke?.startsWith('http/1') === true;
}

/** The server's address as the browser will ask it. */
function serverOf(url: string): string {
	try {
		return new globalThis.URL(url, browser.window?.location?.href).href;
	} catch {
		return url;
	}
}

/**
 * Takes a place to wait in, if one is free, and answers how to give it back; null when none is. The windows of an address
 * share the places through the browser's locks, and a window that closes gives its own back.
 */
async function takePlace(): globalThis.Promise<(() => void) | null> {
	const locks = browser.navigator?.locks;
	if (locks) {
		try {
			for (let place = 0; place < WAITING; place += 1) {
				const giveBack = await new globalThis.Promise<(() => void) | null>((resolve, reject) => {
					locks
						.request(\`sync/live place \${place}\`, { ifAvailable: true }, (lock) =>
							lock ? new globalThis.Promise<void>((release) => resolve(release)) : resolve(null),
						)
						.catch(reject);
				});
				if (giveBack) return giveBack;
			}
			return null;
		} catch {
			// Refused, as in a sandboxed frame: the page counts for itself.
		}
	}
	alone = true;
	if (taken >= WAITING_ALONE) return null;
	taken += 1;
	return () => {
		taken -= 1;
	};
}

/** Waits, and throws at once if the request is ended first. */
function pause(ms: number, signal: globalThis.AbortSignal | null | undefined): globalThis.Promise<void> {
	return new globalThis.Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const ended = (): void => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', ended);
			resolve();
		}, ms);
		signal?.addEventListener('abort', ended, { once: true });
	});
}

/** Whether the browser says that there is no network. A server on this machine may be there all the same. */
const isOffline = (): boolean => browser.navigator?.onLine === false;

/** As {@link pause}, and over at once when the browser says that it is online. */
function pauseUntilOnline(ms: number, signal: globalThis.AbortSignal | null | undefined): globalThis.Promise<void> {
	return new globalThis.Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const over = (settle: () => void) => (): void => {
			clearTimeout(timer);
			browser.window?.removeEventListener?.('online', heard);
			signal?.removeEventListener('abort', ended);
			settle();
		};
		const heard = over(resolve);
		const ended = over(() => reject(signal?.reason));
		const timer = setTimeout(heard, ms);
		browser.window?.addEventListener?.('online', heard);
		signal?.addEventListener('abort', ended, { once: true });
	});
}

/**
 * Sends a request that waits for a change, and ends it when the browser loses its network. Left alone, one may hang without an
 * answer, and the page wouldn't know that its rows may be old.
 */
async function whileOnline(
	send: (signal: globalThis.AbortSignal) => Promise<globalThis.Response>,
	ends: globalThis.AbortSignal | null | undefined,
): Promise<globalThis.Response> {
	const own = new globalThis.AbortController();
	const end = (): void => own.abort(ends?.reason);
	if (ends?.aborted) end();
	// Kept: the answer's body is read under it.
	else ends?.addEventListener('abort', end, { once: true });
	const lost = (): void => own.abort(new globalThis.Error('The browser went offline.'));
	browser.window?.addEventListener?.('offline', lost);
	try {
		return await send(own.signal);
	} finally {
		browser.window?.removeEventListener?.('offline', lost);
	}
}

/** The names of these openings' feeds. */
const namesOf = (openings: Opening[]): string => openings.map((opening) => opening.feed).sort().join(', ');

/** Says once which feeds don't wait for a change. */
function warnTurns(): void {
	if (warned) return;
	warned = true;
	globalThis.console.warn(
		\`This page's live feeds come over HTTP/1.1, where a browser holds only six connections to one address, so at most \${alone ? WAITING_ALONE : WAITING} of them wait for a change at once. \` +
			\`These are asked every \${TURN_PAUSE / 1_000} seconds instead: \${namesOf([...held].filter((opening) => opening.turning))}. \` +
			'Over HTTP/2 every change comes at once: serve the app with HTTP/2 in front of it, or put \`load: on_demand\` on a big table.',
	);
}

/** Says once that the page's feeds may hold every connection, where the browser doesn't say which protocol it is. */
function warnIfFull(address: string): void {
	if (warned || held.size < CONNECTIONS || spoke !== null || oneByOne(address)) return;
	warned = true;
	globalThis.console.warn(
		\`This page holds \${held.size} live feeds open (\${namesOf([...held])}), and the browser doesn't say over which protocol. \` +
			'Over HTTP/1.1 it holds only six connections to one address, so every other request of the page may wait, for up to 20 seconds. ' +
			'Over HTTP/2 every change comes at once: serve the app with HTTP/2 in front of it, or put \`load: on_demand\` on a big table.',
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

const UNREADY = 60_000;

/**
 * A request that came to nothing, and is made again. A feed already read past its start is let off the first time: else a
 * network that drops for a second, or isn't back yet when a computer wakes, shows an error on every open page. One that isn't
 * ready yet is let off for a minute: that is how long it lasts after a migration.
 */
function miss(opening: Opening, status: number | null, begun: boolean, unready = false): void {
	const { feed } = opening;
	opening.unready = unready ? (opening.unready ?? Date.now()) : null;
	const letOff = unready ? Date.now() - opening.unready! < UNREADY : !opening.missed;
	if (!begun || !letOff) {
		tell(opening, new FeedProblem(feed, 'unavailable', "the feed can't be reached right now, and is being asked for again", status));
	}
	opening.missed = true;
}

/**
 * A piece of an answer, as text. Not by its own \`text()\`: on Bun (1.3) that makes the whole answer be read letter by letter as
 * Latin-1 afterwards, when the piece is its start and all ASCII. Chromium and Node do not.
 */
const textOf = async (piece: globalThis.Blob): Promise<string> => new globalThis.Response(await piece.arrayBuffer()).text();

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
	if (!(await textOf(body.slice(0, 64))).trimStart().startsWith('[')) return false;
	const end = await textOf(body.slice(-64));
	return !/(\\}|^\\s*\\[)\\s*\\]\\s*$/.test(end);
}

/**
 * Whether a whole answer brought the feed up to date: its last message says so. The header \`electric-up-to-date\` says the same,
 * but with no value, and a server that runs on Bun loses such a header on its way through.
 */
async function isUpToDate(body: globalThis.Blob): Promise<boolean> {
	return /"headers"\\s*:\\s*\\{[^{}]*"control"\\s*:\\s*"up-to-date"[^{}]*\\}\\s*\\}\\s*\\]\\s*$/.test(await textOf(body.slice(-512)));
}

// A question that doesn't wait for a change is answered at once, or as soon as a big table's rows begin to come. One that isn't
// may be lost on its way, and nobody would say so: neither the library nor a browser gives it a limit worth the name.

/** After how long without an answer the page says that something is wrong. It goes on waiting. */
const LATE = 20_000;
/** After how long the question is taken for lost, and asked anew. */
const LOST = 60_000;

/** Asks a question that is to be answered now. Counted until the answer begins: a big one may take as long as it needs. */
async function inTime(
	send: (signal: globalThis.AbortSignal) => Promise<globalThis.Response>,
	ends: globalThis.AbortSignal | null | undefined,
	late: () => void,
): Promise<globalThis.Response> {
	const own = new globalThis.AbortController();
	const end = (): void => own.abort(ends?.reason);
	if (ends?.aborted) end();
	// Kept: the answer's body is read under it.
	else ends?.addEventListener('abort', end, { once: true });
	const said = setTimeout(late, LATE);
	const lost = setTimeout(() => own.abort(new globalThis.Error('The question had no answer.')), LOST);
	try {
		return await send(own.signal);
	} finally {
		clearTimeout(said);
		clearTimeout(lost);
	}
}

/** Offline: before the second question, after which the page says that its rows may be old. */
const OFFLINE_FIRST = 1_000;
/** Offline: between the questions after it. They cost no network, since there is none. */
const OFFLINE_PAUSE = 5_000;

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
	// whether the feed is back, so that request doesn't wait, and no cache may answer it. Nor does one that had no place.
	const live = query.get('live') === 'true';
	// A tab shown again asks without \`live\`, from where it had come to: the place says whether the feed has begun.
	const begun = query.get('offset') !== '-1';
	let atOnce = live && opening.missed;
	const send = (): globalThis.Promise<globalThis.Response> => {
		if (opening.over) throw new globalThis.Error(\`The feed \${feed} was closed.\`);
		if (atOnce) query.delete('live');
		const { url, headers } = toServer(\`/sync/shape?\${query}\`);
		const request = (signal: globalThis.AbortSignal | null | undefined) =>
			globalThis.fetch(url, { ...init, signal, headers, ...(atOnce && { cache: 'no-store' }) });
		// The library itself ends one that waits.
		if (live && !atOnce) return whileOnline(request, init?.signal);
		return inTime(request, init?.signal, () => miss(opening, null, begun));
	};
	/**
	 * While the browser is offline, what fails is asked again from here. The library would do it after a pause that grows to half a
	 * minute, and go on waiting when the network is back.
	 */
	const sendUntilOnline = async (): globalThis.Promise<globalThis.Response> => {
		for (;;) {
			try {
				return await send();
			} catch (error) {
				if (!isOffline() || init?.signal?.aborted || opening.over) throw error;
				const first = !opening.missed;
				miss(opening, null, begun);
				await pauseUntilOnline(first ? OFFLINE_FIRST : OFFLINE_PAUSE, init?.signal);
				atOnce = live;
			}
		}
	};

	let answer: globalThis.Response;
	let body: globalThis.Blob;
	let address = '';
	let giveBack: (() => void) | null = null;
	const watched = warned && spoke !== null ? null : watchAnswers();
	try {
		address = serverOf(toServer('/sync/shape').url);
		// Only a request that would wait, of a feed that is up to date: the others end as soon as they are answered.
		if (live && !opening.missed && !opening.behind && oneByOne(address)) {
			giveBack = await takePlace();
			opening.turning = giveBack === null;
			if (opening.turning) {
				await pause(TURN_PAUSE, init?.signal);
				warnTurns();
				atOnce = true;
			}
		}
		answer = await sendUntilOnline();
		if (answer.status === 401) {
			// A server that can't look the sign-in up for a moment says the same as one that doesn't know it.
			await new globalThis.Promise((resolve) => setTimeout(resolve, SIGN_IN_PAUSE));
			answer = await send();
		}
		// To its end, here: an answer cut half way is no answer, and past this point the library would call the feed loaded.
		body = await answer.blob();
		spoke = watched?.protocolOf(answer) ?? spoke;
		if (answer.status === 200 && (await isCut(body))) throw new globalThis.Error(\`The answer of the feed \${feed} ended half way.\`);
	} catch (error) {
		// The library ends a request itself when the tab is hidden, or when nothing reads the feed any more: no problem of the
		// feed's. It also ends one that waited too long for an answer, and that is one. The reason is its own, not exported.
		if (!init?.signal?.aborted || init.signal.reason === 'live-request-timeout') miss(opening, null, begun);
		throw error;
	} finally {
		giveBack?.();
		watched?.stop();
	}
	const { status } = answer;
	const upToDate = status === 200 && (await isUpToDate(body));
	if (status >= 400 && status < 500 && status !== 429 && status !== 409) stop(opening, await refusal(feed, status, body)); // 429: later. 409: start over.
	else if (answer.ok || status === 409) {
		opening.missed = false;
		opening.unready = null;
		opening.behind = status === 200 && !upToDate;
		tell(opening, null);
	} else miss(opening, status, begun, status === 503 && (await refusal(feed, status, body)).reason === 'feed_not_ready');
	// After a refusal has taken this feed out of the count.
	warnIfFull(address);

	if (answer.body === null) return answer;
	const headers = new globalThis.Headers(answer.headers);
	// Without it the library asks ahead for more of a feed that has no more.
	if (upToDate) headers.set('electric-up-to-date', '');
	// The library takes it for the answer to the request that waits, and that one has a cursor.
	if (atOnce) headers.set('electric-cursor', query.get('cursor') ?? '');
	return new globalThis.Response(body, { status, statusText: answer.statusText, headers });
}

// How a feed's moments are read: each as the REST client reads the same value, wherever the browser is. A feed writes
// \`2026-01-31 10:00:00.5+00\` and \`2026-01-31 10:00:00.5\`.

/** A moment with its time zone. */
export function zonedDate(value: string): Date {
	return new Date(value.replace(' ', 'T').replace(/([+-]\\d\\d)$/, '$1:00'));
}

/** A moment with none is in UTC, as the server writes and reads it. \`new Date\` alone would take it as local time. */
export function zonelessDate(value: string): Date {
	return new Date(\`\${value.replace(' ', 'T')}Z\`);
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
				fetchClient: ((...args: globalThis.Parameters<typeof globalThis.fetch>) => ${fields.fetch}) as typeof globalThis.fetch,
				// The library has stopped. A refusal is recorded already; anything else is an answer that is no feed.
				onError: (error) => {
					if (opening.stopped || opening.over) return;
					globalThis.console.error(\`The feed \${feed} can't be read.\`, error);
					stop(opening, new FeedProblem(feed, 'unreadable', "the feed's answer can't be read", 200));
				},
			},
		});
	const openingOf = (empty: () => void): Opening => ({ feed, empty, missed: false, unready: null, behind: false, turning: false, stopped: false, over: false });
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
					held.add(opening);${fields.opened}
					library = optionsOf(opening);
					/** What the library writes reaches the page while the feed is this page's and hasn't stopped. */
					const whileOpen =
						<TArgs extends unknown[]>(step: (...args: TArgs) => void) =>
						(...args: TArgs): void => {
							if (!opening.stopped && !opening.over) step(...args);
						};
					/** Said of a commit that brought something: most only say that the feed is up to date. */
					let brought = false;
					const turned = (first: boolean): void => {
						const now = (turns.get(feed)?.now ?? 0) + 1;
						turns.set(feed, { now, loaded: first ? now : (turns.get(feed)?.loaded ?? 0) });
					};
					const left = library.sync.sync({
						...page,
						begin: whileOpen(page.begin),
						write: whileOpen((...args: globalThis.Parameters<typeof page.write>) => {
							brought = true;
							page.write(...args);
						}),
						commit: whileOpen(() => {
							page.commit();
							if (!brought || !loaded.has(feed)) return;
							brought = false;
							turned(false);
							for (const listener of listeners) listener();
						}),
						truncate: whileOpen(() => {
							brought = true;
							page.truncate();
						}),
						markReady: () => {
							if (opening.over) return;
							page.markReady();
							if (!loaded.has(feed)) turned(true);
							brought = false;
							loaded.add(feed);
							for (const listener of listeners) listener();
						},
					});
					return () => {
						closings += 1;
						if (lookedUp.has(feed) && session === sessionNumber() && page.collection.status === 'ready') closed.set(feed, { rows: page.collection.state, closing: closings });
						opening.over = true;
						held.delete(opening);${fields.closed}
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

/** For each query client: up to which turn of a feed its lists were asked for again. */
const followed = new globalThis.WeakMap<QueryClient, globalThis.Map<FeedId, number>>();
/** The feeds whose lists are being asked for again, and whether they have to be once more after that. */
const asking = new globalThis.WeakMap<QueryClient, globalThis.Map<FeedId, boolean>>();

function ofClient<TValue>(all: globalThis.WeakMap<QueryClient, globalThis.Map<FeedId, TValue>>, client: QueryClient): globalThis.Map<FeedId, TValue> {
	const own = all.get(client) ?? new globalThis.Map<FeedId, TValue>();
	all.set(client, own);
	return own;
}

/** The pause after a list was asked for again. The first change is on the page at once, and a hundred in a row are a few requests. */
const LIST_PAUSE = 500;

/** One request at a time for each list, and a pause after it: what changes meanwhile is asked for then, however much it is. */
async function askListsAgain(client: QueryClient, feed: FeedId, lists: QueryKey): Promise<void> {
	const own = ofClient(asking, client);
	const running = own.has(feed);
	own.set(feed, running);
	if (running) return;
	do {
		own.set(feed, false);
		await client.invalidateQueries({ queryKey: lists });
		await new Promise((resolve) => setTimeout(resolve, LIST_PAUSE));
	} while (own.get(feed));
	own.delete(feed);
}

/**
 * Has a live entity's list keep up with its feed. The list is a page the server sorted and counted, shown with the feed's rows.
 * A row somebody else adds is in the feed, and only the server knows on which page it belongs: so when the feed's rows change,
 * the lists are asked for again. The feed's first load is no change. After it they are asked again only if the page and
 * the feed don't agree, which is so when a row came between the two answers. A tab in the background asks for nothing: its feeds rest.
 */
function useKeepingUp(
	feed: FeedId | false,
	lists: QueryKey,
	held: { readonly size: number },
	{ data, isLoading, isError, page, pageSize, total }: { data: readonly unknown[]; isLoading: boolean; isError: boolean; page: number; pageSize: number; total: number },
): void {
	const client = useQueryClient();
	const now = useSyncExternalStore(subscribe, () => (feed ? (turns.get(feed)?.now ?? 0) : 0), () => 0);
	const compared = useRef(0);
	const agree = isError || (total === held.size && data.length === globalThis.Math.min(pageSize, globalThis.Math.max(0, total - (page - 1) * pageSize)));
	useEffect(() => {
		if (!feed || now === 0) return;
		if (now > (turns.get(feed)?.loaded ?? 0)) {
			const own = ofClient(followed, client);
			if ((own.get(feed) ?? 0) >= now) return;
			own.set(feed, now);
		} else {
			if (isLoading || compared.current === now) return;
			compared.current = now;
			if (agree) return;
		}
		void askListsAgain(client, feed, lists);
	}, [client, feed, now, isLoading]);
}

/**
 * A live entity's hooks: its list keeps up with the feed, and its list and its single row say what is wrong with the feed as
 * they say what is wrong with a request. The feed's comes first: it has a \`reason\`, and a list that asks again because of the
 * feed is refused with it.
 */
export function withFeedProblem<TEntity extends object & { id?: string | null }, TCreate, TUpdate>(
	feed: FeedId,
	hooks: EntityHooks<TEntity, TCreate, TUpdate>,
): EntityHooks<TEntity, TCreate, TUpdate> {
	return {
		...hooks,
		useList: (options) => {
			const list = hooks.useList(options);
			const read = options?.enabled !== false && feed;
			useKeepingUp(read, hooks.keys.lists(), hooks.collection, list);
			return useTold(list, read);
		},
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
	if (problem) return { ...result, isLoading: false, isError: true, error: problem };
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
	const withFields = ctx.entities
		.filter((e) => hasCustomFields(e, ctx) && feeds.includes(e.plural))
		.map((e) => ({ feed: e.plural, asks: entityRoutes(e, ctx).list }))
		.sort((a, b) => a.feed.localeCompare(b.feed));
	write(path, buildLiveFile(feeds, withFields));
	return [path];
}
