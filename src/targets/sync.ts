/**
 * What each `target.http` value emits to serve feeds (SYNC-2, `docs/specs/SYNC-2.md`): one row per value, as `HTTP_LAYERS`
 * is, so no reader branches on the value. A row is facts; its files' text is its row in `SYNC_RENDERERS`
 * (`src/emitters/sync/routes.ts`), typed so a layer without one is a `tsc` error.
 *
 * - `nest`: a controller in a module of its own, `SyncModule`, listed in `GENERATED_MODULES`.
 * - `hono`: `createApp` mounts the routes.
 * - `none`: no way in for a browser, so nothing.
 */
import { rowFor } from '../utils/keyed-row.js';
import { targetApp, type TargetHttp } from './apps.js';

export interface SyncLayer {
	/** The runtime files only an app that serves feeds has (`runtime/…`): they import what {@link packages} names. */
	readonly runtimeFiles: readonly string[];
	/** The runtime module its routes come from (`runtimeImport(mode, runtimeModule)`). */
	readonly runtimeModule: string;
	/** What the app installs for it. The version is this package's own (its peer), held equal by a test. */
	readonly packages: Readonly<Record<string, string>>;
}

const RUNTIME_FILES = ['sync/feed-token.ts', 'sync/tokens.ts', 'sync/subset.ts', 'sync/gateway.ts', 'sync/feed-server.ts'] as const;
/** `jose` signs and verifies the tokens. */
const PACKAGES = { jose: '^6.2.3' } as const;

export const SYNC_LAYERS = {
	nest: {
		runtimeFiles: [...RUNTIME_FILES, 'sync/nest.ts'],
		runtimeModule: 'sync/nest',
		packages: PACKAGES,
	},
	hono: { runtimeFiles: [...RUNTIME_FILES, 'sync/hono.ts'], runtimeModule: 'sync/hono', packages: PACKAGES },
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
