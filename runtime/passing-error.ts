/**
 * Whose a failed write's error is (SYNC-TX-1): the record's, which a sync passes over, or one that says nothing about the
 * record in hand, so the same write may go through a moment later, or fails for every record.
 *
 * {@link RULES} is read from the top; the first row that fits decides. An error about who is asking (`saysNonRetryable`)
 * is not asked here: it stops a run without a second try. A database error nobody here knows is not the record's: a run
 * that stands still says so each time and loses nothing.
 */
import { isQueryError, sqlStateOf } from './failure-reason';

/** Where an error came from: the sink or the log row (`work`), opening or committing the transaction, or the publish. */
export type FailureFrom = 'work' | 'transaction' | 'publish';

/** What the rules read of an error. */
interface Facts {
  readonly from: FailureFrom;
  /** The error and its causes, outermost first. */
  readonly chain: readonly ChainLink[];
  /** Postgres's SQLSTATE, when it answered. */
  readonly sqlState: string | null;
}

interface ChainLink {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly name?: unknown;
  readonly cause?: unknown;
}

/** SQLSTATE classes a value can cause: cardinality, data, a constraint, a view's check, a program limit, a trigger's `RAISE`. */
const OF_THE_RECORD: ReadonlySet<string> = new Set(['21', '22', '23', '44', '54', 'P0']);

/** The socket's and the resolver's errors, and postgres.js's own codes for a connection it lost or could not make. */
const CONNECTION_CODES: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'CONNECT_TIMEOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
]);
/** What node-postgres says, with no code, for a connection it lost or could not get in time. */
const CONNECTION_WORDS =
  /timeout exceeded when trying to connect|^timeout expired$|^connection terminated( unexpectedly| due to connection timeout)?$|(has encountered a connection error|was closed) and is not queryable/i;

interface Rule {
  readonly says: string;
  readonly fits: (facts: Facts) => boolean;
  readonly passing: boolean;
}

export const RULES: readonly Rule[] = [
  // Above the publish: a value nobody can store is the record's, wherever it was refused. Tried again it is refused again.
  { says: 'a value nobody can store (class 22)', fits: (f) => f.sqlState?.startsWith('22') === true, passing: false },
  { says: 'it comes from the publish', fits: (f) => f.from === 'publish', passing: true },
  { says: 'the write was already tried again (GivenUpError)', fits: (f) => f.chain.some((l) => l.name === 'GivenUpError'), passing: true },
  { says: 'a SQLSTATE a value can cause', fits: (f) => f.sqlState !== null && OF_THE_RECORD.has(f.sqlState.slice(0, 2)), passing: false },
  { says: 'any other SQLSTATE', fits: (f) => f.sqlState !== null, passing: true },
  { says: 'opening or committing the transaction', fits: (f) => f.from === 'transaction', passing: true },
  {
    says: 'the connection: a system or driver error code, or the words of a lost or late connection',
    fits: (f) => f.chain.some((l) => CONNECTION_CODES.has(l.code) || (typeof l.message === 'string' && CONNECTION_WORDS.test(l.message))),
    passing: true,
  },
  {
    // The driver's own error with no SQLSTATE. A value the driver can't turn into text is a TypeError or a RangeError.
    says: 'a failed query the database never answered',
    fits: ({ chain }) => chain.some(isQueryError) && !(chain.at(-1) instanceof TypeError) && !(chain.at(-1) instanceof RangeError),
    passing: true,
  },
];

/** `false`: the record's own error. An error no row fits (a sink that throws, a parent that isn't there) is the record's. */
export function isPassing(error: unknown, from: FailureFrom): boolean {
  const facts: Facts = { from, chain: chainOf(error), sqlState: sqlStateOf(error)?.code ?? null };
  return RULES.find((rule) => rule.fits(facts))?.passing ?? false;
}

function chainOf(err: unknown): ChainLink[] {
  const links: ChainLink[] = [];
  for (let at = err; at !== null && typeof at === 'object' && links.length < 8; at = (at as ChainLink).cause) {
    links.push(at as ChainLink);
  }
  return links;
}
