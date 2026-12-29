/**
 * Which rows of a table a caller's Electric feed holds: the entity's read scope, printed as Electric's `where` (SYNC-0).
 *
 * Nothing is decided here. It prints the {@link ScopeConfig} the generated manifest carries for the table
 * (`SCOPES.<table>`), the one every include into that table is scoped by. The generated repository states its own tenant,
 * soft-delete and user flags, printed from the same YAML by another template, and `scopeFilter` turns them into SQL. So
 * that a feed and a repository read hold the same rows for the same caller is checked, not given: `just test-electric`
 * compares the two on a real Electric.
 *
 * It covers what the YAML declares. An app that narrows its reads in code, by overriding `scopeAndOn` on its repository,
 * says so where this can't see it: such an entity must not have a feed, and what opens feeds has to refuse it.
 *
 * A row that is in scope only while another row is (a family child's base, a part's owner, both ends of a link) is printed as
 * `"key" IN (SELECT "id" FROM "<that table>" WHERE <that row's own rule>)`, to any depth (SYNC-4). It is the one subquery
 * Electric takes: no `EXISTS`, and no name of the outer row inside it. A family's base row, which leaves with its child's
 * owner (FAM-2), is its negative: `NOT IN` the children that their owner hides. A person (PEOPLE-1) is the same subquery the
 * other way round: `"id" IN` the keys of the workspace's memberships.
 *
 * Two rules keep a feed from holding more than the generated repository returns:
 *
 *  - **A rule is never printed with one of its tests missing.** Every key of `ScopeConfig` has a row in {@link TESTS},
 *    so a key added to the scope does not compile until its Electric side is written or refused; and a scope this can't
 *    print throws, never a wider rule.
 *  - **It takes the caller as an argument,** never from the ambient context: a feed outlives the request that opens it.
 *
 * And a third: **`IS NOT NULL` stands beside every comparison of a column that can be null.** A comparison with a null is
 * neither true nor false, and that goes wrong in two places:
 *
 *  - Inside a `NOT IN` it gives rows the repository hides. A child whose key is null has no owner in sight, but `NOT ("key"
 *    IN (…))` isn't true of it either, so it isn't among the hidden ones and its base row stays. A generated part's key is
 *    never null; a scope written by hand may name one that can be.
 *  - In a rule with an `OR` it loses rows. When a followed row comes back, Electric asks Postgres for the rows it brings with
 *    `(the rule now) AND NOT (the rule before)`; a null makes the second half unknown, so the row never arrives, and nothing
 *    says so.
 *
 * Framework-free: it loads no `@nestjs` package.
 */
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';

import type { BaseScope, ChildScope, LinkEnd, OwnerScope, ScopeConfig, SeenThrough, TableScope } from '../base-classes/scope-filters';
import { column } from '../base-classes/table-columns';
import { MissingTenantIdError, namesNobody, type RequesterContext } from '../base-classes/tenant-context';

/** One caller's rule for one table, in the three request parameters Electric takes it in. */
export interface FeedRule {
  /** Electric's `table`: the SQL table, quoted (Electric lower-cases a bare name), with its schema when it has one. */
  readonly table: string;
  /** Electric's `where`, or null when every row of the table is this caller's to read. */
  readonly where: string | null;
  /**
   * The values of `$1`, `$2`, … by number, from 1 with no gap: only what the rule uses. Two callers with the same rule
   * therefore ask for the same feed, and Electric keeps one.
   */
  readonly params: Readonly<Record<string, string>>;
}

/** Why a table and a caller have no feed; the text is what {@link FeedRefusedError} says. */
const REFUSALS = {
  every_tenant:
    "its rows belong to tenants, and the caller reads across them (`tenantScope: 'all'`). Open the feed for one tenant.",
  system_partition:
    'its rows belong to tenants, and the caller acts in the system partition (`tenantId: null`), which has no feed. ' +
    'Open the feed for a tenant.',
  user_tracking:
    'its rows, or the rows it follows, are scoped by user (`user_tracking`). An organization-wide read of them is a ' +
    'list of user ids that grows with the organization, so a user-tracked table has no feed.',
  names_nobody:
    'its rows, or the rows it follows, are people, who are seen only by a person, a role or the app, and the caller names none.',
  incomplete_scope:
    "its scope doesn't say yes or no to every test, or holds one this can't print. Regenerate the project.",
} as const;

export type FeedRefusal = keyof typeof REFUSALS;

/** This table has no feed for this caller. Thrown instead of a rule that would hold more rows than the repository reads. */
export class FeedRefusedError extends Error {
  override readonly name = 'FeedRefusedError';

  constructor(
    public readonly owner: string,
    public readonly refusal: FeedRefusal,
  ) {
    super(`${owner}: no feed: ${REFUSALS[refusal]}`);
  }
}

/** What a test needs to print itself. */
interface Printing {
  readonly table: PgTable;
  readonly scope: ScopeConfig;
  readonly requester: RequesterContext;
  readonly owner: string;
  /** A value's `$n`: the number it already has, or the next one. Both ends of a link ask for one tenant, with one number. */
  readonly bind: (value: string) => string;
}

/** Every key of every arm of a union; `keyof` alone gives only the keys its arms share. */
type KeysOf<T> = T extends unknown ? keyof T : never;
/**
 * Every key a scope can have. `keyof ScopeConfig` in the mapped type below would let two kinds of key be left out
 * without an error: one on a single arm of the tenant union, and an optional one, whose `?` it copies.
 */
type ScopeKey = KeysOf<ScopeConfig>;

/**
 * Each part of a scope as conjuncts, none when it asks nothing of the row. The rows are in `scopeFilter`'s conjunct
 * order, and a rule is printed in this order, so its text is stable. When a table and a caller have several reasons for
 * no feed, the first in this order is the one given.
 */
const TESTS: { readonly [K in ScopeKey]: (printing: Printing) => readonly string[] } = {
  softDelete: (p) => (asks(p, 'softDelete') ? [`${sqlColumn(p, 'deletedAt').name} IS NULL`] : []),
  userTracking: (p) => {
    if (asks(p, 'userTracking')) throw new FeedRefusedError(p.owner, 'user_tracking');
    return [];
  },
  tenantScoped: (p) => {
    if (!asks(p, 'tenantScoped')) return [];
    if (p.scope.tenantColumn === undefined) throw new FeedRefusedError(p.owner, 'incomplete_scope');
    // Only here: a table with no tenants reads the same for every caller, whatever tenant they act in.
    const { tenantId, tenantScope } = p.requester;
    if (tenantScope === 'all') throw new FeedRefusedError(p.owner, 'every_tenant');
    if (tenantId === null) throw new FeedRefusedError(p.owner, 'system_partition');
    if (tenantId === undefined) throw new MissingTenantIdError(p.owner);
    const tenant = sqlColumn(p, p.scope.tenantColumn);
    return [...tenant.notNull, `${tenant.name} = ${p.bind(tenantId)}`];
  },
  // The name `tenantScoped` prints.
  tenantColumn: () => [],
  // A family shares one id, so a child's base row is the one with its own.
  baseScope: (p) => (p.scope.baseScope === undefined ? [] : follows(p, 'id', p.scope.baseScope)),
  ownerScope: (p) => (p.scope.ownerScope === undefined ? [] : follows(p, p.scope.ownerScope.key, p.scope.ownerScope)),
  ends: (p) => (p.scope.ends ?? []).flatMap((end) => follows(p, end.key, end)),
  children: (p) => (p.scope.children ?? []).flatMap((child) => unlessHidden(p, child)),
  seenThrough: (p) => (p.scope.seenThrough === undefined ? [] : seenAmongMembers(p, p.scope.seenThrough)),
};

/** Whether the scope asks for a yes-or-no test. It must say: an absent answer is refused, never read as "no". */
function asks(p: Printing, key: 'softDelete' | 'userTracking' | 'tenantScoped'): boolean {
  const answer: unknown = p.scope[key];
  if (typeof answer !== 'boolean') throw new FeedRefusedError(p.owner, 'incomplete_scope');
  return answer;
}

/**
 * This row counts only while the row its `key` names does, under that row's whole scope, which prints what it follows in
 * turn. Nothing when that scope asks nothing of a row, as in `scopeFilter`.
 *
 * The scope of a base or an owner says nothing of its tenant: a composite key pins it to this row's own, which is asked.
 * So no tenant is printed in its subquery. A link's ends say theirs, because no key pins them, and so does an owner that
 * is the tenant itself (TEN-2): its `id` is asked, which is all that says whose a part with no tenant column is.
 */
function follows(p: Printing, key: string, followed: BaseScope | OwnerScope | LinkEnd): readonly string[] {
  const there: Printing = { ...p, table: followed.table, scope: followed.scope };
  const tests = conjuncts(there);
  if (tests.length === 0) return [];
  const own = sqlColumn(p, key);
  const id = sqlColumn(there, 'id');
  const where = [...id.notNull, ...tests].join(' AND ');
  return [...own.notNull, `${own.name} IN (SELECT ${id.name} FROM ${sqlTable(followed.table)} WHERE ${where})`];
}

/**
 * A family's base row counts unless its child has an owner that is out of sight (FAM-2). Not "while its child counts": a base
 * row whose child row is gone (an orphan) is still read, as in the repository. So it is the one `NOT IN`, over the children
 * that their owner hides.
 */
function unlessHidden(p: Printing, { table, ownerScope }: ChildScope): readonly string[] {
  const child: Printing = { ...p, table };
  const inSight = follows(child, ownerScope.key, ownerScope);
  if (inSight.length === 0) return [];
  const hidden = `SELECT ${sqlColumn(child, 'id').name} FROM ${sqlTable(table)} WHERE NOT (${inSight.join(' AND ')})`;
  return [`${sqlColumn(p, 'id').name} NOT IN (${hidden})`];
}

/**
 * A person counts while they have a membership in the caller's one workspace, under the membership's whole scope: its tenant
 * is asked there, so a caller who names no workspace, or acts across them, is refused in the tenant test's words.
 *
 * A repository also shows a caller themselves, a member or not. A feed leaves that out: every colleague would have a rule of
 * their own, and it holds fewer rows, never more.
 */
function seenAmongMembers(p: Printing, { table, key, scope }: SeenThrough): readonly string[] {
  const membership: Printing = { ...p, table, scope };
  // Without a tenant of its own the subquery would hold the members of every workspace.
  if (!asks(membership, 'tenantScoped')) throw new FeedRefusedError(p.owner, 'incomplete_scope');
  const tests = conjuncts(membership);
  if (namesNobody(p.requester)) throw new FeedRefusedError(p.owner, 'names_nobody');
  const person = sqlColumn(membership, key);
  const where = [...person.notNull, ...tests].join(' AND ');
  return [`${sqlColumn(p, 'id').name} IN (SELECT ${person.name} FROM ${sqlTable(table)} WHERE ${where})`];
}

function conjuncts(p: Printing): readonly string[] {
  // The compiler holds the table to the scope's type; this holds it to the object, which may come from other code.
  if (Object.keys(p.scope).some((key) => key !== 'table' && !Object.hasOwn(TESTS, key))) {
    throw new FeedRefusedError(p.owner, 'incomplete_scope');
  }
  return Object.values(TESTS).flatMap((print) => print(p));
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** A table by its SQL name, with its schema when it has one. */
function sqlTable(table: PgTable): string {
  const { schema, name } = getTableConfig(table);
  return schema === undefined ? quoted(name) : `${quoted(schema)}.${quoted(name)}`;
}

/**
 * A column by its property key: its own SQL name, bare (Electric refuses a qualified one), and what stands beside a
 * comparison of it when it can be null. Throws, naming `owner`, when the table has no such column.
 */
function sqlColumn(p: Printing, key: string): { readonly name: string; readonly notNull: readonly string[] } {
  const found = column(p.table, key, p.owner);
  const name = quoted(found.name);
  return { name, notNull: found.notNull ? [] : [`${name} IS NOT NULL`] };
}

/**
 * The rule of `scope`'s table for `requester`, for Electric.
 *
 * Throws {@link MissingTenantIdError} when the table is tenant-scoped and the caller has no tenant, as a
 * repository read does, and {@link FeedRefusedError} when there is no feed to print.
 *
 * @param owner names who asks, in an error.
 */
export function feedRule(scope: TableScope<PgTable>, requester: RequesterContext, owner: string): FeedRule {
  const values: string[] = [];
  const tests = conjuncts({
    table: scope.table,
    scope,
    requester,
    owner,
    bind: (value) => `$${values.includes(value) ? values.indexOf(value) + 1 : values.push(value)}`,
  });
  return {
    table: sqlTable(scope.table),
    where: tests.length === 0 ? null : tests.join(' AND '),
    params: Object.fromEntries(values.map((value, i) => [String(i + 1), value])),
  };
}
