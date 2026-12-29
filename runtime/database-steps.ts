/**
 * What a generated app needs from its database that Drizzle can't print, as steps (DATABASE-1, `docs/specs/DATABASE-1.md`):
 * each says how to ask whether it is done, and the one statement that does it. `codegen project database` prints, applies
 * and checks them, and `<generated>/database.sql` is the same steps for `psql`. A running app asks at boot whether its
 * database is the one it was generated for.
 *
 * Framework-free: nothing here imports Nest, the driver or the CLI. Whoever asks brings the query.
 */
import { failureReason } from './failure-reason';
import { createLogger, type Logger } from './logger';

/** One thing to do to the database after the schema, or, with no statement, one thing only to check. */
export interface DatabaseStep {
  /** Who asks for it: a row of `DATABASE_STEP_OWNERS` (`src/cli/shared/project-database.ts`), `foreign_keys` for one. */
  readonly owner: string;
  /** What it is about, as a person says it: `notes.order`. */
  readonly on: string;
  /**
   * SQL, true when nothing is left to do. It only reads, and it never raises: a missing table, role or publication is
   * `false` or NULL. All conditions are one question, so one that raises leaves every other unanswered. `AND` doesn't
   * promise which side runs first, so a function that needs a thing to exist goes in a CASE:
   * `CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reader') THEN has_table_privilege('reader', …) ELSE false END`.
   */
  readonly ready: string;
  /** The one statement that does it. `null`: the file can't, and `missing` says what does. */
  readonly run: string | null;
  /** What is wrong while it isn't ready, and what to do. */
  readonly missing: string;
  /** `error`: it fails `--check` and is logged at boot. `warning`: it is printed by the command. */
  readonly severity: 'error' | 'warning';
}

/** What a running app needs of a step: it reports, it never applies. */
export type DatabaseCheck = Pick<DatabaseStep, 'on' | 'ready' | 'missing'>;

/** One read over the database: the CLI's driver, or the app's Drizzle client. */
export type DatabaseQuery = (sql: string) => Promise<ReadonlyArray<Record<string, unknown>>>;

/**
 * The steps the database isn't ready for. One statement over the catalog for all of them: the ONE place the `ready`
 * conditions are asked, for the command, the boot line and the tests.
 */
export async function databaseGaps<S extends Pick<DatabaseStep, 'ready'>>(query: DatabaseQuery, steps: readonly S[]): Promise<S[]> {
  if (steps.length === 0) return [];
  // One array, not a column each: Postgres takes at most 1,664 columns in a SELECT.
  const [row] = await query(`SELECT ARRAY[\n  ${steps.map((step) => `(${step.ready})`).join(',\n  ')}\n] AS ready`);
  const ready = row?.ready;
  if (!Array.isArray(ready) || ready.length !== steps.length) throw new Error('the database did not answer whether it is ready');
  return steps.filter((_, i) => ready[i] !== true);
}

/** What fixes a gap. A push applies the steps itself; after a migration somebody else ran, `--apply` does. */
export const DATABASE_FIX = 'Run: codegen project database --push, or --apply after a migration.';

/**
 * The boot line (both wirings): an error naming each thing the database isn't as generated for. It never throws and is
 * never awaited by a start: a deploy may start the app before the steps ran, and the database may be down.
 */
export async function reportDatabaseGaps(
  query: DatabaseQuery,
  checks: readonly DatabaseCheck[],
  logger: Logger = createLogger('database'),
): Promise<void> {
  try {
    const gaps = await databaseGaps(query, checks);
    if (gaps.length === 0) return;
    logger.error(`not as generated: ${gaps.map((g) => `${g.on} (${g.missing})`).join('; ')}. ${DATABASE_FIX}`);
  } catch (err: unknown) {
    // The app's own first query reports a database it can't reach. One that answered with an error was not checked, and
    // nobody else would say so.
    const answered = sqlStateOf(err);
    const line = `could not check the database: ${answered?.message ?? (err instanceof Error ? err.message : String(err))}`;
    if (answered === null) logger.debug(line);
    else logger.error(line);
  }
}

/** The error Postgres itself returned, under whatever wrapped it: only that has a SQLSTATE, five characters with a digit in them (`EPIPE` is the socket's). `null`: none did. */
function sqlStateOf(err: unknown): { code: string; message?: string; where?: unknown; table?: unknown } | null {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current !== null && typeof current === 'object'; depth += 1) {
    const { code } = current as { code?: unknown };
    if (typeof code === 'string' && /^(?=.*\d)[0-9A-Z]{5}$/.test(code)) return current as { code: string };
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * A delete that Postgres refused because `database.sql` was never applied: the plain `ON DELETE SET NULL` of a key over
 * several columns empties all of them, and one can't be NULL (23502). It is not the caller's mistake, so it stays a 500, and
 * its own words name neither the cause nor the cure. The sentence that does, for the log; `null` for any other error.
 */
export function databaseStepHint(err: unknown): string | null {
  const refused = sqlStateOf(err);
  if (refused?.code !== '23502') return null;
  const { where, table } = refused;
  // Postgres's own statement for the action, which nothing else writes: `UPDATE ONLY "s"."t" SET "a" = NULL, "b" = NULL …`.
  if (typeof where !== 'string' || !/^SQL statement "UPDATE ONLY .+ SET "[^"]+" = NULL, "/.test(where)) return null;
  return (
    `A delete was refused because an 'on_delete: set_null' on ${typeof table === 'string' ? table : 'a table'} still empties the whole key: ` +
    `<generated>/database.sql was not applied to this database. ${DATABASE_FIX}`
  );
}

/**
 * What the log says of an error: `what`, the error's name and message and its causes' (`failureReason`), Postgres's
 * SQLSTATE with the table, column and constraint it named, and then the stack's frames alone.
 *
 * Never the error object, which holds a person's data: a query error's parameters and statement, the driver's `detail`
 * and `where` ("Failing row contains (…)"), and the stack's first lines, which repeat the message.
 */
export function crashLine(what: string, err: unknown): string {
  const frames = framesOf(err);
  return `${what}: ${reasonOf(err)}${databaseFactsOf(err)}${frames === '' ? '' : `\n${frames}`}`;
}

/** The error's text, and each cause's that says something more. */
function reasonOf(err: unknown): string {
  const reasons = [failureReason(err)];
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current !== null && typeof current === 'object'; depth += 1) {
    current = (current as { cause?: unknown }).cause;
    if (current === undefined || current === null) break;
    const reason = failureReason(current);
    if (!reasons.some((said) => said.includes(reason))) reasons.push(reason);
  }
  return reasons.join(', caused by ');
}

/** ` (23502, orders.id)`, `(23505, orders, orders_ref_key)`; nothing for an error Postgres didn't send. */
function databaseFactsOf(err: unknown): string {
  const refused = sqlStateOf(err) as Record<string, unknown> | null;
  if (refused === null) return '';
  const named = (key: string): string | null => {
    const value = refused[key] ?? refused[`${key}_name`];
    return typeof value === 'string' && value !== '' ? value : null;
  };
  const column = named('column');
  const table = named('table');
  const place = table !== null && column !== null ? `${table}.${column}` : (table ?? column);
  return ` (${[refused.code, place, named('constraint')].filter((fact) => fact !== null).join(', ')})`;
}

/** The `at …` lines that end the stack. What comes before them repeats the message, over as many lines as it has. */
function framesOf(err: unknown): string {
  if (!(err instanceof Error) || typeof err.stack !== 'string') return '';
  const at = err.message === '' ? -1 : err.stack.indexOf(err.message);
  // Past the message first: a line of a value can look like a frame.
  const lines = (at < 0 ? err.stack : err.stack.slice(at + err.message.length)).trimEnd().split('\n');
  let from = lines.length;
  while (from > 0 && /^\s+at /.test(lines[from - 1]!)) from -= 1;
  return lines.slice(from).join('\n');
}

/**
 * Logs a crash of a way in (HTTP, tRPC, MCP) as {@link crashLine}, and beside it {@link databaseStepHint}'s sentence when
 * there is one. Nest logs a crash itself, so its filter hands Nest the line and adds the sentence.
 */
export function logCrash(logger: Logger, what: string, err: unknown): void {
  logger.error(crashLine(`${what} crashed`, err));
  const hint = databaseStepHint(err);
  if (hint !== null) logger.error(hint);
}
