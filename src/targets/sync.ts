/**
 * What each `target.http` value emits to serve feeds (SYNC-2, `docs/specs/SYNC-2.md`): one row per value, as `HTTP_LAYERS`
 * is, so no reader branches on the value. A row is facts; its files' text is its row in `SYNC_RENDERERS`
 * (`src/emitters/sync/routes.ts`), typed so a layer without one is a `tsc` error.
 *
 * - `nest`: a controller in a module of its own, `SyncModule`, listed in `GENERATED_MODULES`.
 * - `hono`: `createApp` mounts the route.
 * - `none`: no way in for a browser, so nothing.
 */
import { rowFor } from '../utils/keyed-row.js';
import { targetApp, type TargetHttp } from './apps.js';
import { HTTP_ORIGINS_SETTING, type HttpSetting } from './http.js';

export interface SyncLayer {
	/** The runtime files only an app that serves feeds has (`runtime/…`). */
	readonly runtimeFiles: readonly string[];
	/** The runtime module its route comes from (`runtimeImport(mode, runtimeModule)`). */
	readonly runtimeModule: string;
	/** The settings it reads beside the feeds' own (`SYNC_SETTINGS`) and its HTTP layer's (`HTTP_LAYERS`). */
	readonly settings: readonly HttpSetting[];
}

const RUNTIME_FILES = ['sync/open-feed.ts', 'sync/subset.ts', 'sync/gateway.ts', 'sync/feed-fields.ts', 'sync/feed-server.ts'] as const;

export const SYNC_LAYERS = {
	nest: { runtimeFiles: [...RUNTIME_FILES, 'sync/nest.ts'], runtimeModule: 'sync/nest', settings: [{ ...HTTP_ORIGINS_SETTING, description: "The pages on other origins that may read this app's live feeds (https://app.example.com, or an app shell's capacitor://localhost), separated by commas. Unset: only the app's own." }] },
	hono: { runtimeFiles: [...RUNTIME_FILES, 'sync/hono.ts'], runtimeModule: 'sync/hono', settings: [] },
	none: null,
} as const satisfies { readonly [H in TargetHttp]: SyncLayer | null };

/** The `http` values that can serve feeds. */
export type SyncHttp = { [H in TargetHttp]: (typeof SYNC_LAYERS)[H] extends null ? never : H }[TargetHttp];

/** The `http` value a `target:` serves feeds with, or null when it has no routes. */
export function syncHttp(target: { wiring?: string; http?: string }): SyncHttp | null {
	const { http } = targetApp(target);
	return rowFor('target.http', SYNC_LAYERS, http) === null ? null : (http as SyncHttp);
}

/** Every runtime file that comes only with feeds, whatever the target. */
export function allSyncRuntimeFiles(): string[] {
	return [...new Set(Object.values(SYNC_LAYERS).flatMap((l: SyncLayer | null) => l?.runtimeFiles ?? []))];
}
