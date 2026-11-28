# PART-2 — parts follow their owner's lifecycle on every read

**Status:** spec, not built. **Follows:** PART-1 (`docs/specs/PART-1.md`, its follow-up "Parts follow a soft-deleted
owner"). **ADR:** ADR-048 §2 (an owned part); revises ADR-021 §2 for parts only.

## The problem

A part lives and dies with its owner. A hard delete of the owner deletes its parts: the database's `ON DELETE
CASCADE`, implied by `part_of`. A **soft** delete of the owner is an `UPDATE … SET deleted_at`, so the cascade never
fires. The parts stay live:

- they read on their own (`GET /work-order-lines/:id`, the part's `list`, `count`, its `queries:` finders and search);
- an entity that refers to a part still reaches it (`with: { line: true }`);
- they still count (`count()`, analytics).

Only the owner's own `with: { lines }` hop hides them, and only because the owner row itself is gone.

## The decision this spec proposes

**A part is in scope exactly when its owner is.** That is one more conjunct of the part's scope: an `EXISTS` on the
owner row, under the owner's own scope. It rides every place a scope already rides, from the one function that builds
it (`scopeFilter`, `runtime/base-classes/scope-filters.ts`, charter I3):

1. the root of every repository read (`scopeAnd` / `rootFilter`): `findById`, `findByIds`, `list`, `count`,
   `baseQuery`, the `queries:` finders, search;
2. every hop of the relations manifest into the part (`SCOPES.<part>`, `hopScope`), from any entity, including
   junction hops;
3. `rootScope.<part>` for hand-written `db.query.*`.

Nothing is written to the part. Restoring the owner (`deleted_at = null`) brings its parts back with nothing else to
do; a hard delete still cascades.

This is ADR-021's Option A ("filter at query time", the `activeParentFilter` helper), turned on by default for an
owned edge. ADR-021 left it opt-in for every `belongs_to`, because a referrer can outlive what it refers to. A part
can't: that is what `part_of` means (ADR-048 §2). ADR-021 gets a dated revision note saying so. `belongs_to` is
unchanged.

### Why filtering, not marking the parts deleted

Marking (ADR-021's Option B) would `UPDATE` every part table on the owner's soft delete:

- N statements across M tables, one transaction per delete;
- every part would need its own `deleted_at`;
- a restore would have to tell parts deleted with the owner apart from parts deleted on their own;
- any write that skips the service (SQL, a migration, a sync) would leave the two out of step.

Filtering has none of that. It costs one primary-key `EXISTS` per part row read.

## The shape

`ScopeConfig` (runtime) and `ScopeConfigLiteral` (emitter, `src/emitters/relations/scope.ts`) gain one optional
field, beside `baseScope`:

```ts
/**
 * `part_of` (ADR-048 §2, PART-2): the owner's scope, for a part. The part's row is in scope only while its owner's
 * row is: `EXISTS (SELECT 1 FROM <owner> WHERE <owner>.id = <part>.<key> AND <the owner's scope>)`.
 */
ownerScope?: {
  table: PgTable;   // the owner's table (the emitter's literal: its schema export name)
  key: string;      // the part's key column prop, e.g. 'workOrderId'
  owner: ScopeConfig; // the owner's own scope, without its tenant axis
};
```

- **Recursive.** `owner` is the owner's whole scope, so it carries the owner's own `baseScope` (an owner that is a
  family child) and `ownerScope` (an owner that is itself a part; P3 allows chains). A line of a stage of a soft-deleted
  work order is out of scope two levels down, with no second rule.
- **No tenant axis inside.** The part's tenant column is pinned to its owner's by the composite key (PART-1's tenant
  pin, P5), as a family child's is to its base's. So the `EXISTS` does not filter on tenant again.
- **Emitted only when the owner can drop a row.** That means the owner has `soft_delete`, `user_tracking`, a
  `baseScope` or an `ownerScope`. A part of a tenant-only or unscoped owner emits nothing new. Its manifest, repository
  and SQL are byte-identical to today's, as for `baseScope` (the rule is `isUnscopedConfig` on the owner's scope with
  its tenant axis removed).
- **The same per-call rule as `baseScope`.** Reads pass the lifecycle guards and by-id writes don't
  (`scopeConfigFor`). With no guards, the owner's `softDelete` (and the soft delete at every level below it) is off and
  its user axis stays on. So an `update` or `delete` of a part whose owner is soft-deleted still matches the part, as
  it does for a family child whose base is soft-deleted.
- **One derivation, printed twice.** `entityScope` / `scopeOfEntity` derive `ownerScope` from the part's `part_of`.
  The manifest (`emit-manifest.ts`) and the repository's `behaviors` (`repository.ejs.t`, through `entity-locals.js`)
  both print that one value. Neither re-reads the YAML. The owner's table is imported where the repository already
  imports a family child's base table.

## What else follows

| What | Today | After |
|---|---|---|
| A part's edge to its owner (`line.workOrder`) | optional when the owner can be soft-deleted (`hopCanDropTarget`) | **never null**: a part that was read has an owner that is read too. This is the exception the family child's edge to its base already makes (`build-graph.ts`, RFC-0006 §3.1). The `owns` column of `RELATIONSHIP_KINDS` carries it, read through `ownsTarget` in `belongsToOptional`, so the manifest and the shapes' `referenceOptional` agree. |
| A reference from another entity to a part (`belongs_to: work_order_line`) | required over a NOT NULL key | **optional** when the part has an `ownerScope`. `hopCanDropTarget` counts `ownerScope` as it counts `baseScope`: the line can vanish when its order is soft-deleted. This widens generated types. |
| The owner's edge to its parts (`workOrder.lines`) | a list | unchanged (a list). The hop's `EXISTS` on the owner is redundant there, but kept: the predicate travels with the relation, never with the caller. |
| The soft-delete warning (`entity-locals.js`, "Issue #41") | also names a part's implied cascade | names `belongs_to` only. A part of a soft-deleted owner now follows it, so the warning's "a soft-deleted owner leaves its parts live" is no longer true. |
| Frontend (`electric` collections) | does not filter soft-deleted rows for any entity | unchanged, out of scope (it filters no entity's `deleted_at` today). |

## Open questions (for Doug, through the PM)

1. **The owner's user axis.** A part of a `user_tracking` owner is, after this, readable only by those who can read
   the owner. That follows from "in scope exactly when its owner is", and it closes a read path that leaks today. But
   it is more than soft delete. **Recommendation: include it.** One rule, and the recursion gives it for free. The
   alternative is to carry only the owner's lifecycle (soft delete at every level), which needs a second, narrower
   shape.
2. **Creating a part under a soft-deleted owner.** The foreign key accepts it, the create returns the row, and the part
   then reads as missing until the owner is restored. Refusing it means the part's insert has to check its owner under
   the owner's scope. That could be an `INSERT … SELECT … WHERE EXISTS`, the way `match:` columns are filled by a
   subquery. **Recommendation: not in this PR.** It's a write rule, and this PR is about reads. Record it as a PART-1
   follow-up. Say if it should be in.
3. **The widened reference types** (second row of the table above). Correct, but a consumer reading
   `ticket.line.title` without a null check stops compiling once the line's owner has `soft_delete`. No fixture has
   such a reference today. **Recommendation: accept it.** It is the same rule a soft-delete target already follows.

## Fixtures and gates

- **Scaffold (Postgres, `test/scaffold/`):** `work_order` gains `soft_delete`. `parts.test.ts` gains:
  - **P-6:** soft-deleting the owner hides its parts from `findById`, `list` and `count` on the part's generated
    repository, and from a hop into a part (a referrer's `with`). A restore brings them back.
  - **P-7:** a by-id `update` of such a part still matches.

  The existing P-5 (a hard delete cascades) stays.
- **A chain:** one part of a part in the scaffold (`work_order_line_note`, part of `work_order_line`, or the smallest
  name that isn't already a tracked file). It shows the two-level `EXISTS` against real Postgres.
- **Unit:**
  - `scopeFilter` renders the `EXISTS` on an aliased root (`"d0"`), nested for a chain, with the owner's soft delete
    dropped and its user axis kept when the call passes no guards;
  - `entityScope` emits `ownerScope` only for an owner that can drop a row;
  - `belongsToOptional` is false for `part_of` and true for a reference to a part with an `ownerScope`.
- **Goldens:** the scaffold's manifest and repositories change. The baseline's `opportunity` has no scope, so the
  baseline, the api-surface golden and the SQLite DDL golden should not move. If one does, that is a finding.
- **Checks for the PR** (heavy ones under the gate lock):
  - typecheck;
  - the touched unit tests;
  - `test-integration` (Postgres, including the Hono parity gate);
  - `test-smoke-capability` and `test-smoke-pattern-stack`, because the repository template changes.

  CI runs the rest.

## Not in this PR

- Refusing a part's create under a soft-deleted owner (open question 2).
- The frontend's soft-delete filtering, for any entity.
- `belongs_to` referrers. ADR-021's opt-in `activeParentFilter` stays theirs.
