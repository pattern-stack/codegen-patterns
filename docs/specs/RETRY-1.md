# RETRY-1: two writes in each other's way, and what the log says

**Status:** the log is built, the retry is not. **Changes:** LADDER-1 (its own retry goes), FIELDS-2 (`40P01` leaves its list), FAM-1 ("over HTTP it is a 500").

Two deletes at once, of rows that refer to each other, each wait for the other's row. Postgres ends one (`40P01`), and that caller gets a 500 on
both targets. `40001` (repeatable read or serializable) is the same kind of thing. The logs are wrong too: Nest's leaves the cause out, Hono's can print a whole row.

## The rule

1. **A write that opened its own transaction, or is one bare statement, runs once more** when Postgres gave it up, if everything in it is repository code or our own.
2. **In a caller's transaction nothing is retried.** The error says "try the whole transaction again".
3. **What is still given up is a 409 `try_again`** on every way in: REST on both targets, tRPC, MCP, commands.

**What may run twice.** ADR-049 draws the line. A repository holds statements, and a rollback undoes them. A service or a use case may send a mail or call a
provider, and nothing undoes that. So repository code is run again, a pattern's overrides in it included; a callback an app wrote for a service or a
use case never is. Values are stamped before the first try, so a create keeps its `id` on the second.

**Events.** Ours are published last, on the write's transaction. The outbox's rows roll back with it. Redis and the memory bus ignore the transaction, so when
the *commit* is what fails (`40001` under serializable), an event goes out twice. Ruled: accept. Those buses already send events of writes that were undone, and
sending the request again, as the 409 asks, does the same.

## Every place that writes

| Where | Opens | Now |
|---|---|---|
| `BaseRepository.create`, `update`, `delete`, `restore`, `findForWrite` | nothing (a bare statement), through `changing`; under a version, or a delete that takes base rows, `inTransaction` | **retry**, in `changing` and `inTransaction` |
| `upsertRows` (`upsertMany`), `upsertRow` (`upsertByNaturalKey`) | a bare statement, or a transaction for a batch; a savepoint of a caller's | **retry** when `tx` is absent: the batch by `inSavepoint` |
| A family child's create, update, upsert (`inSavepoint`); delete, restore (`inTransaction`) | its own; a caller's: a savepoint, or none | **retry** in the two helpers when `tx` is absent |
| `VersionOperations`, `CustomFieldStore` | `inTransaction` | **retry**, there |
| `integrationUpsertOne`, `integrationUpsert`, the junction's | `this.db.transaction` by hand | **retry**: they call `inTransaction` |
| `softDeleteByExternalId`, both; a junction repository's `deleteLink`, `updateLink` | a bare statement, not through `changing` | **retry**: through `onceMore` |
| `createRow`, `updateRow`, `deleteRow`; the generated upserts, version operations, a junction's attach, detach, set-primary | `writing`: a transaction when there are events, else the repository's own | **retry**: they pass `{ again: true }` to `writing` |
| `writing` called by an app; `BaseService.inTransaction`; `BaseRepository.transaction` | `db.transaction`, with the app's callback | **409**. `again` is false unless asked for |
| The `eav` create and update use cases | `this.db.transaction` around `service.create`, where an app's `createRow` override runs | **409** |
| An app's own `db.transaction` (a sink, a use case) | its own | **409**; it may call `onceMore` itself |
| Identity's `change` and `createWorkspace` | `db.transaction`; repositories and `pg_notify` only, the eviction after the commit | **retry**: they call `inTransaction` |
| Ladders' `within` | its own, read committed, three tries | **the same**, by `onceMore(…, 3)`; `isDeadlock` goes |
| Outbox drain and the bridge in it; jobs' store; cache, OAuth state, integration cursor and run log | theirs (a trigger's start: a savepoint); or a bare statement on a row of their own | **unchanged**: a deadlock is no trigger's fault, and the next drain takes the event again |

## One owner: `runtime/given-up.ts`, framework-free

```ts
export const GIVEN_UP = ['40P01', '40001'];
export class GivenUpError extends Error { readonly tries: number }   // 0: in a caller's transaction. The driver's error is the `cause`.
export function onceMore<T>(tx: unknown, run: () => Promise<T>, tries = 2): Promise<T>;
```

- It finds the code with `driverErrorOf`, in the `cause` chain. With a `tx` it throws `GivenUpError(0)` at once. Else it runs `run` again, with no pause, and after the last try throws `GivenUpError(tries)`.
- **Nested calls don't multiply.** An error with `tries > 0` anywhere in its chain is never tried again. One with `0` is, by whoever opened the transaction.
- The second try answers whatever it finds: `null` (the winner's cascade took the row), a 23503. The error is no `AppError`, and not `nonRetryable`: a job's step that meets it is tried again as for any crash.
- **`known-errors.ts`** gets one row, by SQLSTATE and not by class, after `AppError`, before `constraintViolationOf`. So a raw statement of the app's is answered too, and an app's own `AppError` keeps its answer. `KnownErrorKey` gains `try_again`; `REASONS` doesn't compile without it.
- The body is `{ statusCode: 409, error: 'Conflict', code: 'try_again', message }`, the message "This request and another got in each other's way, and the database undid this one. Send it again."
- **The client's hint is the code**: of the 409s, this one may be sent again as it is. `REFUSALS['try-again']` says so to an agent: "send the same request again, as it is". No `Retry-After`: HTTP gives it a meaning for 503, 429 and redirects.
- `custom-fields.ts` drops `40P01` from its list: it would hide the better answer. `custom_field_changed` stays for 23503 and 23514.
- `openapi-operations.mjs` names the code in the 409 of every write route, and gives one to those that have none. Goldens and baselines move.

**In a caller's own transaction** the app sees `GivenUpError`, "Postgres undid this transaction: try the whole transaction again". It must let it go up. One that
catches it and returns is told that it saved: Postgres answers that `COMMIT` with a rollback and no error. The guide says so. A savepoint could be tried again after
a `40P01`, not after a `40001`, and it keeps the locks taken before it: one rule for both is simpler, so no.

## The log

| | Now | After |
|---|---|---|
| Nest: `handleUnknownError`, under `KnownErrorFilter` | `Failed query: update "t" set …` and frames; no cause | the line below |
| Hono, tRPC, MCP: `logCrash` (`database-steps.ts`) | the whole error object: the statement, the cause, and the driver's `detail`: "Failing row contains (…)" | the line below |

`DELETE /orders/… crashed: error: null value in column "id" of relation "orders" violates not-null constraint (23502, orders.id)`, then the stack's frames alone.

- **One builder for both**, `crashLine(what, err)` beside `logCrash`: `failureReason`'s text, each cause's that says more (`, caused by …`), then the SQLSTATE, table, column and constraint. `failureReason` moves from `subsystems/events/` to `runtime/`.
- **As built, the other lines that could hold a database error take it too:** the look-ups of who is asking (Hono and Nest), the event bus backends, the scheduler, the listener, the integration runner, the bridge metrics and the three broadcast files.
- **Not covered:** a body-parser error on Nest (`isHttpError`) keeps Nest's own line, which can quote the body; `main.ts`'s start and stop errors and the jobs worker's print the object; `runError` in the integration run log keeps the message; `packages/jobs` was not looked at.
- **Never logged:** `params`, the statement (a value can be written into it), `detail`, `where`, and the stack's first lines, which repeat the message (Drizzle's holds the parameters under `paramsInErrors`). In a class 22 message ("invalid input syntax for type uuid: "…"") the quoted value is cut, in `failureReason`, so `domain_events.error` gains it too.
- Nest: `KnownErrorFilter` overrides `handleUnknownError` and hands Nest an error made of that line, unless `isHttpError`. Nest still answers and logs once, through its own logger.
- `hono.ts` logs two more errors whole (the look-up of who is asking): they take the builder.
- **A retry that went well** is one line by `onceMore`: `warn` for `40P01`, since each costs a second (`deadlock_timeout`) and an app can mend its lock order; `debug` for `40001`, which those isolation levels promise. It names the table from `where` (`relation "rights"`), nothing else of it. Given up for good: `warn`, also from `known-errors.ts` for `tries: 0`. The levels are one table, by code.

## Tests, and what turns each red

| Test (Postgres unless said) | Red when |
|---|---|
| Two deletes meet: an `AFTER DELETE` trigger named to sort before Postgres's own takes a shared advisory lock that a third connection holds; it lets go once both wait. Both callers succeed | no retry |
| The same under `cascade`: the loser gets `null`, a 404 over HTTP; `restrict`: both 409 `still_referenced` | the second try's answer is hidden |
| `40001`: repeatable read, a third connection holds the row, and commits once the update waits. Bare, and in an own transaction | only `40P01` is known |
| Always given up: a trigger raises the code and counts in a sequence, which no rollback takes back. 2 runs alone, 2 nested, 3 for a ladder | retries multiply, or never end |
| The same in a caller's transaction: 1 run, `tries: 0`. An app's callback to `writing`, `inTransaction` and the `eav` use case: 1 run | app code runs twice |
| A create with events, deadlocked once: one row, one outbox row | the retry is inside the transaction |
| Parity: Nest and Hono, equal 409 bodies; tRPC `CONFLICT`; MCP's `instead` (no Postgres) | a way in has a list of its own |
| The log on both targets for a 23502 and a 22P02 whose values are marked words: the cause is there, the words are nowhere, one line (also with `paramsInErrors`) | the error object is printed |
| A bridge trigger that meets a `GivenUpError`: the event stays for the next drain (no Postgres) | it is taken for a trigger's fault |
| A source test: no `db.transaction(` in `runtime/base-classes/` but in `inheritance.ts`, `scoped-client.ts` and `BaseRepository.transaction` | a new write skips the owner |

## What an app changes

Nothing by hand. Generate again: generated services from before pass no `again`, so with events on they answer 409 without a retry. A client that reads 409 as "somebody has this value" reads `code`.

**CHANGELOG.** *Two writes in each other's way (RETRY-1).* A write that Postgres ends to break a deadlock (`40P01`), or for a serialization failure (`40001`), is run once
more; if that fails too the answer is **409** `try_again`, not a 500. In a transaction of yours nothing is retried: you get a `GivenUpError`; let it go up. **Breaking:** a save of
custom fields that deadlocks is `try_again`, not `custom_field_changed`. The log names the cause of a crash on Nest, and no longer prints a row's values on Hono.

**Guide** (`docs/CONSUMER-SETUP.md`, the list of known errors; a line in `consumer-skills/entities/SKILL.md`). "Another write was in the way: **409** `try_again`. Send the same request
again. A write of a generated service was tried twice before you see it. In your own transaction (`db.transaction`, `writing`, `inTransaction`) it is tried once: don't catch it inside,
because the transaction is gone and its commit saves nothing without saying so. To try yours again, wrap it in `onceMore(null, () => db.transaction(…))`, and keep mails and calls to
others out of it. An override in a repository may run twice, so it only reads and writes. If one operation of yours commits two transactions, the first stays saved."

## Tried, and only read

**Tried** on Postgres 16.13 with Drizzle rc.5, on a copy of the runtime with `onceMore` in `inTransaction`, `inSavepoint` and `changing`: the forced deadlock under four `on_delete`
rules, with and without the retry (1.0 s each, `deadlock_timeout`); 2 runs alone and nested, 1 in a caller's transaction; `40001` bare, in a transaction, and in a savepoint (fails twice); a `40P01`
retried in a savepoint (works); the swallowed error whose commit saved nothing; an effect sent twice when a serializable commit fails; equal 409 bodies on Nest 10 and Hono; both logs now, and Nest's
new line; frames that name the app's methods on Node. **Only read:** `writing`, the `eav` use cases, families, versions, custom fields, identity, ladders, bridge, jobs, tRPC, MCP.
A replica also answers a cancelled read with `40001`: a GET can then be this 409.
