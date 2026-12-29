/**
 * Frontend emitter: `session.ts`, whose rows the page holds (SYNC-3). Every generated frontend has it, live or not. The same
 * text for every project.
 */

import { join } from 'node:path';
import type { FrontendEmitContext } from './types';
import { withBanner, writeFile, type WriteFile } from './emit-utils';

export const SESSION_MODULE = 'session';

export function buildSessionFile(): string {
	const body = `import { useLayoutEffect, type ReactNode } from 'react';

/** What the app said last. Undefined: it has said nothing yet. */
let said: string | null | undefined;
/** What the listeners were told last. */
let told: string | null | undefined;
const listeners = new globalThis.Set<() => void>();

/** One page is one person's; a server renders many people's at once, and what is kept here would be all of theirs. */
const onServer = (globalThis as { window?: unknown }).window === undefined;

/** Whose rows this page may hold, or null for nobody: the app has said nothing, or that nobody is signed in. */
export function currentSession(): string | null {
	return said || null;
}

/** Has \`listener\` run after each change of the session, until what this answers is called. */
export function onSession(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/**
 * Says whose rows this page holds from now on: any text that is another one for another person, and for the same person in
 * another workspace; \`null\` when nobody is signed in. No live feed is asked for before it is said. On a server it does nothing.
 */
export function setSession(of: string | null): void {
	if (onServer) return;
	said = of;
	if (told === of) return;
	told = of;
	for (const listener of [...listeners]) listener();
}

/**
 * {@link setSession} for a React app: put it around everything that reads generated data.
 *
 *     <Session of={user ? \`\${user.id} \${workspaceId}\` : null}>…</Session>
 */
export function Session({ of, children }: { of: string | null; children?: ReactNode }): ReactNode {
	// The first time already here: what is inside asks for its feeds as it is rendered, before any effect of this one runs.
	if (said === undefined && !onServer) said = of;
	useLayoutEffect(() => setSession(of), [of]);
	return children;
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
