/**
 * What each `target.http` value emits under pattern-stack wiring (H-1b): one row per value, keyed like `TARGET_APPS`,
 * so no reader branches on the value. A row is the layer's facts (data only); its text is its row in
 * `HTTP_RENDERERS` (`src/emitters/http/`), typed so a layer without one is a `tsc` error.
 *
 * - `nest`: never under pattern-stack wiring (`TARGET_APPS` refuses the pair); Nest's controllers are the Nest
 *   pipeline's.
 * - `none`: no HTTP layer.
 * - `hono`: each entity's routes as views of its commands, and `<generated>/http.ts`'s `createApp`.
 *
 * Hygen-safe: reached from `entity-locals.js`; it imports only leaves: `apps.ts`, `rowFor` and `runtime/errors.ts`.
 */
import type { SettingFormat } from '../../runtime/settings.js';
import { CONSUMER_SETUP_URL } from '../../runtime/errors.js';
import { rowFor } from '../utils/keyed-row.js';
import { targetApp, type TargetHttp } from './apps.js';

/** A layer's connect routes: the runtime file vendored with an app that has them, and the module `http.ts` imports. */
export interface ConnectLayer {
	readonly runtimeFiles: readonly string[];
	readonly runtimeModule: string;
}

export interface PatternStackHttpLayer {
	/** Each entity's routes file, beside its commands: `<entity><suffix>`. */
	readonly routesFileSuffix: string;
	/** The runtime files vendored with it, as `VENDORED_RUNTIME_FILES` names them (`runtime/…`). */
	readonly runtimeFiles: readonly string[];
	/** The runtime module its routes and app file import (`runtimeImport(mode, runtimeModule)`). */
	readonly runtimeModule: string;
	/** Its routes that connect an outside account (AUTH-2), or null: the layer has none. */
	readonly connect: ConnectLayer | null;
	/** What the app installs for it, as `bun add` takes them. */
	readonly packages: readonly string[];
	/** What `project init` says about who may call a generated route, before the first one answers. */
	readonly signInStep: string;
	/** The settings it reads at startup (SET-1): `src/derived/settings` lists them with the project's. */
	readonly settings: readonly HttpSetting[];
}

/** One setting a layer reads: none is a secret. */
export interface HttpSetting {
	readonly group: string;
	readonly key: string;
	readonly env: string;
	readonly default?: string;
	/** Without a `default`: the app runs without it. */
	readonly optional?: true;
	readonly format: SettingFormat;
	readonly description: string;
}

/** The pages on other origins an app answers (HONO-2). Under Nest the feeds alone ask (`SYNC_LAYERS`). */
export const HTTP_ORIGINS_SETTING = {
	group: 'http',
	key: 'origins',
	env: 'HTTP_ORIGINS',
	optional: true,
	format: 'origins',
	description: "The pages on other origins that may send this app requests (https://app.example.com, or an app shell's capacitor://localhost), separated by commas. Unset: only the app's own.",
} as const satisfies HttpSetting;

export const HTTP_LAYERS = {
	nest: null,
	none: null,
	hono: {
		routesFileSuffix: '.routes.ts',
		runtimeFiles: ['http/hono.ts', 'http/api-page.ts'],
		runtimeModule: 'http/hono',
		connect: { runtimeFiles: ['http/connect.ts'], runtimeModule: 'http/connect' },
		// 4.13.0: an older one drops a query's `__proto__` before the app sees it.
		packages: ['hono@^4.13.0', '@hono/node-server@1'],
		signInStep: `once an entity has a route, the app does not start until createApp knows who is asking (every route would answer 401): pass it your sign-in, createApp(app, { listenOn, requester }), or run \`codegen subsystem install identity\` (one for development: ${CONSUMER_SETUP_URL})`,
		settings: [
			{ group: 'http', key: 'port', env: 'PORT', default: '3000', format: 'port', description: 'The port the HTTP server listens on.' },
			{
				group: 'http',
				key: 'listenOn',
				env: 'HTTP_LISTEN_ON',
				default: '127.0.0.1',
				format: 'listen-address',
				description: 'The address the HTTP server listens on. 127.0.0.1: only this machine reaches it. 0.0.0.0: every IPv4 address, as an app in a container needs; :: every address, where the system allows it.',
			},
			{
				group: 'http',
				key: 'hosts',
				env: 'HTTP_HOSTS',
				optional: true,
				format: 'hosts',
				description:
					'The names requests arrive with: what people type (app.example.com), or what a proxy in front puts in Host (api). Separated by commas; a request sent to any other name is refused, but for localhost and an address in digits. Unset: only those two pass on 127.0.0.1, so set it before you put a proxy on this machine in front; on another address any name passes.',
			},
			HTTP_ORIGINS_SETTING,
		],
	},
} as const satisfies { readonly [H in TargetHttp]: PatternStackHttpLayer | null };

/** The `http` values that have a layer under pattern-stack wiring. */
export type PatternStackHttp = { [H in TargetHttp]: (typeof HTTP_LAYERS)[H] extends null ? never : H }[TargetHttp];

/** The layer a pattern-stack `target:` emits, or null for none. */
export function patternStackHttpLayer(target: { wiring?: string; http?: string }): PatternStackHttpLayer | null {
	return rowFor('target.http', HTTP_LAYERS, targetApp(target).http);
}

/** The layer's `http` value, or null for none. */
export function patternStackHttpName(target: { wiring?: string; http?: string }): PatternStackHttp | null {
	const http = targetApp(target).http;
	return rowFor('target.http', HTTP_LAYERS, http) === null ? null : (http as PatternStackHttp);
}

/** Every HTTP layer's vendored runtime files: a project with another layer (or none) must not keep them. */
export function allLayerRuntimeFiles(): string[] {
	return Object.values(HTTP_LAYERS).flatMap((l: PatternStackHttpLayer | null) => (l ? [...l.runtimeFiles, ...(l.connect?.runtimeFiles ?? [])] : []));
}

/** Every HTTP layer's routes-file suffix. */
export function allRoutesSuffixes(): string[] {
	return Object.values(HTTP_LAYERS).flatMap((l: PatternStackHttpLayer | null) => (l ? [l.routesFileSuffix] : []));
}
