# LAYER-3 — writes and events live in the service, in its transaction

**Status:** built (2026-12-23), reviewed, on top of ACCESS-2a
**Depends on:** ADR-049 (§1 the layers, §2 a service emits its own entity's events), LAYER-2
**Builds on:** EVT-7 (`emits:`), S-1 (the `events` system), RFC-0006 (the pair writes), JUNC-0 (junction writes by the
pair), PW-1 (the class graph), VERSION-1 (`changing()`, a version's operations, `insert_only`), UPSERT-1, FAM-1 and FAM-2
**Closes:** #948 (an update of a missing row returns `undefined` typed as the entity)
**Next:** LAYER-4 (custom fields through the owner's repository)

## What this step does

Two paths recorded events before it, and neither was the service's own.

- **Lifecycle events** (`contact.created`, `contact.updated`, `contact.deleted`, `contact.field_changed`). `BaseService`
  built them after the write and handed them to `emitSafely`: no transaction, not awaited, every error logged and dropped.
- **Typed events** (`contact_created`, when the entity declares `emits:`). The create, update and delete use cases opened a
  transaction, called the service with it, and published.

Now there is one path, in `BaseService`. A write and every event about it are recorded in one transaction, so
they commit together or not at all. `emitSafely` is deleted, and each write use case is one line that calls the service.
LAYER-5 deletes the use cases.

**Why `emitSafely` couldn't stay and take the transaction.** Once a statement fails, Postgres refuses the rest of the
transaction, and `COMMIT` then rolls back without raising an error. A swallowed event error would report a write that
was never saved.

## One rule for a row that isn't there

An `update` or a `delete` of a row that doesn't exist, is outside the caller's scope, or is already soft-deleted throws the
same not-found. No event is recorded, and the transaction is rolled back. It holds for every entity: plain, part, family
child, EAV.

| | Before | Now |
|---|---|---|
| `PATCH` on a missing row | 404. With events installed, 500 (`BaseService` snapshots `undefined`) | 404 |
| `PATCH` on a soft-deleted row | 200, and the deleted row is changed (a family child: 404) | 404 |
| `DELETE` on a missing row, or a second `DELETE` | 200, and `contact.deleted` is announced for it. With `<entity>_deleted` in `emits:`, 404 | 404 |
| A successful `DELETE` | 200 | 200 (204 with no body since HTTP-1) |

**The repository.** `update` and `delete` match live rows only: the rows `findById` sees. Each returns the row, or `null`, and
is typed so. `delete` returns the row it removed, through `RETURNING`; a soft delete matches `deleted_at IS NULL`, so a second
one matches nothing.

**`restore(id, tx?)`** is new. `update(id, { deletedAt: null })` was the only way to bring a soft-deleted row back, and this rule
closes it. `restore` clears `deleted_at` on a deleted row in the caller's scope and returns the row, or `null`. It is on the
repository only: no route, no command, no event. On an entity with no `soft_delete` it throws, naming the repository. A
family child of a soft-deleting base gets a generated one, which restores the base row. Nothing in the repo relied on the old
way: no sink, starter or subsystem restores a row by an update.

**One message, one place.** Every not-found of a generated service, `get` included, says `<Entity> <id> not found`, from
`BaseService.notFound(id)`.

| From | Text before |
|---|---|
| `get` | `Contact not found: <id>` |
| `update`, the with-fields read | `Contact <id> not found` (unchanged) |
| `delete`, when the entity emits `<entity>_deleted` | `Contact with id <id> not found` |

The class is `NotFoundError` (`runtime/errors.ts`) on both targets. Under Nest, the filter ACCESS-2a added answers an `AppError`
with the body Nest's own exception has. A family child's `page` and `search` refuse a sort the same way, with
`BadRequestError` (`sort_not_combinable`). A Nest app that mounts generated modules by hand, instead of through the modules
barrel, lists `KnownErrorsModule` itself, or both are a 500.

**The row is asked for first.** An update can also name a row this one is to belong to: a part's owner, which has to be one the
caller can read, or the write is a 422 (USER-1). A soft-deleted owner is one the caller can't read, for an update as for a create:
USER-1 let an update through so that a part of a deleted owner could be written back whole, and such a part isn't found any more. Only the two upserts still do
that. When the updated row itself isn't there, the answer is still not found, whatever
the update names, with events and without. With events the locked read says so. Without, `update` looks for the row before it
passes that refusal on, one read on the failing path only; a family child reads its pair first either way.

**Two answers that are not a throw.** A junction's `detach` and `setPrimary` of a pair that isn't linked do nothing, as before:
the caller asked for a state, and it holds. A link whose ends the caller can't read is not linked for them (LINK-1), so it
stays, and nothing is recorded. And an upsert that meets a soft-deleted row updates it and leaves it deleted.

## Under a version (VERSION-1)

A write to a version, or to anything under it, runs inside `BaseRepository.changing()`, which reads the version, refuses the write if
that is frozen, and holds it still until the commit. LAYER-3 adds a locked read before an update, a `restore` and rows that are not
found, so four things have to hold together.

- **The version is locked before the row under it.** `findForWrite` takes its lock inside `changing()`, and so does the locked pair of
  a family child: the version, the base, the child. The other order deadlocks. An edit held its part and waited for the version,
  while a delete of the draft, or a save that holds it (`lockDraft`), held the version and waited for the part. Shown on two
  connections before it was fixed: 40P01 in seven tests of seven.
- **The guard finds the row the write will match**, the live one, or for a `restore` the deleted one. A deleted part of a frozen version
  is therefore not found, rather than frozen, and so is an update or a delete of a version whose owner is deleted, a `label`'s
  included. An upsert by its key still finds such a row in a draft; in a frozen version it is the 409.
- **Where the guard finds no row, nothing is sent.** `changing()` answers `null`, the not-found every one of these writes has. It holds
  no lock then, and the write is a statement of its own that sees what others have committed since: a deleted list restored in
  between, and an update changed a line of its live version. A new row that names no version is still sent, because the database
  answers for it; one in a frozen version is the 409, and one that names a version that isn't there a 422, and neither is sent. Two
  overloads say which calls can answer `null`.
- **The answers come in one order:** a row that isn't there is not found, then an owner the caller can't
  read is the 422, then a frozen version is the 409, which names the version. The locked read runs before `update`, so under a
  version it asks about the owner first, a family child's base's owner too. Any other part keeps its one check, in `update`.
  Two exceptions. Where only its tenant hides the owner, the version is asked first, so an update of a row in a frozen one is the 409
  whatever owner it names (VERSION-1). And an update of a missing row that names another user, another tenant or a column derived from
  a parent (`match:`) is not found with events, and without them was an error with no status of its own, a 500, until HTTP-1: it is
  not found in both.

A family child's update asks once for both its halves, before the first is written: the base's half may take the row out of the
caller's scope (a patch that sets `deletedAt`). The guard locks a version's own row as strongly as the update will (`lockFor`), so
no lock is raised.

**A version's operations** (`publish`, `freeze`, …) are writes of its row. Each runs in one transaction with its events, the caller's
or its own, so one whose event can't be recorded leaves every version as it was. It records what a write records, for each version
that changed: `updated` (`created` for `draftFrom`), then the event `emits:` declares for it. The version that ended comes
first. There is no `field_changed`, because the row before isn't read. After a refusal in a caller's transaction the owner stays
locked until that ends, so roll it back.

**`insert_only`.** An update or a delete of such an entity is a 409 before anything is read: the same for a row that isn't there, one
the caller can't see and an owner they can't read, with events and without. One method holds the rule (`refuseInsertOnly`).
An upsert that finds its row records no event, since nothing changed (every entity: IMPORT-1).

## The one path (`runtime/base-classes/base-service.ts`)

```ts
async update(id, input, tx?) {
  return this.writing(tx, async (handle) => {
    const before = this.recordsLifecycle() ? await this.repository.findForWrite(id, input, handle) : undefined;
    if (before === null) throw this.notFound(id);
    const row = await this.repository.update(id, input, handle);
    if (row === null) throw this.notFound(id);
    await this.recordWrite('updated', row, before, handle);
    return row;
  }, 'updated');
}
```

| Member | What it does |
|---|---|
| `writing(tx, fn, write?)` | `write` is one write, or all `fn` may record (an upsert: both). Decides the transaction (next section) and runs `fn` with its handle. |
| `recordWrite(write, row, before, tx)` | Publishes the lifecycle and field-change events in one `publishMany(events, tx)`, then the typed event with the same `tx`. Awaited; an error fails the write. The order is today's. |
| `typedWriteEvents` | The generated table of typed events (below). Empty in the base. |
| `eventEntityId(row)` | The id an event carries: `row.id`. A junction overrides it (below). |
| `emitUpserted(result, tx)` | An upsert's events, from the repository's result: a create's or an update's, none when `changed` is false. Awaited, on `tx`. |

**Every write takes `tx` last, and publishes on it**: `create`, `update`, `delete`, the upserts, a junction's `attach`, `detach`
and `setPrimary`, and a parent's fan-out onto those. So a use case of two service calls opens one transaction, passes its handle
to both, and gets every row and every event or none. A `null` `tx` is none, as it is to the repositories and the buses.

`readBeforeUpdate` and `emitKeyedLifecycle` are deleted. `create` calls the repository, then records. `delete` calls the
repository, and the row it returns is the event's payload, so it makes no read first.

An event's id comes from the stored row. An `updated` event used to carry the caller's spelling of the id.

### When a transaction is opened

| Case | Transaction |
|---|---|
| The caller passed `tx` | The caller's. The service opens none, and no savepoint. A family child's repository takes one in its create, update and upsert, which write two rows (UPSERT-1); its delete is one write and takes none. |
| There is an event to write: a bus is installed and lifecycle events are on, or the table has a row for this write | One, opened by the service. |
| A family child, with nothing to record | The one its repository opens today, for both rows. |
| Anything else | None. One statement, as today. |

The service opens it through its repository: `BaseRepository.transaction(fn)`, new, over the existing `inTransaction`
helper, which stays the one place that opens one. The service never holds `db`.

### What it costs

Statements for one write of a plain entity, `begin` and `commit` included (the first three columns counted on the wire):

| | No events | Events, before | Events, now | …and it is in `emits:` | …and `listen_notify` is on |
|---|---|---|---|---|---|
| create | 1 | 2, one not awaited | 4 | +1 | +1 for each publish |
| update | 1 | 3, one not awaited | 5 | +1 | +1 for each publish |
| delete | 1 | 2, one not awaited | 4 | +1 | +1 for each publish |

An update also holds its row's lock from the read to the commit, where one statement held it before. Measured through the
generated contact service on a local Postgres 17, old code and new taking turns, each number the median of the runs (ten without
events, five with), the machine loaded (13 on 14 cores):

| | No events, before → now | Events, before → now |
|---|---|---|
| one create | 0.66 → 0.71 ms | 0.6 → 1.1 ms |
| one update | 0.65 → 0.64 ms | 1.1 → 1.6 ms |
| twenty writers on one row | 1,800 → 2,050 updates a second | 1,384 → **821** updates a second |

Without events nothing changes. With them a write costs half as much again to twice as much, and **a row that many requests update
at once takes about 60% of the updates it took**. Expect worse than that against a database across a network: the lock is now held
for four round trips instead of one, and here a round trip is almost free. The same probe on a badly overloaded machine gave a
quarter. A counter that many requests bump does not belong on an entity with lifecycle events. (The old numbers leave out the
event's own insert, which nobody waited for.)

**Under a version** every write asks the guard first, and an update with events asks it twice: in the locked read and in `update`. Counted on
the wire, `begin`, `commit` and savepoints included, and the version's reads (`FOR SHARE`) among them:

| An update of… | No events | With events |
|---|---|---|
| a part | 4 (1 read of the version) | 7 (2) |
| a part, naming its owner | 6 (1) | 11 (2) |
| a family child, its own column | 7 (2) | 12 (3) |
| a family child, columns of both its rows | 8 (3) | 13 (4) |
| a family child under no version | 5 | 9 |
| a version, one column | 4 | 7 |
| a version, its `label` alone | 1 | 5 |

A delete of a family child takes 6 and 7, and a `freeze` with its event 9. Every read of the version after the first is of a lock already held,
so what they cost is round trips, not waiting. Asking once would mean telling `update` that the locked read has asked: a second way
through the guard, to save a read or two.

### The row an update is compared with

`update` compares the row before and after. The read has to be on the write's own connection. Off it, it misses what the
caller's transaction already wrote, and it needs a second connection while the first is held, which waits for ever on a
pool of one.

`findById` can't take the handle. It is the generated relational read, and its options are the shape of the result
(READ-1 §2.3). So the repository gains one read for writes:

```ts
/** The live row an update is about to change, on the write's own connection, locked until it ends. */
async findForWrite(id: string, input: Partial<TEntity>, tx?: DrizzleTx): Promise<TEntity | null>
```

- **The rows `update` matches**: tenant, user, soft delete and owner all apply.
- **Plain columns, from the core builder**, as the write's `RETURNING` is. Before and after are then mapped by the same
  code, so a difference is a difference in the data.
- **Locked**, so another request's change between the read and the write isn't reported as this one's. The strength is the one
  the `UPDATE` will take: `FOR UPDATE` when the input names a column of a unique index or constraint, else `FOR NO KEY
  UPDATE`. Taking the weaker one first and the stronger one later deadlocks against a transaction that added a row
  referencing this one. Which columns those are is read from the Drizzle table, once per table. A column the update derives
  (`match:`) counts as named. One that a family child's *base* derives doesn't yet, so there the lock is still raised and can deadlock.
  It takes a base whose derived column is in a plain unique and whose foreign key isn't, an update through the child that changes that key
  and with it the derived value, and another transaction that has added a row referring to the same base row and then writes that base
  row. Postgres ends one of the two (40P01), and it can be sent again. No entity in this repo is like that. The fix is for the child's
  generated `findForWrite` to ask its base's repository for its lock too.
- **A family child's is generated** and returns the flat row. It selects from the base first, the order the pair writes
  lock in, and tests the joined base's own `deleted_at`: Postgres re-checks that after waiting for a lock, and doesn't
  re-check a subquery.

**Refused inside `withAllTenants()`**, by the guard the writes have (`assertTenantWritable`), in a family child's generated
one too, and in a child's `restore`. The guard can't be left to the write that follows: a caller may read here and write
another table, as custom fields will (LAYER-4), and would then write about another tenant's row.

A child's `delete` reads the same way, because the base row takes the child's columns with it when it goes: `FOR UPDATE`
when the delete is hard. A child's `update` starts from this read too, whoever calls it. The pair is then proven live, in scope
and locked, so its second statement matches the child's row by id alone. The first can take the row out of the caller's scope (a
patch that sets `deletedAt`, or a part moved to another user's list, before USER-1 refused that); a scoped second statement then matched nothing, and with no event to record the half
that was written was committed under a not-found (the review's finding).

**A refused constraint is unchanged.** Drizzle's `transaction` rolls back and rethrows the error it caught, and
`constraintViolationOf` finds the driver error by walking `cause`. The 409 and 422 bodies hold.

## The typed events: one printed table

`service.ejs.t` prints one row per write that publishes:

```ts
protected override readonly typedWriteEvents: TypedWriteEvents<Contact> = {
  created: (entity, options, actorId) =>
    this.typedEvents.publish(
      'contact_created',
      entity.id,
      { accountId: entity.accountId, contactId: entity.id, createdBy: actorId ?? SYSTEM_ACTOR_ID },
      options,
    ),
};
```

- **A row is the publish call, not `{ type, payload }`.** `TypedEventBus.publish` is generic over the event type, so `tsc`
  checks each payload against its declared event. As data, that check is lost or needs a second import and a cast.
  `TypedWriteEvents<TEntity>` declares its rows as methods, so a child's rows can take its flat row.
- **The base owns `options`**: the write's `tx`, and `metadata: { userId }` from `tryGetRequester()`, or no metadata when
  there is no requester. That is today's rule, in one place instead of five templates.
- **Which rows are printed is the derivation's.** The template loops over `apiSurface.service.publishes` and looks each
  payload up by its event type.

### Where a payload field comes from (`src/derived/events/write-payload.ts`)

Derived once, as facts; the template prints them. The first that fits:

1. `<entity>_id` is the row's `id`.
2. A column of the row, a family child's base columns included.
3. `updated_by`, and on a create `created_by`, is the requester's `userId`. With no signed-in user: `null` when the field is
   nullable, else `SYSTEM_ACTOR_ID`, the id jobs already act under. The app's own actor is no signed-in user
   (`personOf`, revised 27 Dec 2026). Whoever updates or deletes a row did not create it, so
   `created_by` on those two follows the rules below.
4. Any other field the event declares `nullable` is `null`.
5. Anything else is a **generation error** naming the event, the field and the ways out: add the column, make the field
   nullable, or take the event out of `emits:` and publish it yourself.

Rule 5 used to print `null as unknown as string` with a TODO in a file codegen overwrites, so the author couldn't fill it and
`tsc` never saw it. Those placeholders and the "EXTENSION POINT" comments are gone.

### What stays the same

| | Lifecycle and field-change events | Typed events |
|---|---|---|
| Type | `<entity>.created` / `.updated` / `.deleted` / `.field_changed`, and the base's copy for a family child | `<entity>_created` / `_updated` / `_deleted`, when `emits:` lists it |
| Payload | `{ snapshot }`, `{ fieldName, oldValue, newValue }`, or nothing for a delete; without encrypted columns (below) | the event's declared fields |
| Metadata | `{ category, tier: 'audit' }`, from the builders in `lifecycle-events.ts` | `{ userId }` from the requester, plus what the typed bus stamps |

### Who publishes now

The service publishes, so **every** caller of `service.create`, `update` or `delete` records the typed event. Only the
generated use case did. That is ADR-049's intent, and it has consequences an app has to know (see "What an app has to
change").

A row is printed for every write event `emits:` names, whatever `generate:` says. An entity with `generate: { writes: false }`
has the three write bodies too, for its own hand-written methods to call, so its rows are printed and each write publishes.

An upsert records lifecycle events only, and `upsertMany` and the custom-field writes record none, all as before.

**Changed 28 Dec 2026 (IMPORT-1).** An upsert by natural key now publishes the typed event too, `_created` or `_updated`, and
neither event when no value changed (`docs/specs/IMPORT-1.md`). `upsertMany` and the custom-field writes still record none.

## Events under `events.multi_tenant: true`

The typed bus refused a publish that named no tenant, and the generated code named none, so every generated write that
published failed in such an app. With the service publishing, `service.create` itself would have failed there, and with it the
app's own way round.

The rule is where the option is known: `eventTenant(metadata)` in `runtime/subsystems/events/event-tenant.ts` is the
tenant the event names, else the requester's.

- **The typed bus**, option on: takes it, and refuses only `undefined`. `null` is the null-tenant partition, a value like any
  other: a job with no tenant can publish.
- **All three buses**, option on: stamp an event that names no tenant the same way, so a lifecycle event is in its writer's
  tenant. They refuse nothing: a lifecycle event with no requester at all has no tenant, as today. The Redis bus never knew
  the option; `EventsModule` now hands it over, from `forRoot` and `forRootAsync` both.
- **An event is in its row's tenant.** The requester's is the row's everywhere but inside `withAllTenants()`, where a create
  names its row's owner itself. There the service publishes in the row's own tenant (`tenantOf(row)`, new on the repository),
  or the whole row, and any job it starts, would land in the caller's. A bus has no row to ask, so an event published by hand
  there names its tenant or gets the requester's. *Changed by ACCESS-2b-1* (`docs/specs/ACCESS-2b-1.md`): a row of an entity
  with no tenant belongs to none, so when the requester names no tenant its events are recorded for `null`. They were
  refused.
- **A requester who named no workspace**, whose event has to be in one (since ACCESS-2b-1, not one about a row of an entity
  with no tenant), gets the 400
  `workspace_required` the repositories' own error already is (`runtime/known-errors.ts`). Both say they are not worth
  retrying (`nonRetryable`), so an integration run stops at the first record instead of failing each one.
- **Option off: nothing changes.** The bridge starts a job in its event's tenant, so a stamp there would move where jobs run.

## `generate: { lifecycle_events: false }`

A per-entity switch, beside `writes` and `commands`. The base class had the field (`emitLifecycleEvents`) and a comment
promising the YAML for it. It is derived once, printed as that field, and in the editor schema. A family child takes its
base's `false`: a child's snapshot is the flat row, base columns included.

The `auth-integrations` starter's `connection` sets it. Under Nest its store wrote through the generated service
(through the repository since LAYER-3b), so each token refresh recorded a `connection.field_changed` with the old and new
ciphertexts. They are left out of any entity's events now (next section), and the starter keeps the switch: its row holds the
provider's metadata in plain text, and a refreshed token must not be lost because an event failed, since the provider has already
retired the old one.

## An encrypted column is in no event

An event is stored, and goes to everything that listens. So a column whose name ends in `_encrypted` (USER-1) is in no snapshot, and a
change of it is no event, on every path that records a write: a create, an update, an upsert, a junction's, a version's operation, a
family child's under both names, and a `recordWrite` written by hand. An update of nothing else is still an `updated`.

- **One rule**, `isEncrypted(name, kind)` in `runtime/base-classes/encrypted.ts`, a leaf that the generator reads too (USER-1's refusal,
  the event schemas). It asks the name, in any spelling (`key_a_encrypted` is `keyAEncrypted` in a row), and what the column stores: `is_encrypted`, a boolean, stays in.
- **The table says what a column stores.** `repository.isEncrypted(key)` looks the property up in the Drizzle table. The value can't say it: a
  `NULL` has no type, and a decimal arrives as a string like a ciphertext. Nothing is printed for it, so there is no list in a generated
  file to go stale, and a repository or service written by hand has it too.
- **A family child's row is flat, and its table has only half of it.** A key the child's table doesn't have is asked of the table its `id`
  refers to, its base's, by the property and by the column's own name there. `baseScope` isn't it: a family that is only tenant-scoped has none.
- **A key neither table has** (a row widened by hand) goes by its name alone, so it is left out.
- `entitySnapshot(row, isEncrypted)` takes the question as a required argument, so a caller can't forget it.

**The other ways a value gets into an event:**

| | |
|---|---|
| a declared event (`emits:`, or one the app publishes) | A payload field that is such a column is refused by the schema, also when the value isn't a column's (an app that sends a ciphertext on purpose gives the field another name), in `events/*.yaml` (`payload.<field>`) and in an entity's `events:` block (`events.0.body.<field>`): `src/schema/encrypted-payload.ts` |
| a sync's change event (`emit_changes`) | `changedFields` holds old and new values. The generated change emitter hands them to `withoutEncrypted`, which asks the same rule of each field's name, in either casing, so a field the YAML doesn't have is left out too. The emitter names the fields that stay (`is_encrypted`, a boolean), from the YAML |
| the broadcast bridge | Nothing to do: it forwards a fixed list of events and fields, none of them a row's |
| the event-to-job bridge | Nothing to do: it hands a declared event's payload on, and never an audit event |

Not covered: a secret under another name; one inside a JSON column of another name, or inside a relation of a
row handed to `recordWrite` by hand; and a sync's own log
(`integration_run_items.changed_fields`), which is no event and still has every changed value.

## Junctions

A junction row has no `id`; its key is the pair. `attach` calls `BaseService.create`, which takes the event's id from
`row.id`. So its `created` event had none, the outbox insert failed on `aggregate_id NOT NULL`, and `emitSafely`
hid it. **With the error no longer hidden, every `attach` would have failed in an app with events.**

The junction service overrides `eventEntityId` to return `<left>:<right>`, the key `detach` and `setPrimary` already use.
Those two run through `writing`, so the link and its events share a transaction, and record through `recordWrite`.
`deleteLink` returns the rows it removed, as `updateLink` does. The three service methods, and a parent's fan-out onto them,
take the caller's `tx` last.

A link written as an entity (PART-3) takes the entity's path, events included.

## The buses: which are transactional

| Bus | Uses `tx` | A failed publish | Under pattern-stack |
|---|---|---|---|
| `drizzle` | Yes. The event row is part of the write. | The write is rolled back. | yes |
| `memory` (tests) | No. Subscribers run at once, inside the write's transaction and before it commits. | A subscriber that throws fails the write and rolls it back. Events already delivered stay delivered. | yes |
| `redis` | No. Sent at once, before the commit. | The write is rolled back. Events already sent stay sent. | refused |

**A failing event write now fails the user's write**, on all three, and every bus is written before the commit. Its costs:

- An app with events installed and no `domain_events` table can't write.
- On `redis`, writes stop when Redis is down.
- **On `memory` and `redis`, a subscriber must not read or write the row it hears about.** The row isn't committed yet, and
  may never be. Two cases run against the memory bus, which both worked before:

| A memory subscriber on | Does | After this step |
|---|---|---|
| `contact.created` | adds a task for the contact | The contact's own `POST` answers 422 `foreign_key_violation`, and no contact is stored. |
| `contact.updated` | updates the same contact through the service | It hangs. The write waits for the subscriber, and the subscriber for the row's lock. Postgres sees no deadlock. |

On `redis`, a subscriber that reads the row again reads the old one, and a cache then keeps it.

Two errors a bus swallowed get out:

- **`DrizzleEventBus` caught a failed `pg_notify`** (`listen_notify`) and carried on, inside the caller's transaction and just
  before its commit. By the rule at the top of this file, the write was then reported and never saved. With a `tx` the error
  now gets out. Without one, the event row has been stored on its own, and the catch stays.
- **`RedisEventBus.publishMany`** resolved with each command's error in the pipeline's result, and nobody read it. It throws
  the first.

## Both wirings

**Nest.** The lifecycle bus stays the optional `@Inject(EVENT_BUS)` property. A service whose entity publishes a typed event
takes `@Inject(TYPED_EVENT_BUS) private readonly typedEvents: TypedEventBus` in its constructor. The use cases take neither
the bus nor `db`.

**Pattern-stack.** A service got no bus, so lifecycle events were never written there (S-1 left them out). Now both
targets write the same rows. The generated service takes the bus in its constructor, and
`<Entity>ServiceDeps.eventBus` is `ServiceEventBus | null`: required and nullable, so a composition that forgets it doesn't
compile. The composition passes `deps.events.bus`, or `null` when the events subsystem isn't installed.

`ServiceEventBus` is `Pick<IEventBus, 'publishMany'>`, exported from `base-service.ts`: all a service needs, from a file
that is vendored with or without events.

### What a pattern-stack app sees

With the events subsystem installed, after the next `entity new --all`:

- `domain_events` gets one row per create and delete through a service, and one plus one per changed field for an update.
  A family child writes the base's copy too. `payload.snapshot` is the whole row.
- They are `tier: 'audit'`. The drain marks them processed and `bus.subscribe('contact.created', …)` receives them. The
  bridge never starts a job from one.
- They share the drain with the typed events: 50 rows a cycle, one cycle a second unless `listen_notify` is on. A bulk
  write through a service delays the typed events behind it, as it does under Nest.
- Every generated module `uses` the `events` system.
- Writes that skip the service record nothing, as under Nest: integration sinks, the connection store, and identity's
  `WorkspaceService`.

Without the events subsystem, nothing changes: no rows and no transaction.

## The derivation (`src/derived/api/`)

- **`service.publishes: { write, event }[]`**, new, on the service surface: `created`, `updated`, `deleted`, each with its event
  type, and the `emits:` entry it comes from. One rule: the template, the class graph and Studio read it.
- **`lifecycleEventsDisabledBy?: YamlRef`**, new, beside `writesDisabledBy` and `commandsDisabledBy`.
- **`RepositoryMethod.kind`** gains `find_for_write` and `pair_restore`, a family child's generated two.
- **`ServiceMethod`**: a child's `pair_delete` becomes `emitted: false`. The base's `delete` does it.
- **Deleted**: `UseCase.preRead`, and the surface's `notFoundMessage` (the text is the base service's).
- **The access catalog** stops skipping methods that aren't emitted: that line had no subject until now, and an operation is
  gated wherever its body lives. No permission changes.

## The class graph (`src/derived/wiring/`)

- `SystemDependency` gains `event_bus`. Every service node takes it, a junction's included, and takes `typed_event_bus`
  when the service `publishes`.
- Use-case nodes take no bus. Only an EAV create and update still take `db`: they make two service calls in one
  transaction until LAYER-4.
- `useCaseSystems` becomes `servicesSystems`: what an entity's service and use cases take. `SYSTEM_DEPS_FIELD` gains
  `event_bus: 'eventBus'`.
- `resolveServiceConstructorParams` prints the two systems. How a service receives the event bus is a row per wiring, as
  a junction's service is: a Nest property, a pattern-stack constructor argument.
- Only the two buses shape the constructor. The access check (ACCESS-2) adds no argument to a service: an actor's grants
  come with the requester.

**`emit-composition.ts`** changes in four places only, because another slice adds a system beside these:
`SYSTEM_DEPS_VALUE` gains `event_bus`; `publishes` reads the service node; a module uses `events` whenever it is
installed; and a junction's service gets the bus. An entity that publishes with events not installed is still refused, by
name.

## What each write use case becomes

| Use case | Before | After |
|---|---|---|
| `Create<E>UseCase` | with `emits:`, a transaction, `service.create`, publish | `return this.service.create(dto)` |
| `Update<E>UseCase` | the same, `null` when missing | `return this.service.update(id, dto)`, not nullable |
| `Delete<E>UseCase` | with `emits:`, a transaction, read, not-found, delete, publish | `return this.service.delete(id)` |
| EAV create and update | a transaction, `service.*`, `FieldValueService`, publish | the transaction and the two calls. The events are the service's, so they are written before the custom fields, in the same transaction. |

The controller's `if (!entity) throw` and the command's `orNotFound` can no longer fire, so both go, and `orNotFound` is
deleted from `runtime/commands.ts` (it has no other caller).

## Gates

Each new gate is broken once in the build, and what it named is recorded here.

**Unit**

- **`base-service-writes.spec.ts`** (new). With nothing to record, `transaction` isn't called; with a bus, it is called once,
  and the write and every publish get that same handle, for create, update, delete and an upsert; with a caller's `tx`, none
  is opened. `update` never calls `findById`. A bus that rejects rejects each of the four. A miss throws `<Entity> <id> not
  found` and publishes nothing. Lifecycle events come before the typed one.
- **`write-payload.test.ts`** (new): the five rules, and the error's text.
- **`emits-rendering.test.ts`** (rewritten): rendered services for a plain entity, one write only, a family child, an EAV entity,
  one with writes off, and one whose only event is no write's. The printed rows equal `service.publishes`, key and event name
  both. And it runs `tsc` over a table that uses the shipped types (`just typecheck` compiles no test): a payload field of the
  wrong type, a `null` the event doesn't allow and an undeclared event are each the compile error they should be.
- **`class-graph.test.ts`**, over its ten sets: every service takes the event bus, `typed_event_bus` exactly when it
  publishes, no use case takes a bus, and `db` only on an EAV create or update.
- **`emit-composition.test.ts`**: `deps.events.bus` with events, `null` without, for an entity and a junction.
- **`event-tenant.spec.ts`** (new), the three buses, option on and off: the requester's tenant, a named one, `null`, none at
  all, for a typed and a lifecycle event. `events-module.spec.ts`: the Redis bus gets the option from both `forRoot`s.
- **`base-repository.spec.ts`**: `findForWrite` inside `withAllTenants()` refuses before any statement.
- **`event-bus.redis.spec.ts`** (new, a fake client): a failed command in the pipeline rejects `publishMany`.
- **Rewritten onto the service, not deleted**: `write-templates.test.ts`, `eav-templates.test.ts`,
  `soft-delete-404-templates.test.ts`, `controller-hardening.test.ts`, `family-reads.test.ts`, `inheritance-writes.spec.ts`,
  `base-service.spec.ts`, and `run-smoke-junction.ts`'s `assertTypedEventBusImports` (#814), which follows the bus import into
  the service. `lifecycle-events.spec.ts` loses the `emitSafely` cases with their subject and keeps the builders'.

**Postgres (`just test-integration`)**

- **`service-events.test.ts`** (new), generated services on the Drizzle bus, over a table of writes: a plain create, update
  and delete, the same three for a family child, an own upsert, an upsert through the base, and a junction's `attach`,
  `detach` and `setPrimary`. For each:
  - *both or neither*: the write and its event rows are stored; when the bus rejects after its insert, neither is;
  - *a pool of one connection*: it finishes, so no statement leaves the transaction. The table has an update of a part and of a
    family child that name their owner, whose check reads that row (USER-1). Beside it: a link moved to another end, and an
    update of a row that isn't there that names an owner the caller can't read, which asks for the row itself last;
  - *two at once* on one row: each reports only its own change, or one of them is not found.
- In the same file:
  - four rivals that must not deadlock: a hard delete, and an update of a unique column, each against a transaction that adds
    a referencing row and then updates this one; a child's update and a child's delete against `upsertByNaturalKey`;
  - a referencing row can be inserted while an update of an ordinary column is open;
  - a child whose base is soft-deleted while its update waits for the lock is not found;
  - a failing `pg_notify` rejects the write, and no row is stored;
  - a create whose typed event the database refuses, and only that type (a fault seen in a real app): the create answers the
    error, keeps no row, and leaves no `contact.created` in the outbox;
  - a row created and updated in one caller transaction records the right old value;
  - **one caller's transaction around many writes (#802)**: an account, a contact, a meeting (a family child) and a link, each
    created, the contact and the meeting updated twice, the link made primary, then all deleted. Each write sees the one before
    it, a write of a deleted row is not found and the transaction goes on, and the outbox holds the events in the order of the
    writes. A rollback leaves nothing. And twenty of these at once finish on a pool of two.
- **`emits-one-connection.test.ts`** (new) generates a Nest project of its own, whose entities declare `emits:` for all three
  writes, and runs its generated use cases with its generated typed bus on a pool of one: a soft-deleting entity and a kind of a
  base, created, updated and deleted, and a miss of each. On the old code an update or a delete there never came back: `delete.ejs.t`
  read the row, and `BaseService.update` its snapshot, on a second connection while the first was held. A read that leaves the
  transaction now fails its test in two seconds.
- **`repository.test.ts`**, `tenant-scoping.test.ts`, `parts.test.ts`, `inheritance-writes.test.ts`: update and delete of a
  missing, foreign or deleted row, of a part of a deleted owner and of another kind's row return `null`; `restore`, a child's
  too; and `withAllTenants()` refuses `findForWrite` and `restore`, a child's too. In `inheritance-writes.test.ts`, a
  child's update that also sets the base's `deletedAt`, with no events, is written in both tables. In `parts.test.ts`, a part and a
  family child moved under a deleted owner, or another user's, are refused, and nothing is written.
- **`user-scope.test.ts`** (U-8, U-12) and **`link-scope.test.ts`** (K-11), over USER-1's and LINK-1's rows. Another user's row is
  not found by `findForWrite`, an update and a delete, with events and without, whichever way it is that user's: its own column, a
  base's, a part's owner's. A link the caller can't read, or may not make, is neither changed nor recorded.
- **`junction-service.test.ts`**: the filter that hid the `created` event is removed.
- **`versions.test.ts`**, the cases of "Under a version", each side held at a known step on its own connection:
  - an update of a line, a rule and a family child, with events, against a delete of the draft and against a save that holds it and edits
    that row; a family child's delete against that save; an update that raises no lock, against a transaction that added a row
    outside the tree referring to the version;
  - a write held between the guard and its statement, while the row comes back under a frozen version: an update, a delete, the locked
    read and a restore, of a part, the version and a family child, and through a service with events and without;
  - the order of the answers, on a frozen version and a draft; a deleted part, a deleted family child and a deleted owner's version not
    found; a `restore` refused under a frozen version;
  - each operation with a bus that rejects, and a swap's four events on one transaction.
- **`find-for-write.spec.ts`** (unit, new): which statements go out, in which order. **`no-unguarded-write.test.ts`** lists the row locks as it lists the writes.
- **`insert-only.test.ts`**: the refusal for each kind of row, with events and without, and the event rows of an upsert.
- **`constraint-violations-http.test.ts`** runs its cases twice, without a bus and with one. The scaffold app has none, so
  before this it never entered the service's transaction.
- **`write-misses-http.test.ts`** (new): the one miss rule over HTTP, on generated Nest modules with events installed. `GET`,
  `PATCH` and `DELETE` of a row that never was, a soft-deleted one, another tenant's and a part of a soft-deleted owner (the
  last two a fault seen in a real app): the same 404 body byte for byte, no event, and nothing changed.
- **The Hono parity gate** installs events on both sides, and `contact` declares `emits: [contact_created]`. It states the
  event types it expects after a create, a 409, an update, a create whose declared event the database refuses (a 500 on both,
  with no row and no event) and a delete of a missing row, holds each target to them, and compares the two outboxes' rows as it
  does answers. A second `DELETE` is a 404 with a body on both, so its entry left `known-differences.ts`.

**Smokes.** `test-smoke-pattern-stack` on Postgres asserts `account.created`, `account.field_changed` and a link's `created`
and `deleted`, keyed by the pair, and creates an EAV row whose custom field the database refuses after the event was
written: no row, no event. `test-smoke-junction`'s #814 check follows the bus import into the service. `test-smoke` compiles
and boots a Nest project whose family child emits its delete (`crate`).

**What is not covered.** The table of writes in `service-events.test.ts` has no EAV entity: its create and update still read the
field definitions on a second connection (before and after this step), so they can't finish on a pool of one. LAYER-4 moves that
read onto the transaction. The Redis bus is tested over a fake client.

**The last merge** (versions, `insert_only`, UPSERT-1, FAM-1, FAM-2, the event tables, the open value table). Everything under "Under a version" was broken
once, on Postgres, and named: the locked read outside the guard (40P01), in the base and in the generated pair; the guard's lock weaker than the
update's (40P01); the owner asked after the guard, or a child's base's owner not at all; the guard finding a deleted row, and `restore` a
live one; a write sent though the guard found none; a child's second half asked for alone; the `insert_only` refusal behind any of the reads; an
event for a row an upsert found; each `RETURNING` of a delete; an operation, its events or the ended version outside the transaction. What was run
on the final head is in the pull request.

**What was run before it**, with ACCESS-2a and `next` at 03f48cff merged in. One line of code came after the unit suite (the event bus's missing
tenant is not worth retrying); for it, the typecheck and the five unit files it touches ran again:

| Gate | Result |
|---|---|
| typecheck | pass |
| unit suite | 6,259 pass, 0 fail |
| `test-studio` | pass (it reads the regenerated surface fixtures) |
| the touched scaffold files on Postgres, and `link-scope` from `next` | 260 pass, 0 fail in 12 files; then `write-misses-http` with and without events, 26 pass |
| the pattern-stack smoke on Postgres and the Hono parity gate | passed before the last review's fixes and the last two merges; not run again |
| `test-integration` whole, baseline, every other smoke, `test-junction`, `test-sqlite`, `test-integration-emit`, `test-wiring`, `test-jobs` | left to CI |

**Each new gate was broken once and named it.** On Postgres: the lifecycle events, the typed event, an update's read, and a link's
`attach`, `detach` and `setPrimary` each off the transaction; a child's second statement scoped again; a child's `findForWrite`
and `restore` not refusing; an update that matches a deleted row; a delete that misses quietly; `restore` of a live row; an
update that may move a part under a deleted owner; and, each failing in two seconds on one connection, the read before an update, a
read before a delete, the check of an owner or an end, a family child's own, and the last look for a missing row. (The
update that matches a deleted row first stayed green over HTTP: with events the locked read finds the miss. The file now runs
without them too.) In the unit suite: events in the caller's tenant inside `withAllTenants()`, a `null` transaction taken for one,
`created_by` as whoever writes, the event bus's missing tenant as a crash, `findForWrite` not refusing, the Redis bus not stamping
or not given the option, a pipeline error unread, the event bus's missing tenant as worth retrying. The review broke eight more
(the locks and a swallowed notify among them), and its second look five.

## What an app has to change

In the changelog too. The first two are about data; do them first.

1. **With events installed, the `domain_events` table has to exist** before you deploy: without it every write fails. SCHEMA-1's
   upgrade puts it in the one generated `schema.ts` (`docs/specs/SCHEMA-1.md`): do that one first, in its order, then run your migration.
2. **Take the secrets out of your events, the stored ones too.** The changelog has the steps in order, and the two SQL statements (LAYER-3,
   "Upgrading", step 2). If you installed the `auth-integrations` starter, your own `connection.yaml` needs a line: the starter was
   copied into your app once, so its fix doesn't reach you.

   On pattern-stack your copy of the starter also stops compiling, because `repository.update` can answer `null`. Take the
   starter's `connection-rows.ts`, its token writer and its three use cases again (its README lists what else changed, USER-1). In
   your own words: `update` in `connection-rows.ts` returns `Promise<Connection | null>`; the token writer and the grant call
   `updateConnection(this.connections, id, patch)`, new there, which throws when the row is gone, because a token then has nowhere
   to go; disconnect and requires-reauth read the row first and return `null`.
3. **Delete your own publish** of an event the entity `emits:`, wherever you call `service.create`, `update` or `delete`, or it
   is recorded twice.
4. **Look at every job triggered by an entity's own `_updated` event.** If it updates that entity through the service, it now
   starts itself again, for ever. Give the trigger a `when:` that is false for the job's own change.
5. **`update` and `delete` of a missing or deleted row throw not-found**, and `DELETE` answers 404 where it answered 200. A job
   step that deletes through the service and is then retried must treat not-found as done. An update that moves a part under a
   soft-deleted owner is a 422, as a create there is: it used to answer 200, and the part left every read. A repository method of your own
   that runs inside `changing()` gets `null`, and isn't run, when no live row in the caller's scope has the id.
6. **Code that catches Nest's `NotFoundException` or `BadRequestException`** from a generated service stops matching, and nothing
   tells you. They are the runtime's `NotFoundError` and `BadRequestError` now (`@shared/errors`, or
   `@pattern-stack/codegen/runtime/errors`), which are not `HttpException`s.
7. **A Nest app with its own `app.useGlobalFilters(…)` in `main.ts`** calls `knownErrorAnswer(err)` there
   (`@shared/known-errors`, or `@pattern-stack/codegen/runtime/known-errors`) before it answers anything as a 500. Nest tries
   that filter before the generated one.
8. **An app that lists its generated modules by hand** instead of `GENERATED_MODULES` adds `KnownErrorsModule`
   (`@shared/nest-error-filter`), or every not-found is a 500.
9. **On the memory and Redis buses, a subscriber must not read or write the row it hears about.** Use the Drizzle bus, or a job.
10. **`repository.update` and `delete` return the row or `null`**, and match live rows only. To bring a row back, call
    `restore(id)`. A junction repository's `deleteLink` returns the rows it removed, not a count.
11. **An event field the row can't supply is a generation error.** Add the column, make the field nullable, or publish that
    event yourself. `created_by` on an `_updated` or `_deleted` event is such a field unless the row has the column.
12. **What you build by hand.** A service of an `emits:` entity takes the typed bus in its constructor. A repository that doesn't
    extend `BaseRepository`, and a fake of an `<Entity>RepositoryPort`, needs `transaction`, `findForWrite`, `tenantOf` and `isEncrypted`.
    `new RedisEventBus(url, options)` takes the module's options.
13. **A pattern's own base class** that overrides `readBeforeUpdate`, or calls `emitKeyedLifecycle` or `emitSafely`: all three are
    gone. Override `eventEntityId(row)` for a row with no `id`, and publish through `recordWrite`. An override of
    `readBeforeUpdate` fails to compile only where it is marked `override`.
14. **An override of a repository's `create`, `update` or `delete`** must run its statements on the `tx` it is given.

**What the next release bumps:** `@pattern-stack/codegen`. This step changes nothing in `packages/jobs` or `packages/wiring`.

## Docs changed in the same branch

ADR-049 (§1's "where the generated code stands", and a note in §2), dated notes on ADR-043, S-1, EVT-7, JUNC-0, PART-1, PART-2,
H-1, PW-EAV and RFC-0006, `CLAUDE.md`'s layers paragraph, the `events`, `bridge`, `entities` and `subsystems` consumer skills,
the repo's `events` and `codegen` skills, the changelog, and the headers of `lifecycle-events.ts` (it called these events
deprecated) and `errors.ts` (it said the Nest target keeps Nest's exceptions).

## Where the code disagreed with the plan

1. **`attach` would break.** The plan has the junction template "pass `tx`, a small edit". See "Junctions".
2. **The read before an update has no handle to take.** See `findForWrite`.
3. **The table's rows are calls, not `{ type, payload }`**, or the payload check is lost.
4. **"Today the use case returns null and the controller throws"** holds only without events.
5. **Delete needs no read first.** The plan keeps one, and `ServiceMethod.preRead` to record it; `RETURNING` gives the row.
6. **`publishes` can't sit on `ServiceMethod`.** A plain entity's three writes are only `inherited` names there, so it is the
   service's. The plan's three new method kinds wait for LAYER-5, which binds commands to them.
7. **The use cases don't all stop taking `db`.** The two EAV ones keep it until LAYER-4.
8. **There were three not-found messages, not two.** Now there is one.
9. **A junction's three writes gained `tx`.** The spec first left their signatures alone; then a use case couldn't put a link in
   its transaction, and "every write takes `tx`" would have had three exceptions.

## Decisions, and what each costs to flip

| Decision | Alternative | To flip |
|---|---|---|
| A version's operation records the event `emits:` declares | The lifecycle event only, as before. Then `<version>_updated` would be published for a changed `label` and not for a publish | One call per operation |
| Every bus is written before the commit | Publish after it on `memory` and `redis`: subscribers see the row, but a failed publish can't undo it, and a caller's own transaction gives no such moment | A fact per bus and a second path in `writing` |
| One miss rule, for `DELETE` too | `DELETE` of a missing row stays 200 | One line in the base, and the event for a row that never was comes back with it |
| No transaction when there is nothing to record | Always open one: simpler, two more round trips on every write | One condition in `writing` |
| `findForWrite` locks the row | No lock: a concurrent change can be reported as this one's | One line |
| Upserts publish no typed event (changed by IMPORT-1) | Publish `_created` or `_updated` from the upsert's result. More consistent, but it would start jobs from bulk upserts that start none today | A few lines in `emitUpserted` |
| `created_by` with nobody signed in is `SYSTEM_ACTOR_ID` when the field is required | Refuse the write | One line |

## Left

- **A read takes no `tx`** (the other half of #802), on the repository and on the service, so a use case can't read what its own
  transaction has written, and a read inside a transaction asks the pool for a second connection. Until then a use case works
  from what the writes return; no generated write reads that way any more. *Recommendation:* a slice of its own after LAYER-5,
  which rebinds the same reads: `tx` as one more read option (`findById(id, { tx })`, `page(query, { read, tx })`), taken by the
  repository's one place that picks a connection, with the same scope. No lock option: a write's read is `findForWrite`.
- **EAV's field definitions are read off the transaction** (see "What is not covered"): LAYER-4.

## Out of scope

- Custom fields and the EAV use cases' second call (LAYER-4), rebinding the surfaces and deleting the use cases (LAYER-5),
  the access check and `RequesterContext.roles` (ACCESS-2), making a `writes: false` service's methods protected (its own slice), a 204 for a
  successful `DELETE` (its own slice), integration sinks onto the service (after these steps).
