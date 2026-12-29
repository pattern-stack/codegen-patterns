/**
 * SYNC-DELETE-1: the calendar guide's source, taken from the page as written, run on real Postgres through the GENERATED
 * sink of the page's `calendar_event`, against a stand-in for Google's `events.list` and `events.get`.
 *
 * `src/__tests__/docs/calendar-page.test.ts` holds the entity to the page and typechecks the source.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { guideRun, guideSource } from '../../_calendar-guide';

const FROM_PAGE = path.join(import.meta.dir, '.google-calendar.from-guide.ts');
const RUN_FROM_PAGE = path.join(import.meta.dir, '.sync-my-calendar.from-guide.ts');
/** What the page's `googleCalendarClient(accessToken)` stands for here: the token names whose Google it is. */
const CLIENT_STUB = path.join(import.meta.dir, '.google-calendar.client.from-guide.ts');

const ANN = '33333333-3333-4333-8333-333333333333';
const BOB = '44444444-4444-4444-8444-444444444444';
const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';

let h: typeof import('./sync-record.harness');
let truncateAll: any;
let closeDb: any;
let getTestDb: any;
let IntegrationRunner: any;
let guide: any;
let withRequester: typeof import('@shared/base-classes/tenant-context').withRequester;
let eventsOf: (db: any) => any;
let sinkOf: (db: any) => any;
let emitterOf: (publisher: any) => any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ truncateAll, closeDb, getTestDb } = await import('./setup'));
  ({ IntegrationRunner } = await import('@shared/subsystems/integration/integration-runner'));
  ({ withRequester } = await import('@shared/base-classes/tenant-context'));
  h = await import('./sync-record.harness');
  const { CalendarEventRepository } = await import('@gen/modules/calendar-events/calendar-event.repository');
  const { CalendarEventSink } = await import('@gen/integrations/calendar/sinks/calendar-event.sink');
  const { CalendarEventChangeEmitter } = await import('@gen/integrations/calendar/sinks/calendar-event.change-emitter');
  eventsOf = (db) => new CalendarEventRepository(db);
  sinkOf = (db) => new CalendarEventSink(eventsOf(db), h.PROVIDER);
  emitterOf = (publisher) => new CalendarEventChangeEmitter(publisher);
  fs.writeFileSync(FROM_PAGE, guideSource());
  fs.writeFileSync(CLIENT_STUB, 'export const googleCalendarClient = (token: string) => (globalThis as any).googleOf[token];\n');
  // The page's imports, pointed at the scaffold app's; `./compose` is a type and is gone when it runs.
  fs.writeFileSync(
    RUN_FROM_PAGE,
    guideRun()
      .replace('@pattern-stack/codegen/runtime/', '@shared/')
      .replace("'./google-calendar.client'", "'./.google-calendar.client.from-guide'")
      .replace("'./google-calendar.change-source'", "'./.google-calendar.from-guide'"),
  );
  guide = await import(FROM_PAGE);
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  for (const file of [FROM_PAGE, RUN_FROM_PAGE, CLIENT_STUB]) fs.rmSync(file, { force: true });
  await closeDb();
});

/**
 * Google, as far as the guide relies on it: each calendar's events, a sync token that is the number of the last change,
 * pages of two, cancelled events in the answer when asked for, and a 410 for a token it has forgotten.
 */
class Google {
  /** `primary` stands for this person's own calendar. */
  constructor(private readonly owner = 'owner@example.test') {}
  private readonly calendars = new Map<string, Map<string, { event: any; at: number }>>();
  private changes = 0;
  private forgotten = 0;
  /** What each request asked for. */
  readonly queries: any[] = [];
  /** `list` with a sync token answers this once. */
  refuses?: number;
  /** How often `get` was called. */
  gets = 0;
  /** A call after this many pages breaks off. */
  breakAfterPages = Number.POSITIVE_INFINITY;
  /** Every list ends with a page that has no events. */
  emptyLastPage = false;

  put(calendarId: string, id: string, event: Record<string, unknown> = {}) {
    const events = this.calendars.get(calendarId) ?? new Map();
    this.calendars.set(calendarId, events);
    events.set(id, { event: { id, status: 'confirmed', summary: id, start: { dateTime: '2026-03-01T10:00:00Z' }, ...event }, at: ++this.changes });
  }
  /** A deleted event, as Google sends it: sure to have only its id. */
  cancel(calendarId: string, id: string) {
    this.calendars.get(calendarId)!.set(id, { event: { id, status: 'cancelled' }, at: ++this.changes });
  }
  /** Gone altogether, as Google says deleted events become in time. */
  forget(calendarId: string, id: string) {
    this.calendars.get(calendarId)!.delete(id);
  }
  /** Every token given out so far stops working. */
  expireTokens() {
    this.forgotten = ++this.changes;
  }

  async list(query: { calendarId: string; showDeleted: boolean; syncToken?: string; pageToken?: string }) {
    this.queries.push(query);
    if (query.syncToken !== undefined && this.refuses !== undefined) {
      const status = this.refuses;
      this.refuses = undefined;
      throw Object.assign(new Error('Backend Error'), { status });
    }
    if (query.syncToken !== undefined && Number(query.syncToken) < this.forgotten) {
      throw Object.assign(new Error('Sync token is no longer valid, a full sync is required.'), { status: 410 });
    }
    const since = query.syncToken === undefined ? 0 : Number(query.syncToken);
    const all = [...(this.calendars.get(this.named(query.calendarId))?.values() ?? [])]
      .filter((entry) => entry.at > since && (query.showDeleted || entry.event.status !== 'cancelled'))
      .map((entry) => entry.event);
    const from = Number(query.pageToken ?? 0);
    if (from / 2 >= this.breakAfterPages) throw new Error('the connection broke');
    const items = all.slice(from, from + 2);
    const more = from + 2 < all.length || (this.emptyLastPage && items.length > 0);
    return more ? { items, nextPageToken: String(from + 2) } : { items, nextSyncToken: String(this.changes) };
  }

  async get({ calendarId, eventId }: { calendarId: string; eventId: string }) {
    this.gets++;
    return this.calendars.get(this.named(calendarId))?.get(eventId)?.event ?? null;
  }

  private named(calendarId: string): string {
    return calendarId === 'primary' ? this.owner : calendarId;
  }
}

let google: Google;
const subscriptions = new Map<string, string>();

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
  google = new Google();
  subscriptions.clear();
});

/** One run over `calendarId`, for `userId`: each person has a subscription of their own. */
async function sync(calendarId: string, ends: 'well' | 'badly' = 'well', client: Google = google, userId = ANN) {
  const whose = `${userId} ${calendarId}`;
  let id = subscriptions.get(whose);
  if (id === undefined) {
    id = await h.subscription();
    subscriptions.set(whose, id);
  }
  const db = getTestDb();
  const parts = h.partsOn(db);
  const runner = new IntegrationRunner({
    ...parts,
    sink: sinkOf(db),
    emitter: emitterOf(parts.publisher),
    source: new guide.GoogleCalendarEvents(client),
  });
  const result = await runner.execute({
    subscription: { id, domain: 'calendar_event', externalRef: calendarId },
    userId,
    provider: h.PROVIDER,
    direction: 'inbound',
    action: 'poll',
    tenantId: TENANT,
  });
  expect(result.status === 'failed').toBe(ends === 'badly');
  return result;
}

const stored = async () =>
  (
    await h.rows(
      'SELECT external_id, title, status, series_id, deleted_at FROM calendar_events ORDER BY external_id',
    )
  ).map((r) => `${r.external_id} ${r.title ?? '-'} ${r.status}${r.deleted_at === null ? '' : ' (deleted)'}`);
const ids = async () => (await h.rows('SELECT id, external_id FROM calendar_events ORDER BY external_id')).map((r) => `${r.id} ${r.external_id}`);
/** The titles that a person reads, signed in as themself, through the generated repository. */
const readBy = (userId: string, tenantId = TENANT): Promise<(string | null)[]> =>
  withRequester({ userId, organizationId: null, tenantId }, async () =>
    (await eventsOf(getTestDb()).list()).map((event: any) => event.title),
  );
/** The page's "sync my calendar", for Ann and Bob, each with a Google of their own. */
async function syncMine() {
  const people = { ann: new Google('ann@example.test'), bob: new Google('bob@example.test') };
  people.ann.put('ann@example.test', 'meet');
  people.bob.put('bob@example.test', 'meet', { summary: 'private' });
  (globalThis as any).googleOf = { 'token-ann': people.ann, 'token-bob': people.bob };
  const { syncMyCalendar } = await import(RUN_FROM_PAGE);
  const db = getTestDb();
  const parts = h.partsOn(db, true);
  const runner = new IntegrationRunner({ ...parts, multiTenant: true, sink: sinkOf(db), emitter: emitterOf(parts.publisher), source: undefined });
  const app = {
    system: () => ({ db }),
    module: () => ({ calendar: { calendarEvent: { google: { execute: (input: any) => runner.execute({ ...input, provider: h.PROVIDER }) } } } }),
  };
  return (who: 'ann' | 'bob', tenantId = TENANT) =>
    syncMyCalendar(app, {
      tenantId,
      userId: { ann: ANN, bob: BOB }[who],
      connectionId: `connection-${who}`,
      accessToken: `token-${who}`,
      calendarId: `${who}@example.test`,
    });
}
const WORK = 'work@example.test';
const HOME = 'group/home@example.test';

d("the calendar guide's source (SYNC-DELETE-1)", () => {
  test('one event in two calendars is two rows; deleted in one, the other stays; sent again it comes back', async () => {
    google.put(WORK, 'e1');
    google.put(HOME, 'e1');
    await sync(WORK);
    await sync(HOME);
    expect(await stored()).toEqual([`${HOME}/e1 e1 confirmed`, `${WORK}/e1 e1 confirmed`]);
    const before = await ids();

    google.cancel(WORK, 'e1');
    const run = await sync(WORK);
    expect((await h.items(run.runId)).map((i) => i.operation)).toEqual(['deleted']);
    expect(await stored()).toEqual([`${HOME}/e1 e1 confirmed`, `${WORK}/e1 e1 confirmed (deleted)`]);

    google.put(WORK, 'e1', { summary: 'back' });
    await sync(WORK);
    expect(await stored()).toEqual([`${HOME}/e1 e1 confirmed`, `${WORK}/e1 back confirmed`]);
    expect(await ids()).toEqual(before);
  });

  test("`primary` is refused: it is another calendar for each person", async () => {
    const ann = new Google('ann@example.test');
    const bob = new Google('bob@example.test');
    ann.put('ann@example.test', 'meet');
    bob.put('bob@example.test', 'meet', { summary: 'private' });
    for (const [person, client] of [[ANN, ann], [BOB, bob]] as const) {
      const run = await sync('primary', 'badly', client, person);
      expect(run.error).toContain("can't be 'primary', which is another calendar for each person");
      expect(run.error).toContain('calendarList');
    }
    expect(await stored()).toEqual([]);
  });

  test("the page's \"sync my calendar\", for two people: a subscription each, its own token, its own rows", async () => {
    const mine = await syncMine();

    for (const who of ['ann', 'bob', 'ann'] as const) expect((await mine(who)).status).not.toBe('failed');

    expect(await stored()).toEqual(['ann@example.test/meet meet confirmed', 'bob@example.test/meet private confirmed']);
    const rows = await h.rows('SELECT connection_id, external_ref, cursor IS NOT NULL AS kept FROM integration_subscriptions WHERE adapter = \'google\' ORDER BY connection_id');
    expect(rows.map((r) => [r.connection_id, r.external_ref, r.kept])).toEqual([
      ['connection-ann', 'ann@example.test', true],
      ['connection-bob', 'bob@example.test', true],
    ]);
  });

  test("each person reads their own events: not another's in the same tenant, and none from another tenant", async () => {
    const mine = await syncMine();
    for (const who of ['ann', 'bob'] as const) await mine(who);
    expect(await readBy(BOB)).toEqual(['private']);
    expect(await readBy(ANN)).toEqual(['meet']);
    expect(await readBy(BOB, OTHER_TENANT)).toEqual([]);
  });

  test("one connection in a second tenant is refused: its subscription is the first one's", async () => {
    const mine = await syncMine();
    await mine('ann');
    await expect(mine('ann', OTHER_TENANT)).rejects.toThrow(`for tenant '${OTHER_TENANT}'`);
    expect(await stored()).toEqual(['ann@example.test/meet meet confirmed']);
  });

  test("a run by 'system' names no owner: each record fails, by name, and nothing is written", async () => {
    google.put(WORK, 'e1');
    const run = await sync(WORK, 'badly', google, 'system');
    const [item] = await h.items(run.runId);
    expect(item).toMatchObject({ external_id: `${WORK}/e1`, status: 'failed' });
    expect(item.error).toContain('a row here belongs to a user (user_tracking), and this one names none');
    expect(await stored()).toEqual([]);
  });

  test("two people who both sync one shared calendar: one row, the first one's; the second writes and deletes it, and never reads it", async () => {
    // Bob may only see when somebody is busy, so Google sends him no title.
    const seenByBob = new Google();
    google.put(HOME, 'e1', { summary: 'the plan' });
    seenByBob.put(HOME, 'e1', { summary: undefined });
    const rows = () => h.rows('SELECT user_id, title, deleted_at IS NOT NULL AS deleted FROM calendar_events');

    await sync(HOME);
    expect(await readBy(ANN)).toEqual(['the plan']);

    const second = await sync(HOME, 'well', seenByBob, BOB);
    expect((await h.items(second.runId)).map((i) => [i.operation, i.status])).toEqual([['updated', 'success']]);
    expect(await rows()).toEqual([{ user_id: ANN, title: null, deleted: false }]);
    expect(await readBy(BOB)).toEqual([]);
    expect(await readBy(ANN)).toEqual([null]);

    seenByBob.cancel(HOME, 'e1');
    const gone = await sync(HOME, 'well', seenByBob, BOB);
    expect((await h.items(gone.runId)).map((i) => [i.operation, i.status])).toEqual([['deleted', 'success']]);
    expect(await rows()).toEqual([{ user_id: ANN, title: null, deleted: true }]);
    expect(await readBy(ANN)).toEqual([]);

    // Her own next run has nothing new from Google, so it brings neither back.
    expect((await sync(HOME)).status).toBe('no_changes');
    expect(await readBy(ANN)).toEqual([]);
  });

  test('takes every event from the list it came in: one request a page, and no `get`', async () => {
    for (const id of ['e1', 'e2', 'e3', 'e4', 'e5']) google.put(WORK, id);
    await sync(WORK);
    expect(await stored()).toHaveLength(5);
    expect(google.queries).toHaveLength(3);
    expect(google.gets).toBe(0);
  });

  test('a single event asked for by id is read with `get`, and `null` when it is not there', async () => {
    google.put(WORK, 'e1');
    const source = new guide.GoogleCalendarEvents(google);
    expect((await source.get(`${WORK}/e1`)).title).toBe('e1');
    expect(await source.get(`${WORK}/e9`)).toBeNull();
    expect(google.gets).toBe(2);
  });

  test('asks for deleted events from the first read, with the same parameters on every request', async () => {
    google.put(WORK, 'e1');
    google.put(WORK, 'e2');
    google.put(WORK, 'e3');
    await sync(WORK);
    google.put(WORK, 'e1', { summary: 'new' });
    await sync(WORK);
    expect(google.queries).toHaveLength(3);
    for (const query of google.queries) {
      expect(query).toMatchObject({ calendarId: WORK, showDeleted: true, singleEvents: false });
    }
  });

  test('a cancelled date of a series is not a delete, and keeps what the row holds', async () => {
    google.put(WORK, 's1');
    google.put(WORK, 's1_0302', { recurringEventId: 's1', summary: 'moved' });
    await sync(WORK);

    const sparse = { id: 's1_0302', status: 'cancelled', recurringEventId: 's1', originalStartTime: { dateTime: '2026-03-02T10:00:00Z' } };
    google.put(WORK, 's1_0302', { ...sparse, summary: undefined, start: undefined });
    google.put(WORK, 's1_0309', { ...sparse, id: 's1_0309', summary: undefined, start: undefined });
    await sync(WORK);

    expect(await stored()).toEqual([`${WORK}/s1 s1 confirmed`, `${WORK}/s1_0302 moved cancelled`, `${WORK}/s1_0309 - cancelled`]);
  });

  test('the dates of a series deleted in the same read are deleted too, whichever comes first', async () => {
    const date = { recurringEventId: 's1' };
    google.put(WORK, 's1_0309', date);
    google.put(WORK, 'e1');
    google.put(WORK, 's1');
    await sync(WORK);

    google.put(WORK, 's1_0309', { ...date, status: 'cancelled' });
    google.put(WORK, 'e1', { summary: 'new' });
    google.cancel(WORK, 's1');
    await sync(WORK);

    expect(await stored()).toEqual([`${WORK}/e1 new confirmed`, `${WORK}/s1 s1 confirmed (deleted)`, `${WORK}/s1_0309 s1_0309 confirmed (deleted)`]);
  });

  test('reads everything again only for a 410: any other refusal fails the run, and no position is lost', async () => {
    google.put(WORK, 'e1');
    await sync(WORK);
    google.queries.length = 0;
    google.refuses = 500;
    const run = await sync(WORK, 'badly');
    expect(run.error).toContain('Backend Error');
    expect(run.positionLost).toBeNull();
    expect(google.queries).toHaveLength(1);
  });

  test('a 410 reads everything again and wipes nothing: what Google has forgotten stays', async () => {
    for (const id of ['e1', 'e2', 'e3']) google.put(WORK, id);
    await sync(WORK);
    const before = await ids();

    // Deleted and then forgotten while nobody was looking; another deleted and still known.
    google.cancel(WORK, 'e1');
    google.forget(WORK, 'e1');
    google.cancel(WORK, 'e2');
    google.expireTokens();
    const run = await sync(WORK);

    expect(run.positionLost).toBe('410 from events.list: the sync token is no longer good');
    expect(await stored()).toEqual([`${WORK}/e1 e1 confirmed`, `${WORK}/e2 e2 confirmed (deleted)`, `${WORK}/e3 e3 confirmed`]);
    expect(await ids()).toEqual(before);

    const next = await sync(WORK);
    expect(next.positionLost).toBeNull();
    expect(next.status).toBe('no_changes');
  });

  test('a shorter list after a 410, with no error, leaves every row', async () => {
    for (const id of ['e1', 'e2', 'e3']) google.put(WORK, id);
    await sync(WORK);
    google.forget(WORK, 'e1');
    google.forget(WORK, 'e2');
    google.expireTokens();
    await sync(WORK);
    expect(await stored()).toEqual([`${WORK}/e1 e1 confirmed`, `${WORK}/e2 e2 confirmed`, `${WORK}/e3 e3 confirmed`]);
  });

  test('a read that breaks off deletes nothing', async () => {
    for (const id of ['e1', 'e2', 'e3']) google.put(WORK, id);
    await sync(WORK);
    for (const id of ['e1', 'e2', 'e3']) google.put(WORK, id, { summary: 'new' });
    google.breakAfterPages = 1;
    await sync(WORK, 'badly');
    expect(await stored()).toEqual([`${WORK}/e1 e1 confirmed`, `${WORK}/e2 e2 confirmed`, `${WORK}/e3 e3 confirmed`]);
  });

  test('saves the sync token though the last page is empty', async () => {
    google.emptyLastPage = true;
    google.put(WORK, 'e1');
    await sync(WORK);
    google.queries.length = 0;
    await sync(WORK);
    expect(google.queries[0]!.syncToken).toBeDefined();
  });
});
