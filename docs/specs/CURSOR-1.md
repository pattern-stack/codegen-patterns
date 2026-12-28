# CURSOR-1 — a run's cursor never passes a record it had no right to skip

**Status:** built (this file is what was built)
**Builds on:** S-3 (`IntegrationRunner`), ACCESS-2a (`MissingGrantsError`, the errors about who is asking)

## What was wrong

An integration run logged and skipped each record whose write failed, and its cursor moved past them, even when every
record failed. A run that could write nothing (a refusal, a broken sink) ended `failed`, and still saved the cursor. The
next run began after those records, so they were not read again until they changed at the source.

## The rule

| What happened | The run | The cursor |
|---|---|---|
| A record is **refused** (its error `saysNonRetryable`: it is about who is asking, not about the record) | Stops there, `failed` | Before that record |
| **Every** record failed | `failed`, as before | Stays where it was |
| Some failed, some were processed | `success`, as before | Moves on, as before |
| The source, or the run's own log, throws | `failed`, as before | Before the last settled time, if any was processed (SYNC-TX-1) |

- **The result says what it passed over.** `recordsPassedOver` is the number of failed records the saved cursor is now
  past, and a run with any logs one warning with the count. It is 0 when the cursor stayed. On the run's row it is
  `records_found` less `records_processed`, and each one's error is on its own row, as before.
- **"Before that record" is the last cursor that differs from its own.** Records can share one, a timestamp for example,
  and a cursor equal to the refused record's would skip it. A source whose cursor holds only for a whole read
  (`syncToken`) gives none until its last record, so a run stopped earlier saves none and reads it all again.
- **A database outage in the middle of a run stops it** before the record it was on (SYNC-TX-1: an error that isn't the
  record's own is tried again once, then the run stops).
- **The cost:** a record that always fails is tried again by every run until another one is processed beside it.

## `nonRetryable`

An error about who is asking says so of itself (`NonRetryable`, `saysNonRetryable` in `runtime/errors.ts`):
`UnauthorizedError`, `ForbiddenError`, `MissingGrantsError` and `MissingTenantIdError`. The answer would be the same for
the next record, so the run stops. Every `ForbiddenError` says it, so an adapter must not turn a provider's rate limit into
one.

## Gates

`execute-integration.use-case.spec.ts`, over the real cursor store: a record refused first, in the middle and last; refused
after one that failed; refused beside records that share its cursor; a source that gives its cursor only at the end; every
record failed, and the next run reads the same ones; some failed, counted; the cursor can't be saved; the source throws; the
run's log throws in the middle. `errors.spec.ts` holds which errors say it.

## What an app has to change

A test double that builds an `ExecuteIntegrationResult` by hand adds `recordsPassedOver`.
