/**
 * The feeds, printed (SYNC-1): `<generated>/sync/electric.sql`, everything Electric needs from the database (the
 * statements are `./statements.ts`'s), and the table `codegen project sync` shows. Both print `deriveProjectFeeds`
 * (`src/derived/sync/`); neither works out which entity syncs or which table a rule reads.
 */

import { removeRecorded } from '../../utils/written-files.js';
import fs from 'node:fs';
import path from 'node:path';

import { ELECTRIC_ROLE, type ProjectSync } from '../../derived/sync/index.js';
import { CODEGEN_SQL_BANNER, generating, isCodegenBanner, writeGeneratedFileIfChanged } from '../../utils/generated-file.js';
import { electricStatements, type ElectricTables } from './statements.js';

/** Where the file goes, under `paths.generated`. */
export const ELECTRIC_SQL_FILE = path.join('sync', 'electric.sql');

/** The file: its header, then the statements, one block per table. */
export function renderElectricSql(tables: ElectricTables): string {
	const role = ELECTRIC_ROLE;
	const lines = [
		CODEGEN_SQL_BANNER,
		'--',
		'-- What Electric needs from this database. Apply it after the migrations, each time they run; it is safe to run again:',
		'--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f electric.sql',
		'--',
		'-- AFTER A ROLLBACK, WAIT before you apply it, until a feed that the later version closed answers with an error (feed_busy):',
		'-- about a minute. Given back sooner, that feed misses what was written in between, and stays that way.',
		'--',
		'-- Run Electric with ELECTRIC_MANUAL_TABLE_PUBLISHING=true, so it never changes the publication itself, and the',
		'-- server with wal_level = logical.',
		'--',
		`-- A PERSON SETS THE LOGIN. Electric connects as ${role}, and this file never holds its password. When the role is`,
		'-- missing it is made here with REPLICATION and no login; then run this once, by hand:',
		`--   ALTER ROLE ${role} LOGIN PASSWORD '...';`,
		'-- A role that exists is left as it is, so where only the database provider may grant REPLICATION, make it first.',
		'--',
		'-- Each table below is one a feed streams, or one a feed reads to decide which rows a person may see. The second',
		'-- kind is here because Electric follows a change only in a table that is published.',
		...(tables.unreadTables.length === 0
			? []
			: [
					'--',
					`-- The end takes back what no feed reads any more: this project's other tables, by name. ${role} loses the SELECT it`,
					"-- was given on them, and they leave the publication. Each one is said in the output. Any other table is somebody else's,",
					'-- and is left: `codegen project sync --check` names one that this login may read or that is published.',
				]),
		'--',
		'-- REPLICA IDENTITY FULL puts whole rows, every column, in the write-ahead log. They go no further than Electric,',
		'-- which sends on only the columns a feed asks for.',
	];
	let block: string | null | undefined;
	for (const { table, sql } of electricStatements(tables)) {
		if (table !== block) lines.push('');
		block = table;
		lines.push(sql);
	}
	return `${lines.join('\n')}\n`;
}

export interface EmitElectricSqlResult {
	/** The file written, or, on a dry run, planned; `null` when nothing syncs. */
	file: string | null;
	/** The file removed, or planned: an earlier run's, once nothing syncs. */
	removed: string | null;
}

/**
 * Write `electric.sql` when an entity syncs; remove the one an earlier run wrote when none does. A file codegen did not
 * write has no banner, and is never touched: it is not removed, and a run that needs its place stops and says so.
 */
export function emitElectricSql(sync: ProjectSync, generatedDir: string, opts: { dryRun?: boolean } = {}): EmitElectricSqlResult {
	const file = path.join(generatedDir, ELECTRIC_SQL_FILE);
	const exists = fs.existsSync(file);
	const ours = exists && isCodegenBanner(fs.readFileSync(file, 'utf8').split('\n', 1)[0] ?? '');
	if (sync.feeds.length > 0) {
		if (exists && !ours) throw new Error(`${file} was not written by codegen (its first line is not codegen's), and it is where what Electric needs goes. Move it somewhere else, then run this again.`);
		const sql = renderElectricSql(sync);
		if (!opts.dryRun) writeGeneratedFileIfChanged(file, sql);
		return { file, removed: null };
	}
	if (!ours) return { file: null, removed: null };
	if (!opts.dryRun) generating(file, () => removeRecorded(file));
	return { file: null, removed: file };
}

/** `whole` as a person reads it. */
const LOAD_WORDS = { whole: 'whole', on_demand: 'on demand' } as const;

/** The feeds as aligned columns under a header, then the tables they read. */
export function formatFeeds(sync: ProjectSync): string[] {
	if (sync.feeds.length === 0) return ["No feeds: no entity syncs. Write 'sync: electric' on an entity to stream its rows."];
	const rows = [
		['feed', 'table', 'loaded', 'tenant column', 'read with', 'reads'],
		...sync.feeds.map((f) => [f.id, f.table, LOAD_WORDS[f.load], f.tenantColumn ?? 'none', f.readPermissions.map((way) => [way].flat().join(' and ')).join(' or '), f.readsTables.join(', ')]),
	];
	const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
	const print = (r: string[]) => `  ${r.map((v, i) => (i < r.length - 1 ? v.padEnd(widths[i]!) : v)).join('  ')}`;
	return [`Feeds (${sync.feeds.length})`, ...rows.map(print), '', `Tables Electric reads (${sync.tables.length}): ${sync.tables.join(', ')}`];
}
