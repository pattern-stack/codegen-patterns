/**
 * `deriveProjectFeeds`: every entity and every junction that syncs, derived once from the YAML (SYNC-1, ADR-046). What each
 * feed streams, which tables its rule reads, and which permission reads it. `<generated>/sync/electric.sql` and
 * `codegen project sync` print it; the tokens, the gateway and the browser of the next steps read it too.
 *
 * A feed's rule is its table's read scope (REL-1's `tableScopes`, the ones the manifest carries as `SCOPES`), so which rows
 * a feed may give is never a second answer: this only follows that scope to the tables it reads.
 *
 * An entity that cannot have a feed is an issue naming it and what to write instead, never a feed with a part of its
 * rule missing. Pure: it reads what it is handed, and no file.
 */

import { readPermissionOf } from '../access/catalog.js';
import type { PermissionCatalog } from '../access/types.js';
import { apiEnabled } from '../api/entity.js';
import { entityTableColumns, ownTenantColumn, type DefinitionOf } from '../tables/entity.js';
import { junctionTable } from '../tables/junction.js';
import { junctionTableName } from '../../config/junction-naming.js';
import { sqlTableName } from '../../config/table-naming.js';
import { buildRelationGraph, junctionIdentity } from '../../emitters/relations/build-graph.js';
import { followedScopes, type ScopeConfigLiteral } from '../../emitters/relations/scope.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import type { JunctionDefinition } from '../../schema/junction-definition.schema.js';
import type { SyncMode } from '../../schema/sync.js';
import { targetPairRow } from '../../targets/pairs.js';
import { syncIssue } from './issues.js';
import { resolveSync } from './mode.js';
import { changedTogether, type TogetherInput } from './together.js';
import type { Feed, ProjectSync, ResolvedSync, SyncIssue } from './types.js';

export interface ProjectFeedsInput {
	/** The whole entity and junction set, as REL-1 reads it. */
	relations: RelationsEmitContext;
	/** What an entity with no `sync:` of its own resolves to (`projectSyncMode`). */
	projectMode: SyncMode;
	/** Whether the project emits a frontend (`emitsFrontend`): only then is there a browser to load rows into. */
	frontend: boolean;
	/** The project's `target:`. */
	target: { database: string; orm: string };
	/** `tables.prefix` and `behaviors.timezone`, resolved. */
	tablePrefix: string;
	behaviorsTimezone: boolean;
	/** The access catalog: the one place a permission's name comes from. */
	catalog: PermissionCatalog;
}

/** A row a feed's rule reads, the feed's own or one it follows: whose it is, its SQL table, and the scope it is read under. */
interface ReadRow {
	name: string;
	table: string;
	scope: ScopeConfigLiteral | null;
}

export function deriveProjectFeeds(input: ProjectFeedsInput): ProjectSync {
	const { projectMode, frontend, tablePrefix, behaviorsTimezone, catalog } = input;
	const { definitions, junctions, tenancyColumn } = input.relations;
	const target = targetPairRow(input.target);
	const all = [...definitions.values()].sort((a, b) => a.entity.name.localeCompare(b.entity.name));
	const definitionOf: DefinitionOf = (name, why) => {
		const found = definitions.get(name);
		if (!found) throw new Error(`[codegen] sync: ${why}: '${name}' has no entity YAML.`);
		return found;
	};
	const graph = buildRelationGraph(input.relations);

	/**
	 * Every table with a scope, by its schema export, which is how a scope names one: never a SQL name, so each is given its
	 * own (`sqlTableName`, `junctionTableName`). A junction with an end that has no YAML has no scope here, and no feed.
	 */
	const scopes = new Map(graph.tableScopes.map(({ table, scope }) => [table, scope]));
	const read = (schemaExport: string, name: string, table: string): [string, ReadRow][] => {
		const scope = scopes.get(schemaExport);
		return scope === undefined ? [] : [[schemaExport, { name, table, scope }]];
	};
	const tables = new Map<string, ReadRow>([
		...all.flatMap(({ entity }) => read(entity.plural, entity.name, sqlTableName(entity, tablePrefix))),
		...junctions.flatMap((j) => read(junctionIdentity(j).tableVar, junctionIdentity(j).name, junctionTableName(j, tablePrefix))),
	]);

	/** The feed's own row and every row its rule follows, to any depth, nearest first. */
	const rowsRead = (schemaExport: string): ReadRow[] => {
		const own = tables.get(schemaExport);
		if (!own) throw new Error(`[codegen] sync: '${schemaExport}' has no scope in the relation graph.`);
		const followed = (at: ScopeConfigLiteral | null): ReadRow[] =>
			followedScopes(at).flatMap((f) => {
				const row = tables.get(f.table);
				if (!row) throw new Error(`[codegen] sync: '${own.name}' follows the table '${f.table}', which no entity in the set has.`);
				return [{ ...row, scope: f.scope }, ...followed(f.scope)];
			});
		return [own, ...followed(own.scope)];
	};
	const readsTables = (rows: readonly ReadRow[]) => [...new Set(rows.map((r) => r.table))].sort();

	const syncs = (name: string) => resolveSync(definitions.get(name)!.entity.sync, projectMode).mode === 'electric';
	const together: TogetherInput = {
		definitions: all,
		syncs,
		browser: frontend ? { graph, has: (name) => apiEnabled(definitions.get(name)!) } : null,
	};

	const feeds: Feed[] = [];
	const issues: SyncIssue[] = [];
	for (const definition of all) {
		const { name, plural } = definition.entity;
		const sync = resolveSync(definition.entity.sync, projectMode);
		if (sync.load === null) continue;
		// No way in over the network. The project's default does not ask it to sync (and the frontend leaves it out); its
		// own `sync:` contradicts itself.
		if (!apiEnabled(definition) && !sync.declared) continue;

		const rows = rowsRead(plural);
		const refused = refusals(definition, sync, rows, target, () => changedTogether(name, together));
		if (refused.length > 0) {
			issues.push(...refused);
			continue;
		}
		if (frontend && sync.load === 'on_demand') {
			issues.push(syncIssue('on_demand_in_browser', name, `'load: on_demand' is not read in the browser yet: its collection still loads every row of the feed.`));
		}

		const columns = entityTableColumns({ definition, definitionOf, tenancyColumn, behaviorsTimezone });
		const tenantColumn = ownTenantColumn({ definition, definitionOf, tenancyColumn });
		if (tenantColumn !== null && !columns.some((c) => c.name === tenantColumn)) {
			throw new Error(`[codegen] sync: '${name}' is scoped on '${tenantColumn}', which is no column of its table.`);
		}
		feeds.push({
			id: plural,
			entity: name,
			schemaExport: plural,
			table: rows[0]!.table,
			load: sync.load,
			primaryKey: columns.filter((c) => c.origin === 'id').map((c) => c.name),
			columns: columns.map((c) => c.name),
			tenantColumn,
			readsTables: readsTables(rows),
			readPermissions: [readPermissionOf(catalog, name)],
		});
	}

	// A junction has no `sync:` key: it takes the project's mode, and its collection in the browser is then an Electric one.
	for (const junction of projectMode === 'electric' ? junctions : []) {
		const { name, plural, tableVar } = junctionIdentity(junction);
		const rows = tables.has(tableVar) ? rowsRead(tableVar) : null;
		const reason = linkRefusal(junction, rows, definitions, target);
		if (rows === null || reason !== null) {
			issues.push(
				syncIssue('junction_rows', name, `its rows cannot be streamed, because ${reason}. So its collection in the browser (${plural}) stays empty, and so does what is read through it.`),
			);
			continue;
		}
		const { columns, primaryKey } = junctionTable(junction);
		feeds.push({
			id: plural,
			entity: name,
			schemaExport: tableVar,
			table: rows[0]!.table,
			load: 'whole',
			primaryKey: [...primaryKey],
			columns: columns.map((c) => c.name),
			tenantColumn: null,
			readsTables: readsTables(rows),
			readPermissions: [...new Set(junction.between.map((end) => readPermissionOf(catalog, end)))],
		});
	}

	return { projectMode, feeds, tables: [...new Set(feeds.flatMap((f) => f.readsTables))].sort(), issues };
}

/** `a`, `a and b`, `a, b and c`. */
const list = (names: readonly string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/**
 * Whose rows a feed cannot give because they are one person's, as a reason says it: the row's own, or one it follows.
 * `null`: nobody's.
 */
function personalRows(rows: readonly ReadRow[]): string | null {
	const personal = rows.find((r) => r.scope?.userTracking);
	if (personal === undefined) return null;
	return personal === rows[0]
		? 'each of its rows belongs to one person (user_tracking)'
		: `it is seen by whoever sees its ${personal.name}, and each of those belongs to one person (user_tracking)`;
}

/** Why a junction cannot have a feed, which is always something one of its ends is, or `null`: it can. */
function linkRefusal(
	junction: JunctionDefinition,
	rows: readonly ReadRow[] | null,
	definitions: ReadonlyMap<string, EntityDefinition>,
	target: ReturnType<typeof targetPairRow>,
): string | null {
	if (!target.electric) return `Electric reads Postgres, and this project's database is ${target.database}`;
	const missing = junction.between.find((end) => !definitions.has(end));
	if (missing !== undefined || rows === null) return `it joins ${missing}, which has no entity YAML`;
	const closed = junction.between.find((end) => !apiEnabled(definitions.get(end)!));
	if (closed !== undefined) return `it joins ${closed}, whose 'api:' is off, which leaves no way to it over the network`;
	return personalRows(rows);
}

/** Why an entity cannot have a feed, each with everything to write instead. None: it can. */
function refusals(
	definition: EntityDefinition,
	sync: ResolvedSync,
	rows: readonly ReadRow[],
	target: ReturnType<typeof targetPairRow>,
	together: () => string[],
): SyncIssue[] {
	const { name } = definition.entity;
	const reasons: ['database' | 'no_network' | 'user_rows', string][] = [];
	if (!target.electric) reasons.push(['database', `Electric reads Postgres, and this project's database is ${target.database}.`]);
	if (!apiEnabled(definition)) {
		reasons.push(['no_network', `it says 'sync: electric', and its 'api:' is off, which leaves no way to it over the network: a feed is one.`]);
	}
	const personal = personalRows(rows);
	if (personal !== null) reasons.push(['user_rows', `${personal}, and a feed cannot keep to one person's rows yet.`]);
	if (reasons.length === 0) return [];

	const changed = together();
	const fix =
		(sync.declared ? '' : 'It syncs because frontend.sync.mode is electric. ') +
		`Write 'sync: api' on ${list(changed)}.` +
		(changed.length > 1 ? ' They change together: a base and its kinds sync the same way, and what syncs may only refer to what does.' : '');
	return reasons.map(([rule, reason]) => syncIssue(rule, name, `${reason} ${fix}`));
}
