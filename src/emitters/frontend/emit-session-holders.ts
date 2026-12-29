/**
 * Frontend emitter: `session-holders.ts`, how what holds a page's rows lets go of them when the session changes (SYNC-3): a
 * collection, a query client with its writes, and the hooks over both. The same text for every project.
 */

import { join } from 'node:path';
import type { FrontendEmitContext } from './types';
import { SESSION_MODULE } from './emit-session';
import { withBanner, writeFile, type WriteFile } from './emit-utils';

export const SESSION_HOLDERS_MODULE = 'session-holders';

export function buildSessionHoldersFile(): string {
	const body = `import type { EntityHooks } from '@pattern-stack/frontend-patterns';
import type { MutationObserver as WriteObserver, Query, QueryClient } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import type { SyncConfig } from '@tanstack/react-db';
import { useSyncExternalStore } from 'react';
import { onServer, onSession, sessionNumber, SessionOver } from './${SESSION_MODULE}';

type Sync = SyncConfig<any, string | number>['sync'];
/** How a source writes a collection's rows. */
type Page = globalThis.Pick<globalThis.Parameters<Sync>[0], 'begin' | 'truncate' | 'commit' | 'collection'>;

/**
 * Keeps a collection's rows one session's. \`open\` starts what brings them, and answers how to stop it. When the session
 * changes it is stopped, the rows go, the collection is loading as it was at first, and it is opened anew. On a server it is
 * never opened: the library renders no list there, and yet has its collection ask for the rows.
 */
export function eachSession(page: Page, open: () => () => void): () => void {
	if (onServer) return () => {};
	let close = open();
	const leave = onSession(() => {
		// Taken out first: rows go as it closes, and an app that hears of them may say the next session already.
		const end = close;
		close = () => {};
		end();
		takeBack(page.collection);
		page.begin();
		page.truncate();
		page.commit();
		unready(page.collection);
		return () => {
			close = open();
		};
	});
	return () => {
		leave();
		close();
	};
}

/**
 * Ends the changes an app has made to the rows itself and that the server hasn't answered. The library would put them over the
 * emptied collection, and it keeps one that was rolled back: an answer to it could still bring the row back, so it is dropped
 * as well. What such a change still sends is the app's own.
 */
function takeBack({ _state: state }: Page['collection']): void {
	for (const change of [...(state?.transactions?.values() ?? [])]) {
		if (change.state === 'pending' || change.state === 'persisting') change.rollback();
		state.transactions.delete(change.id);
	}
}

/**
 * Says that a collection is loading, though it was ready. The library has no word for it: a collection is ready once and for
 * all, unless it is cleaned up, and then the queries over it fail and keep the rows they have. So this writes what the library
 * keeps for itself, and does nothing where it isn't found: the rows are gone all the same.
 */
function unready({ _lifecycle: life, _sync: sync }: Page['collection']): void {
	if (life?.status !== 'ready' || !sync) return;
	life.status = 'loading';
	life.hasBeenReady = false;
	sync.preloadPromise = null;
}

/**
 * The server said no to it. One that couldn't be reached, or failed itself, has said nothing, and a 401 is about the sign-in,
 * which may be a moment too old.
 */
function isRefused(failure: unknown): boolean {
	const { status } = (failure ?? {}) as { status?: number };
	return status !== undefined && status > 401 && status < 500 && status !== 408 && status !== 429;
}

/** The last refusal of a query, and how often it had been answered by then. */
const refusals = new globalThis.WeakMap<Query, { failure: unknown; answers: number; session: number; at: number }>();

/** Since when a query is refused: until it is answered again, whatever its next requests fail with. */
function refusedSince(query: Query): number | null {
	const { fetchFailureReason, error, dataUpdateCount: answers } = query.state;
	const failure = fetchFailureReason ?? error;
	const session = sessionNumber();
	if (isRefused(failure) && refusals.get(query)?.failure !== failure) refusals.set(query, { failure, answers, session, at: Date.now() });
	const last = refusals.get(query);
	return last?.answers === answers && last.session === session ? last.at : null;
}

/**
 * The rows, by their ids, that an entity's lists and records were answered with, but for a query that is refused since. A
 * record that is refused is in no list either that was answered before, and neither is one that was taken \`out\`.
 */
function answeredWith(entity: string, type: 'active' | 'all', out?: globalThis.ReadonlyMap<string, number>): globalThis.Map<string, { id: string }> {
	const queries = [...clients].flatMap((client) => client.getQueryCache().findAll({ queryKey: [entity] }));
	const outSince = new globalThis.Map<unknown, number>(out);
	for (const query of queries) {
		const since = refusedSince(query);
		const [, kind, id] = query.queryKey;
		if (since !== null && kind === 'detail') outSince.set(id, globalThis.Math.max(since, outSince.get(id) ?? 0));
	}
	const read = new globalThis.Map<string, { id: string }>();
	for (const query of queries) {
		if ((type === 'active' && !query.isActive()) || refusedSince(query) !== null) continue;
		const answer = query.state.data as { id?: string; items?: { id: string }[] } | undefined;
		for (const row of answer?.items ?? [answer]) {
			if (row?.id && query.state.dataUpdatedAt > (outSince.get(row.id) ?? 0)) read.set(row.id, row as { id: string });
		}
	}
	return read;
}

/** Each puts one collection right, once what the page asked for has been answered or has failed. */
const looks = new globalThis.Set<() => void>();
let looksSoon = false;

/** After all that came in this moment is in its collection: an answer that was put together a moment ago may still be on its way in. */
function lookSoon(): void {
	if (looksSoon) return;
	looksSoon = true;
	void Promise.resolve().then(() => {
		looksSoon = false;
		for (const look of [...looks]) look();
	});
}

/** A list's answer, and of the rows held those that aren't in it and that something else on the page reads. */
type AndElsewhere = <TRow extends { id: string }>(list: readonly TRow[], held: readonly TRow[] | undefined) => TRow[];

/**
 * {@link eachSession} for an entity's collection over REST, which another library reads. Each session has options of its own, by
 * its number: the library lets go of a query some time after it is told to, and may not take the next one's for it.
 *
 * It holds the first page of the entity's list, which it asks for itself, and the rows that the other lists and the records on
 * the page were answered with: the second page, a record opened by its id. The library drops every row that isn't in the first
 * page's answer. One that an app took out itself stays out until it is answered again.
 */
export function ofEachSession<TOptions extends { sync: { sync: unknown }; utils: { writeDelete: (ids: any) => void; writeUpsert: (rows: any) => void } }>(
	entity: string,
	optionsOf: (session: number, andElsewhere: AndElsewhere) => TOptions,
): TOptions {
	let listed: globalThis.ReadonlySet<string> = new globalThis.Set();
	/** The rows that came from elsewhere, some of them before the first page brought them too. */
	let beside = new globalThis.Set<string>();
	/** When an app took out a row itself. */
	let byHand = new globalThis.Map<string, number>();
	const andElsewhere: AndElsewhere = (list, held) => {
		listed = new globalThis.Set(list.map(({ id }) => id));
		const read = answeredWith(entity, 'active');
		const rows = (held ?? []).filter(({ id }) => read.has(id) && !listed.has(id));
		for (const { id } of rows) beside.add(id);
		return [...list, ...rows];
	};
	const first = optionsOf(sessionNumber(), andElsewhere);
	let own = first;
	const sync: Sync = (page) =>
		eachSession(page, () => {
			listed = new globalThis.Set();
			beside = new globalThis.Set();
			byHand = new globalThis.Map();
			own = optionsOf(sessionNumber(), andElsewhere);
			const left = (own.sync.sync as Sync)(page);
			const isHeld = (id: string): boolean => page.collection._state.syncedData.has(id);
			const look = (): void => {
				const read = answeredWith(entity, 'all');
				for (const id of read.keys()) if (!listed.has(id)) beside.add(id);
				const gone = [...beside].filter((id) => !listed.has(id) && !read.has(id) && isHeld(id));
				if (gone.length > 0) own.utils.writeDelete(gone);
				const missing = [...answeredWith(entity, 'active', byHand).values()].filter(({ id }) => !isHeld(id));
				if (missing.length > 0) own.utils.writeUpsert(missing);
			};
			looks.add(look);
			return () => {
				looks.delete(look);
				if (typeof left === 'function') left();
				else left?.cleanup?.();
			};
		});
	const writeDelete = (ids: string | string[]): void => {
		for (const id of [ids].flat()) byHand.set(id, Date.now());
		own.utils.writeDelete(ids);
	};
	const utils = new globalThis.Proxy(first.utils, { get: (_, name) => (name === 'writeDelete' ? writeDelete : globalThis.Reflect.get(own.utils, name)) });
	return { ...first, utils, sync: { ...first.sync, sync } };
}

const clients = new globalThis.Set<QueryClient>();

/**
 * Has a query client let go when the session changes: of what its queries hold and wait for, and of its writes. One that was
 * sent has been made, and its answer is dropped. One that waits to be sent is never sent. The queries a page shows are asked
 * for anew.
 */
export function emptyWithSession(client: QueryClient): void {
	// A server has a client for each request, and nobody would let go of it here.
	if (onServer || clients.has(client)) return;
	clients.add(client);
	const reads = client.getQueryCache();
	reads.subscribe((event) => {
		if (event.type === 'updated' && ['success', 'error', 'failed'].includes(event.action.type)) lookSoon();
	});
	const writes = client.getMutationCache();
	// A hook that wrote shows what was sent and what came back, and the library names it only as it comes and goes.
	const writers = new globalThis.Set<WriteObserver<any, any, any, any>>();
	writes.subscribe((event) => {
		if (event.type === 'observerAdded') writers.add(event.observer);
		if (event.type === 'observerRemoved') writers.delete(event.observer);
	});
	onSession(() => {
		for (const writer of [...writers]) writer.reset();
		for (const write of writes.getAll()) write.setOptions({ mutationFn: () => Promise.reject(new SessionOver()) });
		writes.clear();
		// One that nothing shows stays, empty: the library behind a collection counts those it asked for.
		for (const read of reads.getAll()) read.reset();
		return () => {
			void client.refetchQueries({ type: 'active' });
			// An answer that was on its last step into a query when that was emptied is there by now.
			void Promise.resolve().then(() => {
				const late = reads.getAll().filter((read) => read.state.data !== undefined);
				for (const read of late) read.reset();
				void client.refetchQueries({ type: 'active', predicate: (read) => late.includes(read) });
			});
		};
	});
}

/** Before each of a page's hooks: the query client it goes through lets go with the session, and the hook runs anew then. Answers its number. */
function useSessionOfPage(): number {
	emptyWithSession(useQueryClient());
	return useSyncExternalStore(onSession, sessionNumber, sessionNumber);
}

/** What puts rows into a collection by hand. */
const WRITES: globalThis.ReadonlySet<PropertyKey> = new globalThis.Set(['insert', 'update', 'delete', 'utils']);

/** What a collection read over REST has for a hook to put rows into. A live one has none. */
interface Utils {
	writeUpsert?: (rows: any) => void;
}

/**
 * Puts what the server answered into a collection read over REST. The library throws for one that nothing on the page has
 * opened, and a page with only a form would say that a save failed which was made. It takes no rows then, and loads them when
 * it is opened.
 */
function putInto(utils: Utils, rows: unknown): void {
	try {
		utils.writeUpsert?.(rows);
	} catch (error) {
		if ((error as { name?: string }).name !== 'SyncNotInitializedError') throw error;
	}
}

/**
 * \`collection\`, which can be written to only while the session of this number lasts. A hook puts in what REST answered once
 * the page is drawn, and by then the session may be over and the collection the next person's.
 */
function writtenIn(session: number, collection: object): object {
	return new globalThis.Proxy(collection, {
		get: (_, name) => {
			if (WRITES.has(name) && session !== sessionNumber()) return undefined;
			const own: unknown = globalThis.Reflect.get(collection, name);
			if (name === 'utils' && (own as Utils | undefined)?.writeUpsert) {
				return globalThis.Object.create(own as Utils, { writeUpsert: { value: (rows: unknown) => putInto(own as Utils, rows) } });
			}
			return typeof own === 'function' ? own.bind(collection) : own;
		},
	});
}

/** A list of parts in a create: the key of their lists, and their collection where it is read over REST. */
interface SavedPart {
	lists: readonly unknown[];
	collection?: { utils: Utils };
}

/**
 * What a hook does with the answer to a create that took parts. The lists come off the row, which its own collection holds
 * without them. The rows of a part read over REST go into its collection at once, and every part's lists are asked again. A
 * live part's rows come by its feed. The session may end between the answer and here, and the collections are then the next
 * person's: nothing is written.
 */
export async function savedWithParts<TRow extends object, TKey extends keyof TRow & string>(
	saving: Promise<TRow>,
	parts: globalThis.Record<TKey, SavedPart>,
): Promise<globalThis.Omit<TRow, TKey>> {
	const began = sessionNumber();
	const saved: object = await saving;
	if (began !== sessionNumber()) throw new SessionOver();
	const row = { ...saved } as globalThis.Record<string, unknown>;
	for (const [key, { lists, collection }] of globalThis.Object.entries<SavedPart>(parts)) {
		const rows = row[key];
		delete row[key];
		try {
			if (collection && globalThis.Array.isArray(rows) && rows.length > 0) putInto(collection.utils, rows);
		} catch (error) {
			// The save was made all the same.
			console.error(error);
		}
		for (const client of clients) void client.invalidateQueries({ queryKey: lists });
	}
	return row as globalThis.Omit<TRow, TKey>;
}

/**
 * An entity's hooks, holding the rows of one session: an app may have given its page a query client of its own. \`make\` is
 * called anew for each session, so hooks that ran in one that is over write nothing into the next one's collection.
 */
export function ofSession<TEntity extends object & { id?: string | null }, TCreate, TUpdate>(
	collection: object,
	make: (collection: object) => EntityHooks<TEntity, TCreate, TUpdate>,
): EntityHooks<TEntity, TCreate, TUpdate> {
	type Hooks = EntityHooks<TEntity, TCreate, TUpdate>;
	const madeIn = (session: number): { session: number; hooks: Hooks } => ({ session, hooks: make(writtenIn(session, collection)) });
	let made = madeIn(sessionNumber());
	const useHooks = (): Hooks => {
		const session = useSessionOfPage();
		if (made.session !== session) made = madeIn(session);
		return made.hooks;
	};
	/** What a hook hands out is the collection itself: an app may keep it for longer than a session. */
	const itself = <TResult extends { collection: object }>(result: TResult): TResult => ({ ...result, collection });
	return {
		...made.hooks,
		useList: (...args) => itself(useHooks().useList(...args)),
		useGet: (...args) => itself(useHooks().useGet(...args)),
		useCreate: () => useHooks().useCreate(),
		useUpdate: () => useHooks().useUpdate(),
		useDelete: () => useHooks().useDelete(),
	};
}
`;
	return withBanner('the entity set', body);
}

/** Emit `session-holders.ts` into `<outDir>`. Returns the written paths. */
export function emitSessionHolders(_ctx: FrontendEmitContext, outDir: string, write: WriteFile = writeFile): string[] {
	const path = join(outDir, `${SESSION_HOLDERS_MODULE}.ts`);
	write(path, buildSessionHoldersFile());
	return [path];
}
