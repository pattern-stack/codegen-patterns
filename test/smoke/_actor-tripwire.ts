/**
 * The actor tripwire (ACCESS-2b-1): no statement on an entity's table runs with nobody behind it.
 *
 * The pattern-stack smoke, the Hono smoke and the parity gate copy this file into the project's `src/` and preload it
 * (`bun --preload`) into each process that runs on Postgres, so what it wraps is the app's own `pg`, and the requester it reads is the app's own. It finds a
 * way in that forgot its actor without knowing that way in exists: whatever starts work, the work reaches a table.
 *
 * It wraps the client, not the pool, so a statement in a transaction is seen too. What it sees goes to a file as it
 * happens (`ACTOR_TRIPWIRE_REPORT`), one line per kind of statement, because the harness kills one of these processes and
 * the others end with `process.exit(0)`. It never throws: the harness reads the file and fails the smoke.
 *
 * It knows a table by its quoted name, as Drizzle writes it. Raw SQL that doesn't quote one (`delete from people`) is not seen.
 * A name inside a text value is no read of the table: the check at start-up asks the catalog about `to_regclass('"people"')`.
 */
import fs from 'node:fs';
import { getTableName, is, Table } from 'drizzle-orm';
import { Client, Pool } from 'pg';

import * as schema from './generated/entities-schema';
import { isTheAppItself, namesNobody, tryGetRequester, type RequesterContext } from './shared/base-classes/tenant-context';

/** Who a process's statements may run as (`ACTOR_TRIPWIRE_RULE`). */
const RULES: Readonly<Record<string, (who: RequesterContext | undefined) => boolean>> = {
  /** A process requests run in: anybody, once what they may do has been resolved, and nobody, once somebody has looked. */
  resolved: (who) => who?.grants !== undefined,
  /** A worker's process, where nobody asked for anything: the app itself. */
  'own-work': (who) => who?.grants !== undefined && isTheAppItself(who),
};

const { ACTOR_TRIPWIRE_RULE: ruleName = '', ACTOR_TRIPWIRE_REPORT: report } = process.env;
const allowed = RULES[ruleName];
if (!allowed || !report) throw new Error('actor tripwire: set ACTOR_TRIPWIRE_RULE (resolved, own-work) and ACTOR_TRIPWIRE_REPORT (a file)');

/** Every entity's and junction's table. The engine's and the subsystems' own are in another file (SCHEMA-1). */
const entityTables = new Set<string>(Object.values(schema).flatMap((value) => (is(value, Table) ? [getTableName(value)] : [])));

function whoIs(who: RequesterContext | undefined): string {
  if (!who) return 'nobody';
  const name = isTheAppItself(who) ? 'the app itself' : namesNobody(who) ? 'a request nobody signed' : `the person ${who.userId ?? '(no id)'}`;
  return who.grants ? name : `${name}, whose grants were never resolved`;
}

const inTransaction = new WeakSet<object>();
const written = new Set<string>();

function note(client: object, text: string): void {
  const statement = /^\s*(\w+)/.exec(text)?.[1]?.toLowerCase() ?? '';
  if (statement === 'begin') inTransaction.add(client);
  if (statement === 'commit' || statement === 'rollback') inTransaction.delete(client);
  const who = tryGetRequester();
  const named = text.replace(/'(?:[^']|'')*'/g, "''");
  for (const table of new Set([...named.matchAll(/"([^"]+)"/g)].map((m) => m[1]!))) {
    if (!entityTables.has(table)) continue;
    const line = JSON.stringify({ table, statement, inTransaction: inTransaction.has(client), who: whoIs(who), ok: allowed!(who) });
    if (written.has(line)) continue;
    written.add(line);
    fs.appendFileSync(report!, `${line}\n`);
  }
}

type AnyQuery = (...args: unknown[]) => unknown;

const clientQuery = Client.prototype.query as unknown as AnyQuery;
Client.prototype.query = function (this: Client, ...args: unknown[]) {
  const [query] = args;
  const text = typeof query === 'string' ? query : (query as { text?: unknown } | undefined)?.text;
  if (typeof text === 'string') note(this, text);
  return clientQuery.apply(this, args);
} as unknown as typeof Client.prototype.query;

// A pool with no free client runs a waiting query from the callback of whoever releases one, so as somebody else. An
// awaited `connect` comes back to the caller.
const poolQuery = Pool.prototype.query as unknown as AnyQuery;
Pool.prototype.query = function (this: Pool, ...args: unknown[]) {
  if (typeof args.at(-1) === 'function') return poolQuery.apply(this, args);
  return this.connect().then(async (client) => {
    try {
      return await (client.query as unknown as AnyQuery).apply(client, args);
    } finally {
      client.release();
    }
  });
} as unknown as typeof Pool.prototype.query;
