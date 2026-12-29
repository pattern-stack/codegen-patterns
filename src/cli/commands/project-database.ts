/**
 * `codegen project database` (DATABASE-1): what the project's database needs after its schema, and whether it has it. The
 * one command that pushes (`--push`: the schema, then the steps), applies (`--apply`) and checks (`--check`) them.
 */

import { Command, Option } from 'clipanion';

import { databaseGaps, type DatabaseStep } from '../../../runtime/database-steps.js';
import { loadContext, type Context } from '../shared/context.js';
import { ALLOW_LOSS_FLAG, type PushResult } from '../shared/drizzle-kit.js';
import {
	applyDatabaseSteps,
	drizzleConnection,
	checkedDatabaseSteps,
	missingModel,
	nothingNeeded,
	pushDatabase,
	withDatabase,
	type AppliedSteps,
	type DatabaseConnection,
	type PushedDatabase,
} from '../shared/project-database.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';

const line = (step: DatabaseStep): string => `${step.on}: ${step.missing}`;

/** What to do about the gaps, said once under them. */
function cure(gaps: readonly DatabaseStep[], pushed: boolean): string | null {
	const errors = gaps.filter((g) => g.severity === 'error');
	if (errors.some((g) => g.run === null)) {
		return pushed ? 'The push did not bring these: is the entity generated, and in the schema drizzle.config.ts reads?' : 'Migrate first (drizzle-kit migrate), or push to a development database: codegen project database --push';
	}
	return errors.length > 0 ? 'Apply them: codegen project database --apply' : null;
}

export class ProjectDatabaseCommand extends Command {
	static paths = [['project', 'database']];
	static usage = Command.Usage({
		description: 'Push the schema, apply what Drizzle cannot print, and check tables, tenant columns and keys of several columns',
		details: `
			Some of what a generated app needs has no Drizzle text, such as an \`on_delete: set_null\` that empties one column of a
			key and not all of them. Those are steps after the schema: \`<generated>/database.sql\` holds them for \`psql\`, and this
			command does the same ones.

			\`--push\` pushes the schema with the project's own drizzle-kit and then applies the steps: the one way to push.
			Before anything it looks for rows that would refuse a key or a tenant, and pushes nothing while there are any: drizzle-kit
			drops the old keys first and undoes nothing. After it, a check whose rule changed, which drizzle-kit leaves as it was, is
			replaced; one that a row refuses stays as it was, and the command fails with the query that lists the rows. It names what the push takes away before it goes, and stops at what the schema can't put back and that held data or
			guarded it: a sequence, a policy, row security, a column's own numbering or values. \`--allow-loss\` says yes to those.
			A push is for a development database: where the rows matter, migrate, then \`--apply\`.
			\`--apply\` applies them alone, after a migration. \`--check\` only reads. It asks that each entity's table and each
			installed subsystem's is there, that an entity's tenant column is NOT NULL, and that each foreign key of more than one column is as generated, with the NOT NULL and
			CHECKs that keep a NULL out of it. It exits 1 at one that isn't, or a step that was not applied. A key holds a row to
			its own tenant, so this is also the check that no reference between two tenant-scoped entities can cross, except
			where the YAML says \`cross_tenant: true\`.

			It asks about nothing else: not other columns, foreign keys of one column, uniques, indexes, \`min:\` / \`max:\` or
			\`checks:\` rules, nor a junction's table. A migration that never ran can pass it.

			It compares the database with the project's YAML, so it runs where that is, with what generating needs: the project's
			own pattern files and the packages they import. With no entity files it fails, and never says that all is
			well. It stops too when an entity, or a tenant, reference or key in the YAML, has changed and nobody ran
			\`codegen entity new --all\` since. It doesn't see every edit: not a new optional field.

			The database is the one \`drizzle.config.ts\` names, as the role that owns the tables. \`--database-url\` names another
			for \`--check\` and \`--apply\`.
		`,
		examples: [
			['Push the schema and apply the steps', 'codegen project database --push'],
			['Apply the steps after a migration', 'codegen project database --apply'],
			['Fail a deploy on a missing table or tenant key', 'codegen project database --check --database-url "$DATABASE_URL"'],
			['Print the steps, and which are not done', 'codegen project database'],
		],
	});

	push = Option.Boolean('--push', false);
	allowLoss = Option.Boolean(ALLOW_LOSS_FLAG, false);
	apply = Option.Boolean('--apply', false);
	check = Option.Boolean('--check', false);
	databaseUrl = Option.String('--database-url', { required: false });
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });
	/** Said in place of a count when there is nothing to check. */
	private nothing = '';

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({ cwd: this.cwd, configPath: this.configPath, json: this.json, skipDetection: true });
		if (this.push && this.databaseUrl !== undefined) {
			return this.fail('--push goes to the database drizzle.config.ts names. Set what it reads (DATABASE_URL) instead of --database-url');
		}
		if (this.allowLoss && !this.push) return this.fail(`${ALLOW_LOSS_FLAG} says what --push may take away, so it goes with --push`);
		try {
			const missing = missingModel(ctx, { configPath: this.configPath, pushing: this.push });
			if (missing !== null) return this.fail(missing);
			this.nothing = nothingNeeded(ctx);
			const { steps } = await checkedDatabaseSteps(ctx);
			if (this.push) return await this.runPush(ctx, steps);
			return await this.runSteps(ctx, steps);
		} catch (err: unknown) {
			return this.fail(err instanceof Error ? err.message : String(err));
		}
	}

	private async runPush(ctx: Context, steps: readonly DatabaseStep[]): Promise<number> {
		if (!isJsonMode()) printInfo('pushing the schema...');
		const { push, applied, rows, keys, checksChanged, indexesChanged, rulesLeft } = await pushDatabase(ctx, { allowLoss: this.allowLoss });
		if (!isJsonMode()) {
			for (const check of checksChanged ?? []) printSuccess(`check ${check}: replaced, as the schema now says it`);
			for (const index of indexesChanged ?? []) printSuccess(`index ${index}: replaced, as the schema now says it`);
		}
		const replaced = { ...(checksChanged === undefined ? {} : { checksChanged }), ...(indexesChanged === undefined ? {} : { indexesChanged }) };
		if (!push.ok || applied === null) {
			return this.fail(push.message, {
				drops: push.drops,
				rows,
				...(keys === undefined ? {} : { keys }),
				...replaced,
				...(rulesLeft === undefined ? {} : { rulesLeft }),
			});
		}
		if (!isJsonMode()) printSuccess('schema pushed');
		return this.report(steps, applied, push.drops, replaced);
	}

	private async runSteps(ctx: Context, steps: readonly DatabaseStep[]): Promise<number> {
		// Nothing to ask (a database that takes no steps, SQLite's file among them): so no connection either.
		if (steps.length === 0) return this.report(steps, { ran: [], left: [] });
		const connection: DatabaseConnection = this.databaseUrl === undefined ? drizzleConnection(ctx.cwd) : { connectionString: this.databaseUrl };
		const done = await withDatabase(ctx.cwd, connection, async (query) =>
			this.apply ? await applyDatabaseSteps(query, steps) : { ran: [], left: await databaseGaps(query, steps) },
		);
		return this.report(steps, done);
	}

	/** `drops`: what a push took away; none given, nothing was pushed. */
	private report(steps: readonly DatabaseStep[], { ran, left }: AppliedSteps, drops?: readonly string[], replaced: Pick<PushedDatabase, 'checksChanged' | 'indexesChanged'> = {}): number {
		const pushed = drops !== undefined;
		const errors = left.filter((s) => s.severity === 'error');
		// Anything asked to change the database, or to vouch for it, fails when it isn't as generated. Printing only prints.
		const failed = errors.length > 0 && (this.check || this.apply || pushed);
		const checks = steps.filter((s) => s.severity === 'error').length;
		if (isJsonMode()) {
			printJson({ command: 'project database', ok: errors.length === 0, checks, ...(checks === 0 ? { note: this.nothing } : {}), ...(pushed ? { drops } : {}), ...replaced, steps, ran, notReady: left });
			return failed ? 1 : 0;
		}
		// With no flag, every step: what is done, and for what isn't the statement that would do it.
		if (!(this.check || this.apply || pushed)) {
			for (const step of steps) {
				if (!left.includes(step)) printSuccess(step.on);
				else if (step.run !== null) printInfo(`${step.on}: ${step.run}`);
			}
		}
		for (const step of ran) printSuccess(`${step.on}: ${step.run}`);
		for (const step of left) (step.severity === 'error' ? printError : printWarning)(line(step));
		const help = cure(left, pushed);
		if (help !== null) printInfo(help);
		if (checks === 0) printSuccess(this.nothing);
		else if (errors.length === 0) {
			printSuccess(
				`As generated (${checks} ${checks === 1 ? 'check' : 'checks'}): the entity and subsystem tables, tenant columns NOT NULL, and keys of more than one column. ` +
					'Not asked about: other columns, one-column keys, uniques, indexes, range and `checks:` rules, junction tables.',
			);
		}
		return failed ? 1 : 0;
	}

	/**
	 * `details`: of a push that stopped or failed, what it would have dropped, the rows that refuse it, the keys put back. In
	 * JSON mode the envelope of every command that fails (CLI-2 §3), and `ok`, which this command's other payloads have.
	 */
	private fail(error: string, details: { drops?: PushResult['drops'] } & Pick<Partial<PushedDatabase>, 'rows' | 'keys' | 'checksChanged' | 'indexesChanged' | 'rulesLeft'> = {}): 1 {
		if (isJsonMode()) printJson({ command: 'project database', status: 'error', ok: false, error, ...details });
		else printError(error);
		return 1;
	}
}
