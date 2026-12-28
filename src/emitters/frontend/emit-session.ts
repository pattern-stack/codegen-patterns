/**
 * Frontend emitter: `session.ts`, whose rows the page holds (SYNC-3). Every generated frontend has it, live or not. The same
 * text for every project.
 *
 * It only says that the session changed. Whatever holds rows listens (`onSession`): the collections, the query clients and the
 * writes through `session-holders.ts`, the lookups and the resolver cache in `store/`, what is wrong with a feed in `sync/live.ts`.
 */

import { join } from 'node:path';
import type { FrontendEmitContext } from './types';
import { withBanner, writeFile, type WriteFile } from './emit-utils';

export const SESSION_MODULE = 'session';

export function buildSessionFile(): string {
	const body = `import { createElement, Fragment, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';

/** What the app said last. Undefined: it has said nothing yet. */
let said: string | null | undefined;
/** Counts the changes, so each session has a number of its own, also when somebody comes back. 0: nothing is said yet. */
let changes = 0;

/** A \`<Session>\` on the page. */
interface Mounted {
	of: string | null;
}
const mounted = new globalThis.Set<Mounted>();
/** Which of them said the session of now, or null for \`setSession\`. */
let sayer: Mounted | null = null;

/** What was said when the browser froze the page, until anybody says anything else. */
let frozen: { of: string; by: Mounted | null } | null = null;

/** Lets go of all it holds of the session that ends. What it answers runs once everybody has: there it may start anew. */
type LetGo = () => void | (() => void);
const holders = new globalThis.Set<LetGo>();

/** One page is one person's. A server renders many people's at once, and any row it kept here would be everybody's: it keeps none. */
export const onServer = (globalThis as { window?: unknown }).window === undefined;

/** Whose rows this page may hold, or null for nobody: the app has said nothing, or that nobody is signed in. */
export function currentSession(): string | null {
	return said ?? null;
}

/** The number of the session of now. No two have the same, though they are of one person. */
export function sessionNumber(): number {
	return changes;
}

/** Has \`letGo\` run at each change of the session, until what this answers is called. */
export function onSession(letGo: LetGo): () => void {
	holders.add(letGo);
	return () => {
		holders.delete(letGo);
	};
}

/** Undefined says nothing, as at first: everybody lets go, and nobody asks for anything until somebody is said, or nobody. */
function say(of: string | null | undefined, by: Mounted | null): void {
	if (onServer) return;
	frozen = null;
	sayer = by;
	const next = of === undefined ? undefined : of || null;
	if (said === next) return;
	said = next;
	changes += 1;
	const now = changes;
	const startAnew: (() => void)[] = [];
	const failed: unknown[] = [];
	for (const letGo of [...holders]) {
		// One that fails keeps no other from letting go.
		try {
			const start = letGo();
			if (start) startAnew.push(start);
		} catch (error) {
			failed.push(error);
		}
		// Said again meanwhile, by what heard of this one: everybody has let go for that one already.
		if (changes !== now) return;
	}
	for (const start of next === undefined ? [] : startAnew) {
		start();
		if (changes !== now) return;
	}
	if (failed.length > 0) throw failed[0];
}

/**
 * Says whose rows this page holds from now on: any text that is another one for another person, and for the same person in
 * another workspace; \`null\` when nobody is signed in. Every generated collection, list, lookup and hook lets go of the rows it
 * has, and asks anew. Change the sign-in that requests are sent with first. No live feed is asked for before it is said. On a
 * server it does nothing.
 */
export function setSession(of: string | null): void {
	say(of, null);
}

/** What a page hears of being left and shown. The browser's own types aren't there in a project that has a server too. */
interface Page {
	addEventListener?: (event: string, hear: (said: { persisted?: boolean }) => void, options?: { once: boolean }) => void;
}

/**
 * A browser may freeze a page that is left and bring it back as it was: by the Back button, hours later, whoever has signed in
 * since. So a page lets go of its rows before it is frozen, and asks for them anew when it is back, with the sign-in of then.
 */
function letGoWhenFrozen(page: Page | undefined): void {
	page?.addEventListener?.('pagehide', (left) => {
		if (!left.persisted || !said) return;
		const before = { of: said, by: sayer };
		say(undefined, null);
		frozen = before;
		// Heard after the app's own listeners, which may say who it is.
		page.addEventListener?.('pageshow', () => frozen && say(frozen.of, frozen.by), { once: true });
	});
}
letGoWhenFrozen((globalThis as { window?: Page }).window);

/** What a request made in one session ends with when the session has changed since. A write may have been made all the same. */
export class SessionOver extends globalThis.Error {
	override readonly name = 'SessionOver';

	constructor() {
		super('This page is somebody else\\'s now than when this was asked for, so the answer is dropped.');
	}
}

/** Hands on what is asked for in the session of now, and nothing that comes once it is over. */
export function inThisSession(): <T>(answer: Promise<T>) => Promise<T> {
	const began = changes;
	return async (answer) => {
		const [came] = await Promise.allSettled([answer]);
		if (changes !== began) throw new SessionOver();
		if (came.status === 'rejected') throw came.reason;
		return came.value;
	};
}

/**
 * {@link setSession} for a React app: put it around everything that reads generated data.
 *
 *     <Session of={user ? \`\${user.id} \${workspaceId}\` : null}>…</Session>
 *
 * What is inside is there only while the session is \`of\`, and is mounted anew for each one, so nothing it keeps in its own
 * state goes from one person to the next. When it leaves the page, the page is nobody's, unless somebody else has said more
 * since.
 */
export function Session({ of, children }: { of: string | null; children?: ReactNode }): ReactNode {
	const mine = of || null;
	const [me] = useState<Mounted>(() => ({ of: mine }));
	const isMine = (): number => (said === mine ? changes : 0);
	// On a server, and while the page it sent is taken over, nothing is said yet, and what is inside is there already.
	const shown = useSyncExternalStore(onSession, isMine, () => (said === undefined ? 1 : isMine()));
	useLayoutEffect(() => {
		me.of = mine;
		say(mine, me);
	}, [me, mine]);
	// Not in the effect above: React undoes that kind for a page it only hides, while a part of it loads.
	useEffect(() => {
		mounted.add(me);
		return () => {
			mounted.delete(me);
			if (sayer !== me) return;
			const other = [...mounted].find((session) => session.of === said);
			if (other) sayer = other;
			else say(null, null);
		};
	}, [me]);
	return shown === 0 ? null : createElement(Fragment, { key: shown }, children);
}
`;
	return withBanner('the entity set', body);
}

/** Emit `session.ts` into `<outDir>`. Returns the written paths. */
export function emitSession(_ctx: FrontendEmitContext, outDir: string, write: WriteFile = writeFile): string[] {
	const path = join(outDir, `${SESSION_MODULE}.ts`);
	write(path, buildSessionFile());
	return [path];
}
