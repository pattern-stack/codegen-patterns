# DATE-1 — a calendar date is a day, everywhere

> **2026-12-24:** `frontend.parsers` and the hand-written browser row modules are gone; dates are read by the column's type (`SYNC-3.md` section 2).

**Status:** ready to build, checked against main as of #1089 (`a7b583d38`). **Closes:** the date half of #776.
**Builds on:** TGT-0 (column facts and renderers), ZOD-1 (the DTOs), #796 (`datetime`), HTTP-1 (`runtime/http/request.ts`), HIDDEN-1 (`FILTER_KINDS`), LAYER-3
(`deriveWritePayload`), TRPC-1 and MCP-1 (whose workarounds go).

"(run)" is something somebody ran. "(read)" was only read.

## The problem

`type: date` is a Postgres `date` read into a JavaScript `Date` at midnight UTC. A `Date` is a moment, and a moment is on different days in
different places. Run on Postgres 17 with the column and the DTO text the generator prints, in three processes:

| | in UTC | in New York | in Berlin |
|---|---|---|---|
| A client sends `2027-03-12`; the day the service's row shows locally | 12 | **11** | 12 |
| Code writes `new Date(2027, 2, 12)`; the day stored | 12 | 12 | **11** |
| A client sends `03/12/2027`; the day stored | 12 | 12 | **11** |
| A client sends `2027-03-12T23:00:00-05:00`; the day stored | **13** | **13** | **13** |
| A client sends `null` for a **required** date; the day stored | **1970-01-01** | **1970-01-01** | **1970-01-01** |
| A client sends `2027-02-30`; what the DTO makes of it | **2 March** | **2 March** | **2 March** |

A generated app on main does all of it, with a 201 or a 200, and an update with `null` writes 1970 over a real day (run). West of Greenwich the
reads are wrong, east of it the writes are. The JSON that REST sends is `2027-03-12T00:00:00.000Z` everywhere. And:

- `default: '2027-01-01'` generates code that doesn't compile (`TS2345`, run).
- **A sync never settles.** The stored `Date` against the vendor's `2027-03-12` is a change on every run (`DeepEqualDiffer`, run).
- `default: soon` and `example: 2027-02-30` are accepted (run). On SQLite, `soon` is stored in the column (run).

`datetime` shares the cause, `z.coerce.date()` in a body: `null` is 1970, and `2027-03-12T09:00:00` is 09:00, 14:00 or 08:00 UTC by the server's
own zone (run). Three places have each worked round it: a search filter has its own date row, MCP's tools have a table of what they take, and
tRPC and MCP rewrite each day on its way out.

## The decision

**A calendar date is the string `YYYY-MM-DD`** in the column's type, the row, the DTOs, OpenAPI, filters, events, commands, sinks and the
browser. It is never a `Date`. **A `datetime` stays a moment, and a request must say which one. A `timezone: false` one is a time on a wall.**

| Field | A request may send | Refused with a 400 | In code |
|---|---|---|---|
| `date` | a real day, `2027-03-12` | a moment, another order (`03/04/2027`), `2027-02-30` | `string` |
| `datetime` | `2027-03-12T09:30:00Z`, with fractions, with an offset (`+02:00`), without seconds (`2027-03-12T09:30Z`, which means `:00`); a `Date`, from code | no zone, an hour with no minutes, a day alone, `+0200`, `+02`, a space for the `T` | `Date` |
| `datetime`, `timezone: false` | `2027-03-12T09:30:00`, with fractions or without seconds; with `Z`, which is what our own JSON sends back | an offset: the wall has none, and shifting it would store another time; a `Date`, for the same reason | `Date`, read through its UTC fields as today |
| all three | `null` where the column allows it | `null` on a required one, a number, `true`, empty text, the year 0000 (Postgres has none: a 500) | |

**Years.** A moment (in UTC) and a time on a wall (as written) are in the years 100 to 9999. Under 100 the database stores the value and Drizzle reads it back in another century (year 1 as 2001, run), and past 9999 it
has no ISO text. The refusal is the schema's own words and why: `0001-01-01` is what some languages send for "not set". A day is text from end to end and keeps its years. Custom fields' moments go through the same schema.

One rule for a body, a filter and a tool. Each form was run on the schemas below, in UTC and in New York: no answer depends on the zone.

- **A `Date` is taken for a `datetime`:** it already is one moment, and seeds, tests and a tRPC client send one. It is no day, so a `date` refuses it, and no
  time on a wall: `new Date(2027, 2, 12, 9)` in New York is 14:00 there (run). Code writes a wall-clock time as text; a service call takes the row's
  `Date` as today.
- **We refuse only what has two meanings or none.** `2027-03-12T09:30Z` has one, so it is taken; `2027-03-12T09:30` names no zone, so it is not.
  `format: date-time` in the document promises seconds (RFC 3339), and our answers always have them; taking more than we promise costs nothing. Zod 4.6.7's
  `z.iso.datetime` requires seconds unless `precision: -1` says there are none, so a moment is a union of the two. A wall-clock time may leave them out
  too, because `<input type="datetime-local">` does.

**Why a string.** Text that sorts and compares as the days do is what Postgres, SQLite, Electric and JSON already hold. A `Temporal.PlainDate`
would need a parser at each of those doors.

## The shape: one owner

### What a request sends: `runtime/http/request.ts`

These bodies were run and type-checked as they stand:

```ts
const DAY = 'expected a day, as 2027-03-12';
const MOMENT = 'expected a moment with its zone, as 2027-03-12T09:30:00Z';
const WALL_CLOCK = 'expected a time with no zone, as 2027-03-12T09:30:00';
/**
 * The years a moment or a wall-clock time may be in. Under 100 the database stores it and Drizzle reads it back in another
 * century (year 1 as 2001), and past 9999 it has no ISO text. A day is text from end to end and keeps its years.
 */
const YEARS =
  'in a year from 100 to 9999 ("0001-01-01" is what some languages send for "not set": leave the field out or send null)';

function inYears(at: Date, ctx: z.RefinementCtx, form: string): Date {
  const year = at.getUTCFullYear();
  if (year >= 100 && year <= 9999) return at;
  ctx.addIssue({ code: 'custom', message: `${form}, ${YEARS}` });
  return z.NEVER;
}

/** Postgres has no year 0. */
const HAS_YEAR = /^(?!0000)/;

/**
 * What a request sends for each time value (DATE-1). `sentAs` is the one form the API document and an MCP tool show:
 * without it a moment would offer two texts and a `Date` nobody can send in JSON. The message is on the union and on
 * its text branch, because when only that branch fails on its form Zod answers with the branch's own words.
 */
export const requestDay = z.iso.date(DAY).regex(HAS_YEAR, DAY).meta({ sentAs: { type: 'string', format: 'date' } });
/** A moment may leave out its seconds, which means `:00`. A `Date` is one moment already, and code sends one. */
export const requestMoment = z
  .union(
    [
      z.iso.datetime({ offset: true, error: MOMENT }),
      z.iso.datetime({ offset: true, precision: -1, error: MOMENT }),
      z.date(),
    ],
    MOMENT,
  )
  .transform((sent, ctx) => inYears(new Date(sent), ctx, MOMENT))
  .meta({ sentAs: { type: 'string', format: 'date-time' } });
/** A time on a wall, read as UTC. A `Z` is taken because our own JSON sends one back; a `Date` isn't, as it has a zone. */
export const requestWallClock = z.iso
  .datetime({ local: true, error: WALL_CLOCK })
  .transform((sent, ctx) => inYears(new Date(sent.endsWith('Z') ? sent : `${sent}Z`), ctx, WALL_CLOCK))
  .meta({ sentAs: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?Z?)?$' } });
```

- **The message is on the union and on its text branch.** When only the text branch fails on its form, Zod 4 answers with that branch's own words (run).
- **`sentAs` is the one form the document shows.** `inputJsonSchema` (`runtime/shared/openapi/registry.ts`), which OpenAPI and MCP both read, prints a schema that has it as that
  form and its description, and nothing else: nullable, optional and described ones too (run). Without it a moment would offer two texts and a `Date` nobody can send in JSON.
  The branch for a plain `z.date()` stays, for output DTOs and hand-written schemas. The wall-clock form allows a `Z` after the seconds, so a client can send back what it read; without seconds, a `Z` is refused.
- The types stay Zod's own, so `.nullable()` and `.refine()` chain, and tRPC's input is `string` for a day and `string | Date` for a moment.

### Which field is which: `src/schema/field-time.ts` (new, beside `field-timestamp.ts`)

```ts
export type TimeValue = 'day' | 'moment' | 'wallClock';
export interface TimeValueRow {
  readonly ts: 'string' | 'Date';                                          // in code
  readonly request: 'requestDay' | 'requestMoment' | 'requestWallClock';   // the export of runtime/http/request.ts
  readonly row: string;                                                    // what an output DTO says of it, as text
}
export const TIME_VALUES: Readonly<Record<TimeValue, TimeValueRow>> = {
  day: { ts: 'string', request: 'requestDay', row: 'z.iso.date()' },
  moment: { ts: 'Date', request: 'requestMoment', row: 'z.coerce.date()' },
  wallClock: { ts: 'Date', request: 'requestWallClock', row: 'z.coerce.date()' },
};
/** Which one a declared field is, by `type:` and `timezone:`; null for any other type. */
export function timeValueOf(field: FieldTimestampDeclaration): TimeValue | null;
/** Why a `default:` can't be one, or null: a day's is `now` or a real day, the other two's is `now`. */
export function timeDefaultIssue(field: FieldTimestampDeclaration & { default?: unknown }): string | null;
/** `now`, `now()`, `current_timestamp`: the one statement of it, for the two files that each have a copy. */
export const NOW: RegExp;
```

**It is a derived fact.** `FieldFacts` and `ColumnFact` both gain `time: TimeValue | null`, and no reader works it out again. `deriveFieldFacts` sets it from the
declaration, and `fieldColumn` copies it. **A column codegen adds is always a `moment`,** also where `behaviors.timezone: false` stores it with no zone: that column holds
UTC (`field-timestamp.ts`). So a reader asks `time`, never `withTimezone`, which is the column's SQL alone. A custom field's `date_value` is a `day` and its `moment_value` a `moment`.

Two traps: `processFields` returns a written-out list of keys, so `time` must be added to it; and `zodValueFor` answers an unknown type with `z.unknown()`, so a `date` or a
`datetime` that arrives without `time` must throw there.

### The readers

`fieldTypeToTypeScript` and `fieldTypeToZod` (`entity-definition.schema.ts`) are read by nothing but a test: they go, with the test. These read `TIME_VALUES`:

| Table | File |
|---|---|
| `TS_TYPE_MAP` (its two time rows go) | `src/targets/drizzle/postgres/columns.ts` |
| `ZOD_TYPE_MAP`, renamed `VALUE_SCHEMAS`: `{ request, row }` per type, read by `f.time ?? f.elementType`. A write DTO prints `request`, an output DTO `row`; both are the same text for any type but the three | `templates/entity/new/backend/entity-locals.js` |
| `FILTER_KINDS`: read by `column.time ?? column.kind`; rows `date` and `instant` become `day`, `moment`, `wallClock` | the same |
| `TS_TYPE_FOR_SINK` | `src/cli/shared/adapter-emission-generator.ts` |
| `TS_TYPE_BY_FIELD`, `ZOD_EXPR_BY_FIELD` (`ts` and `row`) | `src/cli/shared/event-codegen-generator.ts` |
| `FIELD_TYPES` (its own words, by `column.time ?? column.kind`) | `src/derived/api/describe.ts` |

The column's text stays the target's: `date('due_on', { mode: 'string' })`.

**A row of `FILTER_KINDS`** is `{ tsType(f), chain(f), document(f), request? }`. `chain` is the schema of one value as text, without `.optional()`. `document` of the three is
their `sentAs`, read from the schema, not written again. A wall-clock one has a `pattern`, which both printers of a query parameter (`templates/_shared/openapi-operations.mjs`) drop today. `request` is the export of `request.ts` that `chain` names.

**Imports.** A printed schema that is an export of `runtime/http/request.ts` is imported by the file that prints it: `entity-locals.js` imports that module and asks
`Object.hasOwn`. The create and update DTOs, the search controller and `commands.ejs.t` each get a sorted list of names. An update DTO has a list only where it prints
chains (a family child, a field with a default). An unused import fails an app's lint, so a file that prints none has none.

### What the next steps add here

- **Numbers:** `requestDecimal` (`string | number` in, `string` out) and `requestInteger` (`number`) in `request.ts`, and the `request` of `VALUE_SCHEMAS`' `decimal` and `integer` rows. The decimal takes two forms, so it has a
  `sentAs`. The integer has one, and must not: `sentAs` hides what `.min()` and `.max()` print.
- **Search by a range:** the five rows with an order (`integer`, `decimal`, `day`, `moment`, `wallClock`) say so, and such a filter gets two more keys, each with its row's own `chain`,
  `tsType` and `document`. Nothing is parsed a second time: what `chain` gives is what the column compares with.

## Every place a date passes through

| Place | Today | After |
|---|---|---|
| Postgres column and row type (`src/targets/drizzle/postgres/columns.ts`) | `mode: 'date'`, `Date` | `mode: 'string'`, `string`; plainly, through a relation and by a finder, in New York and Berlin (run on PGlite with Drizzle 1.0.0-rc.5). The SQL type is unchanged: **no migration** |
| Create, update and output DTO; from them OpenAPI, tRPC's types and a command's input | `z.coerce.date()`, `format: date-time` | `request` and `row`; one form each for what is sent |
| Search filter, on Nest and in the search command | one row for both: a day or a moment for either, `expected a date` | a row per time value, each its `request`. A moment sent to a day filter is refused, where it picked the UTC day; so is a day sent to a moment filter (`createdAt=2027-03-12`), which only ever matched midnight |
| `queries: by:` finders, input types, shapes, family reads | `Date` | `string`, through the renderer's type. Sorts, indexes, natural keys (`holdsInserted`) and a link's `valid_from` are the database's: unchanged |
| `default:`, `example:` and the derived examples | any value; a prefix match | `timeDefaultIssue`; `valueFitsField` asks the three schemas. A wall-clock example has no zone (`2026-01-15T09:30:00`), so that nobody who copies it converts the time first |
| Synced records (`TS_TYPE_FOR_SINK`, the generated sink) | `Date` | `string`: the vendor's day compares equal and the run settles (run). **The generated sink checks each day it writes**, and an item with a moment in one fails by the field's name (below) |
| Lifecycle events and `field_changed` | `2027-03-12T00:00:00.000Z` | the day, because the row holds it |
| **Declared events** (`EVENT_FIELD_TYPES`, `EVENT_ARRAY_ITEM_TYPES`) | `date` is the only time type, so `received_at` uses it | `date` is a day (`string`); **`datetime` is new** and is what `date` was; both as `items:` too. `STORED_KINDS` (`src/schema/encrypted-payload.ts`) gets the row: a type it doesn't know passes unasked |
| An entity's `emits:` payload (`deriveWritePayload`) | knows its row's columns by name | knows each one's `time`: over a moment or a wall-clock column the event's field must be `datetime`, over a day `date` or `string`. Anything else is a generation error that names the event, the field and what to write, not a type error in a file nobody edits |
| MCP (`runtime/mcp.ts`) | `WRITTEN`, `misreadDate` and `asDay`; refuses with `wrong-date` | they go. The body's schema refuses, as `invalid-input` with the field and the same advice, and its JSON Schema already says `date` |
| MCP's word for a field (`McpFieldType`) | `datetime` for both kinds | a wall-clock one is `datetime_without_zone`. Its answers end in `Z` like a moment's, and nothing told a model not to convert them |
| tRPC and MCP answers (`runtime/days.ts`, `src/derived/api/days.ts`, `DAY_WRITERS`) | each day rewritten on its way out | all of it goes: a value is the day already |
| Custom fields, `eav: true` | the JSON the client sent, never parsed | unchanged: no `data_type` is checked, a date's included |
| Custom field tables (FIELDS-1) | `date_value` is a `string` column already, `moment_value` a `Date`; both must be finite | unchanged |
| Ladders (`runtime/subsystems/ladders/field-kind.ts`) | its own two parsers; `dateValue` is a `Date`, "as a generated date column has it" | `parse` asks `requestDay` and `requestMoment`; `dateValue` is a `string`, as the generated column now has it |
| Browser rows, from a feed and over REST | a `Date`, or text whose type says `Date` | the text, typed `string`: "The browser half", below |
| SQLite (`sqliteStorageChecks`) | TEXT, nothing checks it | a `CHECK` on new tables that it is a real day, `<table>_<column>_date`: `"due_on" is date("due_on")`. `is`, because a check that is NULL passes (run) |
| `Activity`'s `findByDateRange`, repository and service | takes `Date` | takes `Date` or `string`. Given a `Date`, a `date` column still gets its UTC day (run) |
| Semantic model (`AGG_COL_TYPE`) | `datetime` | unchanged: the package that reads it has no day type, and compares a day-only value as that whole day, which is right on a `date` column (read) |

**The sink's check.** `assertDays(write, ['dueOn'])`, new in `runtime/subsystems/integration/assert-days.ts` and exported from its `core.ts` (and the package barrel, `runtime/subsystems/index.ts`), runs `requestDay` on each named field that isn't
empty and throws `'dueOn' holds "2027-03-12T00:00:00.000Z": expected a day, as 2027-03-12`. The generated `upsertByExternalId` calls it on what `buildWrite` returned, so an author's own
`buildWrite` is checked too. A sink with no day has no call, and its bytes don't change. Unchecked, `new Date(raw).toISOString()` compiles, stores the right day and is a change on every run (run).

**Read, and nothing to do:** the permission check (it never sees a value), the indexes on references and lists, a live feed's rule and the subset a browser asks for (values are text that
Postgres casts), a version's times (the server sets them), Studio (it shows what the YAML schema refuses), the provider packages' canonical types (moments only), and the light check of a
job's input form (`FORMAT_CHECKS`; the server decides).

`default: now` on a date is the day in the database session's zone on Postgres, and the UTC day on SQLite.

## The browser half

Built on the live rows of SYNC-3 (the row types generated into `rows/`; there is no `dbEntities` module and no `frontend.parsers`). A day on the page is the text `2027-03-12`, from a
feed, over REST and in a write's answer, and it is sent as that text.

| File | Change |
|---|---|
| `src/derived/rows/types.ts`, `fields.ts` | `DateKind` is `'timestamptz' \| 'timestamp'`, and `dateKind` answers `null` for a `date`. So a day is in no `DatePath`, and `request` leaves it the text it is |
| `src/emitters/frontend/emit-rows.ts` | `TS_TYPE`: `date` is `TIME_VALUES.day.ts` (`string`) and `instant` is `TIME_VALUES.moment.ts`. The row types, the shapes, a write's input types and its body follow |
| `src/emitters/frontend/emit-live.ts` | `FEED_DATES.day` and the emitted `dayDate` go. Electric hands a `date` over as `2027-03-12` when no parser is named |
| `src/emitters/frontend/emit-collections.ts` | nothing: it prints a parser per kind `tableDateKinds` finds, and none for a table with only a day |
| `emit-api.ts`, `emit-live.ts`, `SYNC-3.md` section 2, the `codegen` skill's `browser.md` | the words: a day is its text, a `datetime` a `Date` |

`DateKind` stays beside `time`: it says how a feed writes a moment, with a zone or without. A `created_at` under `behaviors.timezone: false` is a `moment` and arrives with none. What a page sends for a moment
needs no change: a `Date` goes out as `2027-03-12T09:30:00.000Z`, which a moment and a wall-clock time both take.

## Build order

Each commit passes `just typecheck` and the unit tests alone. Regenerate goldens with the generator, never by hand.

1. **The three schemas and the fact.** `runtime/http/request.ts`, `runtime/shared/openapi/registry.ts`, `src/schema/field-time.ts` (and its line in `package.json` `files`), `src/derived/columns/{types,fields}.ts`,
   `src/derived/tables/{types,columns,custom-fields}.ts`. *Proof:* tests 3 and 4, and in `field-facts.test.ts` and `tables/columns.test.ts` that `created_at` is a moment with `timezone: false`. No generated byte changes.
2. **YAML.** `src/schema/field-example.ts`, `entity-definition.schema.ts` (the default's refusal; the two dead tables go), `src/derived/examples/index.ts`, the second copy of `NOW` in `src/targets/drizzle/postgres/columns.ts`.
   *Proof:* test 10; `examples.test.ts`. `field-type-to-zod.test.ts` is deleted. No golden changes.
3. **A moment names its zone.** `entity-locals.js` (`VALUE_SCHEMAS`, `FILTER_KINDS`, the import lists; the `day` rows keep today's text until 4), `dto/create.ejs.t`, `dto/update.ejs.t`, `search-controller.ejs.t`, `commands.ejs.t`, `openapi-operations.mjs`.
   *Proof:* the moment and wall-clock parts of tests 2, 5 and 6. *Changes:* `search-query-templates.test.ts`; `trpc-check.ts` (it filters `createdAt` by a day); the baseline's create, update and output DTOs of communications, invoices, meetings and opportunities, and the output DTO of price-list versions (an output DTO prints `row`, `z.coerce.date()`).
4. **A day is a string.** `src/targets/drizzle/postgres/columns.ts`, the `day` rows, `TS_TYPE_FOR_SINK`, `activity-entity-{repository,service}.ts`. *Proof:* tests 1, 2, 5 and 6. *Changes:* `field-facts`, `declared-validity-fields` and
   `search-query-templates` tests; `scaffold/tests/links.test.ts` (it writes and expects `Date`s); `trpc-check.ts` (a `Date` for a day becomes an expected error); the baseline's deals and opportunities.
5. **MCP and tRPC send a row as it is.** `runtime/mcp.ts`, `runtime/trpc.ts` (`Written`), `src/emitters/ways-in/{index,trpc,mcp}.ts`, `emit-composition.ts`, `describe.ts`; `runtime/days.ts`, `src/derived/api/days.ts` and its line in `init-scaffold.ts` go, and `McpEntity.table`,
   which only they read. *Proof:* test 11; every answer in `trpc-check.ts` and `mcp-check.ts` holds unchanged but the reason `wrong-date`. *Changes:* `mcp.spec.ts`, `trpc.spec.ts`, both `emitters/ways-in` tests, `mcp-golden`, `trpc-golden`.
6. **Events.** `event-definition.schema.ts`, `event-codegen-generator.ts`, `encrypted-payload.ts`, `write-payload.ts`, `rowColumns` in `entity-locals.js` and `prompt.js` (a map from name to `time`). The two fixtures (`stripe_payment_received`, `webhook_outbound_contact_sync`) say
   `datetime`, so the generated files keep their bytes; so does the smoke's `tenant_note`, whose `events:` block names its `created_at`. *Proof:* test 8. *Changes:* `write-payload.test.ts`, `emits-payload-mapping.test.ts` (`created_at: { type: date }`), `derived/_render.ts`.
7. **The sink's check.** `assert-days.ts`, `core.ts`, `sink-emission-generator.ts`, `SinkCopyThroughField`. The `opportunity` of `test/fixtures/integration-patterns` gains a date. *Proof:* test 7. *Changes:* the integration-emit snapshot.
8. **Ladders.** `field-kind.ts`, `test/scaffold/ladders-stand-in/tables.ts`. *Proof:* `field-kind.test.ts`, where a day given as a `Date` is now refused, and `ladders.test.ts`.
9. **SQLite.** `src/targets/sqlite/checks.ts`. *Proof:* test 12. *Changes:* two lines of `sqlite-ddl-golden/baseline.sql` (deals, opportunities).
10. **The guides.** `yaml-reference.md`, `authoring-events.md`, `.claude/skills/events/event-codegen.md`, `docs/consumer/openapi.md` (with: encode the `+` of an offset in a URL, or it arrives as a space and is refused), `MIGRATION-zod4.md`, one line each in the specs TRPC-1, MCP-1 and LADDER-1,
    and the changelog: "What an app must change", whole.
11. **The browser half,** on top of all the others. The files are in the section above. *Proof:* test 9. *Changes:* `rows.test.ts` (its nested fixture has a moment where it had a day), `emit-rows.test.ts`,
    `frontend-golden` (`sync/live.ts`), the smoke's `account.yaml` (its reference gains `checked_at`, so a nested moment is still read), and in the smokes `usage/row-usage.ts`, `run/dates.ts` and `frontend-check.ts`.

Between 3 and 5 MCP can't write a wall-clock time: its own table still asks for an offset. After 2, run `just test-studio`, whose program holds the schema files; after 5 `just test-smoke-hono`; after 11 that one again and `just test-smoke-frontend`; after 7, `just test-integration-emit` and `just test-smoke-integration`; at the end `just test-integration` (it holds the parity gate) and `just test-drizzle-next`.

## Tests

Each fails today.

| | Test | Where | Today |
|---|---|---|---|
| 1 | `a day is the same day in New York and in Berlin`: two child processes with their own `TZ`, each writing through a generated repository (one row left to a literal `default:`), then reading plainly, through a relation and by a finder | `test/scaffold/tests/calendar-date.test.ts` (new, Postgres). `appointment-scaffold.yaml` gains `booked_for` with a finder, `remind_on` with a literal default, and a nullable reference to another appointment. Not `employment`: a guide's page and the smoke hold a copy of it | 11 in New York |
| 2 | `a date goes out as it came in`: create, find, list, filter, update; `a required date or datetime refuses null, and a day in another order`; `a moment read and sent back is the same moment`, on the wall too | parity (`test/smoke/run-parity-hono.ts`): `serve` starts Nest in New York and Hono in Berlin; `account` gains `opened_on` and a `timezone: false` time. The gate masks a `toISOString` timestamp, so its script states what it expects (`stated`) | the midnight timestamp; 201, and another day stored |
| 3 | `what each time type takes`: the decision's table, every form in it, each in two zones; the message is the schema's own for each one refused | `src/__tests__/runtime/http/request.spec.ts` | no such schema |
| 4 | `the document shows one form of each`: a day, a moment and a wall-clock time, required, nullable and described, in both dialects; none offers a `Date` or two texts | `src/__tests__/runtime/shared/openapi-registry.spec.ts` | `date-time` for all three |
| 5 | `a create and an update take each time type by its own rule, and import what they print` | `src/__tests__/backend/zod-pipe-templates.test.ts` | `null` is 1970 |
| 6 | `a filter finds the day and the moment; a moment is no day, and a day no moment`; `created_at` is filtered as a moment with `behaviors.timezone: false` | `search-query-templates.test.ts`; parity | the UTC day's rows |
| 7 | `a day the vendor repeats is not a change; a moment given for a day fails that item, and says which field` | `deep-equal.differ.spec.ts`; the emitted sink in `test/integration-emit` | changed every run; accepted |
| 8 | `date and datetime in an event`, compiled; `an event's date over a datetime column is refused, by name` | `event-codegen-generator.test.ts`; `write-payload.test.ts` | `datetime` unknown |
| 9 | `a day in the browser is its text`, typed `string`, from a feed, over REST, in what a write sends and in its answer; a table with a day and no moment names no parser and no date path | `run/dates.ts`, `rows.test.ts`, `emit-rows.test.ts` | a `Date` at midnight UTC |
| 10 | `default: soon`, `example: 2027-02-30`, a `datetime`'s example with no zone and its literal default are refused | `src/__tests__/schema/field-time.test.ts` (new) | accepted (run) |
| 11 | `a time on a wall is called one, and an offset for it is refused` | `mcp-check.ts`; `widget` gains a `timezone: false` time | MCP asks for the offset |
| 12 | `SQLite refuses what is not a day` | `test/sqlite` | stored |

## What an app must change

1. **A `date` in your code is a `string`.** `tsc` names each use. `row.dueOn.toISOString().slice(0, 10)` becomes `row.dueOn`.
2. **What you send:** a day as `2027-03-12`, and a moment with its zone, in the years 100 to 9999. `Date.now()` is refused. A request, a command and `tsc` refuse a `Date` for a day; a service called with `any` does not.
   `tsc` takes any text for a day (`'03/04/2027'`, a `toISOString()`). In generated page code a `timezone: false` field is a `Date` read through its UTC fields: from a `datetime-local` input write
   ``new Date(`${input.value}Z`)``. The changelog says the rest.
3. **In the browser a day is a `string` too,** and it is sent as that text. `tsc` names each use of one as a `Date`, not these: `new Date(row.dueOn)`, a date library that takes text, a date picker's `Date` turned into text by `toISOString()`, `toString()` / `toLocaleString()` of the text, `+row.dueOn`, and a value typed `any`. The changelog says what each does.
4. **An event field that holds a moment (`received_at`) must say `datetime`.** Over an entity's own column the generator says so; in your publisher `tsc` does. Code
   it can't see (the plain bus, a payload typed `any`) still publishes, with a warning: look for `[TypedEventBus] payload validation failed for`. Drain the outbox first.
5. **A synced record wants the day.** Cut the vendor's timestamp yourself, in the zone that vendor means; the sink refuses the rest.
6. **YAML that no longer validates:** `example: 2027-03-12T00:00:00Z` on a `date`; an example with no zone on a `datetime`; a `default:` on a `date` that is neither `now` nor a day, and one on a `datetime` that isn't `now`.
7. **Rows already wrong stay wrong.** Look for 1970-01-01 in required columns. Nothing can find a day stored early by code east of UTC, or 30 February stored as 2 March.
8. **Showing it:** `new Date('2027-03-12')` is still midnight UTC, so a formatter shows the 11th in New York (run). Format with `timeZone: 'UTC'`. The default date
   cell of `@pattern-stack/frontend-patterns` 0.2.0 has this bug (read) and needs its own fix.
9. **A search by `createdAt` needs a moment,** and a day alone is a 400. An MCP client that reads `wrong-date` reads `invalid-input`.
10. A SQLite table that exists doesn't gain the check.
11. **Answers and recorded events** say `2027-03-12` where they said `2027-03-12T00:00:00.000Z`. Events already stored keep the old form and are not checked on the way out.

## Also

- **`match:` over a day.** `anyValueOf` (`runtime/base-classes/inheritance.ts`) is keyed by the column's Drizzle class, `PgDateString` for a day, and gives a list column (`string_array`) the empty list. Its test builds
  each column from the text the renderer prints for every field type.
- **`findByDateRange`** takes days as text over a `date` recency column and `Date`s over a moment, both ends inclusive, and throws for anything else.
- **The API document** shows a day as `format: date` in answers as in bodies (no pattern), and an `example:` that is no day or moment is refused with the form.

## Not in this

- An event's `datetime` reaches a subscriber as text on the Drizzle and Redis buses while its type says `Date`, as `date` does today (read).
- Checking an `eav: true` field's value against its definition, for any type.
- The output DTO of a `datetime`: it describes a row, which holds a `Date`. A wall-clock answer still ends in `Z`: without it a row would have to be rewritten on its way out, which is what this step removes.
- `contains` on a date in the package that reads the semantic model: it refuses that by the column's Drizzle type, which now reads as text, so Postgres
  refuses it instead. Its own fix.
- A junction with every time column switched off keeps its parsers, which doesn't compile today either. `pattern: Junction` is on its way out.
- A record that fails beside others that worked isn't read again (CURSOR-1), one the sink's check refused included. The run's log names it.

**Calls to flip:** the zone a `datetime` must carry (one schema; `null` stays refused); a `Date` from code for a moment (one branch of a union); MCP's `datetime_without_zone` (one row and one word); the refused literal
default of a `datetime` (one condition); the SQLite check.
