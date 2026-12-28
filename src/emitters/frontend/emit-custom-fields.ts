/**
 * Frontend emitter: `custom-fields.ts`, what a page knows of a workspace's custom fields (FIELDS-2, "Live feeds"): the definitions
 * a form draws from, and for a live entity, whether its rows are still right after they changed.
 *
 * Emitted when an entity has custom fields. The same text for every such project.
 */

import { join } from 'node:path';
import type { FrontendEmitContext } from './types';
import { SERVER_MODULE } from './emit-server';
import { SESSION_MODULE } from './emit-session';
import { hasCustomFields, withBanner, writeFile, type WriteFile } from './emit-utils';

export const CUSTOM_FIELDS_MODULE = 'custom-fields';

export function buildCustomFieldsFile(): string {
	const body = `import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { queryClient } from './query-client';
import { toServer } from './${SERVER_MODULE}';
import { currentSession, inThisSession, onSession, sessionNumber } from './${SESSION_MODULE}';

export interface CustomFieldOption {
	/** Tells an option that was deleted and made again under its key from the one before it. */
	readonly id: string;
	readonly key: string;
	readonly label?: string;
}

/** One field a workspace has defined, as a form needs it. */
export interface CustomFieldDefinition {
	/** What a new option of the field names. */
	readonly id: string;
	readonly key: string;
	readonly label?: string;
	readonly type: string;
	/** For a choice, in their order. */
	readonly options?: readonly CustomFieldOption[];
}

/** The fields of an entity, and the version they came with: the answer's \`fields-version\`. */
export interface CustomFieldsRead {
	readonly version: string | null;
	readonly fields: readonly CustomFieldDefinition[];
}

/**
 * Whether rows read while the fields were \`had\` still say what rows read now would, when the fields have become \`now\`: every
 * field they had is there with its key and type, no other is, and each has every option it had, with its key and in the same
 * order among themselves. A new option and a label change no row.
 */
export function rowsStillRight(had: readonly CustomFieldDefinition[], now: readonly CustomFieldDefinition[]): boolean {
	if (had.length !== now.length) return false;
	const found = new globalThis.Map(now.map((field) => [field.id, field]));
	return had.every((field) => {
		const same = found.get(field.id);
		if (same === undefined || same.key !== field.key || same.type !== field.type) return false;
		const before = field.options ?? [];
		const ids = new globalThis.Set(before.map((option) => option.id));
		const kept = (same.options ?? []).filter((option) => ids.has(option.id));
		return kept.length === before.length && kept.every((option, at) => option.id === before[at]!.id && option.key === before[at]!.key);
	});
}

async function read(plural: string): globalThis.Promise<CustomFieldsRead> {
	const own = inThisSession();
	const { url, headers } = toServer(\`/\${plural}/custom-fields\`);
	const answer = await own(globalThis.fetch(url, { cache: 'no-store', headers }));
	if (!answer.ok) throw globalThis.Object.assign(new globalThis.Error(\`GET /\${plural}/custom-fields → \${answer.status}\`), { status: answer.status });
	const fields = (await own(answer.json())) as readonly CustomFieldDefinition[];
	return { version: answer.headers.get('fields-version'), fields };
}

/** Kept once for each entity, and emptied with the session as every query is. */
const definitions = (plural: string) => ({
	queryKey: ['custom-fields', plural],
	queryFn: () => read(plural),
	staleTime: globalThis.Number.POSITIVE_INFINITY,
	gcTime: globalThis.Number.POSITIVE_INFINITY,
});

/** The fields of one entity, for a form. */
export function useCustomFields(plural: string) {
	useSyncExternalStore(onSession, sessionNumber, sessionNumber);
	return useQuery({ ...definitions(plural), enabled: currentSession() !== null, select: ({ fields }: CustomFieldsRead) => fields }, queryClient);
}

/** A feed is opened anew after up to this long, so that a thousand open pages don't ask at once. */
const SPREAD_MS = 5_000;
/** The handle the library is given to start a feed over with. It is no server's, and is never sent to one. */
const ANEW = 'anew~';
/** After \`n\` new starts a feed's handle is told to the library as \`<handle>~n\`: one it was told to leave it won't take again. */
const COUNTED = /~\\d+$/;

type Ask = (input: globalThis.Parameters<typeof globalThis.fetch>[0], init?: globalThis.RequestInit) => globalThis.Promise<globalThis.Response>;

/**
 * Stands between the library and one live feed of an entity with custom fields, for one session. Each answer says the version of
 * the fields. The rows are right only while every version they came with is one the page has read the fields of, and the fields
 * changed in no way that shows in a row. Else they are read anew: the library is told to start over, so it takes the old rows
 * away and puts the new ones in one go.
 *
 * \`asks\`: the fields can be read over REST. Where they can't, or the list comes without \`fields-version\`, every change of the
 * version opens the feed anew.
 */
export function watchCustomFields(plural: string, asks: boolean) {
	/** The fields the rows are judged by. */
	let had: CustomFieldsRead | undefined;
	/** Versions that answers have said, whose fields haven't been read since. */
	const unread = new globalThis.Set<string>();
	/** The version of the last answer, where the fields can't be asked: there is no such route, or its list comes without one. */
	let last: string | null = null;
	let steps: globalThis.Promise<void> = globalThis.Promise.resolve();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let due = false;
	/** How often the feed was started over. */
	let anew = 0;
	let over = false;
	/** Ends the request that is under way. */
	let cut: (() => void) | undefined;

	const openAnew = (): void => {
		timer ??= setTimeout(() => {
			timer = undefined;
			due = true;
			cut?.();
		}, globalThis.Math.random() * SPREAD_MS);
	};

	/** The fields can't say which rows are right: the feed is opened anew unless every version it has said is this one. */
	const unasked = (version: string): void => {
		if ([had?.version ?? last ?? version, ...unread].some((came) => came !== version)) openAnew();
		last = version;
		had = undefined;
		unread.clear();
	};

	/** \`of\`: the opening the answer was of. One that has been started over has no rows left to judge. */
	const step = async (version: string, of: number): globalThis.Promise<void> => {
		const gone = (): boolean => over || of !== anew;
		if (gone() || (unread.size === 0 && version === (had?.version ?? last))) return;
		if (!asks) return unasked(version);
		unread.add(version);
		// The first time, what a form has read already may serve.
		const kept = had === undefined ? await queryClient.fetchQuery(definitions(plural)) : undefined;
		const now = kept?.version === version ? kept : await queryClient.fetchQuery({ ...definitions(plural), staleTime: 0 });
		if (gone()) return;
		const read = now.version;
		if (read === null) return unasked(version);
		// Fields that changed and changed back are a version too: a row saved in between has the other key.
		// A \`last\` still set is a version whose fields came with none: the rows came with it, and nothing says they are right.
		const right = last === null && [...unread].every((came) => came === read) && (had === undefined || rowsStillRight(had.fields, now.fields));
		last = null;
		had = now;
		unread.clear();
		if (!right) openAnew();
	};

	const heard = (version: string): void => {
		const of = anew;
		// One at a time. Fields that can't be read are asked for again with the next answer, and the rows stay meanwhile.
		steps = steps.then(() => step(version, of)).catch(() => undefined);
	};

	/** The library's own start over, which empties the collection and fills it again in one go. */
	const startOver = (): globalThis.Response => {
		due = false;
		clearTimeout(timer);
		timer = undefined;
		anew += 1;
		had = undefined;
		last = null;
		unread.clear();
		return new globalThis.Response('[]', { status: 409, headers: { 'electric-handle': \`\${ANEW}\${anew}\` } });
	};

	return {
		async ask(send: Ask, ...[input, init]: globalThis.Parameters<typeof globalThis.fetch>): globalThis.Promise<globalThis.Response> {
			const url = new globalThis.URL(globalThis.String(input));
			for (const name of ['handle', 'expired_handle']) {
				const handle = url.searchParams.get(name);
				if (handle === null) continue;
				if (handle.startsWith(ANEW)) url.searchParams.delete(name);
				else url.searchParams.set(name, handle.replace(COUNTED, ''));
			}
			if (due) return startOver();
			const ended = new globalThis.AbortController();
			const left = (): void => ended.abort(init?.signal?.reason);
			if (init?.signal?.aborted) left();
			else init?.signal?.addEventListener('abort', left, { once: true });
			cut = () => ended.abort();
			let answer: globalThis.Response;
			try {
				answer = await send(url, { ...init, signal: ended.signal });
			} catch (error) {
				if (due && !init?.signal?.aborted) return startOver();
				throw error;
			} finally {
				cut = undefined;
				init?.signal?.removeEventListener('abort', left);
			}
			if (due) return startOver();
			const version = answer.status === 200 ? answer.headers.get('fields-version') : null;
			if (version !== null) heard(version);
			const handle = answer.headers.get('electric-handle');
			if (anew === 0 || handle === null) return answer;
			const headers = new globalThis.Headers(answer.headers);
			headers.set('electric-handle', \`\${handle}~\${anew}\`);
			return new globalThis.Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
		},
		close(): void {
			over = true;
			clearTimeout(timer);
		},
	};
}
`;
	return withBanner('the entity set', body);
}

/** Emit `custom-fields.ts` into `<outDir>` when an entity has custom fields. Returns the written paths. */
export function emitCustomFields(ctx: FrontendEmitContext, outDir: string, write: WriteFile = writeFile): string[] {
	if (!ctx.entities.some((entity) => hasCustomFields(entity, ctx))) return [];
	const path = join(outDir, `${CUSTOM_FIELDS_MODULE}.ts`);
	write(path, buildCustomFieldsFile());
	return [path];
}
