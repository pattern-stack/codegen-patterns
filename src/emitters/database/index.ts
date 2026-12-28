/**
 * The steps after the schema, written down (DATABASE-1): `<generated>/database.sql` for `psql`, and
 * `<generated>/database-steps.ts`, what the running app asks about at boot. Both print the same steps
 * (`src/targets/postgres/database-steps.ts`); neither decides what the database needs.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { DatabaseStep } from '../../../runtime/database-steps.js';
import { CODEGEN_BANNER, CODEGEN_SQL_BANNER, generating, isCodegenBanner, writeGeneratedFileIfChanged } from '../../utils/generated-file.js';
import { removeRecorded } from '../../utils/written-files.js';

/** Under `paths.generated`. */
export const DATABASE_SQL_FILE = 'database.sql';
export const DATABASE_STEPS_FILE = 'database-steps.ts';

/** How long a step waits for a lock before it gives up. Replacing a key can deadlock with a transaction that writes both tables. */
export const LOCK_TIMEOUT = '5s';

/** A database's steps, and each owner's notes, by owner. */
export interface DatabaseSteps {
	readonly steps: readonly DatabaseStep[];
	/** What to know about an owner's steps, printed above its first one. */
	readonly notes: Readonly<Record<string, readonly string[]>>;
}

/** The steps with a statement, each a block that does nothing when it is done. */
export function renderDatabaseSql({ steps, notes }: DatabaseSteps): string {
	const lines = [
		CODEGEN_SQL_BANNER,
		'--',
		"-- What this app needs from its database that Drizzle can't print. Apply it after every push and every migration, as the",
		"-- owner of the tables. It is safe to run again: a step that is done does nothing.",
		'--   codegen project database --push     pushes the schema and applies this file',
		'--   codegen project database --apply    applies it, after a migration',
		`--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f ${DATABASE_SQL_FILE}`,
		'--',
		'-- With psql, keep both: without ON_ERROR_STOP a step that fails still ends in exit code 0, and -f commits each',
		'-- statement alone, so no lock is held longer than its own. Sent as one query, the whole file would be one transaction.',
		`-- A step that waits ${LOCK_TIMEOUT} for a lock gives up. Run the file again. Two runs at once do no harm.`,
		'',
		`SET lock_timeout = '${LOCK_TIMEOUT}';`,
	];
	let owner: string | null = null;
	let on: string | null = null;
	for (const step of steps) {
		if (step.run === null) continue;
		if (step.owner !== owner && (notes[step.owner] ?? []).length > 0) lines.push('', ...notes[step.owner]!.map((note) => `-- ${note}`));
		owner = step.owner;
		if (step.on !== on) lines.push('', `-- ${step.on}`);
		on = step.on;
		// As `databaseGaps` reads it: the whole condition, and a NULL one (a table that isn't there) is not ready.
		lines.push('DO $$ BEGIN', `  IF (${step.ready}) IS NOT TRUE`, `  THEN ${step.run}; END IF;`, 'END $$;');
	}
	return `${lines.join('\n')}\n`;
}

/** What the app asks at boot: every step that is an error, whether or not a statement can fix it. */
export function renderDatabaseStepsModule(steps: readonly DatabaseStep[], runtimeImport: string): string {
	const checks = steps.filter((s) => s.severity === 'error').map(checkEntry);
	return `${CODEGEN_BANNER}

import type { DatabaseCheck } from '${runtimeImport}';

/**
 * Whether the database is the one this app was generated for (DATABASE-1): everything it needs of it after its schema, such as
 * the keys that hold a row to its tenant, asked of the catalog. The app asks once when it boots and logs what is missing; it
 * never applies anything. \`codegen project database --check\` asks the same.
 */
export const DATABASE_CHECKS: readonly DatabaseCheck[] = [${checks.map((c) => `\n  ${c},`).join('')}${checks.length > 0 ? '\n' : ''}];
`;
}

/**
 * The checks in a generated steps module, without what a project's formatter or linter changes: the space, the quotes, the marks at
 * the end of a line, and all that stands above them, the import included.
 */
const unformatted = (text: string): string => text.replaceAll(/[\s'"`\\,;]/g, '');
const checksIn = (text: string): string => unformatted(text.slice(text.indexOf('DATABASE_CHECKS')));

/** One check as the module lists it. */
const checkEntry = ({ on, ready, missing }: Pick<DatabaseStep, 'on' | 'ready' | 'missing'>): string => JSON.stringify({ on, ready, missing });

/**
 * Whether `<generated>/database-steps.ts` is what these steps print, so whether what was generated is of this YAML. True where
 * nothing generated is there at all, as in an image of the built app with the YAML beside it: then nobody can say. Checks in
 * `either` may be there or not, on both sides.
 */
export function databaseStepsAreCurrent(
	steps: readonly DatabaseStep[],
	generatedDir: string,
	either: ReadonlyArray<Pick<DatabaseStep, 'on' | 'ready' | 'missing'>> = [],
): boolean {
	const rest = (text: string) => either.reduce((left, check) => left.replaceAll(unformatted(checkEntry(check)), ''), checksIn(text));
	const file = path.join(generatedDir, DATABASE_STEPS_FILE);
	if (!fs.existsSync(file)) {
		return !fs.existsSync(generatedDir) || steps.every((step) => step.severity !== 'error' || either.some(({ on }) => on === step.on));
	}
	return rest(fs.readFileSync(file, 'utf8')) === rest(renderDatabaseStepsModule(steps, ''));
}

export interface EmitDatabaseFilesResult {
	/** Written (or, on a dry run, planned). */
	files: string[];
	/** An earlier run's, removed: `database.sql` when no step has a statement any more, both for a database that takes no steps. */
	removed: string[];
}

/** Write both files; `database.sql` only when a step has a statement. Only a file codegen wrote is ever removed. */
export function emitDatabaseFiles(
	database: DatabaseSteps,
	opts: { generatedDir: string; runtimeImport: string; dryRun?: boolean },
): EmitDatabaseFilesResult {
	const { generatedDir, dryRun = false } = opts;
	const { steps } = database;
	const module = path.join(generatedDir, DATABASE_STEPS_FILE);
	const sql = path.join(generatedDir, DATABASE_SQL_FILE);
	if (!dryRun) writeGeneratedFileIfChanged(module, renderDatabaseStepsModule(steps, opts.runtimeImport));
	if (steps.some((s) => s.run !== null)) {
		if (!dryRun) writeGeneratedFileIfChanged(sql, renderDatabaseSql(database));
		return { files: [module, sql], removed: [] };
	}
	return { files: [module], removed: removeWritten([sql], dryRun) };
}

/** A database that takes no steps has neither file: remove an earlier target's. */
export function removeDatabaseFiles({ generatedDir, dryRun = false }: { generatedDir: string; dryRun?: boolean }): EmitDatabaseFilesResult {
	return { files: [], removed: removeWritten([DATABASE_SQL_FILE, DATABASE_STEPS_FILE].map((file) => path.join(generatedDir, file)), dryRun) };
}

/** Remove the files codegen wrote (the first line says so), and name them. A hand-written one stays. */
function removeWritten(files: readonly string[], dryRun: boolean): string[] {
	const written = files.filter((file) => fs.existsSync(file) && isCodegenBanner(fs.readFileSync(file, 'utf8').split('\n', 1)[0] ?? ''));
	if (!dryRun) for (const file of written) generating(file, () => removeRecorded(file));
	return written;
}
