# ADR-021 — On-Delete Semantics for Generated Relations

**Status:** Accepted
**Date:** 2026-04-14
**Owner:** Doug
**Related:** ADR-005 (Entity Family Base Classes), issue #34 (implementation)

## Context

Entity YAMLs declaring `belongs_to` generate a child-side UUID column and a Drizzle `relations()` helper. That helper is query-builder metadata only — it does not create a Postgres foreign key. The generated column has no `.references()` call and no `ON DELETE` action.

Bug site: `templates/entity/new/clean-lite-ps/entity.ejs.t:24–26`

```ejs
<%_ clpBelongsTo.forEach(rel => { _%>
    <%= rel.camelField %>: uuid('<%= rel.field %>')<%= rel.nullable ? '' : '.notNull()' %>,
<%_ }) _%>
```

The parser (`src/parser/load-entities.ts`) already resolves `foreign_key`, `target`, and `nullable` across the entity graph and validates cross-references. That information is dropped on the floor before the template runs.

Observed consequences from dogfood (handoff writeup, E2E validation):

- Deleting a parent row leaves children behind. Aggregate queries (admin dashboards, usage totals) keep counting bytes and tokens that belong to deleted conversations.
- In the demo entity graph (`conversation → message → message_part`, `conversation → tool_call`, `message → tool_call`), a single `DELETE /conversations/:id` produced 2 orphan messages, 1 orphan tool_call, 1 orphan message_part. Nothing in the framework caught it.
- `soft_delete` complicates the picture. `BaseService.delete()` issues an `UPDATE … SET deleted_at = now()`; Postgres cascade rules never fire for a soft-delete because no DELETE statement is ever issued.

Two decisions are coupled here and must be made together:

1. **How we emit database-level foreign keys** for `belongs_to` relations.
2. **How soft-delete propagates** (or doesn't) through an entity tree when the parent is soft-deleted.

## Decision

### 1. YAML surface — optional `on_delete`

Extend the relationship schema with an optional `on_delete` value, defaulting to `restrict`.

```yaml
relationships:
  - belongs_to: conversation
    foreign_key: conversation_id
    nullable: false
    on_delete: restrict   # cascade | set_null | restrict | no_action
```

| Value       | Emitted Drizzle                                  | Meaning                                                                 |
|-------------|--------------------------------------------------|-------------------------------------------------------------------------|
| `restrict`  | `{ onDelete: 'restrict' }`                       | Parent DELETE fails if children exist. **Default.**                     |
| `cascade`   | `{ onDelete: 'cascade' }`                        | Parent DELETE removes children transactionally.                         |
| `set_null`  | `{ onDelete: 'set null' }`                       | Parent DELETE nulls the FK on children. Requires `nullable: true`.      |
| `no_action` | `{ onDelete: 'no action' }`                      | Deferred check. Rarely useful; documented for completeness.             |

The template emits `.references(() => <parent>.id, { onDelete: '<x>' })` unconditionally whenever the relation is present. When `on_delete` is omitted from YAML, the default `restrict` is applied during schema validation — the template sees an explicit value in every case.

Schema validation (new rule in `src/schema/entity-definition.schema.*`):

- `on_delete: set_null` with `nullable: false` is a parse error. Postgres cannot null a NOT NULL column; the generated migration would fail at apply time and we prefer to fail at validate time.

**Default is `restrict`, not `cascade`.** Restricting is the safe-by-default choice: it forces the developer to think about the tree before deletion succeeds, and it surfaces orphan-producing code paths as loud 500s during development instead of silent data loss in production. Teams that want cascading deletes must opt in per relation.

### 2. Soft-delete cascade — Option A (filter at query time)

When a parent is soft-deleted, children are not modified. Consumers that need to exclude rows whose parent is soft-deleted do so in the query layer via an `EXISTS` subquery.

`BaseRepository` gains a helper (to be implemented in issue #34):

```ts
protected activeParentFilter(parentTable: PgTable, parentFkColumn: PgColumn) {
  return sql`EXISTS (
    SELECT 1 FROM ${parentTable} p
    WHERE p.id = ${this.table}.${parentFkColumn}
      AND p.deleted_at IS NULL
  )`;
}
```

Repositories and aggregate queries opt in to the filter when they need parent-reachability semantics. The default `findAll`/`findById` behavior is unchanged: rows exist until they are soft-deleted themselves.

This is deliberately the least-magic option. Soft-delete is a single-table `UPDATE`; the framework does not reach outside that row. Atomicity and auditability both follow from that rule.

> **Revision, 2026-11-28 (PART-2, `docs/specs/PART-2.md`).** For an *owned* edge (`part_of`, ADR-048 §2) the filter is
> no longer opt-in: a part is in scope exactly when its owner is, so a soft-deleted owner hides its parts from every
> read (the part's own reads and counts, and every hop into it) through one `EXISTS` in the part's scope
> (`ownerScope`). The opt-in stays the rule for `belongs_to`, for the reason this section gives: a referrer can outlive
> what it refers to, and a part cannot. Option A still holds: nothing is written to the parts.

### 3. Interaction between DB foreign keys and soft-delete

This is the subtle one and must be stated explicitly:

**`on_delete` describes hard-delete behavior only.** When a soft-deleted entity is the parent, `BaseService.delete()` issues `UPDATE … SET deleted_at = now()`, not `DELETE`. Postgres cascade rules only fire on actual DELETE statements, so none of the `on_delete` actions apply in the soft-delete case.

Concretely:

- `on_delete: cascade` on `message.conversation_id` **does not** delete or mark messages when a conversation is soft-deleted. Messages are untouched.
- `on_delete: restrict` on `message.conversation_id` **does not** block a conversation from being soft-deleted, even if messages exist. The soft-delete proceeds.
- Hard-delete (e.g. during an admin purge, a test tearDown, or a future `BaseService.hardDelete()` call) is the only time `on_delete` rules fire. At that point `restrict` / `cascade` / `set_null` behave exactly as their Postgres semantics describe.

> **Revision, 2026-12-23 (FAM-1, `docs/specs/FAM-1.md`).** One case needs more than Postgres does. A family child
> (`inherits:`, RFC-0006) is two rows, and a cascade reaches only the child's own. A generated repository's hard delete
> therefore also deletes the base row of every family child its cascade reaches, in the same transaction. Hand-written SQL
> gets the database's half only.

> **Revision, 2026-12-28 (SYNC-DELETE-1, `docs/specs/SYNC-DELETE-1.md`).** A sync now really deletes a synced row that
> has no `soft_delete` when its source deletes the record, so `on_delete` rules fire in normal running: `restrict` and
> `no_action` make that one record fail, and `entity new` warns where a synced entity's references don't say.

Consumers who want "when a conversation is soft-deleted, its messages should not appear in aggregate totals" reach for `activeParentFilter()` in the repository. They do not reach for `on_delete: cascade` — that would be a no-op for the soft-delete path and silent data loss for the hard-delete path.

## Consequences

### Positive

- **No silent orphans.** `restrict`-by-default turns orphan-producing code paths into immediate errors during development. Existing `DELETE /parents/:id` endpoints that worked by accident will return 500 the first time they're called against a parent with children; the fix is one of: delete the children first, change the relation to `cascade`, or soft-delete instead.
- **Clear separation of concerns.** Hard-delete semantics live in the DB. Soft-delete-aware reads live in the repository layer. Neither leaks into the other.
- **Atomic writes preserved.** `BaseService.delete()` remains a single-row `UPDATE`. No cascading writes, no N+1 in tree deletion, no ordering bugs between parent and child soft-deletes.
- **Information is already there.** The parser has `foreign_key`, `target`, and `nullable` resolved. Plumbing `on_delete` is additive — no changes to the analyzer or entity graph.

### Negative

- **Migration-breaking for existing dev databases.** Any dev or staging DB that currently contains orphans will refuse the migration that adds the FK constraint, because Postgres validates existing data when `ALTER TABLE … ADD FOREIGN KEY` is issued. Teams must clean up orphans (or run the migration with `NOT VALID` and backfill, a manual step) before the constraint applies. The issue #34 implementation PR will document the workaround.
- **Endpoints start failing loudly.** `DELETE /conversations/:id` against a conversation with messages will 500 with a Postgres `foreign_key_violation` under the `restrict` default. This is the correct behavior — silent orphaning was the bug — but it will surface as a new class of errors for consumers.
- **Consumers carry the `activeParentFilter()` burden.** Admin aggregates and "list all X reachable from active Y" queries must remember to opt in. This is a known ergonomic tax; the alternative (Option B) is a larger tax paid by the framework.
- **`on_delete: cascade` is a trap for the unwary.** A developer reading the YAML might reasonably expect "cascade" to also handle the soft-delete case. The ADR and the generated YAML comments will call this out; runtime behavior will not.

### Neutral

- `no_action` is supported for completeness but is effectively equivalent to `restrict` for single-statement transactions. Teams that want deferred checks are presumed to know why they want them.

## Alternatives Considered

### Option B — Propagate soft-delete through the tree

When a parent is soft-deleted, `BaseService.delete()` walks the child tables declared in the YAML graph and issues soft-deletes on each. The repository layer stays simple; aggregates "just work" because every row has its own `deleted_at`.

Rejected because:

- **Atomicity breaks.** A single API call produces N `UPDATE` statements across M tables. A partial failure leaves the tree in an inconsistent state. Wrapping in a transaction helps but does not eliminate reasoning costs (retry semantics, deadlocks, performance on wide trees).
- **Framework now knows the entity graph at runtime.** Today, `BaseService` is a per-entity class with no awareness of its position in the graph. Propagation requires injecting graph metadata — either generated into each service, or looked up from a registry. Both are possible; neither is free.
- **Retention divergence becomes impossible.** Some consumers want to soft-delete a conversation but keep the messages queryable for audit. Cascading propagation forecloses that.
- **No concrete use case yet.** The dogfood finding is "aggregates double-count after parent soft-delete." That is solvable with `activeParentFilter()` without touching write semantics.

Flagged as future work. The door is open to revisit if a real retention-divergence requirement appears with genuine teeth.

### Option C — No framework help; consumers write `EXISTS` everywhere

The framework does nothing. Repositories write their own joins when they need parent-reachability.

Rejected as a starting point. `activeParentFilter()` is five lines of helper code and removes the repeated boilerplate from every admin query. Option C is what you get if you ignore the helper; we provide the helper but do not force its use.

### Default `on_delete: cascade`

Emit cascade as the default because "that's what people usually want." Rejected: cascade is the right answer for some relations (message parts follow their message) and catastrophically wrong for others (an audit log that must outlive the user it describes). A cascading default silently encodes one answer. `restrict` makes the absence of an answer loud, which is the behavior we want from a code generator.

## Follow-ups

- **Issue #34** — DONE (2026-04-19). Schema change, template change, and `activeParentFilter()` helper shipped. Unit tests cover all four `on_delete` values and the soft-delete warning comment.
- **Migration guidance doc** — DONE (2026-04-19). Written as a standalone guide at `docs/guides/introducing-fk-constraints.md` (issue #39). Covers orphan-detection SQL + `NOT VALID` two-step migration path.
- **Issue #41** — DONE (2026-04-19). Scaffolder emits a `// WARNING:` comment before any FK column on a soft-delete entity, and `buildCleanLitePsLocals` prints a `console.warn` when a non-restrict `on_delete` is declared on a soft-delete entity.
- **`BaseService.hardDelete()`** — not covered here. Exists as a separate design question: if we ever need a true hard-delete path (admin purge, GDPR erasure), it will interact with `on_delete` in the obvious way. No work implied by this ADR.
- **Revisit Option B** — only if a concrete use case surfaces where single-statement soft-delete is insufficient and `activeParentFilter()` is not a reasonable answer.

## Implementation Notes (2026-04-19)

The following were confirmed during implementation of issue #34:

- **YAML field name confirmed**: `on_delete` (snake_case, four values: `restrict`, `cascade`, `set_null`, `no_action`). The Zod default is `"restrict"` so omitting the key is equivalent to `on_delete: restrict`.
- **Drizzle mapping confirmed**: `set_null` → `'set null'`, `no_action` → `'no action'` (SQL keyword form with space). `restrict` and `cascade` pass through unchanged.
- **`activeParentFilter()` location confirmed**: `runtime/base-classes/base-repository.ts`. Takes `(parentTable: PgTableWithColumns<any>, parentFkColumn: PgColumn): SQL`. Returns an `EXISTS` subquery that excludes rows whose parent has `deleted_at IS NOT NULL`.
- **Warning comment surface (issue #41)**: the entity template emits the warning comment for every `belongs_to` column on any entity with `soft_delete` behavior, regardless of the `on_delete` value. This ensures developers see the caveat even for `restrict` (which is harmless but still surprising for soft-delete parents).
- **Snapshot tests**: template-level (no codegen pipeline needed). Tests in `src/__tests__/clean-lite-ps/entity-fk-template.test.ts`.

> **Revision 2026-09-19 (REL-0 #603, noted by REV-0 #688):** `activeParentFilter()` now takes
> `(parentTable: PgTable, parentFkColumn: PgColumn): SQL` — the `PgTableWithColumns<any>` above went with the `any`
> REL-0 removed from `BaseRepository`, which is now `BaseRepository<TEntity, TTable extends PgTable>`.

> **Revision 2026-12-23 (KEY-1): `set_null`, and deletes that meet.**
> - **A key over several columns** (a reference held to its tenant, or to a `match:` column) is emptied by `SET NULL (<reference>)`,
>   the reference alone. Drizzle can't print the column list, so the schema says plain `set null` and `database.sql` replaces the
>   key after it (DATABASE-1). Every other column of the key must be required. SQLite has no such list: there the reference has a
>   key of its own beside the composite one.
> - **`restrict` and `no_action` can refuse a delete that only passes through.** Deleting a project deletes its members and its boards; a
>   card on a board points at a member. Postgres runs the cascades in the order the keys were created, so with a `restrict`
>   reference from the card half of the orders are refused. `set_null`, or `cascade` on a required reference, goes through in every order.
> - **A refused `restrict` delete is 23001 on Postgres 18,** 23503 before it. Both are the same 409.

## References

- `templates/entity/new/clean-lite-ps/entity.ejs.t` — FK column emission with `.references()`.
- `templates/entity/new/clean-lite-ps/prompt-extension.js` — `processBelongsTo()` (maps `on_delete`) and `buildCleanLitePsLocals()` (console warning).
- `src/schema/entity-definition.schema.ts` — `OnDeleteSchema`, `RelationshipSchema` with `on_delete` field and `set_null`/`nullable` refine rule.
- `runtime/base-classes/base-repository.ts` — `activeParentFilter()` helper.
- `docs/guides/introducing-fk-constraints.md` — migration guide for adding FKs to existing tables.
- Issue #34, Issue #39, Issue #41 — implementation trackers.
