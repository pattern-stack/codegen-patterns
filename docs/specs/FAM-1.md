# FAM-1 — a hard delete takes both rows of a family child

**Status:** built, as below. **Follows:** RFC-0006 (joined-table inheritance), PART-1 and PART-2. **Revises:** RFC-0006 §2.2 ("completeness"), §4.1 and §8, ADR-021 §3,
ADR-049's repository row. The soft-delete half of the same fault, a child hidden behind its owner while its base row is still read, is FAM-2.

A **family child** (`inherits:`) is one thing in two rows, its own and its base's, under one `id`. An **orphan** is a base row of a child kind with no child row.

## The problem
The child's key points at its base, so deleting the base deletes the child. Nothing goes the other way. A child can also be `part_of` an owner, or
`belongs_to` something with `on_delete: cascade`; that cascade reaches the child's table only, and the base row stays.

Measured on Postgres 16 with generated code. `album_item` is a tenant-scoped base (`photo`, `scan`, `clip`, and `text`, which has no child table).
`photo_item` is part of a `photo_roll`, itself part of a `shelf`. `scan_item` belongs to a `scanner`, `on_delete: cascade`. An album holds one item of each
kind, each with one tag (a part of the base).

| Done through the generated repositories | Base rows left, of 4 | Album still lists it | `findOrphans()` | `findAllKinds()` |
|---|---|---|---|---|
| delete the photo itself | 3 | no | none | the other 3 |
| delete its roll, or the shelf two levels up | 4 | yes | the photo | throws `OrphanBaseError` |
| delete the scan's scanner | 4 | yes | the scan | throws |

One such row breaks every read across kinds for the whole tenant. The repo's own fixture family had it: deleting a `meeting_transcript` orphaned the
`communication_part` row of each of its parts.

## The decision
**The repository takes the base rows itself.** `BaseRepository.delete` follows the cascading keys down from the row it is about to delete, and deletes the base
row of every family child it meets, in the same transaction. The keys come from the YAML, once.

Why not the others:
- **A trigger** also covers hand-written SQL, but Drizzle has no trigger builder, so `drizzle-kit` neither creates one nor misses it: an app that never ran
  the extra SQL has the fault back, silently. RFC-0006 §2.2 refused a trigger for the same reason.
- **A key from the base to the child** needs a column per child kind and a `DEFERRABLE` constraint, which Drizzle can't write.
- **Sweeping orphans afterwards** scans the whole base table, and takes rows this delete did not orphan.

## The shape
**The fact: `src/derived/cascades/index.ts`**, `deriveCascades(definitions)`. A key cascades when `onDeleteOf(rel) === 'cascade'` (`part_of`,
`belongs_to`, a to-one role), and so does `inherits:`, base to child. A step is `{ to, key }`, plus `base` where a relationship reaches a family child.
Steps that lead to no `base` are dropped. **Printed once, in the relations manifest**, beside `SCOPES` and always (`{}` when empty):
```ts
export const CASCADES = {
	photo_rolls: [{ to: 'photo_items', key: 'rollId', base: 'album_items' }],
	shelves: [{ to: 'photo_rolls', key: 'shelfId' }],
} as const;
```
**The walk: `baseRowsUnder`, `runtime/base-classes/inheritance.ts`** (vendored already, no Nest import). When `CASCADES` has steps for its table,
`delete(id)` joins the caller's transaction or opens one, and:
1. selects its own row under `scopeAnd`, `FOR UPDATE`. No row: it stops, and nothing is deleted;
2. per step, level by level, selects the ids that hang there, `FOR UPDATE`. With a `base` that is two statements: the base rows, then the child rows that
   still hang there. It goes on from the base too (a base can be an owner), and visits no row twice;
3. deletes its own row and all those base rows in **one statement** (`WITH … DELETE`). Postgres cascades to the rest.
- **One statement, because any row in it may point at any other**, `restrict` by default: a roll at its `cover` photo, a photo's note at the photo's base row, a base
  row back at the roll. No order of separate deletes suits them all. Postgres checks a key between two of them, `restrict` as well as `no action`, once both are
  gone. It promises that for the rows in the statement, not for a row that leaves only by a cascade of it (see the upgrade notes). A row that stays still refuses.
- **Its own row is matched by id alone.** It is locked and its scope was asked then; asked again, a scope that moved in between would leave the row and take its photos.
- **The locks.** A photo added during the delete waits, then fails its key; one moved to another roll keeps its base row. A base row is locked before its child, the
  order a photo's own delete locks in, and the rows of a table in id order. 60 rounds of a roll delete against its photos' own deletes, and 60 of two owners of the
  same photos, gave no deadlock.
- **Two writes lock the other way round, and can deadlock with it.** A child's `update` or upsert that gives it another owner locks its base row first and that
  owner last, by its key's check: a photo moved between two rolls while their shelf is deleted. So does a caller's transaction that writes several of the children
  one after another. Postgres ends one of the two (`40P01`): what it ended is undone whole, no orphan is left, and it can be tried again. A write of its own is run once more (RETRY-1); still given up, it is a 409 `try_again`.
  Giving a child no other owner, creating one and upserting one by itself never did (60 rounds each).
- **Base and child are never joined**, only read one after the other. Ids travel as one array parameter, so there is no parameter limit.
- **Below the first row lifecycle is ignored**, as the database ignores it: a soft-deleted base row whose child is cascaded away is really deleted.

**The repository** prints `cascades: { from, steps: CASCADES, tables: SCOPES }` when a cascading key names the entity and it is neither `soft_delete` nor a
child (`isCascadeTarget`). That is decided by its own YAML and its direct referrers', whether or not a family child is down there today: what lies further is
read from the manifest at run time, so rendering one entity can't leave a delete two levels up stale. For the same reason `inheritanceCounterparts` now
re-renders the target of any cascading key, not only a part's owner.

## What each delete does
| Path | After |
|---|---|
| repository, service, use case (with `emits:` or not), HTTP, commands, under either wiring | the walk: all end in `BaseRepository.delete`, in their own transaction if they have one |
| a child's `delete` | deletes its base row, as before; the base's repository walks what hangs under both |
| under `soft_delete`, and an `Integrated` sink's delete with it | one `UPDATE`, as before: no row leaves (FAM-2 hides the base rows). The sink without it clears `external_id` |
| `deleteLink`, a junction sink's delete | a real `DELETE`, unchanged: no key can name a link, so nothing hangs under one |
| inside `withAllTenants()` | refused on a tenant-scoped entity, as before; on one with no tenant, takes every tenant's rows |
| SQLite, and hand-written SQL | not covered. SQLite emits storage only, so no generated code deletes there. `findOrphans()` finds what is left |

**Guards.** The first row is found under its whole scope, so another tenant's or user's owner deletes nothing. Below it, a child row of another **tenant**
throws `CrossTenantDeleteError` before anything is deleted, so a caller that catches it inside its own transaction has lost nothing. It is asked on the child, whose
tenant is its base's by the composite key, and only once a row is there, so a row with no tenant that nothing hangs on needs no requester. A key between two tenants is held to the
tenant (KEY-1), and one that may cross can't cascade, so only a `belongs_to` onto a row with no tenant can get there. Over HTTP and from a command it is a 409, `rows_out_of_reach`, that says rows outside the caller's reach still hang on
this one and nothing about whose; the log names the repository and the way out (`runtime/known-errors.ts`). The **user** is not asked again: filtering would leave
the orphan, and refusing would let one user's photo block a shared roll, whose plain parts the database deletes whoever they belong to. To refuse there too, ask
the base's whole scope instead of the tenant axis: one call.

**Cost.** A roll delete goes from 1 statement to 4 plus `BEGIN` and `COMMIT`; a plain level adds one, a family level two. With no steps, one statement as before.
70,000 photos under one roll took 2.7 s, relying on the index a part's key gets by default (2026-12-23: every reference has one now, [REF-1](REF-1.md)).

## Tests
`test/scaffold/tests/family-delete.test.ts` (Postgres), on this family as scaffold fixtures. All failed before the change, and each one ends with no orphan
left and the read across kinds answering.
- **FD-1** the roll's delete takes the photo's base row and tag, and leaves the album's other kinds. **FD-2** the shelf's, two levels up. **FD-3** the scanner's.
- **FD-4** a base that is an owner: a `communication`'s delete takes the base row of a transcript part filed under another communication, a soft-deleted one too.
- **FD-5** tenant B's delete, and another user's, takes nothing; the owner's own then leaves no orphan. **FD-6** a photo of each tenant on one film stock,
  which has no tenant: A's delete of it throws, every row stays, also for a caller that catches it in its own transaction and goes on; `withAllTenants()` takes both. B's scan can't name A's scanner (KEY-1).
- **FD-7** a `restrict` reference to the roll refuses its delete, and **FD-8** so does one to the base row (`still_referenced`): photo, base row and tag all stay.
- **FD-9** a photo added just before the delete goes with it; one added during it fails its key; one moved away keeps its base row; a caller's rollback
  restores everything.
- **FD-10** (HTTP) `DELETE /photo_rolls/:id` takes them too, and a delete another tenant's rows stop is the 409. **FD-11** a roll whose cover is one of its photos, or
  that photo's base row, can still be deleted. **FD-12** two base tables under one roll, one pointing at the other: both go, and an annotation that is not leaving
  still refuses.
- **FD-13** the delete and a flyer's upsert (UPSERT-1; a kiosk's flyers, by the base's natural key) in one transaction, and in two at once: a refused upsert takes
  its base row back on its savepoint, an upsert of a flyer that is leaving waits and then writes both rows anew or neither, and no base row is left alone.

Unit: `cascades.test.ts` (the derivation), `base-rows-under.spec.ts` (each statement, in order), `nest-error-filter.spec.ts` (the 409, the same from a
command), the manifest's text, the re-rendered target.

## What an upgrading app sees
- **No migration.** Vendored runtime (`runtime: vendored`): run `codegen project update` first. Then `entity new --all`. Orphans already there stay: `findOrphans()`
  lists them, the base's `delete` removes them.
- **A delete that used to succeed can be refused** (409, `still_referenced`): a base row that was left behind now has to go, and a key onto it is `restrict` by default.
  Either a `belongs_to` onto the base from a row that stays, or a part of the base that also points at another row of the family: `item_link`, `part_of` the base
  `album_item`, with `related: belongs_to album_item`. With two photos on one roll and a link between them, the roll's delete can be refused although the link is
  leaving too, depending on which photo's row Postgres takes first. Give that key `on_delete: set_null` (with `nullable: true`) or `cascade`, which costs more:
  deleting the other photo alone then deletes the link as well.
- **A delete that would take another tenant's family child is refused** (409, `rows_out_of_reach`; it used to succeed). Only a cascading `belongs_to` onto a row with no tenant gets there (KEY-1). Those
  rows go first, each within its own tenant. For an entity that is not `tenant_scoped` the delete can also run inside `withAllTenants()`, which takes every tenant's
  rows with it. If neither should happen, make the key `restrict`.
- **A script that deletes with no requester** now throws "No requester context active" when the row it deletes has no scope of its own and a tenant-scoped family
  child hangs under it. Run it inside `withRequester(...)`.

## Not in this
Events for the rows a cascade removes (a part sends none today). The plain rows of every tenant that a cascade from a row with no tenant takes: only a family child stops such a delete
while running. Generation refuses the model where a way in deletes that row (KEY-1, 28 Dec 2026).
