# EVENT-ORDER-1: events of one moment keep their order

**Status:** built.

## The problem (read in the code)

- The Drizzle queue reads pending events by `occurred_at` alone. That is a `new Date()`, whole milliseconds, and several events of one transaction share it. Postgres may give them in any order, so `updated` can be
  handled before `created`.
- `listEvents` breaks a tie by `id`, a random uuid: a stable order for its pages, but not the one the events were written in.

## The decision

A column `seq bigint generated always as identity` on `domain_events`. The database gives it in the order the rows are inserted; nothing names it when it writes a row. It is the **second** key, never the only one:
a scheduled event is written long before its time, and the indexes are over `occurred_at`.

- **The queue** reads new events `occurred_at, seq`. Failed events stay in random order (DRAIN-1).
- **`listEvents`** orders and pages by `occurred_at desc, seq desc`. The cursor carries `seq` in place of `id`, as a string of digits: a `bigint` doesn't fit a JSON number. A cursor from before is read as any that
  can't be read: as none, so the list starts at its first page.
- **The memory bus** handles an event when it is published, so only its list had the fault. It breaks a tie by the event's place among the published ones, with the same cursor.
- **The Redis bus** sends in the order of the calls, one channel for each type, and has no list. Nothing changes.

No new index: the events of one moment are few, and Postgres sorts only those.

## What may be promised

With one process draining, events of the same tier, of one `occurred_at`, that one transaction published are handled in the order it published them. Events of different moments go oldest `occurred_at` first.

Not promised:

- a failed event steps aside, so a later one goes first;
- events that start work (`tier: domain`) go before audit events;
- two processes that drain the same pool each have an event in hand;
- transactions side by side: the one that commits first can have the later `seq`;
- jobs that two events start run side by side. **A job that needs the last state reads the row.**

## Where

- `runtime/subsystems/events/domain-events.schema.ts` and `templates/subsystem/events/domain-events.schema.ejs.t`.
- `runtime/subsystems/events/event-bus.drizzle-backend.ts`: `readPending`, `listEvents`.
- `runtime/subsystems/events/event-bus.memory-backend.ts`: `listEvents`.
- `runtime/subsystems/events/event-keyset-cursor.ts`.

## Tests

1. On Postgres (`test/scaffold/tests/event-order.test.ts`): 200 events of one time over two rows, `created` before `updated` each time, are handled in that order. The table's rows are first written again in a
   shuffled physical order, so that the order they lie in can't pass it.
2. On Postgres, the same file: a list paged so that a page ends inside one moment gives every event once, newest first.
3. The same list on the memory bus (`src/__tests__/runtime/subsystems/event-read.list-events.unit.spec.ts`), and a cursor from before.

## What an author does

- A job that needs the last state reads the row, not the event's payload.
- With a vendored runtime: `codegen project update`, then `codegen subsystem install events --force`, which writes the schema file again (commit first). `update` alone leaves the old schema file, and the app
  doesn't compile.
- Migrate before the new code runs. Old code goes on working on the new column.
- **The migration rewrites `domain_events`** and holds it locked meanwhile: nothing reads or writes it, so every write that publishes an event waits. For a large table, stop the
  writers and the workers, or clear the events that are done with first. The statements, and what they keep, are in `docs/CONSUMER-SETUP.md`, "To the release where events of one moment keep their order".
- The rows already there are numbered in the order the rewrite finds them, which is not the order they were published. Events still pending from before keep no order among those of one time.

## Not in this

- No order across transactions, processes or tiers.
- No order for the jobs that events start.
- No new index, no setting.
