/**
 * `isPassing` (SYNC-TX-1): one case for each row of its table, and the words a sync keeps of an error.
 */
import { describe, expect, it } from 'bun:test';
import { failureReason, storableValue } from '../../../runtime/failure-reason';
import { GivenUpError } from '../../../runtime/given-up';
import { isPassing, RULES, type FailureFrom } from '../../../runtime/passing-error';

/** The driver's error, as node-postgres throws it. */
const fromPostgres = (code: string, message = 'refused') => Object.assign(new Error(message), { name: 'error', code, severity: 'ERROR' });
/** Drizzle's wrapper: the statement, its values, and what the driver threw as the cause. */
const failedQuery = (cause: unknown) =>
  Object.assign(new Error('Failed query: insert into t values ($1)\nparams: secret'), { query: 'insert into t values ($1)', params: ['secret'], cause });

describe('isPassing', () => {
  const cases: ReadonlyArray<readonly [string, unknown, FailureFrom, boolean]> = [
    ['a value nobody can store (class 22)', failedQuery(fromPostgres('22P02')), 'publish', false],
    ['it comes from the publish', failedQuery(fromPostgres('23514')), 'publish', true],
    ['the write was already tried again (GivenUpError)', new GivenUpError(2, fromPostgres('40P01')), 'work', true],
    ['a SQLSTATE a value can cause', failedQuery(fromPostgres('23505')), 'work', false],
    ['any other SQLSTATE', failedQuery(fromPostgres('42703')), 'work', true],
    ['opening or committing the transaction', new Error('Connection terminated unexpectedly'), 'transaction', true],
    ['the connection: a system or driver error code, or the words of a lost or late connection', Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }), 'work', true],
    ['a failed query the database never answered', failedQuery(new Error('the server went away')), 'work', true],
  ];

  it('has a case for every row', () => {
    expect(cases.map(([row]) => row)).toEqual(RULES.map((rule) => rule.says));
  });

  for (const [row, error, from, passing] of cases) {
    it(`${row}: ${passing ? 'not the record’s' : 'the record’s'}`, () => {
      expect(RULES.find((rule) => rule.fits({ from, chain: chain(error), sqlState: sqlState(error) }))?.says).toBe(row);
      expect(isPassing(error, from)).toBe(passing);
    });
  }

  it('every class a value can cause is the record’s', () => {
    for (const code of ['21000', '22001', '23505', '23503', '44000', '54000', 'P0001']) {
      expect(isPassing(fromPostgres(code), 'work')).toBe(false);
    }
    for (const code of ['08006', '40001', '40P01', '53100', '55P03', '57014', '57P01', '42P01']) {
      expect(isPassing(fromPostgres(code), 'work')).toBe(true);
    }
  });

  it('a SQLSTATE at commit is still read as one', () => {
    expect(isPassing(fromPostgres('23503'), 'transaction')).toBe(false);
  });

  it('a connect timeout anywhere in the chain', () => {
    const timeout = new Error('timeout exceeded when trying to connect');
    expect(isPassing(new Error('could not look the parent up', { cause: timeout }), 'work')).toBe(true);
    expect(isPassing(Object.assign(new Error('x'), { code: 'CONNECT_TIMEOUT' }), 'work')).toBe(true);
  });

  it('a connection lost with no code from Postgres, as a sink’s own transaction throws it: not wrapped in a failed query', () => {
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED']) {
      expect([code, isPassing(Object.assign(new Error('x'), { code }), 'work')]).toEqual([code, true]);
    }
    for (const words of [
      'Connection terminated',
      'Connection terminated unexpectedly',
      'Client has encountered a connection error and is not queryable',
      'Client was closed and is not queryable',
    ]) {
      expect([words, isPassing(new Error(words), 'work')]).toEqual([words, true]);
    }
    // A sink's own message that only mentions one is the record's.
    expect(isPassing(new Error("no row for 'Connection terminated' in the lookup"), 'work')).toBe(false);
  });

  it('a value the driver cannot write, and anything else, is the record’s', () => {
    expect(isPassing(failedQuery(new TypeError('Do not know how to serialize a BigInt')), 'work')).toBe(false);
    expect(isPassing(failedQuery(new RangeError('Invalid time value')), 'work')).toBe(false);
    expect(isPassing(new Error('no such parent'), 'work')).toBe(false);
    expect(isPassing('it broke', 'work')).toBe(false);
  });
});

describe('the words a sync keeps', () => {
  const refused = fromPostgres('22P02', 'invalid input syntax for type numeric: "he said "secret" ok"');

  it('Postgres’s words and code, without the value it refused', () => {
    expect(failureReason(failedQuery(refused), { named: false })).toBe('invalid input syntax for type numeric: "…" (22P02)');
  });

  it('a value over several lines goes too', () => {
    const lines = fromPostgres('22007', 'invalid input syntax for type date: "se"cr\net"');
    expect(failureReason(lines, { named: false })).toBe('invalid input syntax for type date: "…" (22007)');
  });

  it('a value quoted as another language quotes it goes too', () => {
    for (const [message, kept] of [
      ['ungültige Eingabesyntax für Typ numeric: »secret«', 'ungültige Eingabesyntax für Typ numeric: »…«'],
      ['syntaxe en entrée invalide pour le type numeric : « secret »', 'syntaxe en entrée invalide pour le type numeric : «…»'],
      ['neplatná syntaxe pro typ numeric: „secret“', 'neplatná syntaxe pro typ numeric: „…“'],
      ['invalid input syntax for type numeric: "he said »secret« ok"', 'invalid input syntax for type numeric: "…"'],
      ['ungültige Eingabesyntax für Typ numeric: »secret " cut', 'ungültige Eingabesyntax für Typ numeric: »…'],
    ] as const) {
      expect(failureReason(fromPostgres('22P02', message), { named: false })).toBe(`${kept} (22P02)`);
    }
  });

  it('a constraint keeps its quoted names', () => {
    const taken = fromPostgres('23505', 'duplicate key value violates unique constraint "people_name_key"');
    expect(failureReason(failedQuery(taken), { named: false })).toBe('duplicate key value violates unique constraint "people_name_key" (23505)');
  });

  it('names the error unless asked not to, and adds no code Postgres did not send', () => {
    expect(failureReason(refused)).toBe('error: invalid input syntax for type numeric: "…" (22P02)');
    expect(failureReason(new TypeError('boom'))).toBe('TypeError: boom');
    expect(failureReason(Object.assign(new Error('gone'), { code: 'EPIPE' }), { named: false })).toBe('gone');
    expect(failureReason(new Error(''), { named: false })).toBe('Error');
    expect(failureReason(failedQuery(undefined), { named: false })).toBe('Failed query');
  });
});

describe('a text a column can take', () => {
  it('half a character becomes U+FFFD and a NUL goes, in every text of a changed field, keys too', () => {
    const at = new Date(0);
    expect(storableValue({ title: { from: null, to: 'hi \ud83d' }, 'a\u0000b': ['\udc00', 3, true, at, { '\ud800': 'ok 😀' }] })).toEqual({
      title: { from: null, to: 'hi \ufffd' },
      ab: ['\ufffd', 3, true, at, { '\ufffd': 'ok 😀' }],
    });
  });
});

/** What the rules read, as `isPassing` builds it. */
function chain(error: unknown): object[] {
  const links: object[] = [];
  for (let at = error; typeof at === 'object' && at !== null; at = (at as { cause?: unknown }).cause) links.push(at);
  return links;
}
function sqlState(error: unknown): string | null {
  const found = chain(error).map((l) => (l as { code?: unknown }).code).find((c) => typeof c === 'string' && /^(?=.*\d)[0-9A-Z]{5}$/.test(c));
  return (found as string) ?? null;
}
