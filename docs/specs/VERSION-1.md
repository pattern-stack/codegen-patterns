# VERSION-1: versions of an entity, and rows that are only added

**Status:** built: part 1 on branch `dugshub/schema-versions`, part 2 (`insert_only`) on `dugshub/schema-insert-only`. **Issue:** #789 (the revision half). **First user:** ADR-050 (ladders).
**Builds on:** ADR-048 and PART-1/PART-2 (a version is a part), ADR-049 (who owns an operation).

**Words.** A **part** is an entity that is `part_of` an **owner** and lives and dies with it; `inverse` is the owner's name for its parts. A row's **scope** is
which rows a requester may see (tenant, user, not deleted). A version's **tree** is the version and everything under it: its parts, their parts, and the
family children of any of those.

**Size.** One slice, about 2,000 lines of source and as many of tests. It stays one because HTTP routes and commands wait for LAYER-5 (see "Later"), and because
hard cases are refused by name: a version inside a version, a version in a family, rows a sync writes, moving a row between versions.

## Problem

A price list, a rule or a form has versions: one being edited, one in force, and old ones that must stay as they were. Built by hand, the status is a column
anyone can set, a published row can still be edited, and going live is two writes a reader can fall between.

## The YAML

```yaml
# price_list_version.yaml
entity: { name: price_list_version, plural: price_list_versions }
fields:
  currency: { type: string, required: true, max_length: 3 }
relationships:
  price_list: { type: version_of, target: price_list, foreign_key: price_list_id, inverse: versions }
```

```yaml
# price_list_line.yaml: an ordinary part of the version, which is what puts it in the version's tree
relationships:
  price_list_version: { type: part_of, target: price_list_version, foreign_key: price_list_version_id, inverse: lines }
```

`version_of` is everything `part_of` is (its key, cascade, tenant, scope, context), and also gives the entity five columns and these states:

| State | `number` | `frozen_at` | `live_from` | `live_until` | Per owner |
|---|---|---|---|---|---|
| draft | – | – | – | – | at most one |
| waiting | set | set | – | – | at most one |
| live | set | set | set | – | at most one |
| past | set | set | set | set | any |

**Frozen** is every state but draft. Nothing else stores the state. `label` is a person's own name for the version, and can always be written; it is the only one.

## What is printed (Postgres)

```ts
    // version_of price_list: number and the three times are set by the version's operations only
    number: integer('number'),
    label: text('label'),
    frozenAt: timestamp('frozen_at', { withTimezone: true, mode: 'date' }),
    liveFrom: timestamp('live_from', { withTimezone: true, mode: 'date' }),
    liveUntil: timestamp('live_until', { withTimezone: true, mode: 'date' }),
    // …
    uniqueIndex('price_list_versions_one_draft_uniq').on(tCols.priceListId).where(sql`${tCols.frozenAt} IS NULL`),
    uniqueIndex('price_list_versions_one_waiting_uniq').on(tCols.priceListId).where(sql`${tCols.frozenAt} IS NOT NULL AND ${tCols.liveFrom} IS NULL`),
    uniqueIndex('price_list_versions_one_live_uniq').on(tCols.priceListId).where(sql`${tCols.liveFrom} IS NOT NULL AND ${tCols.liveUntil} IS NULL`),
    uniqueIndex('price_list_versions_price_list_id_number_uniq').on(tCols.priceListId, tCols.number),
    check('price_list_versions_numbered_check', sql`(${tCols.number} IS NULL) = (${tCols.frozenAt} IS NULL)`),
    check('price_list_versions_live_check', sql`${tCols.liveFrom} IS NULL OR ${tCols.frozenAt} IS NOT NULL`),
    check('price_list_versions_until_check', sql`${tCols.liveUntil} IS NULL OR (${tCols.liveFrom} IS NOT NULL AND ${tCols.liveUntil} >= ${tCols.liveFrom})`),
```

The uniques don't name the tenant, which the owner's id fixes. The one on `number` serves lookups by owner, so the key has no index. In `relations.ts`:

```ts
/** price_list_version is a version of price_list: what freezes with it, and what a new draft copies. */
export const PRICE_LIST_VERSIONS_TREE: VersionTree = {
  entity: 'price_list_version', table: schema.price_list_versions, timestamps: true,
  owner: { entity: 'price_list', table: schema.price_lists, key: 'priceListId' },
  parts: [{ entity: 'price_list_line', table: schema.price_list_lines, key: 'priceListVersionId', of: schema.price_list_versions, refs: [], timestamps: true }],
};
// price_lists:
    liveVersion: r.one.price_list_versions({ from: r.price_lists.id, to: r.price_list_versions.priceListId, optional: true,
      where: { RAW: (t) => versionIs(t, 'live') } }),   // and(hopScope(…), …) when the version has a scope
```

## What the probes showed (Postgres 16.13, drizzle-orm and drizzle-kit 1.0.0-rc.4, SQLite 3)

1. **The table above holds every rule in "The YAML".** Nine bad rows were each refused by the constraint meant for them, a waiting version beside a live one
   was accepted, and a second `push` found nothing to do. Three of the nine were tried on SQLite, which refused them too.
2. **The swap can't be one `UPDATE`.** Postgres checks a unique index row by row, so with the new version first on disk it fails with 23505. Two statements,
   the old version first, always work.
3. **A write to a part must lock the version it reads.** With a plain read, a line got into a version frozen a moment before. With `FOR SHARE` it waits for the
   freeze and then reads it as frozen. Two writers of one draft's parts don't wait for each other.
4. **`FOR SHARE` is wrong for the version's own row.** Two updates of one draft each took it, each then needed the stronger lock, and one died (40P01).
5. **Lock order decides the rest.** "Write a part, then freeze" locks the version and then its owner; a freeze from elsewhere locks them the other way round.
   They deadlocked, and so did two such saves. With the owner first in every path that ends in an operation, none did.
6. **Moving a part between drafts let a frozen row change.** A second writer had checked the old version, then wrote under the new one after its freeze.
7. **`now()` is wrong here:** it is when the transaction began, and one that began earlier but swaps later is refused by the CHECK. `clock_timestamp()` after the
   lock is right, unless the clock steps back, which the CHECK refuses too.
8. **Readers outside the transaction** polled `with: { liveVersion: { with: { lines: true } } }` through a swap held open for 160 ms. They saw version 1 with
   its lines, then version 2 with its own, and nothing else. Rows that refer to the live version could be inserted meanwhile.
9. **The copy is one statement per table** and gave the same tree under new ids: a tree inside one table, a part of a part, a family child, a column derived
   from the parent, a reference between two parts. 60,000 rows in three tables took 3 seconds.
10. **Deleting an outside row** took the parts that cascade from it, and their parts, out of a live and a past version, whose own rows did not change by a byte.
    With a trigger that guards frozen parts it failed. A cascade into a family child left its base row behind: the key is on the child's table.
11. **`restrict` between two parts of one version can make a draft or an owner undeletable** (23503), and so can `no_action`: it depends on the order in which
    Postgres reaches the keys.

## The facts, and who owns each

| Fact | Owner |
|---|---|
| `version_of` | a row in `RELATIONSHIP_KINDS`: `part_of`'s, plus `versions: true`, `readWithOwner: false`; its unique serves its key, so no index is printed ([REF-1](REF-1.md)). Nothing compares the literal |
| The four states, as `column: set / null` | `VERSION_STATES`, `runtime/base-classes/version-states.ts`, a leaf. The generator prints the partial uniques from it; `versionState(row)` and `versionIs(table, state)` read it |
| The five columns, and which are writable | `VERSION_COLUMNS` (`src/schema/versions.ts`); `deriveTableColumns` gives them the origin `version` |
| Uniques and checks | `deriveVersionConstraints` (`src/derived/constraints/versions.ts`), as `UniqueFact` and `CheckFact` |
| The tree, in insert order | `versionTreesOf` (`src/schema/versions.ts`), over `partsOf` and `inheritanceChildrenOf`. Printed once, and named in the `behaviors` of every repository in it; the guard walks up it, the copy walks down it |
| May this row be written | `BaseRepository.changing()` |
| The operations, by name | `VERSION_OPERATIONS` in the derived API surface: repository and service entries of kind `version_operation` |

## Frozen: one rule, in one place

Every write in the base repository, its family classes and the generated repository runs through one protected method, `changing(what, tx, write)`. For an
entity in no tree the write runs as today. In a tree it runs in the caller's transaction, or one it opens, after these checks. They look for the row the write
will match, the live one (for a `restore` the deleted one); where there is none, `changing` answers `null` and the write is not sent, because nothing holds the
version then (LAYER-3). A row is locked after its version, never before: the read that locks a row for an update goes through here too.

- **A part, or a family child of one.** It reads the version `FOR SHARE`, joining up the tree from the row (from the owner in the input, for a create), and
  throws if that is frozen. A row can move within its version. An update that would put it under another version throws.
- **A reference inside the tree names a row of the same version.** `refs` lists a part's other keys into the tree. They cascade, so a line that named
  another version's section would go with it: an edit of one draft could then shorten a frozen, live version. A create or an update that names one reads that
  row's version, without a lock (no row changes version) and without the caller's scope, because the plain key would accept a row out of it, and throws when it
  is another. A row whose reference already crosses versions,
  or one written by a raw `db.insert`, is outside the rule. A version may refer to a version of something else, by `restrict`: the tax table it was priced with.
- **The version's own row.** An update takes it as strongly as it will need it (`FOR UPDATE` where it names a column of a unique, else `FOR NO KEY UPDATE`) and a delete
  `FOR UPDATE`, then throws if it is frozen. An update whose only key is `label`
  is allowed in any state. An input that names `number`, `frozenAt`, `liveFrom` or `liveUntil` throws, and so does a change of owner.

**A refusal says nothing about a row the caller may not see.** The order is: may they read what the write names, then the freeze, then the write. A refusal
that names a version (its number, its label, its state) goes only to someone who can read it. An id that names a row they can't see, another tenant's or
another user's, answers with the same status and body as an id that names none:

| The write names | Answer when it is out of sight, or not there |
|---|---|
| an owner: a new version's, a new part's, or a part moved under one | 422 `foreign_key_violation`. Where the owner can be hidden by a user or a soft delete, before any version is read. Where only its tenant hides it, the row's own version is asked first: an update of a row in a frozen one is the 409 about that version, whatever the id |
| a row of the tree by a cascading key | the same. A version of another list is out of reach whoever may see it, so it answers this too |
| another owner for a version | 409 `version_moved` for every other id, there or not: a version never moves (422 where the owner can also be hidden by a user or a soft delete) |
| the row to change, or the version to operate on | nothing happens, and a 404 |

A new version reads its owner in the tenant first. The key alone would not do: "one draft" is a unique that names no tenant, Postgres checks it before the key,
and its 409 would say that the owner is there. A part whose version isn't found is refused by the guard for the same reason: a unique with `tenant: false` that
names the version's key would answer first. A write to a part now costs a transaction and one read, a new version the same; nothing else pays.

**Frozen means nobody edits it. It does not mean the database refuses a cascade.** "A frozen version never changes" is a promise about writes: what it says was
published. When a row one of its parts refers to is deleted for good (a person's data is erased), that part goes too, and the version stays, one part shorter,
still live and still refusing edits. So the guard sits on the repository's own writes, never on a foreign key. For a row outside the version the author chooses:
`cascade` for this; `restrict`, the default, where the version must stay whole, and then the outside row can't be deleted; `set_null`, where the part stays and
loses the reference. A copy keeps its references, so one erasure reaches every version. A hand-written `db.insert` can write past the guard.

**What a delete may still take from a frozen version** is therefore two things: the owner's own deletion, which takes every version whole, and a cascade (or a
`set_null`, which empties a key) that the author wrote from something outside every version. An edit of a draft is neither. Deleting a draft's question also deletes
what hangs on it by a cascade, and by another reference that could reach a question of some other document's live version, or that document itself. Those are refused
when generating (`version_draft_cascade`, `version_owner_cascade`). The rule works on entities and not on rows, so `question` → `flag` → `question` is refused though
the two questions are two rows. `cascadeSteps` (`src/derived/cascades`) gives what goes with what, base rows of families included, as it does for the repository's
own delete (FAM-1).

## The operations

Methods on the version's repository, offered by its service. Each takes the version's id and an optional `tx`.

| Operation | From → to | Refused with a 409 | Locks, in this order |
|---|---|---|---|
| `draftFrom(id)` | any frozen version → a new draft, with all its parts | it is a draft; the owner has a draft | owner |
| `freeze(id)` | draft → waiting, `number` = highest + 1 | not a draft; another version is waiting | owner, version (strongest) |
| `goLive(id)` | waiting → live, and live → past at the same instant | not waiting | owner, version |
| `publish(id)` | draft or waiting → live: the two above in one transaction | as they do | owner, version (strongest) |
| `withdraw(id)` | waiting → draft, giving its number back | not waiting; the owner has a newer draft | owner, version (strongest) |
| `retire(id)` | live → past, with nothing after it | not live | owner, version |
| `lockDraft(id, tx)` | none: holds a draft still for a whole save | not a draft | owner, version (strongest) |

- **`lockDraft` comes first in any transaction that writes the version or anything under it and then touches the version, its owner, or runs an operation.** It
  is what keeps the lock order, and it lets one whole save in at a time, so two can't leave both their trees in one draft. Without it these also ended in
  40P01 against an operation elsewhere: update the version's row, then freeze; write a line, then update the list; catch `version_frozen`, then `draftFrom`
  in the same transaction. A refused edit still holds the version, so after one, start a new transaction.
- The owner is taken `FOR NO KEY UPDATE`: rows that refer to it can still be inserted, and a reader that must not straddle a swap takes it `FOR SHARE`. A version
  is taken `FOR NO KEY UPDATE`, or `FOR UPDATE` where `number` changes, because `number` is in a plain unique and that write needs it anyway.
- **The moment** is the later of the clock and the owner's latest `live_from` or `live_until`, cut to milliseconds as a JavaScript date is. It is read after the
  lock; one value closes the old version and opens the new. The operations expect read committed. Repeatable read is safe, but answers 40001.
- **`goLive` and `retire` take `tx`, not a callback,** as every write here does: a caller can work before the change as well as after it, and if it throws the
  version is as it was. To check a version as it is frozen, freeze it, check it, and throw if it is wrong.
- **`retire`** ends the live version with nothing after it, as archiving a price list does. `live_version` is then `null` until the next publish, which has
  nothing to close. A draft or a waiting version is left as it is.
- In the repository `goLive` and `publish` return `{ version, closed }`, the others the row; the service returns the row, and records what a write records for
  every version that changed, in the operation's transaction (LAYER-3): `<entity>.updated`, or `.created` for `draftFrom`, and the typed event `emits:`
  declares for it. The version that ended comes first. There is no `field_changed`: the row before isn't read. An id that isn't there, or isn't in scope, is a 404. So is a version of a soft-deleted owner:
  its versions are hidden with it, and an update of a `label` doesn't find one either.
- **`generate: { writes: false }`** takes them all off the service, and so off every way in. They stay on the repository, for an engine with work of its own.
- A first version is `create`d like any row and is a draft. A second one is the database's 409: `unique_violation` on `price_list_versions_one_draft_uniq`.

| `code` | Status | When |
|---|---|---|
| `version_frozen` | 409 | a write to a frozen version, or under one. "Version 3 (Spring) is frozen: no price list line in it can be added, changed or deleted. Make a new draft from it and change that." |
| `version_moved` | 409 | an update that would put a row under another version, or a version under another owner |
| `version_reference` | 409 | a key to a row of another version of the same price_list. "This price line can't refer to a price section of another version (priceSectionId). Name one of its own version." |
| `version_is_draft`, `_waiting`, `_live`, `_past` | 409 | an operation on a version in the wrong state. "Version 4 can't be retired: it is waiting to go live. Withdraw it instead." |
| `owner_has_draft`, `owner_has_waiting` | 409 | `draftFrom`, `withdraw`, `freeze`. "Version 4 is waiting to go live. Put it live or withdraw it first." |
| `version_copy_interrupted` | 409 | `draftFrom`, when a row the version refers to is deleted for good while it is copied. "Try again." |
| `version_column` | 400 | an input that names a column the operations own. Over HTTP the body is refused first, by name (HTTP-1) |

**The copy.** It reads the ids of every row in the tree, gives each a new one, then writes each table with one `INSERT … SELECT` in which any uuid that names a
copied row becomes the new one. So it needs no list of which columns point inside the version. The id map is two arrays, not `VALUES`, which stops at 65,535
parameters. References to anything outside keep their value; a uuid column that holds a row's own id on purpose is rewritten with it; an id inside JSON is
not. A soft-deleted part is copied as it is, so nothing dangles. `label` is not copied, and `created_at` and `updated_at` start again.

## What is refused when generating

Each starts with the entity and the key. `version_of` with `nullable`, `on_delete`, `through` or no `inverse` gets `part_of`'s texts, in its own name.

| Found | Message |
|---|---|
| two `version_of` onto one owner | not built: 'price_list' already has versions, 'price_list_version' |
| the owner has its own `live_version` relation; a field called `number`, `label`, `frozen_at`, `live_from` or `live_until` | that name comes with version_of: rename yours |
| `soft_delete` on a version | a version is never hidden: delete a draft, retire the live one |
| `user_tracking` in a tree | a version is one thing for everyone who can see its owner: put user_tracking on 'price_list' |
| `inherits:` or `discriminator:` on a version; a version inside a version | not built: put the kinds on a part of it; 'form_section' already freezes with 'form_version' |
| a family child in a tree with a `part_of` of its own, or whose base is not in it | put the part_of on its base, 'line_rule' |
| `Integrated`, `external_id_tracking` or `eav` in a tree | not built: a sync (custom fields) would write past the freeze |
| a link with an end in a tree that is part of nothing: a junction, or an entity with no `part_of` whose natural key is the pair (PART-3) | not built: it would neither freeze nor be copied. Content of the version: make it `part_of` 'price_list_line', referring to 'tag'. Said from outside (who reviews a line): leave `natural_key` off the pair. A link that is part of something, in this tree or not (an order's line onto a priced line), goes with that, and is accepted |
| a unique that `draftFrom` would break: on a part, one that names no key into the version; on the version, one without `number` | a new draft copies this row, and 'code' would then be there twice: add 'price_list_version_id'. A `where:` is no way out on a part (the copy matches it too); on the version it is one if it says `frozen_at`, `live_from` or `live_until` `IS NOT NULL` |
| a part's `natural_key` without its `part_of` key | an upsert could then find a row of another version: add 'price_list_version_id' |
| a reference between two entities of one tree that is not `cascade` | 'restrict' could make the draft, or 'price_list', impossible to delete, and 'set_null' would change a frozen row: write `on_delete: cascade`. Nothing can delete a frozen part |
| a reference from a tree to anything that goes in one delete with the owner, with no `on_delete` written: another part of it, something under an owner further up, the base row of a kind among those, or what takes the owner's row with its own | say which: `cascade`, and deleting that row empties old versions; or `restrict`, and the owner they share, 'shop', may be impossible to delete while a version points at it (it depends on which key Postgres reaches first) |
| `cascade` on a family child's own reference | not built: use `restrict`, or declare the reference on 'line_rule' |
| `cascade` or `set_null` from a tree to what an edit of a draft can delete, outside that tree | deleting a 'question' of a draft deletes its 'flag', and that would take this row out of a frozen version, or change it there: use `restrict`, and a 'flag' then can't be deleted while a version refers to one, or make what it says a part of the version, without its reference into the tree |
| the same `cascade` to the base the owner is a kind of, when a draft's edit can delete one of another kind | `restrict` is no way out there (that row goes in one delete with the version): refer to the owner itself, or write `restrict` on the step the message names |
| the same on the owner, on what takes its row (what it is part of or a kind of, a kind of it) | that would delete the owner with every version it has: use `restrict`, or `set_null` on an optional key |
| `cascade` on a version's own reference, also to another part of the owner | deleting an 'author' deletes every version that refers to it whole, the live one too: use `restrict`, or declare the reference on a part of the version, and only that part goes |
| a version that refers to a row under it | a new draft could copy neither first, and inserting the version and filling the key afterwards is not built. Mark the row instead: a boolean field on 'page', with a partial unique over its key |
| a version that refers to another version of the same price_list, or to a price_list a second time | not built: `cascade` would delete a frozen version whole, and `restrict` could make 'price_list' impossible to delete. Keep what it says in a field without a key |
| entities of one tree that refer to each other in a circle | a copy could not insert either first: 'a' → 'b' → 'a' |

## Every other reader

**DTOs:** the output has all five columns; create and update take `label` only. **Shapes** may name any of them. An owner's **`detailed`** read leaves its versions
out (it would carry every version ever made), so `api.includes` may name `versions` and `live_version`. **Semantic model:** the three times are dimensions.
**Studio:** a row in each of its two kind tables. **SQLite:** the columns and constraints, but no freeze, as it has no generated repository yet. **Frontend:** the
field metadata has all five; the client's graph has no `liveVersion`, because its joins take no filter, and the run says so. **Nest:** its filter answers an
application error (`AppError`) with its own status, so a frozen write is a 409 on both HTTP layers. An **upsert**
(UPSERT-1) asks the guard about every row it writes, in the transaction that writes them; a batch with one row under a frozen version writes none. Its key must
name the row's owner (a version's own row: its owner key and `number`), or it is refused: another unique could find a row of another version.

## Tests, each able to fail on its own subject

- **Facts:** the tree and its order, the constraints built from `VERSION_STATES`, `versionState` over every row the checks allow. **Refusals:** one each.
- **No write outside the guard:** a test lists every insert, update and delete in `runtime/base-classes` and the repository template. It shows that a write goes
  through `changing()`, not that it is refused; the next group shows that.
- **Goldens:** the baseline gains `price_list`, its version and its line, with SQLite's DDL golden and the API surface golden.
- **Real Postgres** (`test/scaffold/tests/versions.test.ts`, generated code, two tenants):
  - each state rule refused by the database, by a raw insert; the partial indexes read back equal to `VERSION_STATES`;
  - refused on a frozen version, a part, a part of a part and a family child: create, update, an empty update, `label` with another field, a part's own `label`,
    delete, restore, a batch upsert, `upsertByNaturalKey`. Accepted on the draft, and `label` alone on a frozen version;
  - a part update in flight, then the freeze: the freeze waits. The freeze in flight, then the part update: it waits, and is refused;
  - no deadlock: two writers of one draft's own row; two saves (`lockDraft`, write, freeze) at once; a save against a freeze from elsewhere;
  - every write and operation that names a row of another user, or of another tenant, answers as it does for an id that names no row: status and body, the id masked;
  - a move to another version refused, a move within one accepted; a reference to another version's row refused, on every write; a part's `natural_key` can't reach a frozen row; an
    upsert that finds a row under a frozen version is refused and leaves it, on a part and on a part of a part; an upsert of a version, by a key that names its
    owner, finds that owner's draft and never a frozen version, also while the draft is being frozen;
  - a reader outside the transaction during `publish` sees the old version whole or the new one whole; a caller that throws leaves the old one live;
  - two publishers: one version, one 409. Each row of the operations table, both ways, with its code; a clock behind the last swap;
  - `draftFrom`: every reference inside the copy lands in the copy, it shares no id, and editing it leaves the source as it was;
  - the owner deletes with frozen versions under it, also when a part refers to another part; a draft deletes;
  - an outside row that a frozen version's part cascades from is deleted: the part and what is under it are gone, the version is live and refuses edits.
- **HTTP:** Nest and Hono answer a frozen write with the same body. **`writes: false`:** the service has no operation (`@ts-expect-error`).

## Part 2: `insert_only: true`, on its own branch (`dugshub/schema-insert-only`)

```yaml
# price_change.yaml: a log. Each row is one change to one price list, and a part of it
insert_only: true
relationships:
  price_list: { type: part_of, target: price_list, foreign_key: price_list_id, inverse: changes }
```

Built. Both rules ask "may this row still change?" in `changing()`, and share nothing else: a version stops taking parts when it freezes, a log never does. The
facts: `changesDisabledBy` (`src/derived/api/entity.ts`) removes the update and delete use cases, and with them the routes, commands and frontend mutations; the
repository's `behaviors.insertOnly` names the entity, and `update`, `delete` and the locked read before an update refuse first, before anything is read, so the answer is the same for a row the caller can't see or an owner they can't read. `changing()` refuses too, for a write added by hand. That is a 409, `insert_only`: "A
row of price change is only ever added: it can't be updated. Add another one instead." `Metadata.upsertMany`
answers the same: it returns rows and not which it added, so its caller would never learn that a row already there kept its own values.

`upsertByNaturalKey` inserts, or returns the row that is there with `created: false` and no event. The statement stays one `INSERT … ON CONFLICT DO UPDATE`,
which sets only `id` to itself (`conflictSet`, so every upsert but a sync's does the same): every value stays, `updated_at` too, though Postgres does write a new
copy of the row. Its `WHERE` still asks whether the caller may write the row that is there; one that may not is refused and learns nothing of it. `DO NOTHING`
would need a second read, which would have to ask that again, and can't find a row whose key column the caller left to its default. Rows still go with their owner, or by a cascade, and a `set_null` on a row outside still
empties the reference.

An owner's `detailed` read leaves these rows out, as it does versions, and `api.includes` may name them: a log only grows, and with 5,000 rows one default read
of its owner was 1.4 million characters. `partsOf` (`src/schema/parts.ts`) decides both.

Refused when generating (`src/schema/insert-only.ts`): `soft_delete`, `external_id_tracking` (so `Integrated`), `version_of`, a family (`inherits:`,
`discriminator:`), and `eav` or `eav_value_table`, whose values change after the row is added; and an `emits:` entry for
the entity's update or delete, which nothing would publish. A part of a version can be `insert_only`: an update or a delete is
refused as `insert_only` in every state, and once the version is frozen so is an add, even of an entry that is there (`version_frozen`).

## Later

- **LAYER-5** (services become what every way in calls; on the access lane's branches, which will sit under this one) turns each operation into a table row, and
  so a route (`POST /price-list-versions/:id/publish`) and a command. Its permission is the owner's `update`.
- **`state` in the output.** An HTTP answer is the row as read, so a derived value there touches how every entity answers. Until then clients use the columns.
- **`asOf(owner, moment)`,** a finder for what was in force then. The columns already hold the answer; nothing calls it yet.
- **The other half of #789, a history table keyed by an outside release:** a second table per entity, filled when a release arrives, with no draft, owner or
  publish. It would be a key of its own on the source entity, and its rows would be `insert_only`.

- **An `emits:` entry for a write no way in has** (`generate: { writes: false }`) is accepted without a word. The service still publishes it for whoever calls the
  write there (LAYER-3). `insert_only` refuses its own two, because that write is refused itself.
- **One route to a shared owner is not checked:** a field's own `foreign_key:` to something that goes with the owner is not asked for an `on_delete`.
- **The same-version rule in the database, by itself.** A composite key, `(section_id, version_id)` to the section's own pair, holds it against hand-written SQL too.
  An author can write it since KEY-1, with `match: [price_list_version_id]` on the reference. Codegen doesn't add it; the repository holds the rule either way.

## Calls taken, with the alternative

1. **Routes and commands wait for LAYER-5.** The alternative is a one-line use case for each operation now, which LAYER-5 then deletes with its goldens.
2. **The freeze is in the repository, not a trigger.** A trigger would also stop hand-written SQL, and with it the deletes in probe 10.
3. **An owner's whole read leaves its versions out.** The alternative carries the live one in full: a new hop kind, and a dearer read of every owner.
