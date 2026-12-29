# USER-1 — a row that belongs to a user is read as that user, or refused

**Status:** built. **Closes:** #617, #712, #830. **Stands on:** LINK-1 (`docs/specs/LINK-1.md`), which adds `ends` to `ScopeConfig`, and
IDENT-1 (`docs/specs/IDENT-1.md`), which owns how a synced row and its parents are found: by tenant alone. Whose row it then is, is this spec's.
**Revises:** ADR-042 §4, ADR-043, TEN-1 §3.4, REL-2 §3 and its Found #5, PART-2's create, LINK-1's end check, EVT-7's payload rules.

`behaviors: [user_tracking]` says a row belongs to a user. Three things were wrong with it, and one shipped starter showed why it matters.

## The problem

1. **No requester meant no filter.** `entityScope` (`src/emitters/relations/scope.ts`) printed `enforcement: 'strict'` only for a tenant-scoped
   entity. Any other `user_tracking` entity was `'lenient'`, and `userScopePredicateFor` (`runtime/base-classes/scope-filters.ts`) then
   returned no predicate when nobody was asking.
2. **The column wasn't there.** The behavior declared `created_by` / `updated_by`, the table got neither, and the predicate read `user_id`.
   Every fixture that ran a user scope declared `user_id` by hand.
3. **A write could name anybody.** `stampTenant` guards the tenant on a create and an update. Nothing guarded the user.
4. **The sign-in starter served its connections.** `connection.yaml` (`examples/auth-integrations/`) had a `user_id`, no scope and five
   generated routes, and its response schema listed `access_token_encrypted` and `refresh_token_encrypted`.

Measured on Postgres 16 with generated code: `note` (`user_tracking`, a hand-declared `user_id`), an unscoped `notebook` that has many notes,
`memo` (`user_tracking` alone), an Integrated `lead`, and the starter's `connection`. A and B own one row each.

| | Before | After |
|---|---|---|
| no requester: `list()`, `count()`, a finder, a notebook read with its notes; `update` of B's note by id | A's and B's; written | throws |
| as A: `create` naming B, or `update(mine, { userId: B })` | written; the row is B's | `CrossUserWriteError` |
| as A: `create` naming nobody | a NOT NULL violation | A's row |
| `memo`, as A: `list()` | "table has no column 'userId'" | A's rows |
| as B: an integration upsert of an external id A already synced | A's row becomes B's | `OutOfScopeWriteError`, A's row untouched |
| as A: `GET /connections` | everyone's, with the encrypted tokens | no such route |

## The decision

**A table with a tenant or a user axis is read with a requester, or refused. There is no second mode.** `'lenient'` was kept so that adopting
user scoping changed nothing. What it did was return every user's rows to whoever forgot the boundary. It is deleted with its knob, not turned off.

Nothing shipped relied on it: the only failures were tests that stated the knob or the old columns, two seeds with no requester or no owner, and one
test that named another user. Under `http: hono`, `createApp` asks who is asking before every route, and refuses to start when it can't (WAYS-1).
Jobs already run as the system actor, superuser on the user axis, in the run's tenant (`tenantRunScope`). So there is no exception list.

**`user_tracking` means ownership: it adds `user_id`.** `created_by` / `updated_by` leave the behavior and the docs. Nothing emits them, and who
changed a row is another fact. An entity that wants one declares an ordinary field, and its bodies then take it like any field.

**One rule for whose row a write makes.** The owner is the `userId` the write names, else the acting user. Either way it must be a user whose rows
this requester can read: itself in `'user'` scope, a member in `'org'` scope, anyone for a superuser. The system actor is not a user, so a job that
creates a row names its owner. The alternative, letting a caller hand a row to somebody else, makes a row vanish from its writer and appear among
another user's: the same hole the tenant stamp closes. `userId: null`, where an app's own nullable column allows it, is a row that belongs to nobody:
only a superuser may write it, and only a superuser reads it.

## The shape

**The refusal: `tenant-context.ts`, `scope-filters.ts`, `base-repository.ts`.** `ScopeConfig.enforcement`, `BaseRepository.scopeEnforcement`,
`ChildTenancy.scopeEnforcement` and the `enforcement` parameters go, from `UNSCOPED` and LINK-1's link scopes too, so a link with a user-tracked end
needs a requester as one with a tenant-scoped end does. `getTenantId(owner)` returns `string | null`, never `undefined`.
`requireRequester(owner?)` puts the repository or the hop in its message, as `MissingTenantIdError` does. The middleware's `onUnresolved: 'unscoped'`
keeps its name (ACCESS-2 will settle what an anonymous request may do); only its comment changes, because nothing runs unscoped any more.

**Who is in scope: `scope-filters.ts`.** One table, `USERS_IN_SCOPE: Record<RequesterScope, (ctx, owner) => readonly string[] | null>`, answers whose
rows a requester reads and writes (`null`: everyone's). The predicate and the write guard both read it, so they can't disagree.

**Writes: `BaseRepository.stampScope(input)` and `guardScopeOnUpdate(input)`** apply the tenant's rule, then the user's. Every caller of
`stampTenant` / `guardTenantOnUpdate` calls these instead: `create`, `update`, `integrationUpsertOne`, the generated `upsertByNaturalKey`, a
junction's `updateLink`. `CrossUserWriteError` sits beside `CrossTenantWriteError`.
A request that meets it is answered 403 `row_of_somebody_else` (28 December; it was a 500), unless the id names the app itself, which is the app's mistake.

**A part names an owner its writer can read.** A part of a user-tracked owner has no user column, so nothing above guards it: as A, a checklist item
created in B's checklist, or moved there, would leave A and appear in B's. LINK-1's end check moves from the junction repository to `BaseRepository`
as `assertFollowedReadable`, and reads both lists: a link's `ends` and a part's `ownerScope`. A `create`, and an `update` that names the key, make one
primary-key read of the owner under its scope and the part's tenant, and answer as an id that names no row does (422). An `update` leaves the owner's
lifecycle out, as every by-id write does, so a part of a soft-deleted owner can still be written back whole. *(Not since LAYER-3: a by-id write finds live rows only,
so such a part is not found until its owner is restored, and an update that would move a live one under a deleted owner is refused, as a create is. Only the two
upserts leave the lifecycle out.)* This also refuses a create under a
soft-deleted owner, which PART-2 left open. The two upserts (`integrationUpsertOne`, `upsertByNaturalKey`) check the owner with its lifecycle left out. An
entity that follows no row pays nothing.

*`MetadataEntityRepository.upsertMany` with a conflict target was refused here on a user-tracked table, a part and a child. Since UPSERT-1
(`docs/specs/UPSERT-1.md`) it is the same statement as `upsertByNaturalKey`, in `BaseRepository`, which stamps each row, checks its owner and carries the scope on every table. Only a family child's second
statement is still printed, with the condition below.*

**A conflict carries the scope.** Where the scope has a user axis at any level (`hasUserAxis`, `src/emitters/relations/scope.ts`: the entity's own, its
base's, its owner's), an upsert's `DO UPDATE` carries the scope a by-id write has (`scopeAnd()`), and a refused row is `OutOfScopeWriteError`. A family
child's upsert writes its base first, on a savepoint, so a refusal of the child takes that back too, in a caller's own transaction as well.

**The column: `src/schema/user-column.ts`.** The behavior's one field is now `user_id`: uuid, NOT NULL, indexed, no foreign key (the users table is
the app's, as the tenants table is). `fieldsWithUserColumn(def)` returns the entity's fields with that column among them, exactly as if the YAML had
said `user_id: { type: uuid, required: true, index: true }`. An entity may declare the column itself, as a field or as a `belongs_to`'s key, and keeps its own
type, key and nullability; it gains the index (none when the field is `unique: true` with no tenant, #511's rule). A declared field is `uuid` or
`string` (sign-in providers use both); anything else is refused by name. The backend's locals and the sink's input start from this list, so the table,
the output body and its example, a finder's and a search filter's type, the custom-field check, an event's payload and the synced projection all have
the column without a rule of their own. What does know the column by name is what must not write it:

| Reads `userColumnOf(def)` | For |
|---|---|
| `entity-locals.js`, DTOs | out of the create and update bodies |
| `buildIntegrationSurface`, `buildSinkInput` | out of the columns a conflict copies through; optional on the write surface (below) |

R11 (`inheritance.ts`) lets a natural key name an added `user_id`. The behavior's field says `declarable: true`, which two whole-set checks read: a
pattern's composition no longer calls a declared `user_id` a conflict, and an inverse `has_many` may name an added one.

**Synced rows.** A sync runs as its job: the system actor, superuser on the user axis, in the run's tenant. The **record names its owner.** `userId`
stays on a user-tracked entity's integration write surface, optional, and `stampScope` checks it as any named owner (a job may name anyone). When the
record names none, the generated sink fills in the run's `userId`. `'system'`, what the poll and webhook examples pass, names nobody, so such a record
is refused by name before any statement. An app whose `user_id` is a `belongs_to` onto a synced user names the owner by that user's external id. Where that
key is nullable, a record that arrives before its owner is a row that belongs to nobody, and the next run that finds the owner gives it to them.

On a conflict a row keeps the owner it has: `user_id` is set to `coalesce(<the row's>, <the write's>)`, so only a row with none gets one. The `DO UPDATE` carries
the scope a by-id write has. So a job updates A's row and leaves it A's, and a
request made as B is refused and writes nothing.

**Custom fields.** `user_tracking` with `eav_value_table: true` is refused, by validation and at generation: a value belongs to the row it describes, and the
second user to save one would lose the whole save (`eavValueTableIssues`, UPSERT-1; `tenant_scoped` is allowed since). The dual writes, from the create use case and from a sync, take the owner from the saved row, never from the body or the record.

**An event's payload.** `created_by` / `updated_by` had a rule of their own in `prompt.js`, which read them from the request body. The rule goes: a key
that names a column of the table, whatever made it (`tableFacts`), is read from the row, on a create, an update and a delete alike, and any other is a
`TODO` that types. A payload key can no longer name a
body field that isn't there, so the fallback onto the body goes with it (#830).

**The starter.** `connection.yaml` drops its `user_id` field for `user_tracking`, and adds `api: false`, `generate: { writes: false, commands: false }`
(only the store writes it, because only the store encrypts) and, in its `entity:` block, `sync: api` (never an Electric shape). Its `queries:` stay.

| Path | Runs as |
|---|---|
| the OAuth callback | whoever started the connect, in the tenant and with the roles they had there (ACCESS-2b-2); when somebody else is signed in, it is refused with a 403 (AUTH-1) |
| the facade, from a route | the caller |
| the reader and the token writer, from a job (the background refresh) | the job: system actor, superuser, the run's tenant |
| the reader and the token writer, from a request | the caller, so a request can't call out with someone else's connection |

The starter elevates nothing itself, so passing another user's id to the facade finds nothing. `disconnect(id)` and `markRequiresReauth(id)` read the row
first: another user's id gets the answer an id that names no row does, and nothing is written.

**OpenAPI.** `api: false` alone would not do: the module registers every entity's DTO schemas, routes or not, so `ConnectionOutputDto` would stay in
`/docs-json`. `openApiSchemas` (`entity-locals.js`) is empty when `apiSurface.http.enabled` is false, and the Nest module then has no constructor. The
DTO files are still written; nothing serves or registers them.

## Every shipped starter, checked for the same two mistakes

| Table | Per user with no scope | Secret in a response |
|---|---|---|
| `connection` (auth-integrations) | yes, fixed here | yes, the encrypted tokens, fixed here |
| `membership` (identity) | has `user_id` and stays unscoped: it is read to work out who the requester is, and by admins about others. No route or command | no |
| `user`, `workspace` (identity); `auth_oauth_state` (auth) | no: not per user; read only by its single-use state | no |
| `field_definition`, `field_value` (`examples/eav`, not in the package) | yes: routes, and a `user_id` nobody filters. Left alone: a team shares its field definitions, so the scope they lack is a tenant's, not a user's | no |

## An encrypted column never leaves the app

The starter's file closes `connection`, but an app that vendored it before has its own copy, open. After an upgrade `entity new --all` succeeded, said nothing, and
`GET /connections` went on giving out both tokens. So it is a rule now, and not only a file: **an entity with a column whose name ends in `_encrypted`, which this project
would give to a caller, stops `entity validate`, `--dry-run`, `entity new` and `junction new`** (the one pre-flight, CLI-2), before anything is written.

```
connection.yaml — 'connection' would give out access_token_encrypted and refresh_token_encrypted through REST. A column whose name ends in '_encrypted' never leaves the
app, so close the entity. The app still reads it through its service, and a route of your own gives out what you choose. Route files from an earlier run stay on disk,
unused: delete them. What to write:
   • set 'api: false' at the top level
```

The rule is `encryptedIssues` (`src/derived/api/encrypted.ts`), beside the neighbour rule of ADR-051. It has no list of its own:

| Asked | Of |
|---|---|
| which columns leave | `entityTableColumns`, every column of the table, for a way in and a command. Since HTTP-1 their answers leave out what `outputColumns` does, a `match:` copy among it, but the service's read still has the whole row, for a route an app writes over it: the rule keeps to the safe side. `outputColumns` for a feed. So a column counts whatever made it: a field of any type and spelling (`tokenEncrypted` too, and `keyAEncrypted`) that can hold a ciphertext, a key, a `match:` copy of another entity's. A boolean, a number and a date can't: `is_encrypted` is no secret. Which column is one, the runtime says (`isEncrypted`, `runtime/base-classes/encrypted.ts`), for both. A pattern's `columns:` reach no table |
| through which ways in | `waysInOf`, of those the project generates (`projectWaysIn`) |
| as a command | `commandsDisabledBy`, under pattern-stack wiring. Nest has no commands table |
| as a live feed | `asksForFeed` and, for a link, `linkFeed` |

A target that generates tables only (SQLite) gives nothing out, so nothing is asked there.

**What it says to write is what is open, and no more:** `api: false`, `generate: { commands: false }` (with a `writes: false` that is there kept), and what would contradict
them: `expose:` goes, a `sync: electric` becomes `sync: api` on the entity and whatever changes with it (`changedTogether`), and an `api.includes` path through the entity
comes out of the entity that has it. With all of it written the same project generates.

**What still shows a closed entity's column.** Two things did, and both are stopped where the column leaves:

| | |
|---|---|
| a family kind, read with its base's columns | the open kind is refused, naming the base. The kind's feed has its own table's columns only, and is not |
| a link (`pattern: Junction`), which has no `api:` | refused when it is a live feed, or an `api.includes` path names its rows |
| a part in its owner's read, a reference whose shape lists the column | nothing: both leave out an entity with no way in (`ShapeHop.exposed`) |
| another entity's include | nothing: a path through an entity with no way in is refused already |
| a base over a closed kind | nothing: a base is read without its kinds' columns |

| Decision | Alternative | To flip |
|---|---|---|
| It stops the run | A warning: the run that leaves the tokens served would still exit 0 | The severity |
| The name decides, whatever the type | A key on the field that says so. An app that vendored the file has no such key, so it would hear nothing | A new key |
| Only what this project generates counts | What the YAML leaves open, as EAV-1 asks. A config that turns a way in on is asked again on its next run, so nothing opens in silence | One filter |
| An app that means to give a ciphertext out (its own clients decrypt it) names the column otherwise, or writes the route | A way to say "yes, this one" | A new key |

Not covered:

- **a secret under another name.** The rule reads one ending, in any spelling. It does not look for `secret`, `api_key`, `token` or `password`: nobody should trust it for those;
- the semantic model (`generate.semantic: true`): it lists every entity's columns, closed or not, and an encrypted string as searchable, for whatever the app builds on it.

**Events leave it out too** (LAYER-3, "An encrypted column is in no event"), closed or not: it is in no lifecycle or change event, and a declared event that lists it is refused.

## Tests

Postgres, `test/scaffold/tests/user-scope.test.ts`. New fixtures: `memo` (only `behaviors: [user_tracking]`), `pin` (a declared
`user_id`, a nullable string), an unscoped `memo_book` that has many of both, `synced_memo` (Integrated), `card` / `photo_card` (a family). `region`,
`site`, `sensor` and `checklist` lost their hand-declared `user_id`. `attachment` / `scan` is a family whose base has no user axis and whose child is a part of
a `memo`. `connection` is the starter's own YAML, through a symlink. All but U-2 failed on the code before the fix.

- **U-1** no requester: `list`, `count`, a finder, `findByIds([])`, an include from `memo_book`, a hand-written read with `rootScope`, `update` and
  `delete` each refuse, naming the repository or the hop, and nothing is written.
- **U-2** as A, A's rows; `'org'`, its members'; `'org'` with no members, none; superuser, all.
- **U-3** `memo` over its service: created with no `userId`, read back, listed, updated, deleted. `userId` is in neither body schema, and in the output's.
- **U-4** as A, a create or an update naming B is refused. An org admin may name a member, not an outsider. An admin's own create is the admin's. A
  job's create without an owner is `MissingUserIdError`; with one, it is that user's.
- **U-5** tenant and user together: both stamped, each refused on its own. **U-6** a family child is stamped through its base.
- **U-7** a job syncs a record that names A, then the same external id naming B: the fields change and the row stays A's. A record that names nobody, or
  `'system'`, is refused and nothing is written. As B in a request, A's external id is refused, whoever the record names.
- **U-8** as A, a `checklist_item` created in B's checklist, or moved there: the 422 an id that names no row gets. Under A's own soft-deleted checklist a
  create is refused, and an update that names the checklist it has is not found until the checklist is restored (LAYER-3).
- **U-9** as A, `scans.upsertByNaturalKey` with the key of B's scan and A's memo is refused, and neither row changes, in a transaction that goes on too.
- **U-10** the starter's store over the repository, on both wirings (LAYER-3b): as B, `disconnect` and `markRequiresReauth` answer A's id as
  one that names no row, and nothing is written. As A, a refreshed token is saved. As B, a grant that names A is refused.
- **U-11** a `shift` synced before its `crew_member`: nobody's, then that member's on the next run, and theirs through a record that names another member or
  none. Another member's own sync is refused, before and after.

An encrypted column: `encrypted.test.ts` (each way in alone, what a project doesn't generate, each neighbour, a link, and the edits made as printed and asked again) and
`encrypted-columns.test.ts` (the starter's older copy and its new one through the CLI, on Nest, with live feeds and on pattern-stack).

Unit: the refusal and `USERS_IN_SCOPE` per scope, `userId: null`; the column emitted, adopted both ways, implied by a pattern, a `json` field refused;
the DTO bodies; a search filter on an emitted `user_id`; `eav_value_table` refused; the sink's fill, compiled too; an event payload with a plain `created_by` and with
a `belongs_to` on it, on created, updated and deleted, and with `created_at` and the tenant's column; the generated `connection` with no route, command or
OpenAPI schema. Smokes: nothing in `/docs-json` mentions a connection, and an event on a delete that names `created_by` compiles (`test-smoke`); a grant,
another user refused the connection, and a job's refresh, on Postgres (the pattern-stack smoke's `authCheck`).

## What an upgrading app sees

- **Reads and writes of a user-tracked table outside a request now throw:** seeds, scripts, timers, webhooks, event handlers, public routes. Wrap each in
  `withRequester`: `{ userId }` for a user, `systemActor(null)` for the app's own work, or `systemActor(tenantId)` for one tenant's, and a user's `tenantId` when the table has a
  tenant. Jobs need nothing, except to name the owner of a row they create. An unscoped entity that refers to a user-tracked one needs a requester too,
  because its default read includes the reference. Behind the auth guard, a request with no user is a 401 as before; so is a public route with none, as
  a tenant's is (a 500 until ACCESS-2b-2).
- **A migration when the entity declared no `user_id`:** a NOT NULL column and its index. On a table with rows the `ALTER` fails (tried). Declare
  `user_id: { type: uuid, nullable: true }`, backfill, then delete the declaration. An entity that declared it gains at most the index.
- `userId` leaves the create and update bodies; one sent is ignored. In code, naming another user is refused. An `api: false` entity leaves `/docs-json`.
  `created_by` / `updated_by` are ordinary fields now, so a declared one is in the bodies.
- A declared `user_id` that is neither `uuid` nor `string` (an integer id) is refused at generation.
- **A synced record names its owner** (`userId`), or its run does; a run for `'system'` with a record that names none now fails that item. An external
  record has one owner per provider (and tenant): the first to sync it. A later sync by another user updates it and doesn't move it; to move it, `update` it.
- A `create`, an `update` or an upsert that puts a part under an owner the caller can't read is a 422. For a `create` and an `update` that
  includes a soft-deleted owner; an upsert may still write such a part back.
- Delete a hand-written `scopeEnforcement` (a compile error where it says `override`), and `enforcement` from a hand-written `ScopeConfig`.
  `getTenantId(owner)` takes the owner alone, so drop the first argument of a hand-written call.
- An event whose payload names a column a behavior or the tenancy adds now carries it; it published `null`. Over a nullable one (the tenant's,
  `external_id`) the key needs `nullable: true`, or the use case doesn't compile, as for any nullable field. Only an `events/*.yaml` file can say it; an
  entity's inline `events:` block can't, so such an event moves to a file.
- The starter's files are the app's own copy, so make the edits above by hand (generation stops until `connection` is closed), take the two use cases that changed, and delete the controller and the
  write use cases `entity new` leaves on disk (the README lists them). The table doesn't change. `/connections` goes; a settings page calls
  `ConnectionsService.listByUser` from a route of the app's. A connection one user shares with others needs `'org'` scope around the call.

## Not in this

- A permission check (ACCESS-2), and any other meaning for `api: false`. With `generate.frontend: true` the frontend still writes everything for such an
  entity: a client whose `list` and `get` call routes that don't exist, a collection and a store entry over it, and field metadata. The starter's
  `fields/connection.ts` names both encrypted columns ("Access Token Encrypted", "Refresh Token Encrypted") and says `list` and `get` are possible. No row
  or token reaches the browser: every call is a 404.
- Owner-checked list and disconnect routes for the starter (#299). The scope now makes that check for them.
- **A key that holds one column back from responses.** An entity with routes answers with every column it has. The starter is safe because it has none.
- Electric shapes of user-tracked tables, which carry no filter (#733), and a user column under another name.
- Following an owner that changes upstream. The row keeps its first owner, so a record that names another is a change the differ reports on every run.
- Telling the caller that an `update` or `delete` matched nothing (#948). Under Nest with events installed, a service's `update` of an id that matches no
  row throws a `TypeError`; the starter's two writes read the row first, so they don't meet it. And a service's `delete` that matched nothing still
  publishes `<entity>.deleted`: as B, a delete of A's id leaves A's row and announces that it is gone. The rewrite of the services' events (LAYER-3) owns both.
  *(Closed there: both are a not-found, and nothing is announced. U-12.)*
- A unique per user: the user column isn't prefixed onto uniques as the tenant's is, so name it in `unique_indexes:`. The starter's one connection per
  user and provider is still held by its store, not by the database.
- A reference, other than a part's owner, that names another user's row. Built since: REF-2 refuses it.
