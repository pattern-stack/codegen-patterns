# DATE-1 — a calendar date is a day, everywhere

> **2026-12-24:** `frontend.parsers` and the hand-written browser row modules are gone; dates are read by the column's type (`SYNC-3.md` section 2).

**Status:** revised after two critiques, not built. **Closes:** the date half of #776. (#771 is closed by deleting the `relationship:` kind, the
second pipeline it compares.)
**Starts from:** HTTP-1's branch, which starts from LAYER-3 on the line, with the search-filter fix (`da19a072`), whose date row this step divides. It
needs `runtime/http/request.ts` from HTTP-1's first commit, and nothing from its last two. **Builds on:** TGT-0 (column facts and renderers), ZOD-1 (the
DTOs), #796 (`datetime`), LAYER-3 (`deriveWritePayload`).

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

West of Greenwich the reads are wrong, east of it the writes are. The JSON that leaves is `2027-03-12T00:00:00.000Z` everywhere. And:

- `default: '2027-01-01'` generates code that doesn't compile (`TS2345`, run).
- **A sync never settles.** The stored `Date` against the vendor's `2027-03-12` is a change on every run (`DeepEqualDiffer`, run).
- `default: soon` and `example: 2027-02-30` are accepted. On SQLite, `soon` is stored in the column (run).
- No fixture that reaches Postgres has a `type: date` field, so no test has read one back.

`datetime` shares the cause, `z.coerce.date()` in a body: `null` is 1970, and `2027-03-12T09:00:00` is 09:00, 14:00 or 08:00 UTC by the server's
own zone (run). Three places have each worked round it: the filter fix has its own date row, MCP's tools have a table of what they take, and
tRPC and MCP rewrite each day on its way out.

## The decision

**A calendar date is the string `YYYY-MM-DD`** in the column's type, the row, the DTOs, OpenAPI, filters, events, commands, sinks and the
browser. It is never a `Date`. **A `datetime` stays a moment, and a request must say which one. A `timezone: false` one is a time on a wall.**

| Field | A request may send | Refused with a 400 | In code |
|---|---|---|---|
| `date` | a real day, `2027-03-12` | a moment, another order (`03/04/2027`), `2027-02-30` | `string` |
| `datetime` | `2027-03-12T09:30:00Z`, with fractions, without seconds, with an offset (`+02:00`); a `Date`, from code | no zone, a day alone, `+0200`, `+02`, a space for the `T` | `Date` |
| `datetime`, `timezone: false` | `2027-03-12T09:30:00` or without seconds; with `Z`, which is what our own JSON sends back | an offset: the wall has none, and shifting it would store another time; a `Date`, for the same reason | `Date`, read through its UTC fields as today |
| all three | `null` where the column allows it | `null` on a required one, a number, `true`, empty text | |

One rule for a body, a filter and a tool. (Each form was run, in UTC and in New York: no answer depends on the zone.)
**A `Date` is taken for a `datetime`** (the critique would only warn that it is refused): it already is one moment, and seeds, tests and a tRPC
client that revives dates send one. It is no day, so a `date` refuses it, and no time on a wall: `new Date(2027, 2, 12, 9)` in New York is 14:00 there (run), the shift
an offset is refused for. Code writes a wall-clock time as text; a service call takes the row's `Date` as today.

**Why a string.** Text that sorts and compares as the days do is what Postgres, SQLite, Electric and JSON already hold. A `Temporal.PlainDate`
would need a parser at each of those doors.

## The shape: one owner

HTTP-1 gives a request's words one home, `runtime/http/request.ts`. The three rules go there, as schemas that generated code, a tool and an app's
own route all import. `src/schema/field-time.ts`, beside `field-timestamp.ts`, says which field takes which:

```ts
// runtime/http/request.ts
export const requestDay = z.iso.date('expected a day, as 2027-03-12');
export const requestMoment;     // 'expected a moment with its zone, as 2027-03-12T09:30:00Z' → Date
export const requestWallClock;  // 'expected a time with no zone, as 2027-03-12T09:30:00' → Date, in its UTC fields

// src/schema/field-time.ts: the type in code, what a request sends, what a row's schema says
export const TIME_VALUES = {
  day: { ts: 'string', request: 'requestDay', row: 'z.iso.date()' },
  moment: { ts: 'Date', request: 'requestMoment', row: 'z.coerce.date()' },
  wallClock: { ts: 'Date', request: 'requestWallClock', row: 'z.coerce.date()' },
} as const; // timeValueOf(field) picks the row by `type:` and `timezone:`
```

**The document shows one form each**: `format: date`, `format: date-time`, and for a wall-clock time its pattern with no `date-time`, which it isn't. A union prints every
branch, so a moment would offer two texts and a `Date` nobody can send in JSON. The OpenAPI registry prints the one form each request schema names, wherever it is nullable, optional or
described (run), and MCP's tool schemas go through the same conversion. The `Date` stays in the type, so tRPC's input is `string | Date` and not `unknown`.

Eight tables each say what a date is. Two of them (`fieldTypeToTypeScript`, `fieldTypeToZod`) are read by nothing
but a test: those go, and the other six read this one. The column's text stays the target's: `date('due_on', { mode: 'string' })`.

## Every place a date passes through

| Place | Today | After |
|---|---|---|
| Postgres column and row type (`src/targets/drizzle/postgres/columns.ts`) | `mode: 'date'`, `Date` | `mode: 'string'`, `string`; through a relation too (run). The SQL type is unchanged: **no migration** |
| Create and update DTO, output DTO (`entity-locals.js`); from them OpenAPI and a command's input | `z.coerce.date()`, `format: date-time` | `request`, `row`; one form each in the document |
| Search filter (`FILTER_KINDS`) | the fix's one row: a day or a moment for either type, `expected a date` | a row per time value, each its `request`. A moment sent to a day filter is refused, where it picked the UTC day |
| `queries: by:` finders, generated input types, shapes, family reads | `Date` | `string`, through the renderer's type. Sorts, natural keys and an index's `where:` are the database's: unchanged |
| `default:`, `example:` and the derived examples | any value; a prefix match | `now` or a real day; `valueFitsField` asks the three schemas |
| Canonical and sink types (`adapter-emission-generator.ts`) | `Date` | `string`: the vendor's day compares equal and the run settles (run). **The generated sink checks each day it is given**, and an item with a moment in one fails by the field's name. Unchecked, `new Date(raw).toISOString()` compiles, stores the right day and is a change on every run (run) |
| Lifecycle events and `field_changed` | `2027-03-12T00:00:00.000Z` | the day, because the row holds it |
| **Declared events** (`EVENT_FIELD_TYPES`) | `date` is the only time type, so `received_at` uses it | `date` is a day (`string`); **`datetime` is new** and is what `date` was; both as `items:` too |
| An entity's `emits:` payload (`deriveWritePayload`) | knows its row's columns by name | knows their types: a `date` in the event over a `datetime` column is a generation error that names the event's YAML and `datetime`, not a type error in a file nobody edits |
| Custom field values | the JSON the client sent, never parsed | unchanged. No `data_type` is checked, a date's included |
| Browser rows (Electric) | the parser is kept for a table whose only time field is a `date` | only a moment keeps it (`rowCarriesDates`); a `date` key in `frontend.parsers` is refused |
| SQLite (`sqliteStorageChecks`) | TEXT, nothing checks it | a `CHECK` on new tables that it is a real day, `<table>_<column>_date`, as for an enum |
| Semantic model (`AGG_COL_TYPE`) | `datetime` | unchanged: the package that reads it has no day type, and compares a day-only value as that whole day, which is right on a `date` column (read) |
| `Activity`'s `findByDateRange` | takes `Date` | takes `Date` or `string`. Given a `Date`, it still sends its UTC day (run) |

`default: now` on a date is the day in the database session's zone on Postgres, and the UTC day on SQLite. The author's guides say so, with the rules
above (`yaml-reference.md`, `authoring-events.md`, `docs/consumer/openapi.md`, `MIGRATION-zod4.md`), and the changelog.

**What goes when this lands**, wherever those branches stand: MCP's `WRITTEN` and `misreadDate`, whose comment says so, and its `asDay`; and tRPC's
`runtime/days.ts`, `src/derived/api/days.ts` and `DAY_WRITERS`. A value is the day already. Until then MCP asks a `timezone: false` field for an offset,
which this step refuses.

## Tests

Each fails today. The parity gate masks timestamps, so its script states the day it expects.

| Test | Where | Today |
|---|---|---|
| `a day is the same day in New York and in Berlin`: two child processes with their own `TZ`, each writing through a generated repository (one row left to a literal `default:`), then reading plainly, through a relation and by a finder | `test/scaffold/tests/calendar-date.test.ts` (new, Postgres; a scaffold entity gains a `date`) | 11 in New York |
| `a date goes out as it came in`: create, find, list, filter, update. Nest runs in New York and Hono in Berlin | parity; `account` gains `opened_on` and a `timezone: false` time | the midnight timestamp |
| `what each time type takes`: the decision's table, every form in it, each in two zones; a `Date` for a moment, and refused for a day and a wall | `runtime/http/request.spec.ts` (new) | `null` is 1970 |
| `the document shows one form of each`: a day, a moment and a wall-clock time, required, nullable and described; none offers a `Date` or two texts | `runtime/shared/openapi-registry.spec.ts` | `date-time` for all three |
| `a required date or datetime refuses null, and a day in another order`; `a moment read and sent back is the same moment`, on the wall too | parity | 201, and another day stored |
| `a filter finds the day and the moment; a moment is no day` | parity; `search-query-templates.test.ts` | the UTC day's rows |
| `a day the vendor repeats is not a change; a moment given for a day fails that item` | `deep-equal.differ.spec.ts`; the emitted sink in `test/integration-emit` | changed every run; accepted |
| `date and datetime in an event`, compiled; `an event's date over a datetime column is refused, by name` | `event-codegen-generator.test.ts`; `write-payload.test.ts` | `datetime` unknown |
| `a day in the browser`: a row with a `date` and no moment compiles, and its day is a `string` | the frontend smoke | the parser is a type error (read) |
| `default: soon, example: 2027-02-30 and parsers.date are refused` | `schema/field-time.test.ts` (new) | accepted |
| `SQLite refuses what is not a day` | `test/sqlite` | stored |

## What an app must change

1. **A `date` in your code is a `string`.** `tsc` names each use. `row.dueOn.toISOString().slice(0, 10)` becomes `row.dueOn`.
2. **What you send:** a day as `2027-03-12`, a moment with its zone. For an `<input type="datetime-local">`, send `new Date(input.value).toISOString()`, which
   uses the visitor's own zone; for a `timezone: false` field send its value as it is. `Date.now()` is refused, and in code a `Date` for a `date` or a `timezone: false` field.
3. **Your browser row module** (`dbEntities`): `dueOn: z.date()` becomes `z.iso.date()`. Left alone, `mutate({ dueOn: new Date(…) })` compiles and is a 400.
4. **An event field that holds a moment (`received_at`) must say `datetime`.** Over an entity's own column the generator says so; in your publisher `tsc` does. Code
   it can't see (the plain bus, a payload typed `any`) still publishes, with a warning: look for `[TypedEventBus] payload validation failed for`. Drain the outbox first.
5. **An integration's canonical type wants the day.** Cut the vendor's timestamp yourself, in the zone that vendor means; the sink refuses the rest.
6. **YAML that no longer validates:** `frontend.parsers.date`; `example: 2027-03-12T00:00:00Z` on a `date`; an example with no zone on a `datetime`; a `default:` on a `date` that is neither `now` nor a day.
7. **Rows already wrong stay wrong.** Look for 1970-01-01 in required columns. Nothing can find a day stored early by code east of UTC, or 30 February stored as 2 March.
8. **Showing it:** `new Date('2027-03-12')` is still midnight UTC, so a formatter shows the 11th in New York (run). Format with `timeZone: 'UTC'`. The default date
   cell of `@pattern-stack/frontend-patterns` 0.2.0 has this bug (read) and needs its own fix.
9. A SQLite table that exists doesn't gain the check.

## Not in this

- An event's `datetime` reaches a subscriber as text on the Drizzle and Redis buses while its type says `Date`, as `date` does today (read).
- Checking a custom field's value against its definition, for any type. The year 0000, which the schema takes and Postgres refuses: a 500 (run).
- A `datetime` with a literal `default:`, which doesn't compile today either (run). The output DTO of a `datetime`: it describes a row, which holds a `Date`.
- `contains` on a date in the package that reads the semantic model: it refuses that by the column's Drizzle type, which now reads as text, so Postgres
  refuses it instead. Its own fix.

**Calls to flip:** the zone a `datetime` must carry (one schema; `null` stays refused); a `Date` from code for a moment (one branch of a union); the SQLite check; the refused
`parsers.date`.
