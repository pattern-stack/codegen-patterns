/**
 * `codegen project sync` (SYNC-1): the project's feeds, from its YAML: which entities sync, how each is loaded, the
 * tables its rule reads and the permission that reads it. Works under either wiring, with no build. `--check` exits 1
 * naming each problem: an entity that cannot have a feed and, given `--database-url`, everything the feeds need that
 * the database does not have.
 */

import { Command, Option } from 'clipanion';

import { databaseIssues, syncIssueLine, syncIssuesOf, type ProjectSync, type SyncIssue } from '../../derived/sync/index.js';
import { formatFeeds } from '../../emitters/sync/index.js';
import { loadContext } from '../shared/context.js';
import { projectLayout } from '../shared/project-layout.js';
import { rejectionsPayload, surfacePreflight } from '../shared/project-surface.js';
import { projectSync } from '../shared/project-sync.js';
import { printRejections } from '../shared/run-rejections.js';
import { readElectricDatabase } from '../shared/sync-database.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import { printError, printSuccess, printWarning } from '../ui/output.js';

/** A failure before there are feeds to print. JSON mode gets `{ command, status: 'error', error }`, never an empty stdout. */
function reportSyncError(error: string): 1 {
	if (isJsonMode()) printJson({ command: 'project sync', status: 'error', error });
	else printError(error);
	return 1;
}

/** What went wrong, in words. A host with two addresses fails with one error around both, which has no message of its own. */
function errorText(err: unknown): string {
	if (err instanceof AggregateError && err.message === '') return err.errors.map(errorText).join('; ');
	return err instanceof Error ? err.message : String(err);
}

export class ProjectSyncCommand extends Command {
	static paths = [['project', 'sync']];
	static usage = Command.Usage({
		description: 'Print what syncs: each feed, the tables it reads, and what the database is missing for it',
		details: `
			Derived from the YAML alone, with no build. An entity syncs when its own \`sync:\` says \`electric\`, or when it has
			none and \`frontend.sync.mode\` says \`electric\` in a project that generates a frontend (unwritten, it is \`api\`).
			A junction syncs when both the entities it joins do.

			\`entity new\` writes \`<generated>/sync/electric.sql\`: the role, the publication, and for each table a feed reads
			its replica identity, grant and place in the publication. It also takes back the project's own
			tables that no feed reads any more. Apply it
			after the migrations.

			\`--database-url\` also compares that with a real Postgres, both ways. It only reads. \`--check\` exits 1 on every
			error: an entity that cannot have a feed; a junction whose feed would have an entity's name; Electric's role missing, unable to log in or to replicate; a table a feed
			reads that is missing, unpublished, without a full replica identity or not granted; a table no feed reads that is
			published, or that Electric's role may read; a feed whose table has no index that starts with its tenant column. An
			on-demand feed with an unindexed foreign key, and a junction with no feed because only one of its entities has one,
			are warnings. Without
			\`--database-url\` it says the database was not checked.
		`,
		examples: [
			['Print the feeds', 'codegen project sync'],
			['Fail on an entity that cannot sync (CI)', 'codegen project sync --check'],
			['Fail on a database that is not ready (after a deploy)', 'codegen project sync --check --database-url "$DATABASE_URL"'],
			['As JSON', 'codegen project sync --json'],
		],
	});

	check = Option.Boolean('--check', false);
	databaseUrl = Option.String('--database-url', { required: false });
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({ cwd: this.cwd, configPath: this.configPath, json: this.json, skipDetection: true });

		// The same pre-flight `project surface` and `project access` run: a definition that does not validate has no feeds.
		const stop = surfacePreflight(ctx);
		if (stop !== null) {
			if ('missing' in stop) return reportSyncError(stop.missing);
			if (!isJsonMode()) {
				printRejections(stop.rejections);
				return 1;
			}
			return reportSyncError(rejectionsPayload(stop.rejections).error);
		}

		let sync: ProjectSync;
		let issues: SyncIssue[];
		try {
			sync = await projectSync(ctx, { entitiesDir: projectLayout(ctx.cwd, ctx.config).entities });
			issues = [...sync.issues];
			if (this.databaseUrl !== undefined) issues.push(...databaseIssues(sync, await readElectricDatabase(this.databaseUrl, sync)));
		} catch (err: unknown) {
			return reportSyncError(errorText(err));
		}

		const errors = syncIssuesOf(issues, 'error');
		const failed = this.check && errors.length > 0;
		// A clean answer from the YAML alone says nothing about any database, so it says which it is.
		const database = this.databaseUrl === undefined ? 'not_checked' : 'checked';
		if (isJsonMode()) {
			printJson({ command: 'project sync', ok: errors.length === 0, database, sync: { ...sync, issues } });
			return failed ? 1 : 0;
		}

		for (const line of formatFeeds(sync)) console.log(line);
		console.log('');
		for (const issue of issues) (issue.severity === 'error' ? printError : printWarning)(syncIssueLine(issue));
		if (database === 'not_checked') printWarning('database not checked: pass --database-url to compare one with what the feeds need');
		else if (errors.length === 0) printSuccess('The database has everything the feeds need.');
		return failed ? 1 : 0;
	}
}
