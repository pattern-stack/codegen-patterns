/**
 * The scoped Drizzle client (SCOPE-1, #844): the client an app injects.
 *
 * The relations manifest scopes every hop of a `db.query.*` read, because the
 * predicate sits on the relation. This scopes the root: `query.<table>.findFirst`
 * and `findMany` AND `SCOPES.<table>` (tenant, user, soft delete, a part's owner, both
 * ends of a link) into the caller's `where`, on the client and on every transaction it hands out.
 * So a read written by hand can't forget its tenant (charter I3).
 *
 * **Covered: `db.query.<table>` and nothing else.** `db.select()`, `db.$count()`,
 * `db.execute()`, a raw subquery inside `extras`, and every `insert`, `update` and
 * `delete` written by hand go out as written. AND the manifest's
 * `inScope.<table>(table, owner)` into those.
 *
 * It uses Drizzle's public surface only: `query.<table>.find*(config)`,
 * `transaction(run, config)`, `where`'s `RAW` and `AND` keys, and `$client`, the
 * pool it listens to for cut connections (`pool-errors.ts`).
 */
import type { AnyRelations } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import type { DrizzleClient } from '../types/drizzle';
import { logCutConnections } from './pool-errors';
import { hopScope, isUnscoped, whileScopeApplies, type TableScope } from './scope-filters';

/**
 * The scopes a client is wrapped with, each bound to its own table: the manifest's
 * `SCOPES`. An app that adds a table to `relations` itself adds its entry here,
 * `{ ...SCOPES, auditNotes: tableScope(auditNotes, UNSCOPED) }`. A table with no
 * entry is refused when it is read. Every entity and junction table has one; a table
 * from a `relationships/` file does not.
 */
export type TableScopes<TRelations extends AnyRelations> = {
  readonly [K in keyof TRelations]?: TRelations[K]['table'] extends PgTable
    ? TableScope<TRelations[K]['table']>
    : never;
};

// ── what the wrapper reads of a client, a transaction or a replica set ──────
type Filter = { readonly RAW?: unknown };
type ReadConfig = { readonly where?: Filter } | undefined;
interface Read {
  prepare: unknown;
}
interface Queries {
  readonly [table: string]: { findFirst(config: ReadConfig): Read; findMany(config: ReadConfig): Read };
}
type Scopes = Readonly<Record<string, TableScope<PgTable> | undefined>>;
interface Client {
  readonly query: Queries;
  transaction(run: (tx: Client) => Promise<unknown>, config?: unknown): Promise<unknown>;
  readonly $client?: unknown;
  readonly $primary?: Client;
  readonly $replica?: Client;
  readonly $replicas?: readonly Client[];
}

/** What a `withReplicas(…)` set hands out: another client each (`$replica` is one it picks). */
const SET_MEMBERS = ['$primary', '$replica', '$replicas'] as const;

/** As on Drizzle's own client, a method can be replaced: by a proxy, a test's stub, or a second wrapping. */
const REPLACEABLE = { enumerable: true, configurable: true, writable: true } as const;

/** Drizzle's own client under each scoped one, for {@link unscopedClient}. */
const DRIZZLE_CLIENT = new WeakMap<object, object>();

/**
 * Wrap a Drizzle client so that every `db.query.<table>` read carries its table's
 * scope. Build the app's one client with it:
 *
 * ```ts
 * scopedClient(drizzle({ client: pool, relations }), SCOPES)
 * ```
 *
 * - The type is the one it was given: `with`, `columns` and results infer as before.
 * - The scope is worked out when the statement is built, from the requester at that
 *   moment, as in a repository. A strict table with no requester throws.
 * - A table with no entry in `scopes` is refused, by name.
 * - `prepare()` is refused: it would keep the tenant it was prepared under.
 *   `getSQL()` and `$with(…).as(db.query…)` fix the tenant in the same way when they
 *   are called; build and run them inside one request.
 * - A replica set is wrapped whole, `scopedClient(withReplicas(primary, replicas), SCOPES)`,
 *   and every client it hands out with it. Never wrap the members instead.
 */
export function scopedClient<TClient extends DrizzleClient<any>>(
  client: TClient,
  scopes: TableScopes<TClient['_']['relations']>,
): TClient {
  logCutsUnder(client as unknown as Client);
  return wrap(client as unknown as Client, scopes as Scopes) as unknown as TClient;
}

/** The pool under the client (a replica set's is its primary's) and under each replica. Never `$replica`: it picks one. */
function logCutsUnder(client: Client): void {
  for (const each of [client, ...(client.$replicas ?? [])]) logCutConnections(each?.$client);
}

/**
 * Drizzle's own client under a scoped one: the way out, by name. Its root reads
 * see every tenant and the soft-deleted rows. Its hops stay scoped, because their
 * predicate is on the relation.
 *
 * `reason` is for the next reader of the line. It can't be blank, and nothing
 * stores it:
 *
 * ```ts
 * unscopedClient(db, 'the restore screen lists deleted orders').query.orders.findMany(…)
 * ```
 *
 * - On a transaction it returns that transaction's own handle, so the read stays
 *   inside it and sees its writes.
 * - **A transaction opened on it is unscoped for everything it is passed to.**
 * - To read across tenants, prefer `withAllTenants(fn)`: it drops the tenant filter
 *   only, and needs a requester.
 */
export function unscopedClient<TClient extends DrizzleClient<any>>(client: TClient, reason: string): TClient {
  if (reason.trim() === '') {
    throw new Error(
      "unscopedClient: the reason is blank. Say why this code reads outside the scope: unscopedClient(db, 'the reason').",
    );
  }
  return (DRIZZLE_CLIENT.get(client) as TClient | undefined) ?? client;
}

function wrap(client: Client, scopes: Scopes): Client {
  let query: Queries | undefined;
  // The client itself is the prototype, so everything not named here (`select`, `execute`, `$client`, …) is Drizzle's.
  const scoped = Object.create(client, {
    query: { enumerable: true, configurable: true, get: () => (query ??= scopedQueries(client, scopes)) },
    transaction: {
      ...REPLACEABLE,
      // Drizzle builds `tx.query` anew from the raw relations for every transaction and savepoint.
      value: (run: (tx: Client) => Promise<unknown>, config?: unknown) =>
        client.transaction((tx) => run(wrap(tx, scopes)), config),
    },
    // Read when used: `$replica` picks one each time.
    ...Object.fromEntries(
      SET_MEMBERS.filter((member) => member in client).map((member) => [
        member,
        { enumerable: true, configurable: true, get: () => wrapMember(client[member]!, scopes) },
      ]),
    ),
  }) as Client;
  DRIZZLE_CLIENT.set(scoped, client);
  return scoped;
}

const wrapMember = (member: Client | readonly Client[], scopes: Scopes): Client | Client[] =>
  Array.isArray(member) ? member.map((each: Client) => wrap(each, scopes)) : wrap(member as Client, scopes);

/** `db.query`, each table's two reads scoped. */
function scopedQueries(client: Client, scopes: Scopes): Queries {
  const read = (table: string, find: 'findFirst' | 'findMany') => (config: ReadConfig) => {
    const scope = scopes[table];
    if (scope === undefined) throw new Error(noScope(table));
    const query = client.query[table]![find](scopedConfig(table, scope, config));
    Object.defineProperty(query, 'prepare', {
      ...REPLACEABLE,
      value: () => {
        throw new Error(noPrepare(table));
      },
    });
    return query;
  };
  return Object.fromEntries(
    Object.keys(client.query).map((table) => [
      table,
      { findFirst: read(table, 'findFirst'), findMany: read(table, 'findMany') },
    ]),
  );
}

/**
 * The caller's config with the table's scope ANDed onto its `where`: always, and
 * whatever the caller's filter says. The caller's filter comes first, so a
 * repository's own check is the one that throws, naming the repository.
 *
 * A `where` that is there and `undefined` goes to Drizzle as it is, which refuses it, as it does on a client of its own:
 * replaced by the scope alone, a filter somebody forgot to set would read every row the requester may see.
 */
function scopedConfig(table: string, scope: TableScope<PgTable>, config: ReadConfig): ReadConfig {
  if (isUnscoped(scope)) return config;
  const own = { RAW: (t: PgTable) => hopScope(t, scope, `db.query.${table}`) };
  if (config === undefined || !('where' in config)) return { ...config, where: own } as ReadConfig;
  return { ...config, where: { AND: [config.where && besideScope(scope, config.where), own] } } as ReadConfig;
}

/**
 * The caller's filter, its top-level `RAW` built while `scope` is known to apply to
 * the same root. That is the shape a generated repository sends, and what keeps its
 * scope from being in the SQL twice (`repositoryScope`). A `RAW` anywhere deeper is
 * built as written: at worst a condition is repeated.
 */
function besideScope(scope: TableScope<PgTable>, where: Filter): Filter {
  const filter = where.RAW;
  if (typeof filter !== 'function') return where;
  return {
    ...where,
    RAW: (t: PgTable, operators: unknown) => whileScopeApplies(t, scope, () => filter(t, operators)),
  };
}

const noScope = (table: string): string =>
  `db.query.${table}: this table has no scope declared, so this read would return every tenant's rows. ` +
  `Declare one where the client is built, scopedClient(…, { ...SCOPES, ${table}: tableScope(${table}, { … }) }), ` +
  "or say why not: unscopedClient(db, 'the reason').";

const noPrepare = (table: string): string =>
  `db.query.${table}: a prepared read keeps the tenant it was prepared under, so the scoped client refuses prepare(). ` +
  'Await the query instead (placeholders work: .execute({ … })), or say why not: ' +
  "unscopedClient(db, 'the reason').";
