# KEY-1: a row can only point at a row in its own tenant

**Status:** built; `database.sql` is DATABASE-1's. **Issues:** #787 (composite keys), #868 (the tenant column is NOT NULL by default).
**Revises:** ADR-042 (§3, §7), RFC-0006 (M1, M2, M4, R10), PART-1 (the tenant pin, P8). **Sits on:** IDENT-1, then DDL-1. **Above it:** SYNC-1.

## Problem

- `POST /line-items { orderId }` accepts another tenant's order. The foreign key proves the order exists, not whose it is, and an update can
  move a row under another tenant's parent. Only a part's key is held to its tenant (PART-1).
- `match:` can only derive a column. It can't say "a note about customer X names only orders of X", when the note already has `customer_id`.
- `on_delete: set_null` is refused with `match:`, and holding the tenant would bring the same trouble to most optional references.
- A table every tenant reads can hold one tenant's id unnoticed. A matched key's refusal names the kind of another tenant's document (probe 5).

## The YAML

```yaml
# note.yaml
entity: { name: note, plural: notes }
tenant_scoped: true
relationships:
  author:   { type: belongs_to, target: member, foreign_key: author_id }                                                   # held to this row's tenant
  customer: { type: belongs_to, target: customer, foreign_key: customer_id, on_delete: cascade }
  order:    { type: belongs_to, target: order, foreign_key: order_id, nullable: true, on_delete: set_null, match: [customer_id] }
  source:   { type: belongs_to, target: note, foreign_key: source_id, nullable: true, cross_tenant: true }
```

- **A reference between two `tenant_scoped` entities is held to the tenant.** The author writes nothing. `belongs_to`, a role with
  `cardinality: one` and `part_of` follow one rule. A tenant's row that points at a shared table keeps its single key.
- **`cross_tenant: true` is the only way out, with two uses:** a tenant's row that may point outside its tenant, and a shared row (its entity is not
  `tenant_scoped`) that points into one. A shared row without it is refused. Reads still filter by tenant, so such an include can be null, and its type says so. On a target that has the
  tenant's column without being `tenant_scoped` (a membership) nothing is held by itself: there it says the reference may cross, and ends the warning (see "What is refused").
  Such a target is read whole, whoever's it is.
- **The tenant column is NOT NULL.** An entity with rows that belong to no tenant says `tenant_scoped: { nullable: true }`.
- **`match:` can name a column the row already has:** a declared field, another relationship's key (above), one key shared by two relationships (a
  line's `section` and `quote`, both `match: [document_id]`), or its tenant column.
- **A target can hold the tenant without being `tenant_scoped`,** as a membership holds its workspace. The author says so: `match: { tenant_id: workspace_id }` on the reference to `membership`.
- **`on_delete: set_null` empties the reference alone.** Every other column of the key must then be required.

## What is printed (Postgres)

```ts
    authorId: uuid('author_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    orderId: uuid('order_id'),
    sourceId: uuid('source_id').references((): AnyPgColumn => notes.id, { onDelete: 'restrict' }),
    tenantId: uuid('tenant_id').notNull(),
  },
  (tCols): PgTableExtraConfigValue[] => [
    foreignKey({
      name: 'notes_author_fk',
      columns: [tCols.authorId, tCols.tenantId],
      foreignColumns: [members.id, members.tenantId],
    }).onDelete('restrict'),
    // set null: database.sql, applied after the schema, makes this empty order_id alone
    foreignKey({
      name: 'notes_order_customer_id_tenant_id_fk',
      columns: [tCols.orderId, tCols.customerId, tCols.tenantId],
      foreignColumns: [orders.id, orders.customerId, orders.tenantId],
    }).onDelete('set null'),
```

Each parent gains the unique its key points at, `unique('members_id_tenant_id_uniq')` over `id, tenant_id`: one more index per such table.
And in `<generated>/database.sql`, for each `set_null` key with more than one column:

```sql
-- note.order
DO $$ BEGIN
  IF (NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('"notes"') AND conname = 'notes_order_customer_id_tenant_id_fk' AND replace(pg_get_constraintdef(oid), ' NOT VALID', '') = format('FOREIGN KEY (%I, %I, %I) REFERENCES %s(%I, %I, %I) ON DELETE SET NULL', 'order_id', 'customer_id', 'tenant_id', to_regclass('"orders"'), 'id', 'customer_id', 'tenant_id'))) IS NOT TRUE
  THEN ALTER TABLE "notes" DROP CONSTRAINT "notes_order_customer_id_tenant_id_fk", ADD CONSTRAINT "notes_order_customer_id_tenant_id_fk" FOREIGN KEY ("order_id", "customer_id", "tenant_id") REFERENCES "orders" ("id", "customer_id", "tenant_id") ON DELETE SET NULL ("order_id") NOT VALID; END IF;
END $$;
```

It asks whether the key is still the plain one Drizzle printed. A second step validates it. DATABASE-1 has the file, its command and its check, which compares every key a reference or a part holds, not only these.

## What the probes showed (Postgres 16.13, 17.11 and 18.7, drizzle-orm and drizzle-kit 1.0.0-rc.4, SQLite 3.51)

1. **Plain `SET NULL` clears every column of the key.** drizzle-kit can't print `SET NULL (order_id)`, but reads it back as plain SET NULL, and so does Atlas. So the
   schema declares the plain form and the file above replaces it.
2. **The file holds.** With rows in the tables, by `push` and by `generate` + `migrate`: apply, then the next diff is empty, also after a column is added. `set_null` to
   `restrict` and back re-creates the plain key, which the check then names. Applying twice does nothing. At 3 million rows replacing a key in one go blocked everyone for
   0.3 s; `NOT VALID` took 3 ms and `VALIDATE` ran 0.35 s beside them, if each statement commits alone, as `psql -f` does.
3. **A skipped file is loud.** With a NOT NULL column beside the reference, the parent's delete is refused (23502), by `push`, by `migrate` and in all 120 key orders,
   and the check names the key. With none it is silent: the row loses its customer too. That refusal is a 500 (it isn't the caller's mistake), and its log line names the file and the command.
4. **A column beside the reference that a delete empties is a dead end.** With `customer` as `set_null` too, deleting a customer cleared the note's `customer_id` first. Postgres then looked for notes with that
   order *and* that customer, found none, and left `order_id` pointing at nothing. With a CHECK (a set reference needs the column) the customer could never be deleted: 54 of 54. `cascade` or `restrict` on `customer` works.
5. **A composite refusal reads the same for another tenant's row and for no row.** Today's derived `match:` doesn't get that far: an unknown id derives a NULL, and another tenant's parent is refused naming its kind.
6. **A composite key in a cycle turns both tables into `any`** (TS7022): a self-reference (`region.parent_region`), or two entities that refer to each other. An annotated return type on the callback cures it.
7. **Postgres 18 answers a refused `restrict` delete with 23001,** not 23503, and new words. The reader knows neither, so today's 409 is a 500 there.

## The columns of a composite key

One relationship is one key: the reference, the matched columns, the tenant, in that order. Postgres skips a key with a NULL in it, so:

| The column beside the reference | What is printed |
|---|---|
| can't be NULL | the key, nothing more |
| can be NULL (a matched or derived column, or a `nullable: true` tenant) | the key, and one CHECK per column, `notes_order_id_needs_customer_id_match_check`: a set reference needs it. Refused with `set_null` (probe 3), with a required reference (such a row could never be written), and when the column's own relationship is `set_null` (probe 4) |

- So a row with no tenant can't use a held reference, not even to a parent with no tenant, unless it says `cross_tenant: true`. This replaces P8: a part's key is required.
- **`match:` on a column the row has** is written by the caller, stays in the DTOs, and must have the target column's SQL type (today's discriminator
  rule). Its target may be nullable: a `task_placement`'s `(move_id, column_id)` can be held to its `task_move`'s `(id, to_column_id)`, though a move off the
  board has none. A *derived* column still needs a NOT NULL target.
- **`match:` is for a target column that can't change:** while any row matches it, derived or held, Postgres refuses to change it on the target (23503, a 409). While a note about X holds an order, the order can't change customer until the reference is
  emptied. **For a synced parent that blocks the sync:** the outside system moves the order, the update is refused on every run, and nobody empties the note. There is no `on_update` key.
- **On a family child, `match:` on its base's column is not built** (see "Left out"): put the relationship on the base.
- **SQLite** has no `SET NULL (column)` and no file. There a `set_null` key is two, with no copy either: `order_id → orders(id) ON DELETE SET NULL` beside the composite one with
  `NO ACTION`. It works whichever comes first; on Postgres it doesn't (both tried). The fact is one for both databases, a key with its `clears`; SQLite's two renderers read it through `src/targets/sqlite/keys.ts`.

## Deletes that meet

Deleting a project deletes its members and its boards; a card on a board points at a member. Every order of creating the keys was tried. With `member` as `restrict` (the default) or
`no_action`, half are refused: the members went first. With `set_null`, or a required `cascade`, all go through, and nothing is left behind.

- **A required reference can't be emptied, so it says `on_delete: cascade`** if the row means nothing without its parent, or becomes optional. Otherwise the caller deletes the cards first.
- The author guide says so beside `on_delete:`. A warning when generating needs the cascade paths FAM-1 derives, so it is a follow-up.

## Deleting a whole tenant

Nothing outside a tenant can point into it, except a `cross_tenant` reference and a junction's row, so its rows can go together. **Recommended: one statement that deletes from every table, a CTE for each.** It goes through whatever each key's
`on_delete`, cycles and self-references included, because Postgres checks the keys when the statement ends (tried on 14 tenant tables, on Postgres 16, 17 and 18; the other tenant kept every row). One DELETE per table can be refused,
whichever goes first.
- A `cross_tenant: restrict` row in another tenant still refuses it, by name: clear those first. Junctions have no tenant column, so their rows are deleted through an end.
- It needs an index on each reference. With 10,000 orders and 50,000 lines, deleting 100 of the orders took 126 to 131 ms with none, and 1.4 ms with one on the reference (1.5 to 2.0 ms for a key that carries the tenant). REF-1 has the measurements.
- A frozen version goes with the rest: the freeze is the repository's rule (VERSION-1), and this is the database's own delete.
- **What the keys don't reach:** events, bridge deliveries, the sync audit and job runs hold the tenant as plain text with no key, and stored files don't hold it at all. "Everything of it" needs those deleted by tenant id too.
- *Not a cascade from the tenant's own table.* It works in every key order too, but it needs #792's key on every table, a family child's included, and it makes deleting one workspace row erase everything, by accident as easily as on purpose.

This slice doesn't generate the statement. Codegen knows every tenant table and link, so it can, later, as one operation.

## `<generated>/database.sql`: one file, one check, for everything Drizzle can't print

Its own spec: **[DATABASE-1](DATABASE-1.md)**. These keys are its first owner; SYNC-1 adds its publication.

## The tenant column is NOT NULL (#868): what the evidence says

It supports the default. The recorded reason for nullable, no backfill when the column is added to a full table, is about upgrades. The other, rows that belong to no
tenant, is real and rare: no tenant ever sees them, only tests write one here, and `@pattern-stack/jobs` already refuses a null tenant because keys then "check nothing".

- **One owner:** `tenantColumnNullable` (`src/schema/tenancy.ts`), read by the column's text, `deriveTableColumns`, IDENT-1's rule and R10. A family base need not
  declare the column any more. A declared tenant field must say `required: true` or `nullable: true`.
- **A write with no tenant is refused by name:** `stampTenant` throws `TenantRequiredError` ("NoteRepository: this write names no tenant, and notes.tenant_id is
  required. Run it inside withTenantScope(tenantId, fn), or declare `tenant_scoped: { nullable: true }` if some rows belong to no tenant."), not a 23502. A
  job under `SYSTEM_TENANT` meets it, and so does an explicit `null`. It reads `tenantNullable: true`, printed in the repository's `behaviors` only when it holds. Reads don't change.
  A request whose sign-in says `tenantId: null` is answered 400 `workspace_required` (28 December; it was a 500).

## The facts, and who owns each

| Fact | Owner |
|---|---|
| Which columns a key carries beside `id` | `keyPairsOf(rel, { own, target })` (`src/schema/parts.ts`): the `match:` pairs, then `[own, target]` when both sides are scoped and nothing says `cross_tenant` |
| Each side's tenant column | `memberTenantColumn`. Two names are one tenant: every scoped read already compares both to the same requester |
| An entity's keys: their names, what `set_null` empties, the columns a CHECK needs | `deriveEntityKeys` (`src/derived/constraints/keys.ts`), read by the constraint block, the validator and, over the whole set, `deriveProjectKeys` (DATABASE-1's steps). `ForeignKeyFact` gains `clears`. A family child's two keys are `familyKeys`, beside it |
| The parent's `unique(id, …)` | `matchReferrers`: every referrer's keys, itself included. A held parent is rendered with its referrer, as a part's owner is |
| Whether an include can be null | `belongsToOptional`: also when the relationship is `cross_tenant` onto a `tenant_scoped` target. One that isn't is read whole |

**Names.** `<table>_<relationship>_fk` when only the tenant is beside the reference. With a `match:` every column beside it is in the name, the tenant too, and the target's where it is called something else: `notes_order_customer_id_tenant_id_fk` (the columns as
8 hex when that doesn't fit). The reference's own column is in it when it isn't `<relationship>_id`: `notes_order_placed_order_id_fk`, and for a role, whose default column has its target in it, `calls_host_host_member_id_fk`. **A key whose columns change must be a new key:** drizzle-kit drops a key whose name is gone before it drops a unique, and alters one that kept its name after. Under one name, adding `match:` to a held reference dropped the parent's old
unique first, which Postgres refuses while the key needs it, so neither a push nor a migration ever went through. A reference that moves to another `foreign_key:` has it from the other end: the old column's drop takes the key along, and the drop of the
key after that fails. `key-upgrade.test.ts` holds both, by push and by migration. *Left:* a relationship that gets another `target:` under the same name has the same trouble if nothing else
points at the old target; rename the relationship too, or drop the key by hand first. So has a tenant column that gets another name, on either side: without a `match:` the
key's name doesn't say it, while the parent's unique does. Rename the column by hand, and `codegen project database --push` renames the unique (DATABASE-1, with a test); in a migration, answer "rename" for it (not tried). A tenant column that is replaced and not renamed: drop the key by hand first. So has a change between two sets of columns that read the same joined by `_`: `{ region: zone }`
and `[region, zone]`, or `match: [customer_id]` with `cross_tenant: true` and `foreign_key: customer_id` with no `match:`. Only the 8 hex tell those apart. The same test takes 0.37's keys to these, by push and by migration, and a migration over a bad row changes nothing. For a CHECK it is `<table>_<key column>_needs_<column>_match_check` (the column as 8 hex when that doesn't fit): `push` doesn't notice a changed CHECK text, so each column has its own. Over 63 bytes is today's error: shorten the name with
`entity.table:`, or rename the relationship. The parent's unique is `<table>_id_<columns>_uniq`, which a referrer could push over and its author can't rename. It never refuses a row
(`id` is the primary key), so only when that exact name doesn't fit is it `<table>_id_<8 hex of the columns>_uniq`. A test holds a 63-byte name to its full form and a 64-byte one to the short.

## Writes and answers

- **Nothing new is filled, and hand-written SQL needs nothing new.** A *derived* column is copied from the parent **in the row's own tenant** when the key carries one (`where id = … and tenant_id = …`; a `cross_tenant` reference has no such filter).
  Postgres checks a unique and a CHECK before the foreign key, so a value copied from another tenant's row would show in which of them refuses. When no parent answers, another tenant's included, the fill falls back to any value of the
  column's type (a table keyed by type). No parent has that pair, so a key refuses the row and the value is never stored. An enum has no unused value, so its fallback is its first choice: a unique over the column can then answer 409 about
  that choice, the same for every id that names no row of the tenant.
  A derived column a CHECK holds brings its own fallback (`anyValue`), so the key refuses the row and not the CHECK. The custom field tables' keys are in `deriveProjectKeys` with the entities'.
- **`runtime/db-constraint-errors.ts`:** a 23503 on a reference names its first column only: a generated reference always starts with it (a test asserts it). The number of parts in the key decides, not of readable names, so a column whose name
  can't be read never brings the tenant's value into the message. A row still referenced, 23503 or Postgres 18's 23001, is a 409 with empty
  `fields`: the caller sent none of those columns. A reference sent without its matched column is a 422, "orderId needs customerId".
  A PATCH that changes only a matched column is answered about the reference, which the caller didn't send: `{ customerId }` alone, on a note that holds an order, says "orderId does not name an orders row it may point to". It is their own row.

```json
{ "statusCode": 422, "error": "Unprocessable Entity", "code": "foreign_key_violation", "fields": "orderId", "constraint": "notes_order_customer_id_tenant_id_fk",
  "message": "orderId does not name an orders row it may point to (constraint notes_order_customer_id_tenant_id_fk)." }
```

  Another tenant's id and a made-up one get the same answer. A single-column key keeps today's words. There is no check before the write: the database is the one judge, for jobs, upserts and SQL too.

- **An update can make a new row that points at its row wait.** The parent's `unique(id, customer_id, tenant_id)` makes the customer and the tenant key columns of an order. With events on, an update that names one of them, even with the value it has, holds the order
  so that a new note about it waits; without events only a real change of one does. The wait ends with the update's transaction: the note then goes in, or is refused if the order went to another customer. An update that names neither makes no note wait, so send only what changed and keep such a transaction short.

## The index a parent's delete uses

Every reference has an index on its own column, unless its field says `index: false`: which index, when something else
already serves, and the measurements are in `REF-1.md`.

## Loading many rows onto tables without statistics

The check reads the parent by id and tenant. Any index that starts with the tenant can serve it too, and without statistics Postgres can take that one and read the tenant's rows for every check. Two causes (Postgres 16; the first also seen on 17 and 18):

1. **A kept plan.** Up to about 2,000 parents every such index costs the same as the right one. Postgres keeps the plan of the 6th check for as long as the connection lives, and the parent grows. 40 batches of 1,000 parents and 1,750 children on one
   connection had read 1.3 billion rows when stopped at the 39th, against 70,000 for all of them with a key on the id alone. A connection opened after the parents are loaded plans well.
2. **A wrong guess.** A `match:` key with an index of the author's on the matched column: "this customer's orders" is taken for one row, at any size. 20,000 orders of one customer: 350 million rows read, also when no plan is kept.

`ANALYZE` of the parents ends both (0.1 s at 40,000 rows). When each batch commits, autovacuum does it, with its default settings up to about a minute in: the first cause ended after 51 and 61 s, at 28,000 and 33,000 parents, the second as soon as autovacuum came. In one transaction it can't (stopped at 150 s, 53 batches); with `ANALYZE` after
the first 1,000 parents, inside the transaction, 80 batches took 4 to 6 s for either cause. After `ANALYZE` on a table of a handful
of rows Postgres reads that small table whole and keeps doing so, with any key.

**The same holds for** the lookup that fills a derived column, which asks for the parent by id and tenant too, and for a family's base, which each child row checks twice (its kind and its tenant).

**The indexes stay as they are.** `unique(tenant_id, id)` in place of the plain tenant index and `unique(id, tenant_id)` was tried: a per-tenant unique or an `indexes:` entry on the parent is the same trap, and a push over a database with the old
layout fails, because the foreign keys need the old unique. `plan_cache_mode = force_custom_plan` ends the first cause only, and set on a database it would change how every app on it plans. `key-check-load.test.ts` holds both causes and the cure.

## What is refused

Each message starts with the entity and the relationship or key.

| Found | Message |
|---|---|
| a shared entity's reference into a tenant, a field's `foreign_key:` included | 'product' is not tenant_scoped and 'customer' is, so a row every tenant reads would name one tenant's customer: make 'product' tenant_scoped, or write `cross_tenant: true` (on a field: make it tenant_scoped and declare a belongs_to, or declare one with `cross_tenant: true`; on a custom-field value table: the first way only) |
| the same, on a link (PART-3): one refusal for all its ends | 'employment' links 'contact' and 'company', whose rows are a tenant's, and its own rows are not: every tenant that can list it sees which rows belong together. Write `tenant_scoped: true` on 'employment'. If every tenant is meant to see that, write `cross_tenant: true` on its relationships 'contact' and 'company' instead |
| `cross_tenant`, the target is not scoped and has no tenant column either. Accepted on a second key onto the tenant itself, or onto a part of it: only the write asks there (REF-2) | 'product' is not tenant_scoped, so there is no tenant to cross: remove it |
| `cross_tenant` on `has_many` / `has_one`; on `part_of`; `false` | this side holds no key: write it on the belongs_to in 'note'; a part lives in its owner's tenant: remove it; the default: leave it out |
| `cross_tenant` with `on_delete: cascade`, on a tenant's row or a shared one | one tenant's delete would take another tenant's rows with it, or a row every tenant reads: write `on_delete: restrict`, or `set_null` with `nullable: true` |
| `nullable: true` tenant, a required held reference | a row with no tenant could never have an 'author', which is required: remove `nullable: true` from tenant_scoped, make 'author' nullable, or write `cross_tenant: true` |
| `set_null`, and a column beside the reference that can be NULL | 'customer_id' can be NULL, and a delete could then leave 'order_id' pointing at nothing: make 'customer_id' required, or use restrict, no_action or cascade on 'order' |
| a matched column whose own relationship is `set_null` | 'customer' is on_delete: set_null, but 'order' matches on customer_id, so a customer could never be deleted while a note holds one of its orders. Write `on_delete: cascade` on 'customer' (the note goes with it) or `restrict` (the delete is refused by name), or remove `match:` from 'order' |
| `tenant_scoped: { nullable }` and a declared column; a declared one that says neither | 'workspace_id' is declared under fields:, so write `nullable: true` there; it says neither `required: true` nor `nullable: true`: write `required: true`, unless some rows belong to no tenant |
| the tenant column in `match:`, onto a scoped target (a scoped target of the tenant column's own key is `validateTenancy`'s to refuse, TEN-2) | the key is already held to the tenant: remove 'tenant_id' |
| a derived column from a nullable target | the copy could be NULL too: declare 'column_id' under fields: and send it with the row |
| a matched column that is on the base | not built: 'site_id' is on the base 'asset', and the key would need it on 'vehicle' too. Put the relationship on 'asset', or check it where the row is written |
| a field's `foreign_key: orders.id` between two scoped entities, with no `belongs_to` on it; a `has_many` / `has_one` over a column that no reference holds | not held to the tenant: declare the belongs_to on 'note', with `foreign_key: order_id` |

**Warned about:** a reference to an entity that has the tenant's column without being `tenant_scoped`, when neither `match:` nor `cross_tenant: true` says which it is. The warning prints a line that is accepted as it stands, with what the reference matches already: for a to-one role "declare it as a
belongs_to" (a role takes no `match:`), for a tenant that can be NULL also a nullable reference and no `set_null` on it or on the tenant's relationship, and for a tenant column that is no uuid no line but "make it 'type: uuid'".

**What the shared-row rule catches in this repo:** `meeting_transcript → meeting` and `communication_note → communication` (five fixture sets), and `contact` and
`opportunity → account` in the relations golden. The first two hold one tenant's content and don't say so; they get `tenant_scoped`. The golden is there to show an unscoped source,
so it says `cross_tenant: true`. Of the starters it caught one, `examples/eav`: `field_value` had no tenant and names a `field_definition` that has one. It says
`tenant_scoped` now, and `starters-validate.test.ts` runs every starter through the rules. A custom-field value table is never offered `cross_tenant: true`: a value is in its definition's tenant.

**Other readers of a key.** The relation graph, shapes and the frontend graph join on `id`, which stays right; only `optional` changes. Studio's graph JSON carries `crossTenant`; its form doesn't offer it.
IDENT-1's resolvers find a parent in the row's own tenant, so they agree, and the local parent key it leaves open is now held. **Junctions are not covered:** a junction has no tenant column, and the
database accepts one across tenants. LINK-1 (#704) refuses it in the repository. When a link becomes an ordinary part (ADR-048 step 5), this rule holds both ends.

## A shared row takes no tenant's rows (added 28 Dec 2026)

A tenant's row onto a shared table keeps its single key, so the key says nothing of whose rows a delete takes. `vendor` is every tenant's, `price_line` is a tenant's with `belongs_to: vendor`,
`on_delete: cascade`: a person of one tenant deletes a vendor, and every tenant's price lines under it were gone, with no error. 0.37.1 did it too.

**The rule** (`src/parser/validate-shared-deletes.ts`, one message for the whole model): `entity new` and `entity validate` refuse an entity that is no tenant's and that a way in or the commands table really deletes, when a
cascade takes a tenant's rows, however far down: through a second shared row, a part, a family's base or kind, a role, a link written as an entity. Ways out: `restrict`, `set_null`, `soft_delete`, `generate: { writes: false }`.

- **A warning, not a refusal,** where the delete empties the reference in every tenant (`set_null`, or the value of a custom field that points there).
- **Which ways are open** is what the rule on custom-field definitions reads (`waysOpen`, `aWayInRemoves`), so `api: false` alone still leaves the commands table, whatever the target. Whether anybody is granted the permission isn't asked: a grant is config, and it can change.
- **Not refused:** what only the app's own code deletes, so identity's `user` as it ships may take an author's rows with it. The tenant's own row and its parts. A tenant's family child with the cascading key of its own: its repository
  refuses that delete (FAM-1). One person's row (`user_tracking`): only who can read it can point at it (REF-2), its user or a
  requester whose scope reaches past their own rows (an organization's admin), so its delete takes rows one of them chose to point there, not every tenant's. Where a shared row goes with it that anybody can point at, it is refused.
- **A sync that deletes the row** has its own warning (SYNC-DELETE-1). Where a person can delete it too, only the refusal is said, and it names both.
- The two rules share the walk (`src/parser/tenant-rows.ts`). Nothing changes at run time.

## Tests, each able to fail on its own subject

- **Facts, refusals, text:** one test per row of the tables above; both databases; `entity new` in either order gives the same bytes. **Types:** the smoke app gains a self-reference
  and a two-entity cycle, with a `@ts-expect-error` that fails if a row becomes `any`. **Goldens:** the baseline has no reference between two scoped entities, so the four above join it, and `database.sql`.
- **Real Postgres** (`test/scaffold/tests/tenant-keys.test.ts`, generated code):
  - another tenant's parent is refused on insert and update, for a `belongs_to`, a role, a family child and a raw insert; `cross_tenant` stores it and reads null; over HTTP, on Nest and
    Hono, it and a made-up id are both a 422, with bodies that differ only in the id; `set_null` empties the reference and nothing else, for a tenant, another key and a shared key;
  - **two cascades meet:** the project above, with its keys created in both orders; nothing is left behind;
  - a note refuses an order of another customer (422) and an order with no customer ("orderId needs customerId"), a line a quote from another document, a reference to a membership of another workspace;
  - a write with no tenant throws `TenantRequiredError`; with `nullable: true` it is stored, and a held reference on it is refused.
- **With events** (`service-events.test.ts`, real Postgres): another tenant's parent leaves neither row nor event, on create, update and both ends of an upsert; and six cases on which update of an order a new note about it waits for.
- **The file:** DATABASE-1's tests. **SQLite:** the two-key form through both key orders.
- **Fixtures that change:** the references of `region` and `site` become `cross_tenant`, since `relation-scope.test.ts` proves reads are scoped even when a key points across. Entities whose tests
  write rows with no tenant say `nullable: true`, and `org_lead`, which said neither. IDENT-1's I-4 moves to an entity whose reference is optional.

## The order of the build

Every commit leaves the generator working, is useful alone and carries its own docs. 1. The tenant column's default (#868). 2. The key: `deriveEntityKeys`, references held by default, `cross_tenant`, the refusals that decide whether a key is held.
3. DATABASE-1: the file, its command, the boot line, and `set_null` on a held reference. SYNC-1 sits on this one. 4. The answers. 5. `match:` on a column the row has. 6. The other refusals. 7. Docs and skills.

**An upgrading app** (in the changelog): first find rows that already point across (join child to parent where the tenants differ), rows with no tenant, and, where an entity says `nullable: true`, rows with a reference and no tenant; and fix them. One bad row makes the upgrade fail half way: `drizzle-kit push` drops every old key before
it adds the new ones and is no transaction (tried: 5 keys and a CHECK before, none after), so fix the row and push again at once. `drizzle-kit generate` plus `migrate` is one transaction (tried: a row that points across fails it, and the old key and nullable
column are as they were). Then regenerate,
migrate, and run `codegen project database --apply`. `codegen project database --push` is for a development database: it looks for such rows itself first, and answers drizzle-kit's "rename or create" for codegen's own keys. On large tables plan it: the migration adds a unique to every parent and checks every key while it holds their locks. An existing SQLite database gets none of
the new keys, because its file only creates tables that are missing.

## Calls taken, with the alternative

1. **`set_null` needs a file applied after the schema.** The alternative keeps a copy of the tenant and each matched column on the key: no file, but a stored copy per column, which hand-written SQL must
   fill too (tried, it works). 2. **`set_null` beside a column that can be NULL is refused.** Two keys, one without that column, would hold it with no copy (tried, right in every order); no model needs it yet.
3. **A shared row that points into a tenant is refused,** not warned about.
4. **A row with no tenant can't use a held reference.** A generated `coalesce(tenant_id, <nil uuid>)` on both sides would hold those too (tried, it works).
5. **A 23503 names only the reference,** for every composite key. 6. **A declared tenant field must say `required` or `nullable`.**
7. **`cross_tenant` never cascades.** The cost: in an entity some of whose rows belong to no tenant, a required reference has to say `cross_tenant`, so no such row can go with its parent.

**Left out:** a reference to an entity that knows no tenant (`user`): nothing can hold it. A family child's `match:` on its base's column: the child would carry the column, both of the pair's writes would fill it, and it could only move together
with its reference in one statement (a CTE does that; tried). A foreign key from the tenant column to the tenant's own table (#792). Row-level security (ADR-042 §7). A unique's `fields` still lists the tenant column, as DDL-1 states.
**Not held either, by nature or for now:** both ends of a `relationship:` table and of a junction (neither has a tenant column); a `foreign_key:` on a relationship's or a junction's own field; an EAV value table's `entity_id`; an `entity_ref` field, which
names its table in a value. The caller of those checks the tenant itself. **Inside one tenant, a reference to another *user's* row is refused at the write** (REF-2), unless the writer can read that row. A row that already names one
keeps it. `match: [user_id]` on the reference also forbids it for a writer who can read both.
**Follow-up:** A *shared* row that points at a membership gets no warning, and `cross_tenant: true` is refused there.
A warning for `set_null` on the *parent's* own tenant column: a delete empties it, and a held row that points at that parent refuses the delete with a 409 that names it, unless its own tenant column cascades from the same
delete. It needs both entities' tenant relationships at once; the author guide says it beside `set_null`.

**Docs to update:** `yaml-reference.md`, the entity JSON schema, `CHANGELOG.md`, `CONSUMER-SETUP.md` (the file), a dated ADR-042 note, RFC-0006, PART-1 (P8), ADR-021 (`set_null`, deletes that meet), the
jobs skill (`SYSTEM_TENANT`), DDL-1's note on the `match:` CHECK, and `CLAUDE.md`'s parts, inheritance and 4xx paragraphs.
