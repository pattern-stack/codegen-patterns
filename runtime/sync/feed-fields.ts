/**
 * The custom fields of a live feed's rows (FIELDS-2, "Live feeds"): Electric sends a record's columns, and here each row that was
 * added or changed gets its `fields`, as every REST answer has them. Whoever may not see the record gets no value of it: the
 * look-up reads under the record's own scope, for the person the feed was opened for.
 *
 * An answer is whole or it is an error: no row goes out without its values.
 */
import { and, sql } from 'drizzle-orm';

import { FIELDS_VERSION, FIELDS_VERSION_HEADER, type ReadsCustomFields } from '../base-classes/custom-fields';
import { scopeFilter } from '../base-classes/scope-filters';
import { column } from '../base-classes/table-columns';
import { withRequester } from '../base-classes/tenant-context';
import { createLogger } from '../logger';
import type { DrizzleClient } from '../types/drizzle';
import { codeOf, endedByStop, unavailable } from './gateway';
import type { FeedDefinition, Feeds, SignedIn } from './open-feed';

const logger = createLogger('sync');

/**
 * The most of an answer that is read without a turn. A change, a page that asks again and a small table end within it, so they wait for
 * nobody. What is longer is held whole, twice over with its values, and only one of those is held at a time.
 */
export const SMALL_ANSWER_BYTES = 256 * 1024;

/** How long an answer keeps others waiting. After it the next one goes ahead too, so nothing that hangs holds up everybody. */
export const TURN_LAPSES_MS = 30_000;

/** Waits for a turn of `person`'s, and answers what gives it back. Throws when one of `callers` aborts first: it is then in nobody's way. */
type TakesTurn = (person: string, callers: readonly AbortSignal[]) => Promise<() => void>;

/**
 * Turns, one at a time. Those who wait go round: one turn for each person, each person's own in the order they were asked for. So
 * somebody who asks for forty big answers at once holds up themselves, and anybody else by one.
 */
export function createTurns(lapsesMs: number): TakesTurn {
  /** Who waits, the next one first, each with what they wait for. Nobody is in it who waits for nothing. */
  const waiting = new Map<string, (() => void)[]>();
  let taken = false;
  /** `had` has had a turn, and goes behind everybody who waits by now. */
  const next = (had: string): void => {
    const more = waiting.get(had);
    if (more !== undefined) {
      waiting.delete(had);
      waiting.set(had, more);
    }
    const [turn] = waiting;
    if (turn === undefined) return void (taken = false);
    const [person, [first, ...rest]] = turn;
    if (rest.length > 0) waiting.set(person, rest);
    else waiting.delete(person);
    first!();
  };
  return async (person, callers) => {
    await new Promise<void>((ready, left) => {
      if (callers.some((caller) => caller.aborted)) return left(new Error('the caller has left'));
      if (!taken) {
        taken = true;
        return ready();
      }
      const stopListening = (): void => {
        for (const caller of callers) caller.removeEventListener('abort', leave);
      };
      const start = (): void => {
        stopListening();
        ready();
      };
      const leave = (): void => {
        stopListening();
        const others = waiting.get(person)!.filter((one) => one !== start);
        if (others.length > 0) waiting.set(person, others);
        else waiting.delete(person);
        left(new Error('the caller has left'));
      };
      for (const caller of callers) caller.addEventListener('abort', leave, { once: true });
      waiting.set(person, [...(waiting.get(person) ?? []), start]);
    });
    let over = false;
    // Once: a turn that lapsed is another's by now, and that one is not this one's to give back.
    const giveBack = (): void => {
      if (over) return;
      over = true;
      clearTimeout(lapse);
      next(person);
    };
    const lapse = setTimeout(giveBack, lapsesMs);
    return giveBack;
  };
}

/** One message of Electric's. A row that was added, changed or taken away has an `operation`; a control message has none. */
interface Message {
  readonly headers?: { readonly operation?: string };
  readonly value?: Record<string, unknown>;
}

/** The messages of an answer: the list it is, or a subset's `data`. */
function messagesOf(answer: unknown): readonly Message[] {
  const messages = Array.isArray(answer) ? answer : (answer as { data?: unknown } | null)?.data;
  if (!Array.isArray(messages)) throw new Error("the answer is no list of messages, and no subset's");
  return messages as readonly Message[];
}

/** The rows that were added or changed, by the record's id. One without an id would go out without its values. */
function rowsIn(messages: readonly Message[]): { id: string; row: Record<string, unknown> }[] {
  return messages.flatMap(({ headers, value }) => {
    if (headers?.operation !== 'insert' && headers?.operation !== 'update') return [];
    if (typeof value?.id !== 'string') throw new Error('a row has no id');
    return [{ id: value.id, row: value }];
  });
}

/** A feed of an entity with custom fields. */
type FeedWithFields = FeedDefinition & { readonly fields: ReadsCustomFields };

/**
 * The `fields` of these records as `person` may see them, each as JSON in a text, by id. One statement. By `execute`, which no scope is
 * added to and no replica answers: the scope is the one here, and the values are never older than the row Electric sent.
 */
async function fieldsOf(db: DrizzleClient, { id: feed, scope, fields }: FeedWithFields, ids: readonly string[], person: SignedIn): Promise<ReadonlyMap<string, string>> {
  if (ids.length === 0) return new Map();
  const { table } = scope;
  const { rows } = await withRequester(person, () => {
    const id = column(table, 'id', `the feed ${feed}`);
    const mine = and(sql`${id} = any(${sql.param(ids)}::uuid[])`, scopeFilter(table, scope, feed));
    return db.execute<{ id: string; fields: string }>(sql`select ${id} as id, (${fields.fields(table)})::text as fields from ${table} where ${mine}`);
  });
  return new Map(rows.map((row) => [row.id, row.fields]));
}

/** The whole body as text. What is longer than {@link SMALL_ANSWER_BYTES} waits for `turn` before the rest of it is read. */
async function readWhole(body: ReadableStream<Uint8Array> | null, turn: () => Promise<void>): Promise<string> {
  if (body === null) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  let waited = false;
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      text += decoder.decode(read.value, { stream: true });
      size += read.value.byteLength;
      if (size <= SMALL_ANSWER_BYTES || waited) continue;
      waited = true;
      await turn();
    }
    return text + decoder.decode();
  } catch (error) {
    // Lets go of Electric.
    void reader.cancel().catch(() => undefined);
    throw error;
  }
}

/**
 * The answer's headers, the version of the fields, and the column in the schema. An answer without rows says both too: a page keeps
 * the schema of its first answer, and hears of a changed field by any.
 */
function headersWithFields(answer: Response, version: string): Headers {
  const headers = new Headers(answer.headers);
  headers.set(FIELDS_VERSION_HEADER, version);
  const schema = headers.get('electric-schema');
  if (schema !== null) headers.set('electric-schema', JSON.stringify({ ...(JSON.parse(schema) as object), fields: { type: 'jsonb' } }));
  return headers;
}

export interface FeedFieldsOptions {
  readonly feeds: Feeds;
  /** The app's database. Only a feed with custom fields needs it. */
  readonly db?: DrizzleClient | undefined;
  /** {@link TURN_LAPSES_MS} by default. */
  readonly turnLapsesMs?: number | undefined;
  /**
   * Aborts when the app is stopping: what still waits for Electric ends (`ShapeGatewayOptions.stopping`), and so does what waits
   * for a turn here. The one that has its turn may finish.
   */
  readonly stopping?: AbortSignal | undefined;
}

/**
 * An answer of the gateway's to `feed`, asked by `person`. `callers` abort when they leave. Only a 200 of an entity with custom fields
 * is touched, and that one is held until it is whole; every other goes on as it came, streamed.
 */
export type PutsFieldsIn = (answer: Response, feed: FeedDefinition, person: SignedIn, callers: readonly AbortSignal[]) => Promise<Response>;

/** Throws when a feed has custom fields and there is no database to read them from, so the app doesn't start. */
export function createFeedFields({ feeds, db, turnLapsesMs = TURN_LAPSES_MS, stopping }: FeedFieldsOptions): PutsFieldsIn {
  const client = (feed: string): DrizzleClient => {
    if (db === undefined) throw new Error(`The feed ${feed} has custom fields: createFeedServer needs the app's database, 'db', to read them.`);
    return db;
  };
  for (const { id, fields } of Object.values(feeds)) if (fields !== undefined) client(id);
  const takeTurn = createTurns(turnLapsesMs);
  const untilStopped = endedByStop(stopping);

  return async (answer, feed, person, callers) => {
    const { fields } = feed;
    if (answer.status !== 200 || fields === undefined) return answer;
    let giveBack: (() => void) | undefined;
    // A stop is one more reason not to wait. A signal of this request's own, so `stopping` has one listener however many wait.
    const stopped = new AbortController();
    const stopHeard = untilStopped(() => stopped.abort());
    const ends = [...callers, stopped.signal];
    try {
      const whole: unknown = JSON.parse(await readWhole(answer.body, async () => void (giveBack = await takeTurn(person.userId, ends))));
      const rows = rowsIn(messagesOf(whole));
      const on = client(feed.id);
      // Before the values: a page that hears of a version has rows at least as new.
      const version = await fields[FIELDS_VERSION](on, person.tenantId);
      const found = await fieldsOf(on, { ...feed, fields }, [...new Set(rows.map(({ id }) => id))], person);
      // As Electric sends a jsonb column: JSON in a text. A record that is gone by now has none; the feed's next message takes it away.
      for (const { id, row } of rows) row.fields = found.get(id) ?? '{}';
      return new Response(JSON.stringify(whole), { status: 200, headers: headersWithFields(answer, version) });
    } catch (error) {
      // Whoever has left cut the answer short, and a stop the wait: no fault of anybody's. The message isn't logged: it can hold ids.
      if (!ends.some((end) => end.aborted)) logger.error(`the feed ${feed.id}: no custom fields could be put in its rows (${codeOf(error)})`);
      return unavailable();
    } finally {
      // Not sooner for a reader who leaves during the look-up: the turn guards the server's memory, the answer is in it until the
      // database has answered, and pages opened and closed quickly would pile up big ones.
      giveBack?.();
      stopHeard();
    }
  };
}
