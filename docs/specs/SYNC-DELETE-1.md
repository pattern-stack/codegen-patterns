# SYNC-DELETE-1: a row deleted at the source

**Status:** built, both parts. File and line numbers are at 6efc10b00; "repository" is `runtime/base-classes/integrated-entity-repository.ts`, `integration/` is `runtime/subsystems/integration/`.
**Builds on:** SYNC-TX-1 (one transaction a record; a second delete is a `noop`), SYNC-LOCK-1, SYNC-DIFF-1 (`compares`).
**Next:** SYNC-HELD-1, then SYNC-PARENT-1.

## The problem

| What happens | What is left |
|---|---|
| A record is deleted at the source; no `soft_delete` | The row stays, readable, without its external id. The log says `deleted` |
| The source has it again | A second row beside the first: a sum counts both |
| The same with `soft_delete` | The row stays deleted. The log says `noop` or `updated`, the run `success` |
| A shipped source (polling, webhook, incremental read) hears of a delete | It can't say so: every record goes out as `updated` |

## The decision

1. **Without `soft_delete` the row is really deleted,** with its event and log row in one transaction. With it, the row is marked, and comes back when the source has it again.
2. **`deleted_at_source` says who deleted it.** Only the sync writes it. What a person deleted stays deleted.
3. **A source says it with `deleted: true` beside the external id.** No record is needed.
4. **A missing record is never a delete,** and nothing is wiped.
5. **What the model says for a reference holds.** With `restrict` the row stays and the record fails. `entity new` warns where nobody wrote it down.
6. **The run notes that the source lost its position** and everything was read again.

## Part 1: what a delete does to the row

### `integration.sink.delete`

`hard` is new. The repository reads one table through `rowFor`, `SINK_DELETES`:

| Value | The row | Allowed |
|---|---|---|
| `soft` | `deleted_at` and `deleted_at_source` are set | Only with `soft_delete` |
| `hard` | Really deleted | Only without `soft_delete`: a row that a person deleted could go, and come back |
| `tombstone` | Loses its external id and provider. With `soft_delete`, a row that is already deleted is left as it is, so the source's next send doesn't make a second one of what a person deleted | Always |
| `noop` | Nothing | Always |

    // src/derived/integration/sink-delete.ts. The names are a leaf file in the runtime, which the entity schema's enum reads too
    const DEFAULT_SINK_DELETE = { with_soft_delete: 'soft', without: 'hard' } as const satisfies Record<…, SinkDelete>;

- **The two refusals are asked over the whole set** (`validateSyncDeletes`, errors), not of one file: `soft_delete` can come from a pattern of the app's own, which is loaded after the files are first read. So is a field or key named `deleted_at_source` (`doubledColumnIssues(def, true)`).
- `IntegrationUpsertConfig.softDelete` becomes `delete: SinkDelete`. The generated sink always asks the repository: `deleteMode` and `resolveSoftDeleteBoolean` go.
- **`softDeleteByExternalId` becomes `deleteByExternalId(userId, externalId, tx)`,** on the port, the repository and the junction's. The runner's look at `length` (SYNC-TX-1) moves with it.
- **An override of the old name is never called:** one that returns null to keep the rows would lose them in silence. So the generated base has `declare readonly softDeleteByExternalId?: never;`, and TypeScript names it.

### `deleted_at_source`

- On every `pattern: Integrated` entity with `soft_delete`, in the zone of `deleted_at`. It has an origin of its own, `integration:deleted_at_source`, with a row in `IN_OUTPUT` (stays inside), `IN_INPUT` (not settable) and `FROM`. It isn't on the synced record. A field of that name is an error. Audit events leave it out, as they do `deleted_at` (`SYSTEM_FIELDS`).
- **Marking:** one `update`, where `deleted_at is null`, in the usual scope without the lifecycle.
- **Coming back** is part of the upsert's `set`, so it sees the row as it is when written. Each column is named with its table, or Postgres calls it ambiguous:

      deleted_at        = case when contacts.deleted_at_source is null then contacts.deleted_at else null end
      deleted_at_source = null

- **This upsert gets no `is distinct from`** (IMPORT-1 leaves it out): it would hold back an unchanged row that has to come back.
- **`restore(id)`** empties both. **A person's delete** empties `deleted_at_source` (`deleteValues()`), so that a row an app undeleted by its own code doesn't count as the source's later.

| In this order | Then |
|---|---|
| Source deletes, source has it again | It is back |
| Source deletes, person restores | It is there. A delete named again (a run read twice) marks it again |
| Source deletes, person deletes | A 404. It stays the source's, and can come back |
| Source deletes, the app sets `deleted_at` to null itself, person deletes | It is the person's: it stays deleted |
| Person deletes, source sends it, changed or not | It stays deleted, its columns up to date |
| Person deletes, source deletes, source has it again | It stays deleted |
| One subscription deletes, another of the same entity still has it | Deleted, until the other one sends it again: a row belongs to its external id, not to a subscription |
| Deleted before the upgrade | Counts as a person's |

### How the runner sees it

A returning row can be equal in every column, so the sink says it:

    // the sink's port, and the repository's findByExternalIdProjected
    findByExternalId(userId, externalId): Promise<Found<TCanonical> | null>
    interface Found<T> { readonly record: T; readonly deleted: { readonly at: Date; readonly by: DeletedBy } | null }

    const DELETED_BY = {                       // in the runner
      source: { comesBack: true,  sendsEvent: true },
      person: { comesBack: false, sendsEvent: false },
    } as const satisfies Record<DeletedBy, …>;

- **Comes back:** always a change: `deletedAt: { from: <when>, to: null }` joins the differ's answer. The log says `updated`, the event is `_edited`: the id is the old one.
- **Deleted by a person:** the log says `updated` or `noop`, and **no event goes out**. Today one does.
- If a person deletes the row after this read, it stays deleted, and the event may still go out. A row only behind a deleted owner has `deleted: null`, as today.

### A real delete

`BaseRepository.delete`'s hard half becomes a protected method that takes the `where`: the live row from `delete(id)`, provider and external id from the sync, without the lifecycle, so that a row behind a soft-deleted owner is found.

| | What goes |
|---|---|
| Parts, and other rows with `cascade` | With it, with no log row or event of their own, as when a person deletes |
| A family base (only a base can be synced) | Its child's row, by the key. A family child under it: its base row too, as `delete` does today (FAM-1) |
| Custom-field values (`custom_fields:`) | With the record; so do values elsewhere that point at it. The older `eav: true` values stay, as after a person's delete |
| A link (junction) | A sync really deletes one already. **But a `pattern: Junction` link always refuses the delete of either end:** its YAML has no `on_delete` to write (the junction schema refuses `on_delete_left` / `on_delete_right`, TGT-1). A link written as an entity (`links.md`) says it: `part_of` the side that owns it, or `belongs_to` with `on_delete: cascade`. (Corrected 28 Dec 2026) |
| Another tenant's row | Isn't found (`noop`). Inside `withAllTenants()` the delete is refused |
| `user_tracking` | Whoever's row it is: a run is the app's own work |
| `restrict` (what a `belongs_to` and a link mean by default), `no_action` | The row stays |

**A refused delete** is the record's own error (class 23). Its log row is `deleted`, `failed`, with Postgres's sentence, which names both tables: `update or delete on table "accounts" violates foreign key constraint "…" on table "contacts" (23503)`; Postgres 18 says `violates RESTRICT setting of …` and 23001 for `restrict`. The run counts it in `recordsFailed`.

- **It isn't tried again by itself,** unless every record of the run failed and the cursor stayed (CURSOR-1).
- **The runner keeps the source's order.** An adapter lists deleted children before their parents, the reverse of creating, and a schedule syncs contacts before accounts for them. A tree in one table can say `set_null`.

### The warning of `entity new`

One for the whole model, not one for each entity: `restrict` is the default, so most synced models have some. It names every synced entity whose delete is `hard` and that something can hold. It comes from `modelRejections`, so
`entity validate` says it too:

> A delete at the source really deletes the row of a synced entity without 'soft_delete'. These can refuse it: account (contact.relationships.account, the link deal_account); deal (the link deal_account). Write 'on_delete:' on each reference: 'restrict' to keep the row, 'cascade' to delete them with it, 'set_null' to empty the reference. A junction link takes no 'on_delete': write it as an entity instead (entities skill, links.md), or write 'integration.sink.delete: tombstone' on the entity.

(Text corrected 28 Dec 2026: a junction's YAML can't write `on_delete`. Deleting the link first is an answer only where the source sends the link's delete too, so the guide says it, with that condition, and the warning doesn't.)

- The references are those of `heldReferences` (`src/parser/validate-parts.ts`), and the ends of links. A key under `fields:` can't say `on_delete`, and the warning says to declare it under `relationships:`. What holds a family child is named under its synced base. Direct references only: a reference onto a part of the entity, or onto a row that a cascade takes, isn't named. `entity validate` reads the links as `entity new` does.
- **A second warning, of other tenants' rows** (added 28 Dec 2026; where a person can delete the row too, KEY-1 refuses the model and names the sync there instead). A synced entity that isn't a tenant's is found by every
  tenant's sync, so one tenant's delete takes, by `cascade`, the rows of the others. It names each such entity, and each
  tenant-scoped entity below it with the way there (`takenWith`: through shared entities, parts and families), written or
  not: `account (deal, memo through folder)`. The tenant's own entity and its parts count as a tenant's. Before this step a
  sync only took the external id off, so nothing went along.
- **The first is silent with** a written `on_delete`, `restrict` too: it is the author's word. Also with `soft_delete`, `tombstone` or `noop`.

### The event, jobs and feeds

- `_deleted` carries `entity_id`, `external_id`, `provider` and `source`, all from the change and the delete's answer. A job on it starts, and finds no row.
- **A feed** loses the row either way: Postgres reports a real delete, and a marked row no longer fits `deleted_at IS NULL`. A returning row enters again.

## Part 2: how a source says it

    // incremental read: on the reference that enumerate yields
    interface Ref<M> { externalId: string; cursor: unknown; meta: M; deleted?: boolean }

    // polling and webhook: what the callback yields
    | { record: T; cursor }                               // webhook: also eventId, as today
    | { deleted: true; externalId: string; cursor }       // webhook: also eventId; polling with provenance cdc: dedupKey

    // and on the callback itself, for a record that comes whole, with a mark on it
    isDeleted?(record: T): boolean

- `isDeleted` is a member of the callback, so the generated factories don't change. `source-mark.ts` reads it for both
  sources. A promise it answers is not waited for, and its rejection is swallowed.
- `IncrementalReadBase` has `isDeleted(record)` too, optional: asked of each record `toCanonical` gives, before
  `matchesRecord`. The messaging scaffold writes it for `message` (`deletedAt`).
- A `deleted` that is not `true`, `false` or left out is that record's error (`unread`), in all three sources; `read()`
  throws it.
- Only `deleted: true` is a delete, on a ref and on what a callback yields. A polling delete needs `dedupKey` under
  `provenance: cdc`, as a record needs its field; a webhook delete with no `eventId` has no `dedupKey`.
- **A deleted reference skips `matchesRef`, `hydrate`, `toCanonical` and `matchesRecord`.** It keeps its place in the order, and carries the cursor when it is last. `read()` leaves it out.
- **`isDeleted` answers `true` or `false`.** Anything else, a promise too, is an error of that record, as is a throw.

`Change<T>` becomes a union:

    type Change<T> = { externalId; cursor; source; dedupKey? } & (
      | { operation: 'created' | 'updated'; record: T }
      | { operation: 'deleted'; record?: undefined }
      | { operation: 'unread'; error: unknown; record?: undefined });   // isDeleted threw

An `unread` change is that record's own failure whatever its error looks like (a lost connection's code too): the runner
neither tries it again nor stops for it, unless the error is about who is asking (`saysNonRetryable`), as for any record.
The log row says `updated`, `failed`. The loopback middleware asks only about a change with a record.

### A lost position

    listChanges(subscription, cursor, run?: { positionLost(why: string): void })     // IChangeSource
    interface ReadContext { subscription?; positionLost?(why: string): void }        // what enumerate gets
    ctx?.positionLost?.('410 fullSyncRequired');                                 // in the adapter, then it reads everything

- **`integration_runs.position_lost text null`** holds the first reason given, whatever the run's status. `completeRun` writes it, through `storableText`. Not in `error`, which belongs to a failure.
- **It comes in one migration with `lease_until`** (SYNC-LOCK-1).
- It is written by the statement that closes the run, which only a run that still holds its lease reaches. It is on the result and in `listRecent` as `positionLost`, and logged once as a warning: "the source lost its position (410 …), so everything is read again: subscription=…."
- A poll callback can't say it: its middlewares pass on two arguments. A source whose token can end is an incremental read.

`IChangeSource.listChanges`'s third argument is `ChangeRunContext`. Only `IncrementalReadBase` passes it on, so a
source of your own that leaves it out compiles as before.

## The first use: Google Calendar's `events.list`

Read on 28 December 2026 in Google's pages "Synchronize resources efficiently", "Events: list", "Events" and "Handle API errors".

| Google says | So an adapter |
|---|---|
| With a sync token, deleted events are always in the answer, and the parameters should be those of the first read | Asks for `showDeleted: true` from the first read on |
| A deleted event has `status: cancelled`, and is sure to have only its `id` | Yields `deleted: true`, and reads nothing more from it |
| A cancelled instance of a standing series is sure to have only `id`, `recurringEventId` and `originalStartTime` | See below |
| After a 410, clear the store and read everything without a token | Never clears. Catches it in `enumerate`, calls `positionLost`, reads everything, yields the new token |
| Deleted events "will eventually disappear"; no time is named | Can't count on them after a 410 |

- With `singleEvents: true` each instance is a row, and `cancelled` always means deleted.
- With `singleEvents: false` a cancelled event **with** a `recurringEventId` is not a delete: it says that this date is off. It goes through as a record with only the keys Google sent. **The
  other columns have to be nullable:** Postgres checks NOT NULL before it looks for the row, so the record fails (23502) even when the row is here. One without a `recurringEventId` is a delete.
- **One event in two calendars:** if both subscriptions give it one external id, a delete in one deletes the row for both. So the external id holds both, and the guide's example builds it. It can't
  be put right later: another id after a first sync doubles every row.

      // Google promises an event's id only within one calendar.
      const externalIdOf = (calendarId: string, eventId: string): string => `${calendarId}/${eventId}`;

  `enumerate` yields it for records and deletes alike, and `hydrate` takes the event's id back from after the last `/`: an event's id has none.
- **An event that other rows point at** stays while one of them refuses the delete: the warning of `entity new` names them.

**The guide says of the hole:** "Google sometimes forgets where you were (a 410). That run then reads the whole calendar again, and `integration_runs.position_lost` says so. An event that was deleted before, and that Google has forgotten too, is in no
answer: its row stays, and nothing tells you which." Whole lists aren't compared: a 410 also comes when access to a calendar changes, so the list can be short with no error.

**As built:** `consumer-skills/integration/calendar.md`, with `singleEvents: false`. `enumerate` holds one page back, so
that the last page with events carries the sync token when an empty page follows. A record leaves out what a cancelled
date does not have, and the upsert leaves those columns as they are. `hydrate` takes each event from the list it came
in; the cancelled dates wait for the end of the read, so that one whose series was deleted in the same read is deleted.
`primary` is refused as a calendar's id.

**28 December 2026:** the guide's entity is `tenant_scoped` and `user_tracking`, since "sync my calendar" puts several
people's private events in one table; without them whoever could read calendar events read everybody's. Two people who
both sync one shared calendar have one row, the first one's: the second one's run writes and deletes it, and that person
never reads it. Tried on Postgres (`sync-calendar.test.ts`); the guide says to sync a shared calendar with one account.

**It is not known** what Google sends for the single dates of a deleted series. The guide says so, what stays behind if
it sends only the series, and the way out: whoever builds the first adapter tries it on a calendar of their own.

## Where

| File | Change |
|---|---|
| **Part 1** | |
| repository `:211-228`, `:255-310`; `integration-upsert-config.ts:94`; `junction-integration-repository.ts:150-215` | `SINK_DELETES`, coming back, `Found` (`deleted: null` for a link) |
| `runtime/base-classes/base-repository.ts:669-718` | The shared hard delete; `restore`'s values from a protected method, to which the integrated repository adds the column |
| `src/__tests__/templates/no-unguarded-write.test.ts` | The shared delete is an exception: `delete` calls it inside `changing`, and no synced entity is in a version tree |
| `integration/integration-sink.protocol.ts`, `core.ts`; `integration-runner.ts:322-350` and the read before the diff | `Found`, the new name, `DELETED_BY` |
| `src/derived/integration/sink-delete.ts` (new), `src/schema/entity-definition.schema.ts:1064-1097` | The names, the defaults. `just gen-entity-schema` |
| `src/derived/tables/types.ts:20`, `columns.ts:189-260`, `entity.ts:208`, `src/derived/rows/fields.ts:32`, `src/parser/validate-index-names.ts:87` | The column and its origin |
| `src/parser/validate-sync-deletes.ts` (new), `src/cli/shared/entity-render.ts:234`, `src/index.ts`, `src/cli/commands/entity.ts` | The warning and the refusals |
| `templates/entity/new/backend/entity-locals.js:1336-1356`, `:1480`, `entity.ejs.t:88`, `repository.ejs.t:594` | Print them |
| `src/cli/shared/sink-emission-generator.ts`, `adapter-emission-generator.ts:1497` | One delete body, the `never` line, the comments at `:487`, `:506` |
| **Part 2** | |
| `integration/incremental-read.ts:69`, `:287-378`; `poll-change-source.ts:74`, `:186`; `webhook-change-source.ts` | The mark, `isDeleted`; one private walk under `read()` and `listChanges` |
| `integration/integration-change-source.protocol.ts`, `loopback.middleware.ts`, `integration-runner.ts` | `Change`, `unread`, the third argument |
| `integration/integration-audit.schema.ts` and `templates/subsystem/integration/integration-audit.schema.ejs.t`; the recorder's port and both backends | `position_lost` |
| `src/cli/shared/adapter-emission-generator.ts:447` | The scaffold's `enumerate` comment names `deleted: true` and `positionLost` |
| `integration/source-mark.ts` (new) | What `isDeleted` answered |
| `consumer-skills/integration/calendar.md`, `test/scaffold/entities/calendar-event-scaffold.yaml` | The guide, and its entity as the scaffold runs it (`helpdesk` serves `calendar` too) |

Both wirings use this runner and these sinks.

## Tests

Each has to fail when its rule is taken out. On Postgres, through the generated runner and sink, unless it says otherwise. Part 2 begins at "Missing".

| Rule | Test |
|---|---|
| Really deleted | Row gone, one log row, one `_deleted` with id, external id and provider. (Its job starting has no test: no fixture has a job on it.) Has it again: one row, a new id, `_created` |
| One transaction | The event's insert fails: the row is still there. Killed before the commit: the next run deletes it |
| Marked, and back | Unchanged and changed: the same id, one `_edited` that names `deletedAt`, `updated` in the log. Sent again: `noop` |
| Who deleted it | Each line of the table of orders. A person deletes between the read and the write: stays deleted. A person's delete never sets the column, and the source's next send makes no event |
| The column stays inside | Not in the create and update bodies (sent: not written), an answer, the OpenAPI, the feed or the client's types |
| Read again | The same delete twice, for `soft`, `hard` and `tombstone`: one event |
| References | `restrict`: the row stays, the log names the table, the others go on; `cascade`; `set_null`; a part that a third row holds; a shared row takes the rows of two tenants |
| Structures | A family base; a part that is a family child; custom-field values; a link that refuses (a junction, or an entity with a `belongs_to` that says nothing); a link written as an entity that goes with its owner; a soft-deleted owner |
| Scope | The same external id in two tenants: only the run's goes. A row of another user in the same tenant goes |
| The knob | The defaults; `tombstone` and `noop`; `tombstone` leaves a deleted row; the refusals say why, with `soft_delete` from an app's pattern too |
| The second try | A delete that Postgres gave up, without a transaction, is tried again |
| The old name | With tsc: a subclass that overrides it is an error |
| The warning | No database: a reference, a key under `fields:`, a role and a link that say nothing are named, all in one warning; written, or `tombstone`: silent |
| The guide's calendar example | The page's own code, read from the page as `links-page.test.ts` does and run on Postgres against a stand-in for Google: one event in two calendars is two rows; deleted in one, the other stays; a 410 reads everything again and wipes nothing |
| Feed | Drops a really deleted row, and shows a returning one |
| Missing is not deleted | An empty answer and one that breaks off, for each source; a `hydrate` without one of three ids; a shorter list after a lost position. Every row is there |
| Each source can say it | No database, only an id: `hydrate`, `toCanonical` and the filters never see it, `read()` leaves it out; last in an atomic read, it carries the cursor |
| `isDeleted` | Throws, answers a promise or `undefined`: that record failed, its row is there, the next one is written |
| A lost position | On the row, the result and in `listRecent`, also when the run then fails; the next run's is empty. Both backends |
| Both wirings | One delete of each kind on each, in both parts |

## Build order

Two pull requests, a builder each, with their own guides and changelog. **Part 1** is right alone, for sources written by hand. **Part 2** needs it: alone it would bring today's faults to every app.

1. The column, its origin rows, `restore`. The knob, `deleteByExternalId`, the shared hard delete. Marking, `Found`, coming back. The warning.
2. `Change` as a union, the mark in the three sources, `isDeleted`, `unread`. `positionLost` and its column. The calendar guide.

## What changes for an app's author

- **A migration:** `deleted_at_source` on each synced entity with `soft_delete`, and `integration_runs.position_lost`. Both nullable.
- **Without `soft_delete`, rows are really gone,** with their parts. `entity validate` names what would refuse a delete, links included; look yourself at every `cascade` onto a synced entity. To keep the old way: `integration.sink.delete: tombstone`.
- **A handler of `_deleted` has only the payload,** not the row.
- **A person's delete lasts only with `soft_delete`:** without it, the source's next send makes a new row.
- **A sink you wrote,** or an override of `softDeleteByExternalId`, takes the new name, and `findByExternalId` answers `{ record, deleted: null }`. TypeScript names each.
- **Rows left over from before,** of two sorts: a delete that went through left a row without its external id, which doubles when the source has the record again; and on a tenant-scoped entity every such delete after a tenant's first failed (the old unique took two empty identities for one, IDENT-1), so those rows are there as if nothing had happened. The changelog has a query for each and says what to do.
- **A repository or synced table written by hand** says `delete:` where it said `softDelete`, and with `soft_delete` needs the `deletedAtSource` column.

**Sentences that become wrong**
- `consumer-skills/integration/change-sources-and-sinks.md:72-80`, `:117-124` (converts a deleted record), `:161-165`, `:182-198`. New: the mark, `isDeleted`, the four values, "deleted children first", a person's delete, the calendar part.
- `consumer-skills/integration/SKILL.md:34`, `:122`; `audit-and-detection.md:112` (`updated` can carry `deletedAt`), `:198-206`; new: the query for `position_lost`.
- `consumer-skills/entities/yaml-reference.md:314` (what brings a row back), `:1310`. New: `integration.sink`, which no guide has, and the warning.
- `docs/consumer/integration.md:196`, `:223`; `docs/guides/integration-migration.md:99`, `:151`; `docs/specs/EMIT-CHANGES-1.md:14-24`; `docs/adrs/ADR-021-on-delete-semantics.md:98`, `:157`.
- `.claude/skills/integration/`: `SKILL.md:80`, `consumer-patterns.md:115`, `:203`, `orchestrator-flow.md:23-25`, `:131-140`, `protocols-and-ports.md:25`, `:189`.

## Not in this

Asking the source by id for rows that weren't in a full list, and trying a refused delete again (both SYNC-HELD-1, the next release). An event for `restore`, or for a row that a cascade takes.

## What was run, and what was only read

- **Part 2, run:** each source into rows on Postgres through the generated sink and runner (Nest's parts); the guide's
  source there against a stand-in for Google. No calendar was asked. Not run: a delete from a source on the
  pattern-stack wiring on Postgres (it compiles there).

- **Run before,** on Postgres 17 with a generated app: the problem table's first three lines.
- **Run by the critique,** on Postgres 18 with hand-made tables: the `case` in the orders of the table, also while a person or another run deletes; `is distinct from`; 23001, 23503 and 23502. With tsc: the `never` line.
- **Only read:** everything else, Google's pages too; no calendar was asked. Not tried: a real delete through Electric, both wirings.
