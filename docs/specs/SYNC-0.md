# SYNC-0: one row rule, printed for the repository and for Electric

**Status:** built · **Follows:** LAYER-2, PART-2, REL-2 · **Next:** SYNC-1 (publication), SYNC-2 (the route and the gateway)
· **Issue:** #733

## Problem

A repository read is scoped: tenant, soft delete, user, the base row, the owner row, on the root and on every hop.
An Electric feed of the same table is not. The browser names the table, and nothing says which rows this caller may have
(#733). A second, hand-written rule for Electric would drift from the first.

## Decision

**The manifest's scope, printed for Electric.** The manifest carries each table's `ScopeConfig`, derived from the entity
YAML (`src/emitters/relations/scope.ts`) and bound to its table (`SCOPES.<table>`, a `TableScope`). `scopeFilter` prints it
as Drizzle SQL for every include into the table. This step adds the printer for Electric over the same object.

The generated repository is not a third reader of it. Its template prints the soft-delete, user and tenant flags itself, from
the same YAML (`repository.ejs.t`, read by `BaseRepository.scopeConfigFor`), and takes only `baseScope` and `ownerScope` from
the manifest. So the two agreeing is a claim to test, on generated output, and not something the shape guarantees.

```ts
// runtime/sync/feed-rule.ts (loads no @nestjs package)
export interface FeedRule {
  /** The SQL table, quoted, as Electric's `table` parameter names it. */
  readonly table: string;
  /** Electric's `where`, or null when every row of the table is this caller's to read. */
  readonly where: string | null;
  /** The values of `$1`, `$2`, … by number: only what the rule uses. */
  readonly params: Readonly<Record<string, string>>;
}
export function feedRule(scope: TableScope<PgTable>, requester: RequesterContext, owner: string): FeedRule;
```

**It covers what the YAML declares, and nothing an app adds in code.** An app may override `scopeAndOn` on its repository to
narrow every read; the manifest can't carry that, so the printed rule would hold more rows than that repository returns.
Nothing opens a feed yet. The step that does must refuse such an entity.

No new derivation: another data shape beside `ScopeConfig` would be another copy of the fact.

The rules of the printer:

| Case | What it prints or does |
|---|---|
| soft delete | `"deleted_at" IS NULL` |
| tenant | `"<tenant column>" = $n` |
| no axis at all | `where: null`, for every caller |
| a tenant-scoped table, and a requester with no tenant (absent) | throws `MissingTenantIdError`, as a repository read does |
| a tenant-scoped table, and `tenantScope: 'all'` or `tenantId: null` (the system partition) | throws `FeedRefusedError`: neither has a feed of it. A table with no tenants reads the same for them as for anyone |
| `userTracking` anywhere in the scope, a followed row's included | throws: an `org` scope is a literal list of user ids, which grows with the organization, so a user-tracked table has no feed (SYNC-1 refuses it when generating) |
| `baseScope`, `ownerScope`, `ends` | this step threw. SYNC-4 prints each as an `IN (SELECT …)` |
| `children` (a family base one of whose kinds has an owner, FAM-2) | a `NOT IN (SELECT …)` over the kind's rows whose owner is out of sight |
| a scope that leaves a yes-or-no test unsaid, or holds a key the printer doesn't know | throws: absent is never read as "no" |

`FeedRefusedError` carries which of these it was (`refusal`). When several hold, the first in this order is given: a key
the printer doesn't know, the user axis, then the tenant axis (across tenants, the system partition, no tenant), then
whatever a followed row gives. A yes-or-no test left unsaid is found in its own turn.

- **Every key of `ScopeConfig` is accounted for.** The printer is a table typed over its keys, so a key added later (a
  level) does not compile until Electric's side of it is written or refused. The keys come from a distributive
  `KeysOf<T> = T extends unknown ? keyof T : never`: `keyof ScopeConfig` alone misses a key on one arm of the tenant union,
  and copies an optional key's `?`, so either could be left out in silence.
- **Parameters are only what the rule uses,** numbered from 1 with no gap. Two callers with the same rule then share one
  feed inside Electric.
- Names are the table's own SQL names (`getTableConfig`, `getColumns`), always quoted (Electric lower-cases a bare one),
  and columns are never qualified with their table (Electric refuses it). Conjunct order is `scopeFilter`'s, so a rule's
  text is stable; a unit test holds the two to the same tests in the same order.
- **It reaches an app in both runtime modes:** through the package's `./runtime/*` export, and in
  `VENDORED_RUNTIME_FILES`. Nothing generated imports it yet.

## Proof on a real Electric

`test/integration/_electric.ts` starts a Postgres with `wal_level=logical` and an Electric (pinned: 1.7.10) on their own
Docker network, named with the checkout's id, on random host ports. It removes all three when the suite ends or a start
fails; after an interrupt or a kill, testcontainers' reaper does, within half a minute. `just test-electric` runs these
two suites and SYNC-4's in about 90 seconds; CI's integration job runs it. Without Docker it fails. Since SYNC-1, Electric is set up as an
app sets it up: over a database `electric.sql` has prepared, connecting as the login that file makes.

**1. What Electric accepts** (`electric-where.integration.test.ts`). The docs do not settle these, so each is an
assertion on the exact answer. Every rule is also run on Postgres, which accepts all of them.

| Question | Answer of 1.7.10 |
|---|---|
| An enum column compared with a literal: with and without `::text` | Refused as it is, with a literal or a parameter (400, `invalid syntax for type enum stage: open`), and with the literal cast to the enum (400, `unsupported type stage`). **Taken as `"stage"::text = 'open'`**, or `= $1` |
| A column qualified by its table (`"tasks"."tenant_id"`) | Refused (400, `unknown reference tasks.tenant_id`). Names are bare |
| `EXISTS (SELECT …)` | Refused (400, ``only `value IN (SELECT ...)` sublinks are supported right now``). No subquery may read the outer row either (400, `unknown reference project_id`) |
| `= (SELECT …)` | Refused, with the same message as `EXISTS` |
| Two `IN (SELECT …)` arms joined by `OR` inside an `AND` | Taken, and followed live: a row leaves when its last arm goes and returns with either. **Only if no null is compared,** see below |
| Three levels of nested `IN (SELECT …)` | Taken, and a change at the far end is followed live |
| `NOT IN (SELECT … WHERE NOT (… IN (SELECT …)))` | Taken, and a change in either table is followed live (held by `feed-follows`, FAM-2) |
| What an open feed sees when Electric restarts: a rule on the row's own columns, and one with a subquery | The waiting request is cut. **Own columns:** the same feed goes on from where it was, with only what changed since. **A subquery:** 409, `must-refetch`, with the handle of a new feed, so the browser loads it whole again. The same after a clean stop and after a kill, over the disk Electric had |

**A null in a rule with a subquery loses rows, silently.** When a row that a subquery reads comes back (a project is
restored), Electric asks Postgres for the rows it brings with `WHERE (the rule now) AND NOT (the rule before)`. A
comparison with a null makes the second half unknown, so the row is not returned. It never arrives, and opening the feed
again does not bring it. Three cases are held: a null in the other `OR` arm's column, whether that arm is a subquery or a
plain test, and a null among what the subquery selects, which needs no `OR`. In each, `"col" IS NOT NULL AND` beside the
comparison cures it. This step prints no subquery, so its rules are not affected.

**2. The same rows** (`feed-same-rows.integration.test.ts`, over the reusable `_same-rows.ts`). Everything compared is
generated: the CLI renders `test/fixtures/sync`, `A` is the ids the generated repository returns inside `withRequester`,
and `B` is the ids of the feed opened with `feedRule(SCOPES.<table>, requester, owner)` against the real Electric, read to
"up to date". Two entities: a task (tenant and soft delete; two tenants, one deleted row in each, a caller in each) and a
label (no scope; a member, the system partition and a caller across tenants all read every row).
- **`A` and `B` each equal a list written by hand,** not only each other: a test lost before either is rendered leaves them
  equal. The case lists every row its seed writes, for every caller, as visible or by the tests that hide it. A row it
  doesn't list is refused, and so is a caller who reads nothing.
- **Every test of the scope hides, from every caller, a row that no other test hides.** A row may be hidden by two (the other
  tenant's deleted task is), and is then listed with both.
- One task is deleted, then restored, then moved to the other tenant and back; a label is added and removed. Every caller's
  feed stays open, and both sides are held to the list after each change; a feed the change does not concern is read past
  it, and must not have moved. A change that moves nobody's rows is refused.
- **The guard can fail:** each case runs again with each of its scope's tests taken out of the printer, and must report, for
  each caller, exactly the rows that test alone hides. Tried once by hand on the generator too: soft delete dropped from
  the repository's template, from the manifest, and from both, was reported as the repository, the feed, and both.

A later step adds its YAML to the fixture and a case to the list; a new kind of test also needs a row in `WITHOUT` (how to
take it out), or the guard refuses the case.

`_feed.ts` reads the feed over Electric's own HTTP protocol, live requests and `must-refetch` included. It is written
here because `@electric-sql/client` passes on the moves of a feed with a subquery (`move-in`, `move-out`) without applying
them.

## What later steps take from this

- **SYNC-2** (what opens feeds): refuse an entity whose repository overrides `scopeAndOn`, by name and at start-up.
- **SYNC-4** (parts, family children, links; built, but for a rule with two parents): `IN (SELECT …)`, bare names, no
  reference to the outer row, and `IS NOT NULL` on every nullable column the rule compares or selects.
- **SYNC-3** (the browser): what a page holds under a rule with subqueries depends on the client's version. The generated
  frontend's set is in FE-0, and `feeds-leave-the-page` (`just test-electric`) holds what its pages keep (SYNC-3 step 3).

## Not in this step

Nothing generated uses the printer. No columns, tokens, publication or browser change.
