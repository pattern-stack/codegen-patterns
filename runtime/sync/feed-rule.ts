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
 * Two rules keep a feed from holding more than the generated repository returns:
 *
 *  - **A rule is never printed with one of its tests missing.** Every key of `ScopeConfig` has a row in {@link TESTS},
 *    so a key added to the scope does not compile until its Electric side is written or refused; and a scope this can't
 *    print throws, never a wider rule.
 *  - **It takes the caller as an argument,** never from the ambient context: a feed outlives the request that opens it.
 *
 * Framework-free: it loads no `@nestjs` package.
 */
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';

import type { BaseScope, LinkEnd, OwnerScope, ScopeConfig, TableScope } from '../base-classes/scope-filters';
import { column } from '../base-classes/table-columns';
import { MissingTenantIdError, type RequesterContext } from '../base-classes/tenant-context';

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
  followed_row:
    "its rows are in scope only while another row is (its base's, its owner's, or both a link's ends), and a feed can't follow that row yet.",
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
  /** Takes the next parameter number for a value, and returns its `$n`. */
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
 * Each part of a scope as a conjunct, or null when it asks nothing of the row. The rows are in `scopeFilter`'s conjunct
 * order, and a rule is printed in this order, so its text is stable. When a table and a caller have several reasons for
 * no feed, the first in this order is the one given.
 */
const TESTS: { readonly [K in ScopeKey]: (printing: Printing) => string | null } = {
  softDelete: (p) => (asks(p, 'softDelete') ? `${sqlColumn(p, 'deletedAt')} IS NULL` : null),
  userTracking: (p) => {
    if (asks(p, 'userTracking')) throw new FeedRefusedError(p.owner, 'user_tracking');
    return null;
  },
  tenantScoped: (p) => {
    if (!asks(p, 'tenantScoped')) return null;
    if (p.scope.tenantColumn === undefined) throw new FeedRefusedError(p.owner, 'incomplete_scope');
    // Only here: a table with no tenants reads the same for every caller, whatever tenant they act in.
    const { tenantId, tenantScope } = p.requester;
    if (tenantScope === 'all') throw new FeedRefusedError(p.owner, 'every_tenant');
    if (tenantId === null) throw new FeedRefusedError(p.owner, 'system_partition');
    if (tenantId === undefined) throw new MissingTenantIdError(p.owner);
    return `${sqlColumn(p, p.scope.tenantColumn)} = ${p.bind(tenantId)}`;
  },
  // The name `tenantScoped` prints.
  tenantColumn: () => null,
  // What a missing caller means to a repository. A feed always has a caller, and one with no tenant is always refused.
  enforcement: () => null,
  baseScope: (p) => followedRow(p, p.scope.baseScope),
  ownerScope: (p) => followedRow(p, p.scope.ownerScope),
  ends: (p) => {
    for (const end of p.scope.ends ?? []) followedRow(p, end);
    return null;
  },
};

/** Whether the scope asks for a yes-or-no test. It must say: an absent answer is refused, never read as "no". */
function asks(p: Printing, key: 'softDelete' | 'userTracking' | 'tenantScoped'): boolean {
  const answer: unknown = p.scope[key];
  if (typeof answer !== 'boolean') throw new FeedRefusedError(p.owner, 'incomplete_scope');
  return answer;
}

/**
 * A row that is in scope only while its base's, its owner's or a link's end's row is. Refused: Electric takes no `EXISTS`, and the form
 * it does take is not written yet. That row's own tests are read first, so one that is user-tracked is refused for that,
 * which no later form changes.
 */
function followedRow(p: Printing, followed: BaseScope | OwnerScope | LinkEnd | undefined): null {
  if (followed === undefined) return null;
  conjuncts({ ...p, table: followed.table, scope: followed.scope });
  throw new FeedRefusedError(p.owner, 'followed_row');
}

function conjuncts(p: Printing): string[] {
  // The compiler holds the table to the scope's type; this holds it to the object, which may come from other code.
  if (Object.keys(p.scope).some((key) => key !== 'table' && !Object.hasOwn(TESTS, key))) {
    throw new FeedRefusedError(p.owner, 'incomplete_scope');
  }
  return Object.values(TESTS).flatMap((print) => print(p) ?? []);
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** A column by its property key, as its own SQL name. Throws, naming `owner`, when the table has no such column. */
const sqlColumn = (p: Printing, key: string): string => quoted(column(p.table, key, p.owner).name);

/**
 * The rule of `scope`'s table for `requester`, for Electric.
 *
 * Throws {@link MissingTenantIdError} when the table is tenant-scoped and the caller has no tenant, as a strict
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
    bind: (value) => `$${values.push(value)}`,
  });
  const { schema, name } = getTableConfig(scope.table);
  return {
    table: schema === undefined ? quoted(name) : `${quoted(schema)}.${quoted(name)}`,
    where: tests.length === 0 ? null : tests.join(' AND '),
    params: Object.fromEntries(values.map((value, i) => [String(i + 1), value])),
  };
}
