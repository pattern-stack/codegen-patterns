<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Syncing Google Calendar

A sync copies what another system holds into your tables, and keeps the copy up to date. This page builds one for
Google Calendar's `events.list`, and shows what a sync has to get right about deleted records: how a calendar says an
event is gone, what it does when it has lost your place, and what nobody can tell you.

One subscription is one calendar: the calendar's id is the subscription's `external_ref`. Take the id from
`calendarList`, which lists a signed-in person's calendars. Never put `primary` there: Google takes that word for
"my own calendar", so it is another calendar for each person, and two people's events would share their rows.

## The entity

```yaml
# entities/calendar_event.yaml
entity:
  name: calendar_event
  plural: calendar_events
  surface: calendar
  pattern: Integrated
tenant_scoped: true
behaviors:
  - timestamps
  - soft_delete
  - user_tracking
fields:
  title: { type: string, nullable: true }
  starts_at: { type: datetime, nullable: true }
  ends_at: { type: datetime, nullable: true }
  status: { type: string, nullable: true }
  series_id: { type: string, nullable: true }
  original_start_at: { type: datetime, nullable: true }
integration:
  providers:
    google:
      remote_entity: event
      direction: inbound
  sink:
    emit_changes: true
```

`soft_delete` means a deleted event is marked, not removed, and the same row comes back if Google sends it again.
Every column is nullable, for the reason under "A cancelled date of a series".

### Who may read the events

A calendar holds private events, so the entity says whose each row is. Without these two lines, whoever may read calendar
events reads everybody's, in every workspace.

- **`tenant_scoped: true`** keeps an event in the workspace whose run wrote it: the run's `tenantId`. Nobody reads it from
  another one. The column is your project's tenant column (`tenancy.column`, else `tenant_id`), and it can't be empty.
- **`user_tracking`** makes an event one person's: the run's `userId`, who is then the only one to read it. (A requester
  you give the scope `org` or `superuser` reads more: `user_tracking` in the entities skill, `yaml-reference.md`.)

Leave `user_tracking` out only where everybody in the workspace should see every event, the private ones too.

## Before the source: the provider

The generator writes a sink and an adapter for each provider of the entity, and it needs the provider's own YAML,
`definitions/providers/google.yaml`, naming `calendar` in its `surfaces` (with your auth strategy and client class).
Without that file there is no sink and no adapter. `entity new` then writes
`src/integrations/calendar/adapters/google/google-calendar.adapter.ts`, once: the file is yours from then on.

## The source

A source reads the other system and says what changed. It is an `IncrementalReadBase`, which asks you for three
things: list what changed (`enumerate`), fetch each of those (`hydrate`), and turn one into your record
(`toCanonical`). The client is a few lines of your own over Google's library:

Put the code below in that generated adapter. It takes the place of the generated class
`GoogleCalendarEventIncrementalRead` and of the `CanonicalCalendarEvent` type beside it, and `changeSources.calendar_event`
gets `new GoogleCalendarEvents(client)`, where `client` is your `GoogleCalendarClient`, built from the adapter's `auth`.
That is one account's client; "Running it" gives each person their own.
The import is from `…/subsystems/integration/core`, which every app has: `@shared/subsystems/integration/core`, or
`@pattern-stack/codegen/runtime/subsystems/integration/core` when the runtime comes from the package.

```ts
// google-calendar.change-source.ts
import { IncrementalReadBase, mapConcurrent, type ReadContext, type ReadMode, type Ref } from '@shared/subsystems/integration/core';

export interface GoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  recurringEventId?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  originalStartTime?: { dateTime?: string; date?: string };
}

export interface GoogleEventsPage {
  items?: GoogleEvent[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

export interface GoogleCalendarClient {
  /** `events.list`. A refused call is thrown, with the HTTP code as `status`. */
  list(query: { calendarId: string; showDeleted: boolean; singleEvents: boolean; syncToken?: string; pageToken?: string }): Promise<GoogleEventsPage>;
  /** `events.get`, `null` for a 404. */
  get(query: { calendarId: string; eventId: string }): Promise<GoogleEvent | null>;
}

/** The record your sink writes. A key that is left out leaves its column as it is. */
export interface CalendarEventRecord {
  externalId: string;
  title?: string | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  status?: string | null;
  seriesId?: string | null;
  originalStartAt?: Date | null;
}

// Google promises an event's id only within one calendar.
export const externalIdOf = (calendarId: string, eventId: string): string => `${calendarId}/${eventId}`;

/** An all-day event has a date and no time: it is stored as that day at midnight, UTC. */
const when = (at?: { dateTime?: string; date?: string }): Date | null => {
  const text = at?.dateTime ?? at?.date;
  return text === undefined ? null : new Date(text);
};

export class GoogleCalendarEvents extends IncrementalReadBase<CalendarEventRecord> {
  readonly label = 'google-calendar-event';
  /** The events `events.list` sent in a run, so that `hydrate` need not ask for them one by one. */
  private readonly listed = new WeakMap<ReadContext, Map<string, GoogleEvent>>();
  // A sync token exists only once a read is finished, so it is saved only then.
  protected override readonly cursorDivisible = false;

  constructor(private readonly client: GoogleCalendarClient) {
    super();
  }

  protected async *enumerate(mode: ReadMode, _filter?: unknown, _pageSize?: number, ctx?: ReadContext): AsyncIterable<Ref[]> {
    const calendarId = ctx?.subscription?.externalRef;
    if (!calendarId) throw new Error("a calendar subscription names its calendar in 'external_ref'");
    // Another calendar for each person: the external ids of two people would be the same, and their rows would be shared.
    if (calendarId === 'primary') {
      throw new Error("'external_ref' can't be 'primary', which is another calendar for each person: use the id `calendarList` gives");
    }

    // The same on every request: with a sync token Google asks for the parameters of the first read, and it always
    // includes deleted events then. So the first read asks for them too.
    const query = { calendarId, showDeleted: true, singleEvents: false };
    let syncToken = mode.kind === 'delta' ? (mode.cursor as string) : undefined;

    let page: GoogleEventsPage;
    try {
      page = await this.client.list({ ...query, syncToken });
    } catch (error) {
      if (syncToken === undefined || (error as { status?: number }).status !== 410) throw error;
      // Google no longer knows where we were. Say so, and read everything again. Nothing is cleared first.
      ctx?.positionLost?.('410 from events.list: the sync token is no longer good');
      syncToken = undefined;
      page = await this.client.list(query);
    }

    // One page is held back, so that the last one with events carries the next token, even if an empty page follows it.
    let held: Ref[] = [];
    // The cancelled dates of series wait for the end of the read: whether the series itself was deleted may come later.
    const offDates: { ref: Ref; seriesId: string }[] = [];
    const deletedIds = new Set<string>();
    const listed = new Map<string, GoogleEvent>();
    if (ctx) this.listed.set(ctx, listed);
    for (;;) {
      for (const event of page.items ?? []) listed.set(externalIdOf(calendarId, event.id), event);
      const refs: Ref[] = [];
      for (const event of page.items ?? []) {
        const ref = { externalId: externalIdOf(calendarId, event.id), cursor: undefined as unknown, meta: {} };
        if (event.status === 'cancelled' && event.recurringEventId !== undefined) {
          offDates.push({ ref, seriesId: event.recurringEventId });
          continue;
        }
        if (event.status === 'cancelled') deletedIds.add(event.id);
        refs.push({ ...ref, deleted: event.status === 'cancelled' });
      }
      if (refs.length > 0) {
        if (held.length > 0) yield held;
        held = refs;
      }
      if (page.nextPageToken === undefined) break;
      page = await this.client.list({ ...query, syncToken, pageToken: page.nextPageToken });
    }
    // A cancelled date says that date is off, unless its series was deleted too: then it is a deleted event.
    if (offDates.length > 0) {
      if (held.length > 0) yield held;
      held = offDates.map(({ ref, seriesId }) => ({ ...ref, deleted: deletedIds.has(seriesId) }));
    }
    yield held.map((ref) => ({ ...ref, cursor: page.nextSyncToken }));
  }

  /**
   * Never asked about a deleted ref. A sync takes each event from the list it came in; `get` is for a single event
   * asked for by id (`source.get`). One that is not found is left out: that is not a delete.
   */
  protected async hydrate(ids: string[], ctx?: ReadContext): Promise<Map<string, unknown>> {
    const listed = ctx && this.listed.get(ctx);
    return mapConcurrent(
      ids,
      async (externalId) => {
        // The event's id has no `/`; the calendar's may.
        const slash = externalId.lastIndexOf('/');
        const event =
          listed?.get(externalId) ??
          (await this.client.get({ calendarId: externalId.slice(0, slash), eventId: externalId.slice(slash + 1) }));
        return event && { externalId, event };
      },
      this.hydrateConcurrency,
    );
  }

  protected toCanonical(raw: unknown): CalendarEventRecord {
    const { externalId, event } = raw as { externalId: string; event: GoogleEvent };
    const of = { externalId, status: event.status ?? null, seriesId: event.recurringEventId ?? null };
    // All Google is sure to send for a cancelled date. What is left out here keeps what the row holds.
    if (event.status === 'cancelled') return { ...of, originalStartAt: when(event.originalStartTime) };
    return {
      ...of,
      title: event.summary ?? null,
      startsAt: when(event.start),
      endsAt: when(event.end),
      originalStartAt: when(event.originalStartTime),
    };
  }
}
```

## What is deleted, and what only looks it

| Google sends | Which means | The source |
|---|---|---|
| `status: cancelled`, no `recurringEventId` | the event was deleted | `deleted: true`: nothing else is read |
| `status: cancelled` with `recurringEventId`, the series standing | one date of a series is off | sends it as a record |
| the same, with its series deleted in this read | the date is gone too | `deleted: true` |
| nothing | nothing | does nothing |

**A record that is missing is never a delete.** An empty answer and a read that breaks off half way leave every row as
it is. Only `deleted: true` deletes.

**One request for each page, not for each event.** `events.list` sends every event whole, and `hydrate` takes it from
there. Asking `events.get` for each would pass Google's limit of requests a minute, and a first sync of a large calendar
would never finish: the token comes only at the end of the read.

### The external id holds the calendar

Two calendars can hold the same event id. If both gave it one external id, the two would share a row, and a delete in
one calendar would delete it for both. So the external id is `calendarId/eventId`. Decide this before the first sync:
another id later doubles every row.

### Two people who both sync one shared calendar

That is one calendar id, so in one workspace one row for each event, and it has one owner: whoever synced it first. The
second person's run succeeds, and:

- **it writes the first one's row,** and leaves its owner. Google shows each person what their access allows: one who may
  only see when somebody is busy gets no title, and that run empties the title;
- **the second person doesn't read the event;**
- **its delete deletes the row,** for the first one too, whose own next run brings neither the row nor the title back until
  Google sends the event again.

So sync a shared calendar with one account, one that may read all of it. The rows are then that person's. If the whole
workspace should see them, leave `user_tracking` out as well. Leaving it out is not enough by itself: with two accounts, each
run still writes over the other's.

### A cancelled date of a series

With `singleEvents: false` a series is one event, and a date that was moved or cancelled is another. A cancelled date
is sure to have only its `id`, `recurringEventId` and `originalStartTime`. So it goes through as a record with only
those, and **every other column has to be nullable**: Postgres checks NOT NULL before it looks for the row, so a
record without the value fails (`23502`) even when the row is there.

With `singleEvents: true` every date is a row of its own and `cancelled` always means deleted: every cancelled event is
then `deleted: true`, and there is nothing to wait for.

### When Google forgets where you were

A sync token can stop working, and Google then answers 410. The source says so with `ctx.positionLost`, and reads the
whole calendar again without clearing anything: rows are updated, and events Google still calls deleted are deleted.
The run's result has `positionLost`, and the first reason is logged as a warning.

Google sometimes forgets where you were (a 410). That run then reads the whole calendar again, and
`integration_runs.position_lost` says so. An event that was deleted before, and that Google has forgotten too, is in no
answer: its row stays, and nothing tells you which.

A token travels only with a record, so a run with no change saves no new one: the next run asks with the old token,
which is harmless. After a 410 on a calendar with no events left, though, every run reads everything again and warns
again, until an event comes.

Don't compare the whole list with your rows to find them: a 410 also comes when access to a calendar changes, so the
list can be short with no error.

### An event other rows point at

A delete that a `restrict` reference refuses fails that one record, and the row stays. `entity new` and
`entity validate` warn about each synced entity this can happen to (`change-sources-and-sinks.md`, "A record deleted
at its source").

### Not known

What Google sends for the single dates of a deleted series: only the series, or each date too. Whoever builds the adapter
tries it on a calendar of their own. **If Google sends only the series, the series' row is deleted and its dates stay**:
a moved date as a live, confirmed event, a cancelled date as a row with status `cancelled`. The source can tell that a
cancelled date belongs to a deleted series only when both are in the same read.

Two ways out. When the series' `_deleted` event comes, delete the rows of that calendar whose `series_id` is the series'
event id (the end of its external id, after the last `/`). Or read with `singleEvents: true`, where each date is an event
of its own and Google's `cancelled` says which are gone.

## Running it

The sync runs for a **subscription**, a row of `integration_subscriptions` that your app inserts itself: one for each
person and calendar. Its `connection_id` is the person's connected account, its `external_ref` the calendar's id, and it
keeps the sync token.

**The run says whose the events are.** `tenantId` is the workspace that may read them and `userId` the person: take both
from whoever is signed in and asks for the sync, never from the request's body. Both are needed:

- `tenantId` is never `null` here: a row has to belong to a workspace.
- A run with `userId: 'system'`, as a schedule's often is, has no owner to give, and this page's record names none. Each
  record then fails, by name, and no row is written. A schedule passes the `userId` of the person whose connection it uses.
- A connection syncs in one workspace. The subscription is that workspace's, and a run of it in another one is refused.

"Whose row a synced record is" in `change-sources-and-sinks.md` has the rule for every synced entity.

Below, "sync my calendar" inserts the row if it isn't there, reads it back and runs the generated run with a source made
for that person's token. The connection is `app.system('connections').connections.findByUserAndProvider(userId,
'google')`, and its token comes from `googleToken` in the auth guide (`docs/consumer/auth.md`), which answers `null` for
a person who has to connect again. `googleCalendarClient` is your `GoogleCalendarClient` over Google's library. It is
written for pattern-stack wiring; under Nest, inject the run's use case, `db` and your token service instead. With the
runtime vendored, the first import is `@shared/subsystems/integration/integration-audit.schema`.

```ts
// sync-my-calendar.ts
import { and, eq } from 'drizzle-orm';
import { integrationSubscriptions } from '@pattern-stack/codegen/runtime/subsystems/integration/integration-audit.schema';
import type { App } from './compose';
import { googleCalendarClient } from './google-calendar.client';
import { GoogleCalendarEvents } from './google-calendar.change-source';

export async function syncMyCalendar(
  app: App,
  of: { tenantId: string; userId: string; connectionId: string; accessToken: string; calendarId: string },
) {
  const { db } = app.system('database');
  const t = integrationSubscriptions;
  const which = { connectionId: of.connectionId, adapter: 'google', domain: 'calendar_event', externalRef: of.calendarId };
  await db.insert(t).values({ ...which, tenantId: of.tenantId }).onConflictDoNothing();
  const [row] = await db
    .select()
    .from(t)
    .where(and(eq(t.connectionId, which.connectionId), eq(t.adapter, which.adapter), eq(t.domain, which.domain), eq(t.externalRef, which.externalRef)));

  const run = app.module('integrations').calendar.calendarEvent.google;
  return run.execute({
    subscription: { id: row!.id, domain: which.domain, externalRef: of.calendarId },
    userId: of.userId,
    provider: 'google',
    direction: 'inbound',
    action: 'manual',
    tenantId: of.tenantId,
    // The run is typed by the row the repository reads back, every column there. Your record leaves out what a
    // cancelled date doesn't have, so the types differ; the generated module casts its source the same way.
    sourceOverride: new GoogleCalendarEvents(googleCalendarClient(of.accessToken)) as Parameters<typeof run.execute>[0]['sourceOverride'],
  });
}
```
