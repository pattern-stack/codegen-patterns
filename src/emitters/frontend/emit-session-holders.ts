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
import type { MutationObserver as WriteObserver, QueryClient } from '@tanstack/react-query';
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
 * {@link eachSession} for a collection that another library reads. Each session has options of its own, by its number: the
 * library lets go of a query some time after it is told to, and may not take the next one's for it.
 */
export function ofEachSession<TOptions extends { sync: { sync: unknown }; utils: object }>(optionsOf: (session: number) => TOptions): TOptions {
	const first = optionsOf(sessionNumber());
	let own = first;
	const sync: Sync = (page) =>
		eachSession(page, () => {
			own = optionsOf(sessionNumber());
			const left = (own.sync.sync as Sync)(page);
			return typeof left === 'function' ? left : () => left?.cleanup?.();
		});
	const utils = new globalThis.Proxy(first.utils, { get: (_, name) => globalThis.Reflect.get(own.utils, name) });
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

/**
 * \`collection\`, which can be written to only while the session of this number lasts. A hook puts in what REST answered once
 * the page is drawn, and by then the session may be over and the collection the next person's.
 */
function writtenIn(session: number, collection: object): object {
	return new globalThis.Proxy(collection, {
		get: (_, name) => {
			if (WRITES.has(name) && session !== sessionNumber()) return undefined;
			const own: unknown = globalThis.Reflect.get(collection, name);
			return typeof own === 'function' ? own.bind(collection) : own;
		},
	});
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
