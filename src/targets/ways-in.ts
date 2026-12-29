/**
 * What each way in adds to an app (ADR-051 §2): the ONE table, a row per value of `expose:` (`WAYS_IN_NAMES`), keyed like
 * `TARGET_APPS` and `HTTP_LAYERS`, so no reader branches on the value. A row is data only; the text a way in emits is its
 * row in `WAY_IN_RENDERERS` (`src/emitters/ways-in/`), typed so that one with a supported target and no renderer is a
 * `tsc` error.
 *
 * Hygen-safe: reached from the config schema; it imports only `apps.ts` and `rowFor`.
 */
import type { WayIn } from '../schema/expose.js';
import { targetApp, type TargetHttp, type TargetWiring } from './apps.js';

export interface WayInRow {
	/** What it is called in a message. */
	readonly label: string;
	/** The `generate:` key that turns it on, or null for the one that comes with the target's HTTP layer. */
	readonly generateKey: string | null;
	/** The `target:` apps that can have it. Empty: none yet, and `unsupported` says so. */
	readonly apps: readonly { readonly wiring: TargetWiring; readonly http: TargetHttp }[];
	/** Why a target outside `apps` can't have it, as a sentence. */
	readonly unsupported: string;
	/** Its file under `<generated>`, or null when it has none of its own. */
	readonly file: string | null;
	/** The function that file exports, `(app) => WayInHandler`: what the HTTP layer mounts. Null with no file. */
	readonly handlerFunction: string | null;
	/** The runtime module that file imports (`runtimeImport(mode, runtimeModule)`), or null. */
	readonly runtimeModule: string | null;
	/** The runtime files vendored with it, as `VENDORED_RUNTIME_FILES` names them. */
	readonly runtimeFiles: readonly string[];
	/** What the app installs for it, as `bun add` takes them. */
	readonly packages: readonly string[];
	/** Where it is mounted, under the workspace's prefix and at the root; null when it has no mount of its own. */
	readonly mountPath: string | null;
	/** Whether it tells its caller what each entity is, so one that has no `description:` is worth a warning. */
	readonly describes: boolean;
}

export const WAYS_IN = {
	rest: {
		label: 'REST',
		generateKey: null,
		apps: [
			{ wiring: 'nest', http: 'nest' },
			{ wiring: 'pattern-stack', http: 'hono' },
		],
		unsupported: 'It has no HTTP layer.',
		file: null,
		handlerFunction: null,
		runtimeModule: null,
		runtimeFiles: [],
		packages: [],
		mountPath: null,
		describes: false,
	},
	trpc: {
		label: 'tRPC',
		generateKey: 'trpc',
		apps: [{ wiring: 'pattern-stack', http: 'hono' }],
		unsupported: "Its procedures run the app's commands over HTTP, and only that target generates both so far.",
		file: 'trpc.ts',
		handlerFunction: 'trpcHandler',
		runtimeModule: 'trpc',
		runtimeFiles: ['trpc.ts'],
		// 11.15.0: an older one has no limit on the calls of a batch.
		packages: ['@trpc/server@^11.15.0'],
		mountPath: '/trpc',
		describes: false,
	},
	mcp: {
		label: 'MCP',
		generateKey: 'mcp',
		apps: [{ wiring: 'pattern-stack', http: 'hono' }],
		unsupported: "Its tools run the app's commands over HTTP, and only that target generates both so far.",
		file: 'mcp.ts',
		handlerFunction: 'mcpHandler',
		runtimeModule: 'mcp',
		runtimeFiles: ['mcp.ts'],
		packages: ['@modelcontextprotocol/server@2'],
		mountPath: '/mcp',
		describes: true,
	},
} as const satisfies { readonly [W in WayIn]: WayInRow };

/** The ways in with a file of their own that some target can have: each has a renderer. */
export type RenderedWayIn = {
	[W in WayIn]: (typeof WAYS_IN)[W] extends { file: string; apps: readonly [unknown, ...unknown[]] } ? W : never;
}[WayIn];

/** A `generate:` key that turns a way in on. */
export type WayInGenerateKey = Exclude<(typeof WAYS_IN)[WayIn]['generateKey'], null>;

const rows = Object.entries(WAYS_IN) as [WayIn, WayInRow][];

/** The way in's row, as data. */
export const wayInRow = (way: WayIn): WayInRow => WAYS_IN[way];

/** What the readers below take of `codegen.config.yaml`. */
export interface WaysInConfig {
	readonly target: { readonly wiring?: string; readonly http?: string };
	readonly generate: Readonly<Record<string, unknown>>;
}

const supports = (row: WayInRow, target: WaysInConfig['target']): boolean => {
	const app = targetApp(target);
	return row.apps.some((a) => a.wiring === app.wiring && a.http === app.http);
};

/** The ways in this project generates: on in `generate:` (or on with the target), and the target can have them. */
export function projectWaysIn(config: WaysInConfig): WayIn[] {
	return rows
		.filter(([, row]) => (row.generateKey === null || config.generate[row.generateKey] === true) && supports(row, config.target))
		.map(([way]) => way);
}

/** Every `generate:` key this project turned on for a way in its target can't have, and why. */
export function unsupportedWaysIn(config: WaysInConfig): { key: string; message: string }[] {
	return rows.flatMap(([, row]) => {
		if (row.generateKey === null || config.generate[row.generateKey] !== true || supports(row, config.target)) return [];
		const app = targetApp(config.target);
		const needs = row.apps.map((a) => `{ wiring: ${a.wiring}, http: ${a.http} }`).join(' or ');
		return [
			{
				key: row.generateKey,
				message:
					needs === ''
						? `${row.unsupported} Remove 'generate.${row.generateKey}'.`
						: `${row.label} is generated under target ${needs}, and this project's is { wiring: ${app.wiring}, http: ${app.http} }. ${row.unsupported}`,
			},
		];
	});
}

/** Every way in's vendored runtime files, and every way in's generated file: a project without it must not keep them. */
export function allWayInRuntimeFiles(): string[] {
	return rows.flatMap(([, row]) => row.runtimeFiles);
}
export function allWayInFiles(): string[] {
	return rows.flatMap(([, row]) => row.file ?? []);
}
