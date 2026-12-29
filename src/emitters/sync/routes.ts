/**
 * What an app that serves feeds has beside `electric.sql` (SYNC-2): `<generated>/sync/feeds.ts`, the feeds as data, and
 * under Nest the module with their routes. Printed from `deriveProjectFeeds`; nothing here works out what syncs.
 */

import type { ProjectSetting } from '../../derived/settings/index.js';
import type { Feed } from '../../derived/sync/index.js';
import type { SyncHttp } from '../../targets/sync.js';
import type { CustomFieldsRead } from '../custom-fields-read.js';
import { settingsSpecText } from '../settings/emit-settings.js';

export const FEEDS_FILE = 'feeds.ts';
export const SYNC_MODULE_FILE = 'sync.module.ts';
/** The files a target may have in `<generated>/sync`, but for `electric.sql`: any of them a run didn't write is an earlier target's. */
export const SYNC_ROUTE_FILES = [FEEDS_FILE, SYNC_MODULE_FILE] as const;
type SyncRouteFile = (typeof SYNC_ROUTE_FILES)[number];

export interface SyncRoutesInput {
	banner: string;
	feeds: readonly Feed[];
	/** What reads the custom fields of an entity that has them, by its name, as `<generated>/sync/feeds.ts` imports it. */
	customFieldsOf: (entity: string) => CustomFieldsRead;
	/** `runtimeImport(mode, 'sync/open-feed')`: the type `FEEDS` satisfies. */
	feedsImport: string;
	/** The target's route (`SYNC_LAYERS`' `runtimeModule`), as an import. */
	routesImport: string;
	/** `runtimeImport(mode, 'settings')`. */
	settingsImport: string;
	/** What the route reads at startup. */
	settings: readonly ProjectSetting[];
}

const quote = (text: string) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

/** `<generated>/sync/feeds.ts`. */
function feedsContent({ banner, feeds, feedsImport, customFieldsOf }: SyncRoutesInput): string {
	const reads = new Map(feeds.filter((f) => f.customFields).map((f) => [f.id, customFieldsOf(f.entity)]));
	const rows = feeds.map(
		(f) =>
			`  ${f.id}: {\n    id: ${quote(f.id)},\n    scope: SCOPES.${f.schemaExport},\n    columns: [${f.columns.map(quote).join(', ')}],\n` +
			`    load: ${quote(f.load)},\n    permissions: [${f.readPermissions.map((way) => (typeof way === 'string' ? quote(way) : `[${way.map(quote).join(', ')}]`)).join(', ')}],\n` +
			`${reads.has(f.id) ? `    fields: ${reads.get(f.id)!.constant},\n` : ''}  },`,
	);
	return `${banner}
/**
 * What a browser may open a live feed of (SYNC-2), by the name it asks with: each entity that syncs, and each link between two
 * that do. Which rows a caller gets is the table's own read scope, from the relations manifest.${reads.size > 0 ? "\n * `fields` reads an entity's custom fields, which the server puts in each row." : ''}
 */
import type { Feeds } from '${feedsImport}';
${[...reads.values()].map(({ constant, from }) => `import { ${constant} } from '${from}';\n`).join('')}import { SCOPES } from '../relations';

export const FEEDS = {
${rows.join('\n')}
} as const satisfies Feeds;
`;
}

/** `<generated>/sync/sync.module.ts`. */
function nestModuleContent({ banner, routesImport, settingsImport, settings }: SyncRoutesInput): string {
	return `${banner}
/**
 * The feeds' route (SYNC-2): \`/sync/shape?feed=<name>\`, for whoever is signed in.
 * Its settings are read when the app is created, which fails naming every one that is missing or malformed.
 */
import { FeedsModule } from '${routesImport}';
import { loadSettings } from '${settingsImport}';
import { FEEDS } from './feeds';

const SETTINGS = {
${settingsSpecText(settings)}
} as const;

export const SyncModule = FeedsModule.forRoot({ feeds: FEEDS, settings: () => loadSettings(SETTINGS) });
`;
}

/** Each target's files: a value of `SYNC_LAYERS` without its row doesn't compile. */
export const SYNC_RENDERERS: { readonly [H in SyncHttp]: Partial<Readonly<Record<SyncRouteFile, (input: SyncRoutesInput) => string>>> } = {
	nest: { [FEEDS_FILE]: feedsContent, [SYNC_MODULE_FILE]: nestModuleContent },
	// Its route is mounted by `<generated>/http.ts` (`HTTP_RENDERERS`).
	hono: { [FEEDS_FILE]: feedsContent },
};
