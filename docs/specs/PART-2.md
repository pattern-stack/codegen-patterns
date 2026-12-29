# PART-2 — parts follow their owner's lifecycle on every read

**Status:** built (as below; "as built" notes mark where the build changed the spec). **Follows:** PART-1 (`docs/specs/PART-1.md`, its follow-up "Parts follow a soft-deleted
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
3. the root of a hand-written `db.query.*` (`rootScope.<part>` when this was built; the scoped client since SCOPE-1).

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
  pin, P5), as a family child's is to its base's. So the `EXISTS` does not filter on tenant again. One owner keeps its axis: the
  tenant itself (TEN-2), which is scoped by its own `id` and has no tenant column a key could pin.
- **Emitted only when the owner can drop a row.** That means the owner has `soft_delete`, `user_tracking`, a
  `baseScope` or an `ownerScope`. A part of a tenant-only or unscoped owner emits nothing new. Its manifest, repository
  and SQL are byte-identical to today's, as for `baseScope` (the rule is `isUnscopedConfig` on the owner's scope with
  its tenant axis removed).
- **The same per-call rule as `baseScope`.** Reads pass the lifecycle guards and by-id writes don't
  (`scopeConfigFor`). With no guards, the owner's `softDelete` (and the soft delete at every level below it) is off and
  its user axis stays on. So an `update` or `delete` of a part whose owner is soft-deleted still matches the part, as
  it does for a family child whose base is soft-deleted. *(Not since LAYER-3: a by-id write passes the guards too, and only an
  upsert, a sync and `restore` leave them out.)*
- **One derivation, printed once.** `scopeOfEntity` (`src/emitters/relations/scope.ts`) derives `ownerScope` from the
  part's `part_of`, walking the owner chain. The manifest prints it inside the part's `<TABLE>_SCOPE` constant. *As
  built:* the repository does not print a second copy. Its `behaviors` read `ownerScope: <TABLE>_SCOPE.ownerScope` from
  the manifest, which it already imports for its types. That saves importing every table up the chain, and there is
  nothing to hold equal. `entity-locals.js` gives the template `ownerScopeConst` (the constant's name, or `null`).
  `scopeConstName` moved into `scope.ts` so the hygen side can name the constant.

## What else follows

| What | Today | After |
|---|---|---|
| A part's edge to its owner (`line.workOrder`) | optional when the owner can be soft-deleted (`hopCanDropTarget`) | **never null**: a part that was read has an owner that is read too. This is the exception the family child's edge to its base already makes (`build-graph.ts`, RFC-0006 §3.1). The `owns` column of `RELATIONSHIP_KINDS` carries it, read through `ownsTarget` in `belongsToOptional`, so the manifest and the shapes' `referenceOptional` agree. *As built:* `belongsToOptional(def, rel, sourceScope, targetScope)` takes the relationship, not its key and `nullable:` separately. A hand-written `db.query.*` that skips `rootScope` can still read a part of a soft-deleted owner, whose owner edge then reads `null` (P-7). That is the family child's caveat too. |
| A reference from another entity to a part (`belongs_to: work_order_line`) | required over a NOT NULL key | **optional** when the part has an `ownerScope`. `hopCanDropTarget` counts `ownerScope` as it counts `baseScope`: the line can vanish when its order is soft-deleted. This widens generated types. |
| The owner's edge to its parts (`workOrder.lines`) | a list | unchanged (a list). The hop's `EXISTS` on the owner is redundant there, but kept: the predicate travels with the relation, never with the caller. |
| The soft-delete warning (`entity-locals.js`, "Issue #41", and the comment `entity.ejs.t` prints on the key) | also names a part's implied cascade | names `belongs_to` only (each key-holding entry carries `owns`). A part of a soft-deleted owner now follows it, so the warning's "a soft-deleted owner leaves its parts live" is no longer true. |
| Frontend (`electric` collections) | does not filter soft-deleted rows for any entity | unchanged, out of scope (it filters no entity's `deleted_at` today). |

## Decisions (the PM, 2026-11-28; put to Doug)

1. **The owner's user axis hides its parts too.** A part of a `user_tracking` owner is readable only by those who can
   read the owner. It follows from "in scope exactly when its owner is", the recursion gives it for free, and it closes
   a read path that leaked.
2. **Refusing a part's create under a soft-deleted owner is a follow-up**, recorded in PART-1. Today the key accepts
   it, the create returns the row, and the part reads as missing until the owner is restored. *Done 2026-12-23
   (USER-1): `BaseRepository.assertFollowedReadable` refuses it with a 422, as it does a part put under another user's
   owner; and, since LAYER-3, a live part moved under a deleted one.*
3. **The wider reference types are accepted.** A reference to a part of a soft-delete owner is optional, the rule
   every soft-delete target already follows. No fixture had such a reference.

## Fixtures and gates (as built)

- **Scaffold (Postgres, `test/scaffold/`):**
  - `work_order` gains `soft_delete`;
  - `work_order_line_note` (`part_of: work_order_line`, `inverse: notes`) is the chain.

  `parts.test.ts` gains three tests:
  - **P-6:** soft-deleting the owner through its generated repository writes nothing to the line, but hides the line
    from its repository's `findById`, `list` and `count`, and hides the note two levels down. A restore brings both back.
  - **P-7:** a hop into a part drops it. A hand-written `db.query.work_order_line_notes` with `with: { workOrderLine }`
    and no root scope reads the note, with its line `null`, while the order is soft-deleted.
  - **P-8:** a by-id `update` of a line of a soft-deleted order still matches. *(Not since LAYER-3: it finds no row.)*

  After the review:
  - P-8 covers the delete too;
  - **P-9:** `findByIds` and a declarative finder (`queries: - by: [vendor_id]` on the line) drop the part;
  - **P-10:** a third entity's include (`inspection.workOrderLine`) reads `null`, and the inspection itself stays;
  - **P-11:** the owner's detailed read nests lines → notes;
  - **P-12:** a `user_tracking` owner (`checklist`, also `soft_delete`) hides its part (`checklist_item`, a family base)
    and the part's family child (`checklist_photo`) from another user, and its soft delete hides both.

  P-1 to P-5 stay.
- **Unit:**
  - `scope-filters.spec.ts` (`ownerScope`): the `EXISTS` (owner id = part key, owner's soft delete); on an aliased root
    (`"d0"`); nested for a chain; the owner's user axis on the owner table; no `EXISTS` when the owner's guards resolve
    to nothing; `withoutLifecycle` at every level.
  - `build-graph.test.ts` (PART-2): the derived `ownerScope` and its nesting; nothing for a tenant-only or unscoped
    owner; the owner's tenant axis left out; a part's owner edge never optional; a reference to a part optional; the
    manifest's literal.
- **Goldens:** none moved, in the build or the review fix. The baseline's parts have unscoped owners, and no golden
  holds a `baseScope`: the only soft-delete family base is the scaffold's `communication_part`, which runs in the
  integration suite and has no golden.
- **Checks:**
  - typecheck;
  - `test-unit` (the 4 known server-host failures only);
  - `test-baseline`;
  - `test-integration` (Postgres, with the Hono parity gate);
  - `test-smoke-capability`;
  - `test-smoke-pattern-stack`.

## Review fixes (as built)

- **A family base that is a part passes its owner's scope on to its children.** Validation accepts a part that is a
  family base (`entity validate` on the scaffold set, `checklist_item`). `baseScope` was built by hand from the base's
  own `soft_delete` / `user_tracking`, so the base's `ownerScope` never reached the child. A child of such a base read
  its row while the owner was soft-deleted, and its never-null base edge read `null`. Now `baseScope` carries the base's
  whole scope, `{ table, scope }`, with its tenant axis off, as `ownerScope` does (`{ table, key, scope }`). The
  runtime has one predicate for both, `followedRowPredicate`. The case falls out with no rule of its own, and the
  repository reads `baseScope` from the manifest constant too (`followedScopes` in `entity-locals.js`; `familyReads`
  no longer builds one).
- `scopeConfigFor` builds the declared scope once and turns the lifecycle off in one place:
  `guards ? cfg : withoutLifecycle(cfg)`.
- `scopeConstName` is exported from `scope.ts` only. `relations/index.ts` points there, and the re-export in
  `emit-manifest.ts` is gone.
- `entityScope` throws for a part given no owner, as it does for a child given no base.

## Known limits

- *(Closed by LAYER-3, 2026-12-23: an update and a delete match the rows a read returns, so both are a 404 with no event.)*
  **A part of a soft-deleted owner can be written but not read.** `PATCH` and `DELETE` by id match it (the lifecycle
  guards are a read's, as for a family child of a soft-deleted base), while `GET` answers 404. The service's
  `readBeforeUpdate` reads it as `null`, so an update of such a part emits no change event. That's by design for now,
  and recorded as a follow-up beside refusing the create.
- **`upsertByNaturalKey`'s conflict guard checks only the user axis**, not `baseScope` or `ownerScope`
  (`repository.ejs.t`, the `onConflictDoUpdate` `setWhere`). This was already the case before PART-2 and is recorded
  as a follow-up. *Closed 2026-12-23 (USER-1): the conflict carries the entity's whole scope, lifecycle off.*
- **The SQLite target gets none of this.** Its row emits storage only (the table module, the DDL, the schema barrel):
  no repository and no relations manifest, so there is no scope to carry.

## Not in this PR

- Refusing a part's create under a soft-deleted owner (open question 2; done in USER-1).
- The frontend's soft-delete filtering, for any entity.
- `belongs_to` referrers. ADR-021's opt-in `activeParentFilter` stays theirs.
