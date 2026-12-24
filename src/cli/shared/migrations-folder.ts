/**
 * A migrations folder that an older drizzle-kit wrote. `drizzle-kit generate`, `migrate` and `check` refuse it until
 * `drizzle-kit up` has rewritten its snapshots; `push` and `export` don't read the folder and go on. So a project can push for
 * weeks and hear of it first from a deploy. Every command of ours that runs the project's drizzle-kit asks here, and says it.
 */

/** What to do about it. */
export const OLD_MIGRATIONS_FOLDER =
	'the migrations folder was written by an older drizzle-kit, and `drizzle-kit generate` and `drizzle-kit migrate` refuse it. ' +
	'Run `bunx drizzle-kit up` and commit the snapshot files it changes, before the next deploy that migrates.';

/** The command that finds it out: the project's own drizzle-kit reads the folder, and connects to nothing. */
export const migrationsCheck = (configFile: string): string => `bunx --no-install drizzle-kit check --config ${configFile}`;

/**
 * {@link OLD_MIGRATIONS_FOLDER} when that is what drizzle-kit said, else null. The kit is asked, not the snapshots' version read:
 * which version is an old one is the installed kit's to know, and each release may bring another. It puts the command in quotes,
 * but not for a folder of 0.x.
 */
export const oldMigrationsFolder = (kitSaid: string): string | null => (/run "?drizzle-kit up\b/.test(kitSaid) ? OLD_MIGRATIONS_FOLDER : null);
