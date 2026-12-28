/**
 * `deriveProjectFeeds`: every entity and every junction that syncs, derived once from the YAML (SYNC-1, ADR-046). What each
 * feed streams, which tables its rule reads, and which permission reads it. `<generated>/sync/electric.sql` and
 * `codegen project sync` print it, and `<generated>/sync/feeds.ts`, which the feeds' route reads.
 *
 * A feed's rule is its table's read scope (REL-1's `tableScopes`, the ones the manifest carries as `SCOPES`), so which rows
 * a feed may give is never a second answer: this only follows that scope to the tables it reads.
 *
 * An entity that cannot have a feed is an issue naming it and what to write instead, never a feed with a part of its
 * rule missing. Pure: it reads what it is handed, and no file.
 */

import { requirementsFor, type LinkAsk } from '../access/requirements.js';
import { exposure } from '../api/exposure.js';
import { outputColumns } from '../tables/columns.js';
import { entityTableColumns, type DefinitionOf } from '../tables/entity.js';
import { junctionTable } from '../tables/junction.js';
import { junctionTableName } from '../../config/junction-naming.js';
import { sqlTableName } from '../../config/table-naming.js';
import { buildRelationGraph, junctionIdentity } from '../../emitters/relations/build-graph.js';
import { followedScopes, type ScopeConfigLiteral } from '../../emitters/relations/scope.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import { resolvedBehaviorNames } from '../../patterns/implied-behaviors.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import type { SyncMode } from '../../schema/sync.js';
import { targetPairRow } from '../../targets/pairs.js';
import { syncIssue } from './issues.js';
import { linkFeed } from './link.js';
import { browserReads } from './browser.js';
import { asksForFeed, resolveSync } from './mode.js';
import { changedTogether, togetherInput } from './together.js';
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
}

/** A row a feed's rule reads, the feed's own or one it follows: whose it is, its SQL table, and the scope it is read under. */
interface ReadRow {
	name: string;
	table: string;
	scope: ScopeConfigLiteral | null;
}

export function deriveProjectFeeds(input: ProjectFeedsInput): ProjectSync {
	const { projectMode, frontend, tablePrefix, behaviorsTimezone } = input;
	const { definitions, junctions, tenancyColumn } = input.relations;
	const target = targetPairRow(input.target);
	const all = [...definitions.values()].sort((a, b) => a.entity.name.localeCompare(b.entity.name));
	const definitionOf: DefinitionOf = (name, why) => {
		const found = definitions.get(name);
		if (!found) throw new Error(`[codegen] sync: ${why}: '${name}' has no entity YAML.`);
		return found;
	};
	const graph = buildRelationGraph(input.relations);
	/** What a service asks for, too: a feed's rows are given to whoever the service would give them. */
	const requirements = requirementsFor(definitions.values());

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

	const together = togetherInput(input.relations, projectMode);
	const reads = browserReads(all, projectMode);

	const feeds: Feed[] = [];
	const issues: SyncIssue[] = [];
	for (const definition of all) {
		const { name, plural } = definition.entity;
		const sync = resolveSync(definition.entity.sync, projectMode);
		if (sync.load === null || !asksForFeed(definition, projectMode)) continue;

		const rows = rowsRead(plural);
		const refused = refusals(definition, sync, rows, target, () => changedTogether(name, together));
		if (refused.length > 0) {
			issues.push(...refused);
			continue;
		}
		if (frontend && sync.load === 'on_demand') {
			const family = [...reads].filter(([, { onDemand }]) => onDemand.includes(name)).map(([member]) => member).filter((member) => member !== name);
			const others = family.length > 0 ? `, and with it '${family.join("' and '")}': a base and its kinds are read one way` : '';
			const read = exposure(definition, 'rest').exposed ? 'the generated frontend reads it over REST' : 'the generated frontend does not have it, because it has no REST to read it over';
			issues.push(syncIssue('on_demand_in_browser', name, `'load: on_demand' is not read in the browser yet, so ${read}${others}. Take 'load: on_demand' out, and it is live there and loaded whole. A client of your own can read the feed as it is.`));
		}
		const [, ...followed] = rows;
		if (sync.load === 'on_demand' && followed.length > 0) {
			issues.push(syncIssue('on_demand_follows', name, `its rows are in sight only while those of '${[...new Set(followed.map((row) => row.name))].join("' and '")}' are. Take 'load: on_demand' out, or have a client of your own that loads on demand ask again for the rows it keeps.`));
		}

		const columns = entityTableColumns({ definition, definitionOf, tenancyColumn, behaviorsTimezone });
		// The column its rule filters on, so it is read from the rule's scope: the `id`, for the tenant's own table (TEN-2).
		const scopedOn = rows[0]!.scope?.tenantColumn;
		const tenantColumn = scopedOn === undefined ? null : columns.find((c) => c.prop === scopedOn)?.name;
		if (tenantColumn === undefined) throw new Error(`[codegen] sync: '${name}' is scoped on '${scopedOn}', which is no column of its table.`);
		feeds.push({
			id: plural,
			entity: name,
			schemaExport: plural,
			table: rows[0]!.table,
			load: sync.load,
			declared: sync.declared,
			primaryKey: columns.filter((c) => c.origin === 'id').map((c) => c.name),
			columns: outputColumns(columns).map((c) => c.name),
			...(definition.custom_fields === undefined ? {} : { customFields: true }),
			tenantColumn,
			readsTables: readsTables(rows),
			readPermissions: [oneWay(requirements.ofEveryRow(name))],
		});
	}

	// A link is live exactly when both the entities it joins are (`linkFeed`).
	const feedOf = new Map(feeds.map((f) => [f.entity, f]));
	const refusedFeed = new Set(issues.filter((i) => i.severity === 'error').map((i) => i.name));
	for (const junction of junctions) {
		const { name, plural, tableVar } = junctionIdentity(junction);
		const { live, keptOutBy } = linkFeed(junction.between, (entity) => feedOf.has(entity));
		if (!live) {
			const why = keptOutBy.flatMap((end) => linkKeptOut(end, definitions.get(end), refusedFeed.has(end)) ?? []);
			if (why.length > 0) {
				issues.push(syncIssue('junction_rows', name, `its links are not a live feed, because ${list(why)}. A link is live when both the entities it joins are.`));
			}
			continue;
		}
		const taken = feeds.find((f) => f.id === plural);
		if (taken !== undefined) {
			issues.push(syncIssue('feed_name', name, `its feed would be named ${plural}, and so is the feed of the entity ${taken.entity}. Give ${taken.entity} another 'plural:'.`));
			continue;
		}
		const rows = rowsRead(tableVar);
		const { columns, primaryKey } = junctionTable(junction);
		feeds.push({
			id: plural,
			entity: name,
			schemaExport: tableVar,
			table: rows[0]!.table,
			load: 'whole',
			declared: junction.between.every((entity) => feedOf.get(entity)!.declared),
			primaryKey: [...primaryKey],
			columns: columns.map((c) => c.name),
			tenantColumn: null,
			readsTables: readsTables(rows),
			readPermissions: requirements.ofLink(junction.between, 'junction_list'),
		});
	}

	const needed = new Set(feeds.flatMap((f) => f.readsTables));
	const own = [
		...all.map(({ entity }) => sqlTableName(entity, tablePrefix)),
		...junctions.map((j) => junctionTableName(j, tablePrefix)),
	];
	return {
		projectMode,
		anyDeclared: all.some((d) => resolveSync(d.entity.sync, projectMode).declared),
		feeds,
		tables: [...needed].sort(),
		unreadTables: [...new Set(own)].filter((table) => !needed.has(table)).sort(),
		issues,
	};
}

/** Permissions that go together, as one way past a check. */
const oneWay = (all: [string, ...string[]]): LinkAsk => (all.length === 1 ? all[0] : (all as LinkAsk));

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

/**
 * Why an end that is no live feed keeps its link out, for a warning; `null` when generation refuses the set for it anyway:
 * the end asked for a feed and can't have one.
 */
function linkKeptOut(end: string, definition: EntityDefinition | undefined, refused: boolean): string | null {
	if (definition === undefined) return `${end} has no entity YAML`;
	if (refused) return null;
	if (!exposure(definition, 'sync').exposed) return `${end} is not one ('api:' is off on it, which leaves no way to it over the network)`;
	return `${end} is not one`;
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
	if (!exposure(definition, 'sync').exposed) {
		reasons.push(['no_network', `it says 'sync: electric', and its 'api:' is off, which leaves no way to it over the network: a feed is one.`]);
	}
	const personal = personalRows(rows);
	if (personal !== null) reasons.push(['user_rows', `${personal}, and a feed cannot keep to one person's rows yet.`]);
	const silent = definition.custom_fields !== undefined && !resolvedBehaviorNames(definition.behaviors ?? [], definition.entity).includes('timestamps');
	// Its own text: it has a second way out, and each names the YAML to write.
	const own = silent
		? [syncIssue('custom_fields_silent', name, `'${name}' is a live feed and has custom fields, and no 'timestamps': a save that changes only a custom field would change nothing in its row, so no open page would hear of it. Write 'behaviors: [timestamps]' on it (a migration adds created_at and updated_at), or 'sync: api' to read it over REST.`)]
		: [];
	if (reasons.length === 0) return own;

	const changed = together();
	const fix =
		(sync.declared ? '' : 'It syncs because frontend.sync.mode is electric. ') +
		`Write 'sync: api' on ${list(changed)}.` +
		(changed.length > 1 ? ' They change together: a base and its kinds sync the same way.' : '');
	return [...reasons.map(([rule, reason]) => syncIssue(rule, name, `${reason} ${fix}`)), ...own];
}
