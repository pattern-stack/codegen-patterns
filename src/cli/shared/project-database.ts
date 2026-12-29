/**
 * The CLI side of the steps after the schema (DATABASE-1): derive them from the project's YAML, write their two files, ask a
 * database which are not done, do them, and push the schema and then do them. One function per thing, and every command
 * that touches a database calls these: `codegen project database`, `codegen dev up`, Studio's push.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { databaseGaps, type DatabaseQuery, type DatabaseStep } from '../../../runtime/database-steps.js';
import { parseDotEnv } from '../../../runtime/settings.js';
import { configOrDefaults } from '../../config/project-config.js';
import { deriveProjectKeys } from '../../derived/constraints/project-keys.js';
import { databaseStepsAreCurrent, emitDatabaseFiles, LOCK_TIMEOUT, removeDatabaseFiles, type DatabaseSteps, type EmitDatabaseFilesResult } from '../../emitters/database/index.js';
import { loadEntityDefinitions } from '../../emitters/relations/load-context.js';
import { targetPairRow } from '../../targets/pairs.js';
import { listEntityYamls } from '../../utils/find-yaml-files.js';
import { columnTypesQuery, foreignKeySteps, keyRules, tableSteps, type ExistingColumns, type OwnerSteps, type RowRule } from '../../targets/postgres/database-steps.js';
import type { Context } from './context.js';
import { entitySetRejections } from './entity-render.js';
import { projectLayout } from './project-layout.js';
import { rejectionsPayload } from './project-surface.js';
import { printRemoved } from './removed-files.js';
import { printInfo, printWarning } from '../ui/output.js';
import { resolveRuntimeMode, runtimeImport } from './runtime-import.js';
import { describePutBack, describeStillRunning, describeUnknown, putBackForeignKeys, readForeignKeys, type KeysPutBack } from './foreign-key-net.js';
import { drizzleConfigFile, drizzleConfigWarning } from './drizzle-config.js';
import { DRIZZLE_KIT, drizzlePushPlan, kitRunner, pushSchema, schemaStatements, type PushResult } from './drizzle-kit.js';
import { subsystemsWithTables } from './subsystem-schema-generator.js';
import type { SubsystemName } from './subsystem-detect.js';
import { SUBSYSTEM_TABLES, SUBSYSTEMS_WITH_TABLES } from './subsystem-tables.js';
import { describeRulesLeft, swapChangedRules, type RuleNotChanged, type RuleSwap } from './rule-swap.js';

/** Whether the project's database takes steps after its schema (its `TARGET_PAIRS` row). */
export function takesDatabaseSteps(ctx: Context): boolean {
	return targetPairRow(configOrDefaults(ctx.config).target).stepsAfterSchema;
}

/** What an owner derives its steps from. */
interface StepsInput {
	readonly ctx: Context;
	readonly entitiesDir: string;
}

/**
 * Who needs something of the database after its schema, in the order their steps are done. An owner is a row: its facts from
 * the project's YAML, rendered by its renderer in `src/targets/postgres/`. Nothing else names an owner.
 */
const DATABASE_STEP_OWNERS: Readonly<Record<string, (input: StepsInput) => OwnerSteps>> = {
	foreign_keys: ({ ctx, entitiesDir }) => {
		const config = configOrDefaults(ctx.config);
		const { keys, required, tables } = deriveProjectKeys({
			definitions: loadEntityDefinitions(entitiesDir, projectLayout(ctx.cwd, ctx.config).nonEntityDirs) as never,
			tenancyColumn: config.tenancy.column,
			tablePrefix: config.tables.prefix,
			identifierMaxBytes: targetPairRow(config.target).identifierMaxBytes,
		});
		return { ...foreignKeySteps(keys, required, tables), rules: keyRules(keys, required) };
	},
	// What the schema barrel lists is what `<generated>/schema.ts` has drizzle-kit make, so that is what a database must have.
	subsystems: ({ ctx }) => ({ notes: [], steps: subsystemSteps(subsystemsWithTables(ctx)) }),
};

/** A step for each table of these subsystems. */
function subsystemSteps(names: readonly SubsystemName[]): OwnerSteps['steps'] {
	return tableSteps(names.flatMap((name) => SUBSYSTEM_TABLES[name]!.tables.map((table) => ({ on: `${name}: ${table}`, table }))));
}

/** Every step the project's database needs, from its YAML, and what its rows can refuse. None for a database that takes none. */
export function projectDatabaseSteps(ctx: Context, dirs: { entitiesDir?: string } = {}): DatabaseSteps & { rules: readonly RowRule[] } {
	if (!takesDatabaseSteps(ctx)) return { steps: [], notes: {}, rules: [] };
	const input = { ctx, entitiesDir: dirs.entitiesDir ?? projectLayout(ctx.cwd, ctx.config).entities };
	const owned = Object.entries(DATABASE_STEP_OWNERS).map(([owner, of]) => [owner, of(input)] as const);
	return {
		steps: owned.flatMap(([owner, { steps }]) => steps.map((step) => ({ owner, ...step }))),
		notes: Object.fromEntries(owned.map(([owner, { notes }]) => [owner, notes])),
		rules: owned.flatMap(([, { rules }]) => rules ?? []),
	};
}

/**
 * Why there is no model here to compare a database with, or `null`. `project database` vouches for a database, so an image that
 * holds only the built app must not pass for want of anything to ask. `configPath`: a `--config` the caller gave. `pushing`: a
 * new project may have a schema to push, its subsystems' tables, and no entity yet.
 */
export function missingModel(ctx: Context, { configPath, pushing = false }: { configPath?: string; pushing?: boolean } = {}): string | null {
	const { entities, nonEntityDirs } = projectLayout(ctx.cwd, ctx.config);
	const given = configPath === undefined ? null : path.resolve(ctx.cwd, configPath);
	const unasked = 'so nothing was checked and nothing was changed.';
	const elsewhere = "Run this where the project's YAML is.";
	if (given !== null && !fs.existsSync(given)) return `there is no config at ${given}, ${unasked} ${elsewhere}`;
	if (listEntityYamls(entities, nonEntityDirs).length > 0) return null;
	// Entities with no config are a project: the defaults say the rest, here as when generating.
	if (ctx.configPath === null) return `there is no codegen.config.yaml in ${ctx.cwd} or in a folder above it, and there are no entity files in ${entities}, ${unasked} ${elsewhere}`;
	const why = fs.existsSync(entities) ? `there are no entity files in ${entities}` : `there is no folder ${entities}, where ${ctx.configPath} says the entities are`;
	const next = pushing
		? 'If this is a new project, write an entity first, or push with drizzle-kit itself (bunx --no-install drizzle-kit push): without an entity there is nothing here to look after.'
		: elsewhere;
	return `${why}, ${unasked} ${next}`;
}

/** What to say over a database that takes no steps, so that no one reads it as a check that found nothing to look at. */
export function nothingNeeded(ctx: Context): string {
	const { entities, nonEntityDirs } = projectLayout(ctx.cwd, ctx.config);
	const count = listEntityYamls(entities, nonEntityDirs).length;
	return `Nothing to check: ${targetPairRow(configOrDefaults(ctx.config).target).databaseName} needs nothing after its schema (entity files: ${count}).`;
}

/**
 * {@link projectDatabaseSteps} for a command that isn't generating: only over a model `entity new` takes, and that it was last
 * run on. After an edit it refused, or nobody generated from, the generated schema is still the one before, so steps and advice
 * from the YAML would be about another app. `whateverSubsystems`: current whichever subsystems' tables the files ask for.
 */
export async function checkedDatabaseSteps(
	ctx: Context,
	{ whateverSubsystems = false }: { whateverSubsystems?: boolean } = {},
): Promise<ReturnType<typeof projectDatabaseSteps>> {
	const database = () => projectDatabaseSteps(ctx);
	if (!takesDatabaseSteps(ctx)) return database();
	const unasked = "so what the database should have can't be said, and nothing was asked of it";
	const { patterns, model } = await entitySetRejections(ctx);
	if (patterns.length > 0) {
		throw new Error(
			`the project's own patterns couldn't be loaded, ${unasked}:\n${rejectionsPayload([...patterns, ...model]).error}\n` +
				'This needs the same files and packages as generating does: the pattern files, and what they import.',
		);
	}
	if (model.length > 0) {
		throw new Error(`the YAML is not one codegen generates from, ${unasked}:\n${rejectionsPayload(model).error}\nPut it right, run codegen entity new --all, and try again.`);
	}
	const found = database();
	const { entities, nonEntityDirs, generated } = projectLayout(ctx.cwd, ctx.config);
	// Not when the last entity is gone: `entity new` has nothing to generate from then, so there would be no way on.
	if (listEntityYamls(entities, nonEntityDirs).length > 0 && !databaseStepsAreCurrent(found.steps, generated, whateverSubsystems ? subsystemSteps(SUBSYSTEMS_WITH_TABLES) : [])) {
		throw new Error(
			'the YAML, or codegen itself, has changed since this project was last generated, so the generated schema is not the one the YAML describes, ' +
				'and nothing was asked of the database. Run codegen entity new --all, and try again.',
		);
	}
	return found;
}

/**
 * Write `database.sql` and `database-steps.ts`, or remove both for a database that takes no steps. The generated modules
 * import the second, so a failure fails the command.
 */
export function writeDatabaseFiles(ctx: Context, opts: { entitiesDir?: string; generatedDir: string; dryRun?: boolean }): EmitDatabaseFilesResult {
	if (!takesDatabaseSteps(ctx)) return removeDatabaseFiles(opts);
	return emitDatabaseFiles(projectDatabaseSteps(ctx, opts), {
		generatedDir: opts.generatedDir,
		runtimeImport: runtimeImport(resolveRuntimeMode(ctx.config), 'database-steps'),
		dryRun: opts.dryRun,
	});
}

/**
 * For a command that changes which subsystems are installed and generates no entity (`subsystem install`, `remove`): write the
 * two files again, if what they say of the entities is current. After a YAML edit nobody generated from, writing them would make
 * them match the YAML while the schema doesn't, and {@link checkedDatabaseSteps} would no longer stop: so they stay, and it
 * still does.
 */
export async function refreshDatabaseFiles(ctx: Context): Promise<void> {
	const current = await checkedDatabaseSteps(ctx, { whateverSubsystems: true }).then(
		() => true,
		() => false,
	);
	if (current) writeDatabaseFiles(ctx, { generatedDir: projectLayout(ctx.cwd, ctx.config).generated });
}

/**
 * What a command that wrote them says (or, on a dry run, would): only about `database.sql`, the one a person has to do
 * something with. A dry run names both files, as it names every other.
 */
export function printDatabaseStep(ctx: Context, { files, removed }: EmitDatabaseFilesResult, { dryRun = false }: { dryRun?: boolean } = {}): void {
	const rel = (file: string) => path.relative(ctx.cwd, file);
	if (dryRun) for (const file of files) printInfo(`[dry run] database: ${rel(file)}`);
	const sql = files.find((file) => file.endsWith('.sql'));
	if (!dryRun && sql !== undefined) printInfo(`after the schema, the database needs ${rel(sql)}: codegen project database --push applies both`);
	printRemoved(ctx, 'the database needs nothing after the schema any more', removed, { dryRun });
}

// ---------------------------------------------------------------------------
// A database
// ---------------------------------------------------------------------------

/** What `pg` takes: a URL, or `drizzle.config.ts`'s host form. */
export type DatabaseConnection = { connectionString: string } | Record<string, unknown>;

/**
 * Prints a drizzle config's credentials, alone on the last line: the config is the project's and may print too. One that throws, as
 * the generated config does when DATABASE_URL is unset, says why on stderr in its own words.
 */
const PRINT_CREDENTIALS =
	"try { const { default: config } = await import(process.argv.at(-1)); console.log('\\n' + JSON.stringify(config?.dbCredentials ?? null)); } " +
	'catch (err) { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); }';

/**
 * The environment drizzle-kit gets, and what reads its config: `env`, then the project's `.env`, as the app reads it
 * (`runtime/settings.ts`): a `$` in a password stays a `$`. Both get this one, so neither can read a `.env` its own way and
 * reach another database.
 */
function kitEnvironment(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const file = path.join(cwd, '.env');
	return { ...(fs.existsSync(file) ? Object.fromEntries(parseDotEnv(fs.readFileSync(file, 'utf8'))) : {}), ...env };
}

/**
 * The connection `drizzle.config.ts` pushes with, so what is applied and checked is the database that was pushed to, as the
 * role that owns its tables. The file is the project's TypeScript, so bun runs it, in the environment the push gets
 * ({@link kitEnvironment}) and with no file of bun's own (it would add `.env.local`, which drizzle-kit doesn't read).
 */
export function drizzleConnection(cwd: string, env: NodeJS.ProcessEnv = process.env): DatabaseConnection {
	const file = drizzleConfigFile(cwd);
	if (file === null) throw new Error(`there is no drizzle.config.ts in ${cwd}, so no database to look at. Pass --database-url.`);
	const r = spawnSync('bun', ['--env-file=/dev/null', '-e', PRINT_CREDENTIALS, path.join(cwd, file)], {
		cwd, env: kitEnvironment(cwd, env), encoding: 'utf-8', timeout: 60_000,
	});
	if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') throw new Error(`could not read ${file}: 'bun' could not be run (is it on your PATH?)`);
	if (r.status !== 0) throw new Error(`could not read ${file}: ${(r.stderr || r.error?.message) ?? ''}`.trim());
	const credentials = JSON.parse(r.stdout.trimEnd().split('\n').at(-1) ?? 'null') as Record<string, unknown> | null;
	if (typeof credentials?.url === 'string' && credentials.url !== '') return { connectionString: credentials.url };
	if (typeof credentials?.host === 'string') return credentials;
	throw new Error(`${file} names no database: its dbCredentials has no url (is DATABASE_URL set?). Set it, or pass --database-url.`);
}

/** A URL to show: `***` where its password is. */
function withoutPassword(connectionString: string): string {
	const url = new URL(connectionString);
	if (url.password !== '') url.password = '***';
	return url.href;
}

/** Which database a connection reaches, for telling two apart: host, port and name, never the password. */
export function databaseOf(connection: DatabaseConnection): string {
	const { connectionString, host, port, database } = connection as Record<string, unknown>;
	if (typeof connectionString !== 'string') return `${String(host)}:${String(port ?? 5432)}/${String(database)}`;
	const url = new URL(connectionString);
	return `${url.hostname}:${url.port || 5432}${url.pathname}`;
}

/** The project's own `pg` (or, run from a checkout, codegen's). Codegen asks for a driver only here. */
async function loadPg(cwd: string): Promise<typeof import('pg')> {
	try {
		return await import(pathToFileURL(createRequire(path.join(cwd, 'package.json')).resolve('pg')).href);
	} catch {
		return await import('pg').catch((err: unknown) => {
			throw new Error("looking at a database needs the 'pg' package: install it in this project (bun add pg)", { cause: err });
		});
	}
}

/** Run `work` over one connection. */
export async function withDatabase<T>(cwd: string, connection: DatabaseConnection, work: (query: DatabaseQuery) => Promise<T>): Promise<T> {
	const pg = await loadPg(cwd);
	const client = new pg.default.Client(connection);
	// A connection that dies between two questions is an event, and one nobody listens to ends the process. The next question fails.
	client.on('error', () => {});
	try {
		await client.connect();
	} catch (err: unknown) {
		// Trying two addresses fails with an error of its own that says nothing.
		const { message, code } = err as { message?: string; code?: string };
		throw new Error(`could not connect to ${databaseOf(connection)}: ${message || code || String(err)}`, { cause: err });
	}
	try {
		return await work(async (sql) => (await client.query(sql)).rows);
	} finally {
		await client.end();
	}
}

/** What applying did: the steps it ran, and what is still not ready (only the migration, or a warning, can fix those). */
export interface AppliedSteps {
	ran: DatabaseStep[];
	left: DatabaseStep[];
}

/**
 * Do every step that isn't done, in order, each in its own transaction, so no lock is held longer than its own statement. A
 * step is asked for again right before it runs: the one before may have been the reason it wasn't ready.
 */
export async function applyDatabaseSteps(query: DatabaseQuery, steps: readonly DatabaseStep[]): Promise<AppliedSteps> {
	const ran: DatabaseStep[] = [];
	await query(`SET lock_timeout = '${LOCK_TIMEOUT}'`);
	for (const step of steps) {
		if (step.run === null || (await databaseGaps(query, [step])).length === 0) continue;
		try {
			await query(step.run);
		} catch (err: unknown) {
			const { code } = err as { code?: string };
			// 55P03: the lock wasn't free in time. 40P01: it deadlocked with a transaction that writes both tables.
			const again = code === '55P03' || code === '40P01' ? ' Another transaction held the table: run it again.' : '';
			throw new Error(`${step.on}: ${err instanceof Error ? err.message : String(err)}.${again}`, { cause: err });
		}
		ran.push(step);
	}
	return { ran, left: await databaseGaps(query, steps) };
}

// ---------------------------------------------------------------------------
// The push
// ---------------------------------------------------------------------------

/** Rows that would refuse what a push brings: which, how many, and how to see them. */
export interface RefusingRows {
	readonly on: string;
	readonly table: string;
	readonly column: string;
	readonly refuses: string;
	readonly count: number;
	readonly query: string;
	readonly cure: string;
}

/**
 * The rows that would refuse what the push brings. Only what the database doesn't hold them to yet is looked for, and only in
 * tables that are there, so a push into an empty database, or an up-to-date one, reads no table.
 */
export async function refusingRows(query: DatabaseQuery, rules: readonly RowRule[]): Promise<RefusingRows[]> {
	const open = await databaseGaps(query, rules);
	if (open.length === 0) return [];
	const tables = [...new Set(open.flatMap((rule) => rule.tables))];
	const types = new Map<string, Map<string, string>>();
	for (const row of await query(columnTypesQuery(tables))) {
		const columns = types.get(String(row.table)) ?? new Map<string, string>();
		types.set(String(row.table), columns.set(String(row.column), String(row.type)));
	}
	const today: ExistingColumns = { has: (of) => types.has(of), type: (of, name) => types.get(of)?.get(name) };
	const found: RefusingRows[] = [];
	for (const { on, table, column, rows } of open) {
		const refused = rows(today);
		if (refused === null) continue;
		const count = Number((await query(`SELECT count(*) AS n FROM (${refused.query}) AS r`))[0]!.n);
		if (count > 0) found.push({ on, table, column, ...refused, count });
	}
	return found;
}

const describeRefusing = (rows: readonly RefusingRows[]): string =>
	rows.map(({ on, table, refuses, count, query, cure }) => `  - ${on}: ${count} ${count === 1 ? 'row' : 'rows'} of ${table}, where ${refuses}\n      ${query};\n      ${cure}`).join('\n');

/** The end of a failed push's message. Postgres only: there a migration is one transaction. */
const MIGRATE_INSTEAD =
	'\n\nA push is for a development database. Where the rows matter, migrate: drizzle-kit generate, drizzle-kit migrate, then codegen project database --apply. ' +
	'A migration that fails is undone whole.';

export interface PushedDatabase {
	readonly push: PushResult;
	/** What the steps after it did; `null` when the push didn't work. */
	readonly applied: AppliedSteps | null;
	/** The rows it was not pushed for. */
	readonly rows: readonly RefusingRows[];
	/** The CHECKs and indexes replaced after it (`./rule-swap.ts`), and the ones that couldn't be. Left out when there are none. */
	readonly checksChanged?: readonly string[];
	readonly indexesChanged?: readonly string[];
	readonly rulesLeft?: readonly RuleNotChanged[];
	/** After a push that failed: the foreign keys it had taken, back or not. Left out when it changed nothing. */
	readonly keys?: KeysPutBack;
}

/**
 * Push the schema and do the steps after it: the ONE way codegen pushes. The rows come first: any that would refuse a key or
 * a tenant stops it before drizzle-kit is run, since drizzle-kit would have dropped the old keys by the time it is refused. A push
 * that fails all the same gets its foreign keys back (`./foreign-key-net.ts`). After a push that worked, the CHECKs and
 * indexes drizzle-kit left as they were are replaced (`./rule-swap.ts`), then the steps run. All of it on the connection the push uses.
 *
 * `databaseUrl` is for a caller that started the database itself (`dev up`): the project's `drizzle.config.ts` gets it as
 * `DATABASE_URL`, and one that names another database is refused before anything is pushed. A database that takes no steps is
 * pushed to as its config says, and that is all. `allowLoss` is a person's yes to what {@link pushSchema} stops at; it says
 * nothing about rows, which would stop the push anyway.
 */
export async function pushDatabase(ctx: Context, opts: { databaseUrl?: string; allowLoss?: boolean } = {}): Promise<PushedDatabase> {
	const refuse = (message: string, rows: readonly RefusingRows[] = []) => ({ push: { ok: false, message, touched: false, drops: [] }, applied: null, rows });
	const { allowLoss = false } = opts;
	const plan = drizzlePushPlan(ctx.cwd);
	if (plan === null) return refuse(`there is no drizzle.config.ts in ${ctx.cwd}, so nothing to push`);
	// A table the config reads twice stops drizzle-kit, in words that name neither file (SCHEMA-1).
	const twice = drizzleConfigWarning(ctx);
	if (twice !== null) printWarning(twice);
	const stepped = takesDatabaseSteps(ctx);
	const databaseUrl = stepped ? opts.databaseUrl : undefined;
	const env = kitEnvironment(ctx.cwd, databaseUrl === undefined ? process.env : { ...process.env, DATABASE_URL: databaseUrl });
	const run = kitRunner(plan.command.split(' '), { cwd: ctx.cwd, env });
	if (!stepped) {
		const push = pushSchema(run, plan.command, { tell: printWarning, allowLoss });
		return { push, applied: push.ok ? { ran: [], left: [] } : null, rows: [] };
	}
	const connection = drizzleConnection(ctx.cwd, env);
	if (databaseUrl !== undefined && databaseOf(connection) !== databaseOf({ connectionString: databaseUrl })) {
		return refuse(
			`${plan.configFile} names ${databaseOf(connection)}, and the database to push to is ${databaseOf({ connectionString: databaseUrl })}. ` +
				'Let it read process.env.DATABASE_URL.',
		);
	}
	const { steps, rules } = await checkedDatabaseSteps(ctx);
	const { refusing, before } = await withDatabase(ctx.cwd, connection, async (query) => ({
		refusing: await refusingRows(query, rules),
		before: await readForeignKeys(query),
	}));
	if (refusing.length > 0) {
		return refuse(
			"Nothing was pushed. Rows in the database would refuse it, and drizzle-kit drops the old keys before it adds the new ones, so it would stop with neither:\n" +
				`${describeRefusing(refusing)}\nThen push again.`,
			refusing,
		);
	}
	const push = pushSchema(run, plan.command, {
		where: databaseUrl === undefined ? '' : `DATABASE_URL='${withoutPassword(databaseUrl)}' `,
		tell: printWarning,
		allowLoss,
	});
	if (!push.ok) {
		if (!push.touched) return { push, applied: null, rows: [] };
		const failed = (said: string, keys?: KeysPutBack) => ({
			push: { ...push, message: `${push.message}${said}${MIGRATE_INSTEAD}` },
			applied: null,
			rows: [],
			...(keys === undefined ? {} : { keys }),
		});
		const next = '\nFix what it refused, and push again. Which keys the new schema still lacks: codegen project database --check';
		if (push.stillRunning) return failed(`${describeStillRunning(before)}\nWhen it has ended, push again: that adds what is missing.`);
		try {
			const keys = await withDatabase(ctx.cwd, connection, (query) => putBackForeignKeys(query, before));
			return failed(`${describePutBack(keys, push.drops)}${next}`, keys);
		} catch (err: unknown) {
			// The push already failed: a database that can't be asked now must not hide what it said, nor what was there.
			return failed(`${describeUnknown(before, err instanceof Error ? err.message : String(err))}${next}`);
		}
	}
	// Before the steps: one of them asks whether a CHECK is as generated.
	let swap: RuleSwap = { checks: [], indexes: [], left: [] };
	let unswapped: string | null;
	try {
		const kit = kitRunner(DRIZZLE_KIT, { cwd: ctx.cwd, env });
		swap = await withDatabase(ctx.cwd, connection, (query) => swapChangedRules(query, () => schemaStatements(kit, plan.configFile)));
		unswapped = describeRulesLeft(swap);
	} catch (err: unknown) {
		unswapped = `The schema was pushed, and its checks and indexes couldn't be compared with it, so one may still hold its old rule. ${err instanceof Error ? err.message : String(err)}\nThen push again.`;
	}
	let applied: AppliedSteps | null = { ran: [], left: [] };
	let failed = unswapped;
	if (steps.length > 0) {
		try {
			applied = await withDatabase(ctx.cwd, connection, (query) => applyDatabaseSteps(query, steps));
		} catch (err: unknown) {
			// The schema is pushed: what it took away is still to be said, beside what stopped the steps.
			const message = `The schema was pushed, and a step after it failed. ${err instanceof Error ? err.message : String(err)}\nThen: codegen project database --apply`;
			applied = null;
			failed = unswapped === null ? message : `${unswapped}\n${message}`;
		}
	}
	return {
		push: failed === null ? push : { ...push, ok: false, message: failed },
		applied,
		rows: [],
		...(swap.checks.length === 0 ? {} : { checksChanged: swap.checks }),
		...(swap.indexes.length === 0 ? {} : { indexesChanged: swap.indexes }),
		...(swap.left.length === 0 ? {} : { rulesLeft: swap.left }),
	};
}
