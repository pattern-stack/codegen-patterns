/**
 * `deriveProjectFeeds`: every entity that syncs, derived once from the YAML (SYNC-1, ADR-046). What each feed streams,
 * which tables its rule reads, and which permission reads it. `<generated>/sync/electric.sql` and `codegen project sync`
 * print it; the tokens, the gateway and the browser of the next steps read it too.
 *
 * A feed's rule is its entity's read scope (`scopeOfEntity`, the one the repository reads under), so which rows a feed
 * may give is never a second answer: this only follows that scope to the tables it reads.
 *
 * An entity that cannot have a feed is an issue naming it and what to write instead, never a feed with a part of its
 * rule missing. Pure: it reads what it is handed, and no file.
 */

import { readPermissionOf } from '../access/catalog.js';
import type { PermissionCatalog } from '../access/types.js';
import { apiEnabled } from '../api/entity.js';
import { entityTableColumns, ownTenantColumn, type DefinitionOf } from '../tables/entity.js';
import { sqlTableName } from '../../config/table-naming.js';
import { buildRelationGraph, junctionIdentity } from '../../emitters/relations/build-graph.js';
import { scopeOfEntity, type FollowedScope, type ScopeConfigLiteral } from '../../emitters/relations/scope.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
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

/** A row a feed's rule reads: the feed's own, or one it follows. */
interface ReadRow {
	definition: EntityDefinition;
	scope: ScopeConfigLiteral | null;
}

export function deriveProjectFeeds(input: ProjectFeedsInput): ProjectSync {
	const { projectMode, frontend, tablePrefix, behaviorsTimezone, catalog } = input;
	const { definitions, junctions, tenancyColumn } = input.relations;
	const target = targetPairRow(input.target);
	const all = [...definitions.values()].sort((a, b) => a.entity.name.localeCompare(b.entity.name));
	const byExport = new Map(all.map((d) => [d.entity.plural, d]));
	const definitionOf: DefinitionOf = (name, why) => {
		const found = definitions.get(name);
		if (!found) throw new Error(`[codegen] sync: ${why}: '${name}' has no entity YAML.`);
		return found;
	};
	/** `sqlTableName`, for every table a feed names: a scope's own `table` is a schema export, not a SQL name. */
	const sqlTable = (definition: EntityDefinition) => sqlTableName(definition.entity, tablePrefix);

	/** The feed's own row and every row its rule follows, to any depth, nearest first. */
	const rowsRead = (definition: EntityDefinition): ReadRow[] => {
		const scope = scopeOfEntity(definition.entity.name, {
			definitionOf: (name) => definitions.get(name),
			pluralOf: (name) => definitions.get(name)?.entity.plural,
			tenancyColumn,
		});
		const followed = (at: ScopeConfigLiteral | null): ReadRow[] =>
			[at?.baseScope, at?.ownerScope]
				.filter((f): f is FollowedScope => f !== undefined)
				.flatMap((f) => {
					const row = byExport.get(f.table);
					if (!row) throw new Error(`[codegen] sync: '${definition.entity.name}' follows the table '${f.table}', which no entity in the set has.`);
					return [{ definition: row, scope: f.scope }, ...followed(f.scope)];
				});
		return [{ definition, scope }, ...followed(scope)];
	};

	const syncs = (name: string) => resolveSync(definitions.get(name)!.entity.sync, projectMode).mode === 'electric';
	const together: TogetherInput = {
		definitions: all,
		syncs,
		browser: frontend ? { graph: buildRelationGraph(input.relations), has: (name) => apiEnabled(definitions.get(name)!) } : null,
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

		const rows = rowsRead(definition);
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
			table: sqlTable(definition),
			load: sync.load,
			primaryKey: columns.filter((c) => c.origin === 'id').map((c) => c.name),
			columns: columns.map((c) => c.name),
			tenantColumn,
			readsTables: [...new Set(rows.map((r) => sqlTable(r.definition)))].sort(),
			readPermission: readPermissionOf(catalog, name),
		});
	}

	// A junction has no `sync:` key: it takes the project's mode, and its collection is an Electric one. It has no feed yet.
	if (projectMode === 'electric') {
		for (const { name, plural } of junctions.map(junctionIdentity)) {
			issues.push(
				syncIssue('junction_rows', name, `its rows cannot be streamed yet, so its collection in the browser (${plural}) stays empty, and so does what is read through it.`),
			);
		}
	}

	return { projectMode, feeds, tables: [...new Set(feeds.flatMap((f) => f.readsTables))].sort(), issues };
}

/** `a`, `a and b`, `a, b and c`. */
const list = (names: readonly string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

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
	const personal = rows.find((r) => r.scope?.userTracking);
	if (personal) {
		reasons.push([
			'user_rows',
			(personal.definition === definition
				? `each of its rows belongs to one person (user_tracking)`
				: `it is seen by whoever sees its ${personal.definition.entity.name}, and each of those belongs to one person (user_tracking)`) +
				`, and a feed cannot keep to one person's rows yet.`,
		]);
	}
	if (reasons.length === 0) return [];

	const changed = together();
	const fix =
		(sync.declared ? '' : 'It syncs because frontend.sync.mode is electric. ') +
		`Write 'sync: api' on ${list(changed)}.` +
		(changed.length > 1 ? ' They change together: a base and its kinds sync the same way, and what syncs may only refer to what does.' : '');
	return reasons.map(([rule, reason]) => syncIssue(rule, name, `${reason} ${fix}`));
}
