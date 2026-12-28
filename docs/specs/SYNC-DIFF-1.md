# SYNC-DIFF-1: a sync compares every column it writes

**Status:** built ("As built", at the end). File and line numbers are at 8f378dbd1.
**Builds on:** SYNC-TX-1 (a record is one transaction), SYNC-LOCK-1 (one run at a time), DATE-1 (a day is the text `2027-03-12`; it is built first, both edit the sink generator).
**Next:** SYNC-DELETE-1 (a row deleted at the source), then SYNC-HELD-1 (records that failed) and SYNC-PARENT-1 (parents that may be empty).

## The problem

The differ leaves columns out by their name (`runtime/subsystems/integration/deep-equal.differ.ts:59-72`), whatever entity they belong to.

| What happens | What is left |
|---|---|
| Only a column called `type`, `fields` or `last_modified_at` changes at the source | The row stays wrong. The log says `noop`, the run `success` |
| `type` changes together with another column | The row is right, but the log and the event name only the other column |
| A new record has a value only in such a column | **It is never created:** the differ calls it `noop`, and the runner writes nothing |
| The provider names the changed columns in its own words (`Amount__c`) | The differ compares a column that isn't there: `noop`, and the change is lost |
| A decimal comes as `1e-7`, a uuid in upper case, a JSON value with an `undefined` in it | The row reads back other text: a change and an event at every read |
| A JSON value changes from `"10"` to `10` | `noop`, and the change is lost |
| A field called `fields` | The generated repository doesn't compile (`Duplicate identifier`) |

## The decision

1. **What is compared is what is written.** The generator knows the columns a sync writes, and prints them on the sink. No list of names decides.
2. **The sink says it, not the differ:** `IIntegrationSink.compares`, required. Both wirings hand the runner that sink already.
3. **Every key of the record is named there,** also one that isn't compared. TypeScript asks for a missing key. At run time an unnamed one is not compared, and one warning a run names it, so nothing is left out in silence (changed 28 December, below).
4. **A record with no row here is always a change,** even when all its values are empty.
5. **`ignore`, `unignore` and the provider's hint go,** everywhere. A column the sync should leave alone goes in `integration.sink.exclude_fields`, which exists. The hint saved nothing: the row was read already.
6. **Two names for one member are refused in the YAML,** by name.

### `compares`

    // the port, integration-sink.protocol.ts
    type Compares<T> = { readonly [K in keyof Required<T>]: Comparison };
    readonly compares: Compares<TCanonical>;

    // generated, <entity>.sink.generated.ts
    export const defaultContactCompares = {
      id: 'not_compared', externalId: 'not_compared', type: 'value', amount: 'decimal', extra: 'json',
      homeId: 'uuid', userId: 'if_empty', accountId: 'not_compared', createdAt: 'not_compared', updatedAt: 'not_compared',
    } as const satisfies Compares<ContactIntegrationProjection>;
    // the base class:
    abstract readonly compares: Compares<TCanonical>;

    // emitted once, <entity>.sink.ts, one line beside the two seams
    readonly compares = defaultContactCompares;

- **Its keys are the record's, not the write's.** An author who widens the record (`ContactSinkBase<{ fullName: string }>`, seam 1) gets a type error at that line until `fullName` is in it. To keep
  the generated keys and add one: `{ ...defaultContactCompares, nickname: 'value' }`. The base has no value of its own, since that would compile for any record.
- **A key the type doesn't have** (a surface package's whole record, a cast, a spread) is not compared, and the run goes on. The runner names such keys in one warning a run, with the sink and what to write. It adds the columns the record has no key for, since one may be there by another name (`starts_at`, `startAt`), and a synced parent's key that `buildWrite` doesn't hand on: both stay empty.

`Comparison` is a key of one table, `COMPARISONS` in the differ's file, read through `rowFor`:

| Row | Which columns | A change is |
|---|---|---|
| `value` | All others: text, whole numbers, booleans, enums, `string_array`, a day, a `datetime` | As today: a `Date` as its ISO text, a number and its text as equal, lists by content. A text as it is stored: half a character is U+FFFD |
| `decimal` | A `decimal` field | Another amount. Both sides are written out as digits first (`1e-7` is `0.0000001`, `.5` is `0.5`), without the zeros that say nothing, and compared as text. Never through `Number`, which takes 9007199254740993 and …992 for one |
| `json` | A `json` field | Other content, after both sides went through JSON once. Keys in any order; `"10"` and `10` differ |
| `uuid` | A `uuid` field, and the local key of a parent that isn't synced | Another id, in lower case |
| `if_empty` | `userId`, where the record names a `user_tracking` row's owner | A value where the row has none. A sync never moves a row to another owner, so another owner would be a "change" at every read |
| `not_compared` | What isn't written from the record: `id`, `externalId`, the timestamps, the tenant, the local key of a synced parent (`accountId`), a `match:` column, `exclude_fields`, and `deletedAt` when `soft_delete` adds it. One that the YAML declares is a field | Never |

- **A key the record leaves out is not compared,** as today. `undefined` counts as left out; `null` is a value.
- **Custom fields** (`fields`, the bag): a sink that writes them says `not_compared` and `reprojectsOnNoop`.
- **A parent's external id** isn't on the generated record yet. An author who put it there says `value`, and it stays as it is today.

### The differ's port

    diff(existing: T | null, incoming: T, compares: Compares<T>): DiffResult

- `existing === null` answers a map, possibly empty, never `'noop'`.
- `DeepEqualDiffer` takes no options, so an app that binds `new DeepEqualDiffer({ … })` by hand gets a type error, and removes the binding.
- `Change.providerChangedFields` goes from the source's port.
- The token `INTEGRATION_FIELD_DIFFER` and the port stay, for a differ an author writes.

### What the YAML refuses

In an entity whose sync write is generated (`pattern: Integrated`), a field may not be named like another member of the write or the record:

- `fields`: "'fields' is the custom-field values in a synced record. Give this field another name."
- `<relation>_external_id` beside a `belongs_to` of that name to a synced parent: "'account_external_id' is how a synced record names its 'account'."
- `external_id` and the other members `buildIntegrationSurface` adds itself. `provider` is refused already.

`exclude_fields` doesn't lift it: the column stays on the record, where SYNC-PARENT-1 puts the parent's key. Without such a relation, `conversation_external_id` is a field like any other.

### The knobs that go

| Today | Then |
|---|---|
| `integration.differ` in `codegen.config.yaml` (`codegen-config.schema.ts:947`) | An unknown key: an error with its name. `unignore` isn't needed, and `ignore` becomes `exclude_fields` on the entity |
| `IntegrationModule.forRoot({ differ })` (`integration.module.ts:123`, `:143`) | Gone |
| `differ.unignore` in a job's YAML (`job-definition.schema.ts:141-156`, `:278`), read by nothing | An unknown key |

## Where

| File | Change |
|---|---|
| `src/derived/integration/compares.ts` | New: each key's comparison, from its field's type and its part in the write. The sink generator prints it |
| `runtime/subsystems/integration/deep-equal.differ.ts` | `COMPARISONS`; the list of names and the options go |
| `integration-field-diff.protocol.ts`, `integration-sink.protocol.ts`, `integration-change-source.protocol.ts`, `integration-errors.ts` (same folder) | `Comparison`, `Compares`, the signatures, the hint, the error. `core.ts` exports them |
| `integration-runner.ts:360-364` | Hands on `this.sink.compares` |
| `src/cli/shared/adapter-emission-generator.ts:1353` (`buildSinkInput`), `sink-emission-generator.ts` | The constant, the abstract member, the subclass's line; the comments that rest on `key in incoming` |
| `src/schema/entity-definition.schema.ts`, and a rule across files beside `src/parser/validate-parts.ts` | The refused names; the second needs the parent's YAML |
| `src/schema/codegen-config.schema.ts`, `job-definition.schema.ts` | The keys go. `just gen-config-schema` |
| `src/cli/shared/subsystem-barrel-generator.ts:335-346`, `pattern-stack-composition.ts:188`, `src/emitters/composition/emit-composition.ts:317`, `:1529-1554`, `templates/subsystem/integration-config/codegen-config-integration-block.ejs.t:26-40` | No options are threaded |
| `test/fixtures/jobs/reconcile_poll.yaml` | Without `differ` |

A junction's sink is written by hand, and names its keys itself. The memory backend has no part in this.

## Tests

Each has to fail when its rule is taken out.

| Rule | Test |
|---|---|
| Every written column is compared | On Postgres, through the generated sink: for **each** column of an entity with fields `type`, `last_modified_at` and one of each field type, change only that one at the source. The row, the log's `changed_fields` and the event name it |
| Compared is what is written | For every synced fixture entity, the keys of `compares` that aren't `not_compared` are the members of the write, less `externalId` and the parents' external ids |
| A widened record | In `sink-widened-canonical.gate.test.ts` (tsc): `{ fullName }` with the default line is an error, with its own `compares` it isn't. A subclass without the line is an error. At run time an unnamed key is written past, with a warning |
| An unchanged row is unchanged | The same record read four times: one `created`, three `noop`, one event. With a decimal as `"10"`, `10`, `"10.00"` and `1e-7`, an upper-case uuid, `{x: 1, y: undefined}`, an owner |
| JSON is strict | `{x: "10"}` to `{x: 10}` is a change |
| A new record is always created | A record with a value only in `type`, and one with none at all |
| Large decimals | 9007199254740993 against …992 is a change; `-0.00` against `0` isn't |
| Another owner | No change, no event, the owner stays. A row without one gets it |
| A column in `exclude_fields` | Changed alone: `noop`. With another: not in the log, and the row keeps its value |
| A key left out | Not compared, not cleared; `null` clears |
| `reprojectsOnNoop` | An unchanged record still reaches the sink, logs `noop`, sends no event |
| Refused names | `fields`; `account_external_id` beside a synced `account`, also in `exclude_fields`; allowed without the relation, and in an entity that isn't synced |
| The knobs are gone | `integration.differ` and a job's `differ` are errors with the key's name. Both wirings build the differ without options |

## Build order

1. `compares.ts`, `COMPARISONS`, the ports, the sink generator, the runner. One commit: a required member can't come in halves.
2. The refused names.
3. The knobs go, with the config schema and the job schema.
4. The guides and the changelog.

## What changes for an app's author

- **Each `<entity>.sink.ts` you have** needs the line `readonly compares = default<Entity>Compares;`. TypeScript names each file. A widened one, or a sink you wrote yourself, names its own keys.
- **A field called `fields`, or `<relation>_external_id` beside that relation,** has to be renamed, with a migration.
- **The first run after the upgrade** can find changes that were missed for months: more `updated` rows and events than usual. For what the source no longer sends, run once from the start.

**The guide gets two new sentences,** in `audit-and-detection.md` under "Diffing":
- "The generated decimal column keeps every place. If your own migration gave it fewer, round in the adapter, or the record is a change at every read."
- "An encrypted value has a random nonce, so encrypting it anew at each read is a change at each read. Put the column in `exclude_fields` and write it yourself, or keep the ciphertext when the plain value hasn't changed."

**Sentences that go with it**
- `consumer-skills/integration/audit-and-detection.md:203`, `:274-334`: the hint, the list of ignored names, `ignore`, `unignore`, the config block. `SKILL.md:88`: the hint.
- `consumer-skills/integration/change-sources-and-sinks.md:30`, `:40`: the hand-bound differ; `:79`: the hint. The sinks get `compares`.
- `docs/guides/integration-migration.md:246-251`, `docs/consumer/integration.md:12` ("with a canonical ignore list").
- `.claude/skills/integration/`: `SKILL.md:88`, `:127`, `:159-175`, `:322`, `audit-model.md:125-128`, `consumer-patterns.md:25-35`, `orchestrator-flow.md:28`, `protocols-and-ports.md:30`, `:49`, `:245-308`.

## Not in this

An activated parent's key, which stays a change at every read until SYNC-PARENT-1 reads it back. Records that failed (SYNC-HELD-1). Deletes, and `deleted_at_source` (SYNC-DELETE-1).

## As built

Where the build differs from the text above:

- `default<Entity>Compares` is printed with `satisfies`, without `as const`.
- A `deletedAt` that `soft_delete` adds is not on the generated record, so `compares` has no key for it.
- `value` compares a text as it is stored (`storableText`). The driver writes half a character as U+FFFD, so such a record
  differed from its row at every read.
- The table of comparisons has ten rows. `value` is left for whole numbers and days; added are `text` (`string`,
  `enum`, `entity_ref`, each element of a `string_array`; a number is its text, nothing is read as a number), `boolean`
  (the forms Postgres takes that providers send), `moment` (the instant to the millisecond; a text with no offset is UTC;
  a text that is no moment is a change) and `parent_id` (`uuid`, and `''` is `null`). A value the column stores in
  another form than sent is still a change at every read; the guide lists them.
- The runner checks its sink when it is made: `compares` is there and each word has a row (`SinkComparesError`). A differ of the app's own with the old third argument
  can't be seen.
- A declared `id` is not refused: the generator reads it and writes it once.
- The refused names are in `src/parser/validate-synced-names.ts`, all of them, not in the entity's schema: whether an
  entity is synced is what its patterns compose to. The names are `fields` and `<relation>_external_id`.
  `external_id`, `created_at` and `updated_at` were refused already, as columns a behavior adds
  (`src/schema/doubled-columns.ts`).

**Changed 28 December 2026, before any release.** As first built, a key `compares` doesn't name stopped the run
(`UncomparedFieldError`). The adapters of the calendar, mail, transcript and messaging packages give their package's whole
record, and a generated sink names only the entity's columns: `tsc` was clean, and those syncs wrote nothing. An upgrade
trial found it; no test here ran a package's own record through a generated sink. Now one does, for each of the five. What
the stop was for still holds: the sink's own type can't miss a key (`tsc`), and any other is named in the log.

## What was run, and what was only read

- **Run by the critique,** the real repository and differ on Postgres 17 with hand-made tables: both JSON cases, the upper-case uuid, `1e-7`, a value with more places than its column. With tsc: the widened sink, and a constant
  on the base that refuses the author's own (TS2416).
- **Run before,** on Postgres 17 with a generated app: the lost changes in `type`, `fields` and `last_modified_at`, the field `fields`. The differ alone: a new record with only a `type`, the hint.
- **Only read:** both wirings, the encrypted columns, `Compares<T>` with the abstract member, and `.5`.
