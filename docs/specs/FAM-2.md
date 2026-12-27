# FAM-2 — a family's base row is in scope only while its child's owner is

**Status:** built, as below. **Follows:** RFC-0006 (joined-table inheritance), PART-2 (a part is in scope exactly when its owner is), USER-1, and FAM-1, the
hard-delete half of the same fault, which it needs (see "an orphan" below). **Revises:** PART-1's rule P3.

A **family child** (`inherits:`) is one thing in two rows, its own and its base's, under one `id`. A child can also be `part_of` an owner of its own.

## The problem

PART-2 hides a part behind an owner that is soft-deleted, or another user's. For a family child that hides one of its two rows. The base row stays in scope,
so a read across kinds takes a hidden child for a missing one.

Measured on Postgres 16 with generated code. `album_item` is a base; `clip_item`, one of its kinds, is part of a
`clip_reel` (`soft_delete`, `user_tracking`). One clip, and its reel soft-deleted or read by somebody else:

- `findAllKinds()`, `listKind('clip')` and `clips.listFlat()` throw `OrphanBaseError`. `listFlat()` is what `GET /clip_items` runs, so one such clip breaks the
  list for the whole tenant.
- The clip's base row, its caption included, is still read by id, listed, counted, and reached by every hop: another user's content.

`asKind`'s comment says a visible base row always has a visible child. Since PART-2 that is false.

## The decision

**A base row is in scope only while its child's owner is.** One more conjunct in `scopeFilter`, from the `ownerScope` the child already has. Nothing is
written, and restoring the owner brings everything back.

**An owner loop through a family is refused.** `clip_reel` part of an `album_item`, whose clips are part of a `clip_reel`, makes each scope need the other's.
Cutting it after any number of turns leaves a deeper row whose two halves disagree, which is the fault again. P3 already refuses a loop of parts; it now goes
from an owner on to its base's owner and its children's owners too, whatever the scopes are, so adding `soft_delete` later never turns a model down.

**An orphan is visible to its whole tenant, whoever's it was.** With its child row gone, nothing says whose reel it was on. So this ships after FAM-1: without it,
really deleting a user's reel would leave the hidden clip's caption behind for everybody.

## The shape

`ScopeConfig` and `BehaviorConfig` gain `children`, on a base only:

```ts
children?: readonly ChildScope[]; // { table, ownerScope }: only the children whose owner can drop a row
// NOT EXISTS (SELECT 1 FROM clip_items WHERE clip_items.id = album_items.id AND NOT EXISTS (<the reel, in its own scope>))
```

- **Not "its child is in scope".** A real orphan has no child row, so it stays visible and `findOrphans()` still finds it.
- **One source.** `src/emitters/relations/scope.ts` derives it from the child's own `ownerScope`, so the two can't disagree. The manifest prints it in the
  base's `<TABLE>_SCOPE`, and the repository's `behaviors` read it from there. So the base's reads, its parts, a link to it and every hop have it. A child's
  `baseScope` leaves it out: the child's own `ownerScope` says it.
- **Everything that walks a scope counts it.** In the generator that is one list, `followedScopes`: the tables a feed reads, `hasUserAxis` and Hono's
  `rowsDependOnRequester`; and `isUnscopedConfig`. In the runtime: `isUnscoped`, `withoutLifecycle`, `scopeConfigFor`, and the scoped client, which has a row for it so that a
  repository's own copy is in the SQL once. An upsert still finds a row hidden by a soft delete, and never one hidden by its user, whichever
  upsert it is: each one's conflict carries `scopeAnd()` (`conflictGuard`, UPSERT-1). A sync and `restore` leave the lifecycle out too (PART-2); an `update` or a `delete` by id finds neither, as no read does (LAYER-3).
- **A live feed of such a base** holds the same rows (SYNC-4): `"id" NOT IN (SELECT "id" FROM clip_items WHERE NOT ("reel_id" IN (SELECT "id" FROM clip_reels WHERE
  <in scope>)))`. Electric 1.7.10 takes it and follows it live, an orphan included. `readsTables` names the kind and its owner, so both are published. Behind a
  `user_tracking` owner the family has no feed, as nothing user-tracked has.
- **A lone render** re-renders what reads the rendered entity's scope: its parts, a base's children, the base of a part that is a family child, those entities'
  own in turn, and the referrers of each, whose shapes print whether the reference can be null. A child's siblings come too, for nothing: it does no harm. This
  also closes PART-2's own gap for a part of a part, and RFC-0006's for a base rendered alone. It reads the YAML as it is now, so an edge that was taken away is
  not followed: after removing a `part_of` or an `inherits:`, render everything.
- **One kind that fails validation stops its whole family,** also with `--continue-on-error`: the base prints its children, and they its scope.
- **Whose scope is read from whose** is one function for P3 and the lone render, `followedParts` (`src/parser/scope-steps.ts`). The derivation takes the same steps
  over the raw YAML, each into its own key. A test holds the two equal over every model of two families and one plain entity, 3,125 of them.
- **Hono's list of who needs a requester** asks a child's base's whole scope as well as its own, because the child lists and writes through its base. It is asked of
  every entity some way in reaches, tRPC alone included (ADR-051).

## Tests

`test/scaffold/tests/family-scope.test.ts`, on Postgres. **FS-1** a soft-deleted reel hides the clip's base row and tag from every read, and a restore brings
them back. **FS-2** another user's reel does the same, and a write by id through the base finds nothing. **FS-3** `GET /clip_items` answers 200 with the clip gone.
**FS-4** a real orphan is still found. **FS-5** an update or a delete by id doesn't find a base row hidden by a soft delete, and an upsert by its key still does. **FS-6** an upsert that finds another user's hidden
base row is refused, the base's half alone too. **FS-7** who needs a user (below). With `children` taken out of the generated manifest, all fail; FS-5's upsert
guards against going too far.

Unit: the predicate (on an aliased root, for a superuser, without lifecycle); the derivation and the manifest's text; the loop refused by name, in each of
its forms; the feed's rule and the tables it reads; the steps above over every small model; three lone renders through the CLI (an owner of a child, an owner of a base, a base).

## The cost
A read of the base gains one primary-key `NOT EXISTS` per child whose owner can drop a row, and nothing where no child has one. For a row of that kind it is one
lookup of the child, one of the owner and one more per further owner; for any other row, one lookup that finds nothing. Every kind's list pays it, since it reads the
base. On Postgres 16, 200,000 items, half of them clips on 1,000 reels, the generated SQL, warm, best of 5:

| Read | With the rule | Without |
|---|---|---|
| `items.list`, 50 rows after 100 | 0.49 ms | 0.14 ms |
| `clips.listFlat`, the same page | 1.14 ms | 0.76 ms |
| `photos.listFlat`, the same page | 0.81 ms | 0.85 ms |
| `items.count`, all 200,000 | 108 ms | 19 ms |

A page is a nested loop over the rows it walks, its offset included. A count joins the whole child table once (a hash anti join), so it grows with the family.

## What an upgrading app sees

- **No migration.** With `runtime: vendored`, run `codegen project update` first. Then run `entity new --all`.
- **A base's reads and `count` leave out a row whose child is hidden**, and a `belongs_to` onto such a base becomes `| null` in the generated types and schemas.
- **A base with a child behind a `user_tracking` owner needs a user, and so does whatever goes through it.** With the clips behind a user's reel, a caller with a tenant
  and no user gets `MissingUserIdError` from:
  - the base: its reads, its `update` and `delete` by id, its upsert;
  - every kind, the photos too: its list, `update`, `delete` and upsert, and its read with the base (`findWithBase`, so `GET /photo_items/:id`);
  - every part of the base, an `item_tag`: its reads and its writes.

  Only a kind's `findById` without its base doesn't need one. Jobs and `systemActor` are superusers, so they are not affected.
- **An orphan left by an earlier delete is visible to its whole tenant**, whoever's it was. `findOrphans()` lists them; the base's `delete` removes them.
- **An owner loop through a family is a generation error.** Make one of its edges a `belongs_to`.

## Known limit

**A narrow race on a base's upsert.** Its guard reads the kind's table as it was when the statement started. If another user's pair commits while the upsert waits on the
same key, the guard doesn't see the new child, and the base row is updated. A kind's own upsert is safe: its child half is refused then, and the savepoint takes the base
back. What is left is a base's `integrationUpsertOne` run as a person, for a kind that has a table; a job is a superuser, whom the rule doesn't concern.

## Not in this

Deleting the base row when the owner is really deleted (FAM-1).
