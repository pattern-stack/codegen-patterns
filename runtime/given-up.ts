/**
 * A write that Postgres gave up so that another could go on: to break a deadlock (40P01), or for a serialization failure
 * (40001, under repeatable read or serializable). Nothing of it was saved, and the same request can simply be sent again
 * (RETRY-1, `docs/specs/RETRY-1.md`). Framework-free: nothing here imports Nest.
 */
import { driverErrorOf } from './db-constraint-errors';
import { AppError } from './errors';
import { createLogger } from './logger';

/** The SQLSTATEs of a transaction Postgres undid and that may be run again. */
export const GIVEN_UP = ['40P01', '40001'] as const;
type GivenUpCode = (typeof GIVEN_UP)[number];

/** How loud a retry that went on is. A deadlock costs a second each (`deadlock_timeout`) and an app can mend its lock order. */
const RETRY_LEVEL: Readonly<Record<GivenUpCode, 'warn' | 'debug'>> = { '40P01': 'warn', '40001': 'debug' };

const logger = createLogger('given-up');

export class GivenUpError extends Error {
  /** How often the write ran. `0`: it was part of a caller's transaction, which is the thing to run again. */
  readonly tries: number;

  constructor(tries: number, cause: unknown) {
    super('Postgres undid this transaction: try the whole transaction again', { cause });
    this.name = 'GivenUpError';
    this.tries = tries;
  }
}

/**
 * The driver's error, wherever in the `cause` chain, when Postgres gave the write up; `null` for any other error. An error
 * that says part of the work was saved (`saved: true`) is another error, whatever its cause: sent again, that part would
 * be done twice.
 */
export function givenUpCauseOf(err: unknown): { code: GivenUpCode; where?: unknown } | null {
  if (saidItSaved(err)) return null;
  return driverErrorOf(err, GIVEN_UP) as { code: GivenUpCode; where?: unknown } | null;
}

function saidItSaved(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current !== null && typeof current === 'object'; depth += 1) {
    if ((current as { saved?: unknown }).saved === true) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** How often a {@link GivenUpError} in the chain says it ran; `0` with none. Found by shape: a second copy of the package. */
export function triesOf(err: unknown): number {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current !== null && typeof current === 'object'; depth += 1) {
    const { name, tries } = current as { name?: unknown; tries?: unknown };
    if (name === 'GivenUpError' && typeof tries === 'number' && tries > 0) return tries;
    current = (current as { cause?: unknown }).cause;
  }
  return 0;
}

/** ` (40P01, rights)`: the SQLSTATE and the table Postgres was in (`where`), and nothing else it said. */
function factsOf(refused: { code: string; where?: unknown }): string {
  const table = typeof refused.where === 'string' ? /relation "([^"]+)"/.exec(refused.where)?.[1] : undefined;
  return ` (${refused.code}${table === undefined ? '' : `, ${table}`})`;
}

/**
 * Runs `run`, and runs it once more when Postgres gave it up: `run` must be a transaction of its own, or one bare
 * statement, holding only what may run twice (statements, and nothing that leaves the database). After `tries` runs it
 * throws a {@link GivenUpError}. With a `tx` nothing is run again, because the whole of the caller's transaction is gone:
 * the `GivenUpError` says `tries: 0`.
 *
 * Nested calls don't multiply: what was already tried is passed on. An application error of your own that wraps one of
 * these keeps its answer, and is not retried.
 */
export async function onceMore<T>(tx: unknown, run: () => Promise<T>, tries = 2): Promise<T> {
  for (let ran = 1; ; ran += 1) {
    try {
      return await run();
    } catch (err) {
      const refused = err instanceof AppError ? null : givenUpCauseOf(err);
      if (refused === null || triesOf(err) > 0) throw err;
      if (tx) throw err instanceof GivenUpError ? err : new GivenUpError(0, refused);
      if (ran >= tries) {
        logger.warn(`a write was in another's way${factsOf(refused)}: given up after ${ran} tries`);
        throw new GivenUpError(ran, refused);
      }
      logger[RETRY_LEVEL[refused.code]](`a write was in another's way${factsOf(refused)}: trying it again`);
    }
  }
}
