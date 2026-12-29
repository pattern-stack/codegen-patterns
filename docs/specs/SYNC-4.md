# SYNC-4: rows that follow other rows

**Status:** built, for the rows a scope already follows; `visibility:` is under Left · **Follows:** SYNC-1, LINK-1 ·
**Next:** SYNC-2 (the route and the gateway), SYNC-3 (the browser), SYNC-5 (levels) · **Issue:** #733

## Problem

A part is in scope while its owner is, a family child while its base is, and a link while both its ends are (PART-2,
RFC-0006, LINK-1). The repository says so with an `EXISTS` on the followed row. Electric takes no `EXISTS`, so SYNC-0's
printer refused all three: no part, no family child and no link had a feed.

## Decision

### 1. Two printers, still one fact

Neither `ScopeConfig` nor the repository's SQL changes. The feed's printer (`runtime/sync/feed-rule.ts`) prints the same
three keys, `baseScope`, `ownerScope` and `ends`:

| | Repository | Electric |
|---|---|---|
| A followed row | `EXISTS (SELECT 1 FROM p WHERE p.id = t.key AND <its scope>)` | `"key" IN (SELECT "id" FROM "p" WHERE <its scope>)` |
| Its own followed row | nested | nested |
| The tenant, for a base or an owner | on the row, not in the `EXISTS` | on the row, not in the subquery |
| The tenant, for a link's end | in each `EXISTS` | in each subquery, as one parameter |

*Since FAM-2 there is a fourth, `children`:* a family's base row leaves with its kind's owner. The repository says `NOT EXISTS (the
kind's row AND NOT EXISTS (its owner, in scope))`, and the feed `"id" NOT IN (SELECT "id" FROM "<the kind>" WHERE NOT ("<owner key>"
IN (SELECT …)))`. Both keep a base row whose kind's row is gone. Two cases in `feed-follows` hold it, such a row included: the base, and a part of the base.

*Since PEOPLE-1 there is a fifth, `seenThrough`:* a person is in sight through a membership in the caller's workspace. The feed prints `"id" IN (SELECT "user_id"
FROM "memberships" WHERE "workspace_id" = $1)`, the one subquery that selects a key and not an `id`, and the one of a followed row that always prints the tenant.
The repository also shows a caller themselves; the feed leaves that out, so colleagues keep one rule. Not run on a real Electric yet.

- Names are bare, quoted, and the table's own; nothing inside a subquery names the outer row. A followed row whose scope
  asks nothing prints nothing, as in `scopeFilter`.
- **The tenant is not printed inside a base's or an owner's subquery.** A composite key pins it to the row's own, which
  is asked, so the rows are right without it. Printing it would narrow what Electric reads for the subquery, but the
  scope doesn't carry the followed row's tenant column (`followed()` in `scope.ts` takes it off), and guessing it from
  the row's own would state a fact twice. So the subquery selects every tenant's owners that are in sight.
- **Null safety.** `"col" IS NOT NULL AND` stands beside every comparison of a column that can be null, which is the Drizzle column's own
  `notNull`. A comparison with a null is neither true nor false, and that goes wrong in two places. In the `NOT IN` of a family base (FAM-2) it
  gives rows the repository hides: a child whose key is null isn't among the hidden ones, so its base row stays. A generated part's key is never
  null, but a scope written by hand may name one that can be. In a rule with an `OR` it loses rows: Electric finds the rows that a returning row
  brings with `(the rule now) AND NOT (the rule before)`, and a null can make the second half unknown, so the row never arrives, without an error
  (SYNC-0 measured it). `visibility:` (under Left) brings such a rule. In a rule made only of "and"s it changes no row.
- **Refused, still:** `user_tracking` on any row followed, at any depth; a scope or a followed scope with a key the
  printer doesn't know, or a yes-or-no test unsaid; and, for a link with a tenant-scoped end, a caller with no tenant,
  across tenants or in the system partition. The `followed_row` refusal is gone.

### 2. What a rule reads is published

`readsTables` (`src/derived/sync/feeds.ts`) follows every row the scope follows, a link's ends included, to any depth.
It reads each table's scope from REL-1's `tableScopes`, the ones the manifest carries. `followedScopes`
(`src/emitters/relations/scope.ts`) is a table over every key of the scope, so a new kind of followed row does not
compile until it says which rows it follows: one left out would be an unpublished table, and a feed that stops moving.

### 3. A junction has a feed

**A junction has a feed exactly when both the entities it joins have one.** It has no `sync:` key, and needs none
(`linkFeed`, `src/derived/sync/link.ts`: the feeds, the junction's repository and the browser's graph all ask it).

> **Revision, 2026-12-23 (SYNC-2).** As first built, a junction took the project's mode: under `electric` it had a feed even
> when both its ends said `sync: api`, and under `api` it had none even when both said `electric`. SYNC-2 made `sync: api`
> the one way to keep out rows that an app's own code protects, and then a link was a way round it: every pair of ids, with
> the junction's own fields, to any member of the workspace. The project's mode now reaches a link only through its ends.

| The entities it joins | The junction |
|---|---|
| both have a feed, whoever asked for it, with a frontend or without | a feed |
| neither has one | no feed, and nothing is said: nothing is wrong |
| one has, and the other says `api: false` | no feed: warning `junction_rows`, with this reason. The frontend has no collection for it |
| one has, and the other is `sync: api` | no feed, and the warning. The client graph leaves the hop out (FE-REL § 4.4; until 2026-12-24 generation stopped with a frontend) |
| one has, and the other asked for a feed and can't have one (`user_tracking`, …) | generation stops at that entity's own error |

`junction_rows` is a warning, not an error: there is no key on the junction to write. An entity whose feed would have the
link's name (`plural: note_tags` beside a `note` ↔ `tag` junction) is an error, `feed_name`, naming both: a browser asks
for a feed by its name.

| Fact of the feed | A junction's |
|---|---|
| `id` | its plural (`note_tags`), what its collection in the browser is called |
| `schemaExport` | new, on every feed: the table's name in the schema and its key in `SCOPES`. An entity's is its `id`; a junction's is not (`noteTags`) |
| `columns`, `primaryKey` | `junctionTable` (`src/derived/tables/junction.ts`): the two ends' keys, the identity role when it has one, then the rest. There is no `id` |
| `tenantColumn` | null: its ends have theirs |
| `readPermissions` | either end's `read` (ACCESS-2c-2; SYNC-4 built it as both ends'). A junction has no permission of its own |

- **`readPermission` became `readPermissions`,** a list of which every one was needed; an entity's had one, as before. ACCESS-2c-2 changed it to a list
  of which one is enough. A link's is either end's `read`, because the link's service gives the same rows to whoever may read one end: they see the link's
  own fields and the other end's id, never the other end's row. Which links are in the feed is still the scope's.
- `junctionTable` replaced the column list the semantic model kept for itself. The template still writes the table; a
  test renders it for every option that adds or removes a column and holds the two to each other.

## Tests

- **The same rows, on a real Electric** (`just test-electric`; `test/integration/feed-follows.integration.test.ts`, over
  a project of its own, `test/fixtures/sync-follows`, in which everything syncs): a part, a part of a part, a family
  child, a family child whose base is itself a part, and a link between two tenant-scoped entities, for two tenants.
  While the feeds are open: the followed row is deleted and its rows leave, it is restored and they return, one and two
  levels up; a part moves to a deleted owner and back; an end of a link moves to the other tenant and back. Two links
  join rows of different tenants, which no key prevents: nobody reads them on either side.
- **Each case again with each test taken out of the rule, at every depth** (`ownerScope.ownerScope.softDelete`,
  `ends.courseId.tenantScoped`): the guard must report exactly the rows that test alone hides. A case with no such row,
  for any caller, is refused.
- Unit: the text of each shape, beside the repository's SQL for the same scope; `IS NOT NULL` in each place; each
  refusal at each depth (`feed-rule.spec.ts`). A junction's facts, what its rule reads, its reasons for having no feed
  (`derived/sync/feeds.test.ts`), its columns (`derived/tables/junction.test.ts`), and both through the command
  (`cli/project-sync.test.ts`).

- An independent review compared the repository's SQL, this printer and a third evaluator written from this spec over 12,000
  random scopes up to four levels deep, with null and dangling keys: no difference.

## Left

### `visibility: { follows: … }`: a row that follows its parent by choice

An ordinary child has no way to say it follows its parent: a task of a deleted project is still read, on every way in.

```yaml
visibility:
  follows: project                                  # visible while its project is
```
```yaml
visibility:
  follows:                                          # any one is enough
    - project
    - { edge: customer, when: { project_id: null } }
```

- A value names a `belongs_to` of this entity. **A `belongs_to` does not follow unless it says so.** Most references are
  not about who may see the row.
- A part always follows its owner and a family child its base; writing `visibility:` on either is an error.
- `when` takes one nullable column of this entity and `null`. Without it, a row whose key is null is visible to nobody,
  so **an optional edge with no other line for its null case is an error** that shows the line to add.
- It changes every way to read, not only the feed: the repository, its includes and its counts stop returning the row
  while the parent is out of scope. The migration note says so.
- **A graph with a cycle is refused when generating,** with the path. Electric's own failure there is a feed that never
  starts.
- `levels`, `has` and `own` are SYNC-5's. `visibility:` accepts only `follows` until then.

In the scope it is one more key, an "and" of "or"s: every group must hold, and one follow in a group is enough.

```ts
follows?: readonly (readonly DeclaredFollow[])[];
interface DeclaredFollow {
  readonly table: PgTable;      // the followed table
  readonly key: string;         // this row's key column
  readonly scope: ScopeConfig;  // the followed row's whole scope, its tenant axis on
  readonly when?: { readonly isNull: string };
}
```

- **The tenant axis stays on,** as for a link's end: a single-column key can point into another tenant.
- `baseScope`, `ownerScope` and `ends` stay as they are. Folding them into this list would be one mechanism in place of
  four, but the repository's SQL for a part and a family child must not change by a byte, so it is its own step.
- What moves with it: `scopeFilter`, `isUnscoped` and `withoutLifecycle`; the emitter's literal and `scopeOfEntity`; the
  generated repository's `behaviors`; the printer (`OR` in parentheses) and `followedScopes`, which do not compile until
  they have a row for it; and `belongsToOptional`, for an entity that follows one parent with no other way in: that edge
  is never null in a row that was read. With two, either can be.
- Tests: in the same-rows guard, a child that follows, one that follows either of two parents with a `when`, three
  levels, and a child whose parent is in the other tenant. The rule with two parents is where a null loses rows, so its
  case restores a parent of a row whose other key is null. The refusals: a cycle, a `has_many`, an edge that isn't
  there, `visibility` on a part or a kind, an optional edge with no null case. The repository's `EXISTS` for a part and
  a kind unchanged.

### Smaller

- **In the browser, two links that differ only by role have one key:** the generated collection keys a link by its two ends,
  and a junction with an identity role may hold a pair once per role. SYNC-3 takes the key from `junctionTable`.
- **The second key of a link** (2026-12-23): it has an index now, `<table>_right_idx` ([REF-1](REF-1.md)), unless even
  that name is over 63 bytes. The primary key starts with the first.
- **An on-demand feed of a part,** loading one owner's parts: the rule is the same, but asking for a subset is the
  browser's half (SYNC-3), and nothing here has run it.
- **The tenant inside a base's or an owner's subquery** (above): worth it only if the size of the subquery shows up on a
  real database. It needs the followed row's tenant column in the scope.
