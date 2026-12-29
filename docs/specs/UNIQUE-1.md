# UNIQUE-1: whose unique it is, and whether a deleted row's name is free again

**Status:** steps A and B built. **Revises** USER-1 ("the user column isn't prefixed onto uniques"), IDENT-1 (two facts per rule), LINK-1's advice in `links.md`.
**Two steps, each stands alone:** A, per person. B, free again after a soft delete. **Run** on Postgres 16.13 with drizzle-orm and drizzle-kit 1.0.0-rc.5: the facts through the real renderer,
the upsert table, the migrations, `42830`, `42P10`, `2BP01`, the refused `set null`, the parent-delete plan, `23505` from `restore`. SQLite's partial index was run too. The rest is from reading the code.

## The problem
- `task` is `tenant_scoped`, `user_tracking`, `name: { unique: true }`. Bob saves "Taxes"; Ann can't, and her 409 tells her that somebody has it. With no tenant, one name holds for the whole app.
- `project` has `soft_delete` and a unique name. A deleted project keeps its name, and no generated route brings it back.

## The rule

| The unique | Per person (A) | After a soft delete (B) |
|---|---|---|
| `unique: true`, a `unique_indexes:` entry | yes, on a `user_tracking` entity | free again |
| the `natural_key` | yes, on a `user_tracking` entity | taken, as today |
| `(provider, external_id)` | not here: a sync's spec adds it. Its person stays `null` | taken, as today |
| `tenant: false` | no: one value for everybody | free again |
| what the generator declares (`version_of`, custom fields, `unique(id, …)`) | no | as today |

Two keys on a `unique_indexes:` entry say otherwise: `user: false` (one value for all people of the tenant) and `after_delete: taken`. `unique: true` on a field takes neither: move it to an entry.

## Step A: per person

**The fact** (`src/derived/constraints/uniques.ts`). `UniqueRule` gains `person: UniqueColumn | null`, required, `UniqueColumn` being `{ name, prop, nullable }`. `uniqueFactsOf`:
1. keys are the tenant, the author's, **then the person**; the person counts among "every other column" when asking whether one can be empty;
2. **a rule with a person is never made NULLS NOT DISTINCT by us:** it is a plain index per tenant and, if the tenant can be empty, a second one over the rows with no tenant. Only the author's `nulls_not_distinct: true` makes it one constraint;
3. `UniqueFact` gains `person: boolean`, for the comment only: `user_tracking: each person has their own`.

**Names don't change:** `uniqueNames` isn't told of the person. Under a new name drizzle-kit asks "rename or create" for every rule, and without a terminal stops with exit 2; under the old name it drops and creates, and asks nothing. No default name grows past 63 bytes either. **The one exception:** where the tenant may be empty, a per-person rule is two indexes even if no other column can be, so an author's own `name:` over 53 bytes, fine as one constraint, is refused with a text that says so (`<name>_no_tenant` is over 63).

**The tenant column alone.** A `unique_indexes:` entry may list the tenant column when it is the only field (`keysBesideTenant`): one per tenant and person, as `unique: true` on it is, and with `user: false` one per tenant for everybody. Listed beside other fields, beside `tenant: false` or as a `natural_key` it is refused; so is a `where:` over it alone while the tenant may be empty, which has no key for the rows with no tenant.

```ts
uniqueIndex('tasks_tenant_id_name_uniq').on(t.tenantId, t.name, t.userId)
```

**Who the person is:** `uniqueReach(entity, set)`, new, `src/derived/constraints/unique-reach.ts`, from `userColumnOf` and `scopeOfEntity` (as `whoseRows` is). It returns `{ person, ownerKey, deleted }`:

| `person` | When | What a rule must do |
|---|---|---|
| `'row'` | the entity's own `user_tracking` | nothing: the column is added |
| `'owner'` | no column, and the `part_of` owner's scope has a user axis at any depth | list `ownerKey` as a plain field, or say `user: false` |
| `'elsewhere'` | only through the base (a kind), or through the kinds' owners (a base) | say `user: false` |
| `null` | the rows are nobody's | nothing |

- Naming the owner's key means the `part_of`'s own `foreign_key`, in `fields:`. Not inside an expression, not in `where:`, and not another reference to a private row: anybody could point at that one. A kind that is itself a part is `'owner'`.
- `tenant: false` asks nothing of a part or a kind.
- A rule that lists `user_id` as a plain field is left as written. `unique: true` on the tenant column becomes `(tenant, person)`.
- Nullability of the person is its column's own, as `fieldsWithUserColumn` has it.

**Where it lands.** `processUniqueIndexes` (`entity-locals.js`) and `uniqueIndexesOf` (`validate-index-names.ts`) each pass `person`; one helper beside `uniqueFactsOf`, `personOfRule(entry, userColumn)`, decides it for both (a rule gains a person only from the entity's own column, so the reach has nothing to add). `identityEntries`, `eavValueEntries`,
`customFieldKeyUniques` and `validate-versions.ts` pass `null` (`user_tracking` is refused on custom fields and under a version). The entry's schema gains `user: z.literal(false)`; so do `ParsedUniqueIndex` and `load-entities.ts`.

**An empty person** (`user_id` declared nullable). Two rows of nobody never collide, whatever the tenant. `nulls_not_distinct: true` makes every empty value equal, the person's too. A natural key takes no row of nobody: `EmptyKeyError`, as for any empty key.
With a nullable tenant as well the key is two indexes, which the runtime handles (`noTenantIndex`): **delete the "natural_key became 2 indexes" throw** and read the first fact.

**Upserts need no runtime change.** `conflictKeyOf` prints the person from the fact's keys. Run through `BaseRepository`, with tenant and person each nullable and not:

| Who upserts `k` | Gets |
|---|---|
| Ann, Bob, Ann again; Ann in another tenant | a row each; hers updated; another row |
| a job that names Bob; a batch naming both | that person's row, created or updated |
| a job that names nobody | `MissingUserIdError` |
| a job that says `userId: null`, on a nullable column | `EmptyKeyError` |
| Ann, whose row is soft-deleted | that row, updated and still deleted |
| 8 at once for two people; Ann twice at once by insert | 2 rows; one is made, one is `23505` |

`upsertMany`'s caller names the person, `['name', 'userId']`, though the tenant is still left out: a `user: false` rule over `name` alone is another key, and picking one for the caller would be a guess. An old call is refused by the existing error, which lists the keys.

## Every place that reads "unique" as "at most one row"

| Place | One person | A job for one person | A job that sees everyone's |
|---|---|---|---|
| Finder with `unique: true` (`repository.ejs.t`, both spellings) | theirs | runs as that person: theirs | **today the first row, silently.** It now reads two and throws `SeveralRowsError` when both are there |
| `has_one` onto a person's rows | theirs | theirs | one of several, and SQL can't tell: **refused when generating** unless a `user: false` unique covers its key |
| `upsertByNaturalKey`, `upsertCurrentValues`, `upsertMany` | above; custom field values have no person | above | the row it names |
| SQLite, an existing database | the `.sql` files say `IF NOT EXISTS` under the same name, so the old index stays until it is dropped | | |
| `findByExternalId`, sync | not changed here | | |
| `validateLinks`, `linkEndsOf`, Studio's link form | read the author's `fields:`; the person isn't there | | |
| `servesReference`, name check, `validate-versions.ts` | read the facts | | |
| 409 body, HTTP, tRPC, MCP | `fields` follow the key, so `userId` stands beside `tenantId`. Same body everywhere (`constraintViolationOf`) | | |
| SQLite | the same facts; its own text needs no change (run) | | |
| Generated frontend | reads no unique (searched) | | |

`SeveralRowsError` is thrown by every `unique: true` finder, not only on a person's rows: a job across tenants has the same silent first row today, and a finder with no rule in the database too.

**A key that points at a unique.** A field's `foreign_key: contacts.code` needs a whole unique over exactly `code`; per person or partial, Postgres answers `42830`. So such a key onto a generated table, to a column other than `id`, is refused unless one unique
covers exactly that column for every row. Keys from relationships point at `unique(id, …)`, which never changes.

## Step B: the name is free again

- `UniqueRule` gains `live: { name, prop } | null`, the entity's own `deleted_at`. `uniqueFactsOf` ANDs `<deleted_at> IS NULL` onto the author's `where:` (parenthesised), before the split for no tenant. A partial rule is never NULLS NOT DISTINCT.
- `live` is null for a `natural_key`, `after_delete: taken`, a `where:` that names `deleted_at` (the author decided), the generator's own rules, and a table with no `deleted_at`.

```ts
uniqueIndex('projects_tenant_id_name_uniq').on(t.tenantId, t.name).where(sql`${t.deletedAt} IS NULL`)
```

- **Deleted on another row:** `uniqueReach().deleted` is `{ own: boolean, above: 'owner' | 'elsewhere' | null }`; `'elsewhere'` wins. With `'owner'` a rule must list the owner's key, else say `after_delete: taken`; with `'elsewhere'` (a kind) it says `after_delete: taken`.
  A `where:` that names the table's own `deleted_at` satisfies it too.
- **Upserts:** natural key and identity keep every row, so nothing changes. A unique over live rows can't be a conflict target (`42P10`, run), so it leaves `uniqueKeys` by the existing `where === null` test: for `upsertMany`, write `after_delete: taken`.
- **`restore(id)`** throws the driver's `23505` when the name was taken since. Both HTTP layers already answer that with a 409; `restore`'s comment says so.
- **A reference whose index was that unique:** Postgres can't use a live-only index to delete a parent (plan: sequential scan). `servesReference` already refuses a partial one, so `<table>_<col>_idx` appears by itself. One change: `servedByAnotherIndex` drops a field's
  `index: true` for its `unique: true`; it takes the names of the fields whose unique is partial and keeps their index. Both callers pass them.
- **"The same unique twice"** (`assertDistinctConstraints`): `partial` becomes "the author wrote a `where:`", so two rules we made partial are still caught.
- `validate-versions.ts` passes `live: null`: a part's copy lives, so its rule still has to name the part's key.

## What is refused, and what is warned of

All in one new file, `src/parser/validate-uniques.ts` (`validateUniques(entities, options): AnalysisIssue[]`), called right after `validateLinks` in `src/index.ts` and `src/cli/shared/entity-render.ts`. `<at>` is `unique_indexes[0]` or `fields.name.unique`. A rows' scope that can't be read is an error, `unique_unreadable`, as a link's end is.

`<fix>` is the rule with a word added: the entry itself with every key kept (`{ … }`), or, where the rule is a field's `unique: true`, `take 'unique: true' off 'fields.name' and write unique_indexes: [{ … }]`. A text about another entity names the entry that is there (`unique_indexes[0] as { … }`) and prints `unique_indexes: [{ … }]` where there is none over that column, or only one with a `where:` (a rule that is partial only for its live rows is the one named, and `after_delete: taken` makes it whole). **Every fix is held by a test that writes it into the YAML and runs every validator on it**, so a text offers only what passes: a fix carries every word the rule needs to pass, also the ones another refusal of the same rule asks for (`user: false`, `after_delete: taken`).

| Step, type | Text |
|---|---|
| A `unique_person_on_owner` | `'note_line' <at> (code): these rows are one person's, by their owner 'note', and nothing in the rule says whose. Another person could take the value. Add 'note_id' to it for one per note, or write 'user: false' for one value for everybody: <fix>.` Where adding the key isn't all it takes (a field's `unique: true`, a rule over the tenant column alone, or one that must also say `after_delete: taken`), the first way is printed as an entry: `Write unique_indexes: [{ fields: [note_id, code] }] in place of 'unique: true' for one per note`. |
| A `unique_person_elsewhere` | `'memo' <at> (code): these rows are one person's, but the person is not on this table, so the rule can't be per person. Write 'user: false' for one value for everybody: <fix>.` and, on a kind whose base has the person's column, ` Or move the field and its unique to 'document'.` |
| A `unique_user_false` | `'project' <at>: 'user: false' leaves out the person, and these rows are nobody's own: remove it.` / `… 'tenant: false' is one value for everybody already: remove 'user: false'.` / `… lists 'user_id', so it is per person: remove one of the two.` / `… lists only 'user_id', so it is one per person already: remove 'user: false'.` |
| A `unique_pointed_at` | `'order' fields.contact_code: 'foreign_key: contacts.code' needs a unique over exactly 'code' that covers every row of 'contact', and there is none. Point it at 'contacts.id', or write on 'contact': <fix>.` (`user: false` where the rows are one person's and the column isn't `user_id`; under a version, where no such unique can be written, the text ends at `'contacts.id'`. A tenant's rows never get here: `validate-references.ts` refuses that key first) |
| A `has_one_several_people` | `'project' relationships.setting: has_one onto 'setting', whose rows are each one person's: a project can have one from each, and a job would read any of them. Make it has_many, or hold it to one for everybody on 'setting': <fix>.` Not said when the key is the target's own `user_id`: that is one person's row. |
| A **warning** `unique_empties_on_delete` | `'place' relationships.parent: deleting a 'place' empties 'parent_id' here, and <at> (parent_id, name) counts two empty ones as equal, so the delete is refused (409) when the name is there already. Write 'on_delete: restrict' to say so before anything moves, or drop 'nulls_not_distinct: true'.` (a `natural_key` is offered only the first) |
| A **warning** `unique_lookup_per_person` | `'api_key' queries (by: [token]): 'unique: true' says one row at most, and <at> is per person, so two people can now hold the same value, and a reader who sees everybody's rows gets an error when two do. For one value for everybody, write <fix>. If the finder is only for one person's own rows, nothing has to change.` |
| B `unique_after_delete` | `'project' <at> (parent_id, name): 'nulls_not_distinct: true' can't be written for the live rows alone, so a deleted row keeps its value. Say so: <fix>.` |
| B `unique_deleted_elsewhere` | `'note_line' <at> (code): a row here is deleted with its 'note' and doesn't say so itself, so its value stays taken. Write <fix with note_id> for one per note, or keep the value taken: <fix>.` / on a kind: `… Keep the value taken: <fix>. Or move the field and its unique to 'document'.` The move is offered only where the base would take the unique: a base that is one person's by its owner, or deleted only with another row, would refuse it again. |
| B `unique_after_delete_nothing` | `'tag' <at>: 'after_delete: taken' says nothing here, because no row is soft-deleted: remove it.` / `… because a natural_key always stays taken: remove it.` |


- The warning `unique_lookup_per_person` is for a finder with `unique: true` on an entity with its own `user_tracking`, whose `by:` leaves out `user_id` and names exactly the columns of a unique that became per person (the tenant column aside). No warning when a `user: false` or `tenant: false` rule over some of those columns holds every row.
- The warning is for `on_delete: set_null` whose column is in a `nulls_not_distinct: true` rule, unless the target has `soft_delete` (its generated delete empties nothing).
- `SeveralRowsError` (`runtime/base-classes/inheritance.ts`, beside `EmptyKeyError`): `ContactRepository.findByCode: 'unique: true' says one row at most, and two fit. A reader who sees several people's or tenants' rows can meet one of each: run it as one person in one tenant, or add the column that tells them apart to 'by:'. If one person sees both, no unique in the database holds them to one: declare it under 'unique_indexes:'.`

## The upgrade
The migration drops each such rule and makes it again under the same name; run with rows in the tables, by `generate` + `migrate` and by `codegen project database --push`, and a second push finds nothing. A bare `drizzle-kit push` leaves an index that had a `where:` before and after, and says nothing: codegen's push replaces it (DATABASE-1). On SQLite the old index stays until it is dropped by hand. Every new rule is weaker, so no row can stop it. No question is asked.
**The one way it goes wrong:** code and database of different ages. Until the new code runs, `upsertByNaturalKey` on a `user_tracking` entity fails with `42P10`, and nothing is written; stop its jobs over the deploy. Two things follow and can't be undone by migrating back: once two people hold one name, the old unique can't be built (`23505`); and a key made by hand onto an old unique stops the drop (`2BP01`).

## The pages
**`yaml-reference.md`, under Uniqueness** (replaces "The unique is not partial …"):
> **On a `user_tracking` entity a unique is per person:** two people can each have a "Taxes". The person goes last in the index. Write `unique_indexes: [{ fields: [name], user: false }]` for one value for all people of the tenant: a token, a number on a door. A rule that lists `user_id` is left as you wrote it. A part or a kind has no `user_id`: name the key to its owner, or say `user: false`.
>
> **On a `soft_delete` entity a deleted row's value is free again** (step B). `restore(id)` is then a 409 if somebody took it. Write `after_delete: taken` for a value that is never used twice, such as an invoice number. A `natural_key` always stays taken: a sync or an import would otherwise bring back what a person deleted. So a link with a natural key that was soft-deleted can't be made again by a `create`; `restore(id)` in code brings it back.

**Beside `user_tracking`:**
> Not for a record that changes hands. If an order gets a new owner at its source, an upsert for the new owner makes a second row and the first stays behind. Such a record is shared: leave `user_tracking` off, or keep its key one row with `user: false`.

**Beside `nulls_not_distinct`:** the warning's advice: with `on_delete: set_null` on one of the columns, write `on_delete: restrict`. **At `queries:`:** `unique: true` returns one row or null, and throws when two fit. **At `upsertMany`:** the caller names `userId`. The table of what an entry becomes gains "with a person" and "live rows only".
**`links.md`, "Its maker"** (replaces "Key it by the other end alone …"):
> **Its maker**, as with how far Ann has read a thread. Leave `user_id` out of the key: `user_tracking` makes the pair one per person by itself.

**`CHANGELOG.md`:**
> **A unique on a `user_tracking` entity is per person** (UNIQUE-1). Look at each one: a value that must be one for everybody, such as a token, needs `user: false`, and nothing else will tell you. Uniques on parts and kinds of such rows are refused until they say which. `upsertMany` names `userId`. A `unique: true` finder throws when two rows fit. Migrate and deploy together.
>
> **A soft-deleted row's unique value is free again.** Write `after_delete: taken` where it must not be. A `where: "deleted_at IS NULL"` written by hand still works and can go.

`CLAUDE.md` gets one line per step; the entity JSON schema is regenerated.

## Tests, and what turns each red
| Test | Step | Red when |
|---|---|---|
| `constraints/uniques.test.ts`: person last; each of tenant and person nullable; never NULLS NOT DISTINCT by us; names unchanged | A | the person is dropped, moved or named |
| same: `live` with a `where:`, with no tenant | B | a predicate is lost or not parenthesised |
| `constraints/unique-reach.test.ts`: part, part of a part, kind, a kind that is a part, base with owned kinds | A, B | a scope axis is missed |
| `parser/validate-uniques.test.ts`: every text above, word for word, and each fix passes every validator and generates | A, B | a fix is refused by another check |
| `parser/validate-index-names.test.ts` (holds its list to the printed one) | A, B | only one of the two callers passes the person or `live` |
| `backend/upsert-templates.test.ts`: `conflictTarget` ends in `userId`; two indexes for a natural key | A | the printed key and index differ |
| `backend/reference-index-templates.test.ts`: a one-to-one key on a `soft_delete` entity has its own index, with and without `index: true` | B | a parent's delete scans |
| `scaffold/tests/unique-person.test.ts` (**Postgres**, Nest over HTTP): Ann and Bob, tenants 1 and 2, each make, list and update "Taxes" by REST; `user: false` is a 409; the upsert table above; the finder as Ann and as a job; two at once | A | any row crosses, or the job gets one silently |
| `scaffold/tests/unique-after-delete.test.ts` (**Postgres**): delete then create; `restore` is a 409; `taken` holds; a natural key's row stays deleted; a parent delete uses an index (`EXPLAIN`) | B | the rule covers deleted rows |
| `smoke/run-parity-hono.ts` (**Postgres**, Nest and Hono): fixture `wish.yaml`; the same two people, two tenants, delete and create again; equal bodies, 409 included | A, B | the targets differ |
| `targets/sqlite-ddl.test.ts`: both forms, run in SQLite | A, B | the DDL is refused or doesn't free the name |
| `scaffold/tests/unique-upgrade.test.ts` (**Postgres**): old tables with rows, one rule with a `where:` of its own, then `drizzle-kit generate` and `migrate`, or codegen's push, and a bare push twice, no terminal | A, B | a name changes, so it asks |

Fixtures that change: `api_key` (its `token` becomes an entry with `user: false`); `catalog_entry`, `diary_entry`, `day_note`, `preference`, `checklist_tag`, `album_item` and `attachment` say `user: false`, each being there to find another person's row (A). `person_organization` and `tenant_note` keep their YAML: their rules are now per person (A); `invoice`, `tenant_note` (B); the parts and kinds of soft-deleted rows that need a word (B).

## Left out
A restore route. A `user:` or `after_delete:` on a field's `unique: true`. A row that points at another person's private row (a separate fault). The identity's person: the sync's step. It should keep its index names too, for the reason above.
