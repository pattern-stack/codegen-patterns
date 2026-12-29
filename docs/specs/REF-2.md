# REF-2: a reference to a private or a deleted row is refused like an unknown id

**Status:** built; see "As built" at the end. The design was written from reading the code at `a7b583d38`, and revised after its one critique. **Stands on:** `USER-1.md`, `PART-2.md`, `LINK-1.md`. **Not:** another tenant's
row, which tenant keys hold in the database.

## The problem

Ann and Bob are in one workspace. Ann has a private diary (`user_tracking`). `account_note` is the workspace's, with a plain `belongs_to: diary`.

| Bob sends `POST /account_notes` with | Today | After |
|---|---|---|
| the id of Ann's diary | 201 | 422 `foreign_key_violation` |
| an id that names nothing | 422 `foreign_key_violation` | the same 422, byte for byte |

So Bob can point at a row he can't see, and learns that it exists. Where the diary has no `soft_delete`, his row should also stop Ann from
deleting it, because the key is `restrict` (read, not run).

**The same with a deleted row**, private or not. `DELETE /accounts/:id` (soft delete) is a 204 although purchases refer to it. `POST /purchases` with that account
is then a 201, over REST and MCP, and reads back `account: null` (run on main).

A part's owner and a junction's ends already answer the same 422 for all of these: `assertFollowedReadable` (`runtime/base-classes/base-repository.ts:1461`).

## The rule

**A write may name a row only if its writer can read that row.** Unknown, private, another tenant's and deleted are one and the same 422. A reference is
checked when its target can drop a row inside the tenant: it is private, it is soft-deleted, or it follows such a row. For every other reference the foreign key
already gives the one answer (another tenant's row included, once tenant keys are in), so nothing is asked and it costs nothing.

## 1. Where the fact comes from

The question is already answered in one place, the rule `hopCanDropTarget` asks: whether a row read by its own tenant can still be
dropped, by its lifecycle, its user, or those of the rows it follows (`src/emitters/relations/scope.ts`). It gets a name of its own,
`canDropRow(scope)`. (`user_tracking`, `soft_delete`, a kind through its base, a part through its owner, a base through its kind's
owner, FAM-2.) The tenant of a followed row doesn't count: a `tenant_scoped` part of the tenant has its tenant's row in its scope, and its
key still says whose it is. So `baseScopeOf`, which asks what a child must carry, is another question and stays as it was.

**And a key that doesn't carry the tenant.** A reference is also checked when its target's scope has the tenant and its foreign key
doesn't hold it: a part of the tenant with no tenant column (another household's room), and a second key onto the tenant itself
(`gift.to_household_id`). The database takes any id that exists there. A relationship's key carries the tenant when this row has a tenant
column and either the key is that column or the target has one too (KEY-1); a field's key only in the first case; a junction's payload
key never. `cross_tenant: true` says the reference is meant to leave the tenant, and such a reference is allowed on a second key and
onto such a part.

What is missing is the list of keys it is asked about. `checkedReferencesOf(entity)`, beside `scopeOfEntity`, takes every key **codegen
prints a foreign key for**:

| Key | Read from |
|---|---|
| `belongs_to` | `holdsKey(rel)` and not `ownsTarget(rel)` (`src/schema/relationship-kinds.ts`) |
| a to-one role | `deriveRoleRelationships` (`src/roles/derive.ts`), a `belongs_to` with a name |
| a field's `foreign_key: table.column` onto a generated table | as `processFieldFeatures` (`entity-locals.js:714`) decides it |
| a junction's payload field with `foreign_key:` | the same (`templates/junction/new/prompt.js:278`) |

`part_of` and `version_of` stay with `ownerScope`, a junction's ends with `ends`. A key with no foreign key (a table the app owns, a
`has_many` whose other side declares nothing) is left out: an unknown id is accepted there too, so the two answers don't differ.

**Printed once, in the relations manifest**, as `<TABLE>_TREE` is, after all the scopes, and only when there is one:

```ts
export const ACCOUNT_NOTES_REFERENCES: readonly LinkEnd[] = [{ table: schema.diaries, key: 'diaryId', scope: DIARIES_SCOPE }];
```

A `LinkEnd` is a table, the key that names it, and the scope asked of it; this gains one property, `column`, the property of the
target's column the key names, left out when that is `id`. The scope is the target's constant, tenant and all, and it is asked as
printed. For a `cross_tenant` reference it is instead a literal with every tenant axis off, the followed rows' too: whose row it is is
still asked, and where nothing is left to ask there is no entry. The repository reads the list as `behaviors.references`. Where a
`belongs_to` and a field with `foreign_key:` share a column, only the relationship's key is printed, so only that one is listed. Two relationships on one column are
refused when the YAML is read (27 Dec): the table printed the column twice, and only the last target had a foreign key. The list still
takes each target it is given, so an id would have to be readable in both.
A junction with a key in its payload has its constant even when it is empty (section 7).

**Who is rendered again.** `entity new diary.yaml` already renders every entity with a relationship or a role onto the diary, or onto what follows its scope
(`inheritanceCounterparts`, `src/parser/validate-inheritance.ts:593`). A field's `foreign_key:` isn't found there, so a referrer of that kind would keep no list
once the diary turns private, and nothing would say so. That function learns it: a referrer is also an entity with a field whose `foreignKey.table` is the SQL
table of the entity, or of one that follows its scope.

**Not a key of `ScopeConfig`.** Everything there narrows reads (`scopeConditions`) and is printed into a live feed's rule. A note must stay
readable when its diary is hidden. And two entities that refer to each other would need each other's constant first.

## 2. The check

`followed()` (`base-repository.ts`, under `assertFollowedReadable`) gains `behaviors.references`, so there is still one check. Four things change in it:

- **The tenant.** Today the read adds *this* repository's tenant column to the target's table. That is right for an owner, which has the same
  column. A private target may have none (a person's own row, in no workspace), and the read would then throw. So that condition stays with the
  owner, and a reference uses its own scope.
- **The batch.** `assertBatchFollowsReadable` (`:930`) leaves early unless there is an owner or an end, and drops repeats by the combination of
  all keys. It asks `followed()` instead, with one statement for each key: `id in (…)` and the scope, over the different ids. Ids are compared as `findByIds`
  compares them, because Postgres writes a uuid in lower case.
- **A key the row already has** passes (section 5).
- **A row that names another row of its own batch** (a folder and its parent in one `upsertMany`) isn't there yet when the check runs. For a
  self reference, an `id` the batch names is asked about **after** the write, in the same transaction: it must be among the ids that `RETURNING` gave, else
  `MissingReferenceError`, and the whole batch is taken back. Naming an `id` is not writing it: an upsert that finds its row by another unique drops the `id` it
  was given, so Bob could name Ann's `id` in one row and point at it in the next. Such a batch always runs in a transaction (`wholeByItself` in `upsertRows` is false for it).
- **Two asks for one write stay.** `findForWrite` and then `update` ask the same under a version, and so does a kind under one. A sync asks twice about a parent it
  resolved: at the look-up and before the write. Each is one extra read; a cache of an access answer isn't worth it.

The scope asked includes the tenant. The target is being read anyway, and without it Ann, in two workspaces, would pass the check for a row of
the other one and get the database's body instead of this one. A reference that says `cross_tenant: true` (tenant keys, KEY-1) is meant to name another tenant's
row: for that one the tenant is left out, and whose row it is is still asked.

## 3. Every write

Found by looking for every `.insert(` and `.update(` in `runtime/` and `templates/`.

| Write | Checks today | After |
|---|---|---|
| `create` | `:537` | the same line covers references |
| several creates | there is no `createMany`; one `create` after another | nothing to add |
| `update`, `findForWrite` under a version | `ownersReadable` (`:961`) | the same, with section 5 |
| `upsertRows`, `upsertRow`: `upsertMany`, `upsertByNaturalKey`, custom field values | `writeUpsert`, by batch | the same call, lifecycle off |
| a sync's sink: `integrationUpsertOne` | `integrated-entity-repository.ts:218`, over what it resolved and what was given | the same line. `resolveFk` (`:394`) also finds a parent by its external id without asking whose it is, and the refusal then holds that row's local id: a parent the caller can't read counts as not found there, in its own words |
| a tenant's custom field that points at a row | `pointingAtNothing` (`custom-fields.ts`, FIELDS-2) already asks under the target's user and lifecycle, and its tenant | the same, with its own 400: only the statement is shared (`rowsNamed`) |
| a ladder's conditions (`runtime/subsystems/ladders/store.ts:239`) | nothing: a plain insert into the app's own table | **not checked.** Said in the ladders' guide |
| a kind's `create` | its own keys: only when it is a part (`repository.ejs.t:69`). Its base's: `baseRepo.create` | its own: also when it has references |
| a kind's `update` | its own: `:935`. Its base's: `baseRepo.update` | the same condition, given the row already read and locked |
| a kind's upsert | its own keys, before the base is written | after the base row's `id` is known, in the same savepoint: a refusal takes both back |
| a link as an entity | as any entity | as any entity: both ends |
| a junction: `create`, `attach…`, `updateLink` | its ends (`junction/new/repository.ejs.t:146`) | its payload keys too |
| a junction's `integrationUpsertOne` | nothing, on purpose: ends are found by tenant alone (LINK-1) | unchanged |
| `delete`, `restore`, a version's freeze, publish, retire | write no key | unchanged |
| a version's `draftFrom` | copies rows in SQL | unchanged: it copies keys the caller can already read, as an update that leaves them does |

**No way in passes round it.** REST, tRPC, MCP, a command, a job and an event handler all call a service, which calls these methods
(`base-service.ts:359` for an update). A seed or a script does too, if it uses the repository. A hand-written `db.insert()` is not checked, as
it isn't scoped or stamped today.

**Actors.** A many-role goes through its junction, so its ends are checked. A group's members hold an ordinary key on the member's own table: checked when
that is a `belongs_to`.

## 4. The answer

`MissingReferenceError` (`runtime/db-constraint-errors.ts`) for a hidden row, a deleted one and none:
`code: foreign_key_violation`, `fields: diaryId`, `constraint: null`, `diaryId does not name an existing diaries row.`

They are the same by construction: one read returns no row, and nothing else is known. **For a checked reference the body of an unknown id
changes**: it named the constraint, and now says `null`, as a part's owner does. No other reference's body changes.

**A soft-deleted target.** Today it is accepted: the row is still there for the key.

| | Today | After |
|---|---|---|
| Ann names her own deleted diary, create or update | 201 | 422, as `GET` on it is a 404 |
| the same in an upsert or a sync | written | written: they leave the lifecycle out, as for a part |
| anybody names a deleted row of the workspace's (`soft_delete`, not private), create or update | 201 | 422 |
| a row that already names one: another column is changed, or the whole row is sent back | 200 | 200 (section 5) |

An upsert or a sync that names a deleted row of the workspace's is therefore written: the read is still made, with the lifecycle off, and refuses nothing.

**Can anything else tell a hidden row from none?**

- *Time.* Yes in principle: one index entry more is read, and an `EXISTS` for a part or a kind. Accepted, as parts and links do.
- *A lock.* No. The check takes none. Until now the insert's own key check locked Ann's row for a moment.
- *An event.* No. The check comes before the write, and events after.
- *A unique.* No. The check comes first, so a 409 never answers for a hidden row.
- *A log.* No. Postgres logged a failed insert for an unknown id only; now it logs neither.

## 5. Who is let through

Exactly who can read the row, because it is the reads' own function (`USERS_IN_SCOPE`, `scope-filters.ts`).

| Writer | |
|---|---|
| the row's owner | yes |
| `'org'` scope | yes, for the members' rows |
| `'superuser'` scope | yes; a deleted row is refused on create and update |
| the app itself (`systemActor`: jobs, event handlers) | the same: it is a superuser on the user axis |
| inside `withAllTenants()` | the tenant is not asked, whose row it is still is |
| nobody (no requester), or a requester with no user | **the write throws, once it names such a key**, for both ids alike. An entity with no scope of its own was written before |
| work for no tenant (`systemActor(undefined)`), onto a private row that has one | `MissingTenantIdError`. It was written before |
| work for the null tenant (`systemActor(null)`), onto a tenant's row | 422 |

**A private row that belongs to nobody** (synced, its owner unknown: an empty `user_id`) is read by no person, in `'org'` scope either, so no person can refer to
it. The app itself can.

**A sync** runs as the app (`integration-runner.ts:175`), so no person's row is refused to it. A row that is refused (a local id that names nothing) is
one failed item: it is recorded, logged, and the run goes on, as after the database's own error today. Somebody who calls
`integrationUpsertOne` as Bob, for a record whose parent is Ann's, is refused.

### A row that already points at a hidden one

They exist: written before this, by a job, because the diary changed hands, and **every purchase of an account that was deleted since**. That last one is everyday, so this
section is what keeps old purchases editable.

- **An update that doesn't name the key** asks nothing. A `null` key asks nothing.
- **An update that names the key the row has** passes: a form that sends the whole row back must not fail on another column, and Bob
  reads that id in his row already. Only a *changed* key is refused.
- **It is not written.** The update sets such a column to itself (`set diary_id = diary_id`). Else Bob, sending the whole row back, could restore a key
  that Ann clears between his check and his write, and hold her diary back again. A column copied from the target (`match:`) is derived from the key the row has then.
- The question is asked only after a refusal: do the rows **this write itself would match** all hold this very value? `updateLink` writes every role of a pair: when
  one of its links names Ann's diary and another doesn't, the write would make a second row that names it, so it is the unknown id's 422. One statement, in the
  database, which reads `A0EE…` as `a0ee…` (`versions.ts` does the same for an owner), for a kind's update and `updateLink` too: they compare in JavaScript today.
- The row is asked for with what the write itself matches: `liveRow` for an update, the unique **and** `conflictGuard` for an upsert, `scopeAnd` for `updateLink`. By the unique
  alone, Bob would learn what Ann's row under that unique names.
- Somebody who may change a row but isn't shown that column can have an id confirmed this way. They need the id already. Accepted.
- No such row at all is still a 404, as `ownersReadable` has it.

## 6. The race

The check is a plain `SELECT` before the write, with no lock: on the caller's transaction when there is one (so it sees a diary made in it),
else a statement of its own. That is what the parts' check does, and it stays.

| Between the check and the write | |
|---|---|
| the diary is deleted for good | the foreign key refuses, with the database's body. The writer could read the row a moment ago, so it tells them nothing |
| somebody clears or moves the key that Bob's update passed only because the row had it | it stays as they left it: the update doesn't write that key (section 5) |
| the same under an upsert | the key is written again. An upsert has no such row until the database finds one, and sets what it was sent. Accepted |
| it is soft-deleted, or handed to somebody else | the row is written and points at a hidden one: section 5's case. Reads show `null` |

`FOR SHARE` would close the second and make every note wait for every edit of its diary. Putting the check into the `INSERT` would save a round trip, but
a refusal is then "no row came back", which an upsert already uses for something else.

## 7. What it costs

- One primary-key `SELECT` for each checked key a write names. A batch: one for each key, however many rows. A refused update: one or two more.
- None for any other reference, and none for `null`.
- A job or a sync pays the read too. It could be skipped when the scope has nothing to ask, but a tenant's row always has the tenant.
- **An app whose rows are neither private nor soft-deleted gets the same bytes**: no constant, no `references:`. One exception: a junction with a payload key always names
  its list. `entity new` rewrites the manifest and not the junction's files (LINK-1), so a condition there would leave it unchecked when the target turns private.
- For the same reason, `entity new` of one entity renders the entities that refer to it (section 1).

## 8. `ON DELETE RESTRICT`

Bob can no longer make a row that stops Ann's delete. Rows that exist still do, and so does one a job wrote, or one from before the diary
changed hands. Nothing is deleted or cleared by an upgrade, and `on_delete:` doesn't change.

**One row further down it is still possible, and accepted.** Whoever may read a shared row may refer to it. If that shared row goes with somebody's private one by an
`on_delete: cascade` the author wrote on a plain `belongs_to`, a `restrict` key onto it holds that private row's delete back too. Declare it `part_of` instead: it is then as private as its owner, and nobody else can
refer to it.

**Who can read a private row can name it too:** a requester whose scope reaches past their own rows (an organization's admin) may point a shared row at Ann's, and that holds her delete back as well.

The upgrade text says:

- Run `codegen project update`, then `entity new --all` and `junction new --all`. With the new runtime alone, nothing is checked yet.
- Code that names a private row and runs with no requester, or for no tenant, now throws. Wrap it (`systemActor(tenantId)`, or the person): it has to name the tenant.
- No person can refer to a synced row whose owner isn't known. `select count(*) from accounts where user_id is null;` says how many there are.
- Creating a row that names a deleted one, or moving a row onto one, is a 422. Before, it was written and read back `null`.
- To find old rows, where the referring row has a user too:
  `select n.id from notes n join diaries d on d.id = n.diary_id where n.user_id <> d.user_id;`. Where it has none, the data doesn't say who wrote it.
- Ann still gets a 409 while such a row is there. Clear the key, or delete the row, as the app's own work.

## 9. Targets

Nest and Hono share the repository and the body, so nothing is written twice; the parity gate gets one request with a hidden id. SQLite
has no repositories (PART-2), so nothing is printed there.

## 10. Tests

On Postgres, in `test/scaffold/tests/`, two people in one workspace. For each write in section 3, as Bob: Ann's id, a deleted id and an unknown id,
the three bodies compared as text after the id is taken out, and nothing written.

- The targets: `user_tracking` with and without a tenant, a part of a private owner, a kind of a private base, a base with a private kind's owner.
- The keys: a `belongs_to`, a role, a field's `foreign_key:`, a junction's payload key.
- Ann passes; so do an org admin for a member, a superuser and a job. No requester throws.
- A row that already points at a hidden one: another column is updated, the whole row is sent back, it is upserted; moving it to a second hidden row is refused.
- A batch with a parent and its child; a batch with one refused row leaves none. **Bob's batch that names Ann's id in a row found by another unique, and points
  at it in the next, is refused.**
- An upsert as Bob over a unique that Ann's row holds: the same answer whatever her row names.
- A sync run as Bob, with the external id of Ann's row and with one that names nothing: the same words, and her local id in none.
- **A deleted account:** a purchase that names it, over REST, tRPC and MCP: the unknown id's 422. Its older purchases: another column changed, the whole row sent back,
  moved to a second deleted account (refused). An upsert and a sync onto it: written. A superuser, and a job: refused on create, as a read would.
- A `match:` over a private target: 422 for both ids (today 201 and, where it is required, a 500).
- `systemActor(undefined)` and `systemActor(null)`; a synced row with no owner.
- A kind's update and `updateLink` with the key it has, in capitals.
- **Nobody can stop Ann from deleting her own private row,** over HTTP on Nest and on Hono. Bob points a row at her plan; and Cy does it from another workspace, through an entity
  that is one person's and has no tenant, which no tenant key covers. Both get the unknown id's 422, and Ann's delete works. (Run on main: both were a 201, and Ann got a 409
  about a row she can't see.)
- A statement count: none more for a reference that isn't checked.
- `entity new diary.yaml` alone, after `user_tracking` is added, changes the repository that refers to it: by a `belongs_to`, by a role, and by a field's `foreign_key:`.

**Broken once on purpose:** take `references` out of `followed()`, and see each write fail by name. Then print the list without the role.

Unit: `checkedReferencesOf` for each row of section 1's table, one column declared twice, and the manifest's text. Goldens that should move: `test/relations-golden`
(`saved_view.parent_view`), what is printed for the scaffold set and the CRM smoke, and the baseline wherever something refers to an entity with `soft_delete`. A golden that moves for
another reason is a fault.
`survey_question.follows` in the scaffold set is a self reference on a private part under a version: the batch test and `draftFrom` use it.

## 11. Files, in order

| | File | Also held by |
|---|---|---|
| 1 | `src/emitters/relations/scope.ts`, `types.ts`, `build-graph.ts`, `emit-manifest.ts` | |
| 2 | `runtime/base-classes/base-repository.ts`, `integrated-entity-repository.ts` | the dates and imports lane (the upserts) |
| 3 | `templates/entity/new/backend/entity-locals.js` (`:2205`), `repository.ejs.t` (`:69`, `behaviors`, the pair writes) | the custom fields lane |
| 4 | `templates/junction/new/prompt.js`, `repository.ejs.t` | |
| 5 | `src/parser/validate-inheritance.ts` (`inheritanceCounterparts`): who is rendered again | |
| 6 | fixtures, tests, goldens; `USER-1.md`, `LINK-1.md`, `CLAUDE.md`, `yaml-reference.md`, `links.md`, the migration text | |

Not touched: `src/derived/constraints/**` (tenant keys), `known-errors.ts`, `src/emitters/frontend/**`, `src/derived/rows/**`.

## Decisions open to argument

| Decision | Alternative | What that costs |
|---|---|---|
| A create or an update asks what a read asks, so Ann's own deleted diary is refused | Ask only whose it is, lifecycle off | One word to flip. Ann can then name a row she reads as missing, and a junction and a link entity answer differently |
| The list is printed only where there is one, and referrers are rendered again | Always print it | Safe whatever is rendered, but every repository in every app changes |
| A key the row already has passes | Refuse it, as an unknown id | Simpler, no extra statement; every form that sends a whole row fails on old rows |

## Run first

- The batch of section 2 that names Ann's `id`, against today's `upsertMany`: it was read, not run. It decides nothing about the mend, but shows that the test can fail.
- A group Actor whose member column is a plain field: with a `foreign_key:` it is on the list as any field's key; without one an unknown id is taken too.
- Whether `site → region` in `relation-scope.test.ts` writes its keys through the repository. If so, those writes are refused now, and the test says so.
- How tRPC and MCP print this refusal, for both ids.

What is settled, and isn't to be looked up again: grants never change `scope` (whose rows somebody sees is `RequesterContext.scope` alone); identity's entities aren't private;
the auth starter's `connection` is private, and nothing codegen ships refers to it.

## Not in this

- **A unique that isn't per person** (Ann's link blocked by Bob's, a title that says "already taken"). It needs the user column behind the tenant in
  `src/derived/constraints/uniques.ts`, and in every upsert's conflict target. This step only stops new links onto a private row.
- Another tenant's row through a reference that isn't checked: tenant keys.
- A shared row that names a private one still shows its id to the whole workspace.
- Somebody without `diary.read` can still tell a workspace's own diary from none, by a reference to it. A permission is not a row.

## As built

Where the text above and this differ, this and the code are right.

- **One check, one statement.** `followed()` lists a part's owner, a link's ends, a kind's base's owner and `behaviors.references`. `readableAmong` asks through
  `rowsNamed` (`scope-filters.ts`), as custom fields do. A value that many rows of a batch name is asked once.
- **`create` checks what it will write.** It stamps the tenant and the user first and checks the stamped values, so a stale session can't make a row in a
  deleted household by leaving `household_id` out.
- **A kind's order.** A create asks its own keys before either row is written, and the base's repository asks the base's. An update reads and locks the pair, then
  asks its own keys, and a key the row has passes. An upsert writes the base first, asks its own keys once the `id` is known, and a refusal takes both back.
- **A key that passes because the row has it.** `assertFollowedReadable` returns those keys, each as its own column, and `update`, a kind's update and `updateLink` set them
  over the input before the `match:` columns are derived. The upserts and a sync ignore them.
- **A `match:` column is never a checked key that SQL fills.** A column that a relationship, a role or a field declares is sent by the caller and held to the target's, not
  derived, so the check always sees a value. Tried for a `belongs_to` and a role.
- **A row with no tenant and a required reference onto a tenant's row** is refused when it is generated (KEY-1), so no key is left that Postgres would skip.
- **Two asks and a deleted row** are as said in sections 2 and 5.
- **Tested in.** `test/scaffold/tests/checked-references.test.ts` (the runtime, on hand-written repositories); `checked-references-generated.test.ts` (the printed
  writes of a kind and a link); `src/__tests__/emitters/relations/checked-references.test.ts` (which keys, and the manifest's text);
  `src/__tests__/cli/checked-references.test.ts` (who is rendered again); the parity gate (HTTP, on Nest and on Hono). tRPC and MCP have no test of their own here.
- **Not looked at** from "Run first": a group Actor's member column, and how tRPC and MCP print the refusal.

