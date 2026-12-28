/**
 * The gateway in front of Electric (SYNC-2, `docs/specs/SYNC-2.md`). A browser reaches a feed only through this, and Electric is
 * asked only for what was worked out for the person asking ({@link OpenFeed}): this takes it as an argument, and decides nothing
 * of who may read what.
 *
 * What isn't known here is refused or left out, never passed on.
 */
import { BadRequestError, codedErrorBody, type ErrorBodyStatus } from '../errors';
import { createLogger, logLevelEnabled } from '../logger';
import type { OpenFeed } from './open-feed';
import { serverAddressProblem } from './setting-checks';
import { parseSubset, SUBSET_KEYS, subsetRefused, type Subset } from './subset';

const logger = createLogger('sync');

export interface ShapeGatewayOptions {
  /** Electric's address; `/v1/shape` is added. */
  readonly electricUrl: string;
  /** Electric's own secret, when it has one. It is added here, and never leaves the server. */
  readonly electricSecret?: string | undefined;
  readonly fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  /**
   * Aborts when the app is stopping. A request that still waits for Electric then gets `feed_unavailable`, and its client asks
   * again from the same place. An answer Electric has begun goes on to its end, like any other request's.
   */
  readonly stopping?: AbortSignal | undefined;
  /** How long a request may wait for the next change; {@link LONGEST_WAIT_MS} by default. */
  readonly longestWaitMs?: number | undefined;
  /** How long a request that doesn't wait for a change may be without an answer before it is asked once more; {@link ASK_AGAIN_MS} by default. */
  readonly askAgainMs?: number | undefined;
}

/**
 * One request of a feed, for whoever `feed` was worked out for. `gone` aborts when the caller leaves, for a server that doesn't
 * say it on `request.signal`.
 */
export type ShapeGateway = (request: Request, feed: OpenFeed, gone?: AbortSignal) => Promise<Response>;

/**
 * The Electric client's own protocol parameters (`ELECTRIC_PROTOCOL_QUERY_PARAMS` of `@electric-sql/client`), without the
 * subset's, {@link EVENT_STREAMS} and `log`, which is the feed's own ({@link OpenFeed.log}): where a feed was read to, and how to wait. The only ones of a request's that are sent on.
 */
const PROTOCOL_PARAMS = ['live', 'handle', 'offset', 'cursor', 'expired_handle', 'cache-buster'] as const;

/**
 * How a request asks for an event stream, by its two names. Refused: one stays open for a minute, and who is reading is asked
 * when it opens. A waiting request (`live=true`) ends with the next change, or after some 20 seconds with none.
 */
const EVENT_STREAMS = ['live_sse', 'experimental_live_sse'] as const;

/**
 * How long a waiting request may be without an answer. It ends before a page is told anything, so this is also how long the rows of
 * somebody who was taken out since may stand on their page. Longer than the 20 seconds after which Electric answers by itself,
 * so it ends only a request that Electric has forgotten. A first load has none: a big table may take longer to begin.
 */
export const LONGEST_WAIT_MS = 30_000;

/**
 * After how long a request that doesn't wait for a change is let go of and asked once more. Electric can forget one that comes in the
 * moment it makes the feed (a page opened twice at once, as React's strict mode does): it notes who waits, then sets the feed up and
 * writes over the note, in 1.7.10 as in 1.8.1. It ends such a request after 45 seconds; asked again, it answers at once. A big
 * table loses nothing: Electric goes on making the feed, and the second request waits for it as long as it takes.
 */
export const ASK_AGAIN_MS = 3_000;

const SUBSET_PREFIX = 'subset__';

/** The largest subset a `POST` may carry. */
export const MAX_SUBSET_BYTES = 1024 * 1024;

/**
 * The headers of a feed's answer that a page reads: Electric's, which are sent on, and the server's own. An API on another
 * origin than the page lists them as exposed in its CORS settings.
 */
export const SHAPE_RESPONSE_HEADERS = [
  'electric-cursor',
  'electric-handle',
  'electric-has-data',
  'electric-offset',
  'electric-schema',
  'electric-up-to-date',
  // Not Electric's: what a feed with custom fields says of the fields' version (`./feed-fields`).
  'fields-version',
] as const;

/** An answer of the gateway's own. */
function refuse(status: ErrorBodyStatus, code: string, message: string, headers: Record<string, string> = {}): Response {
  return json(status, codedErrorBody(status, code, undefined, message), headers);
}

/** The answer to a method no feed is read with, or null. Asked with the name alone: `TRACE` can't be put in a `Request`. */
export function wrongMethod(method: string | undefined): Response | null {
  if (method === 'GET' || method === 'POST') return null;
  return refuse(405, 'method_not_allowed', 'a feed is read with GET or POST', { allow: 'GET, POST' });
}

/** An answer of the app's own to a feed's request. Nothing may keep it, as nothing may keep a feed's. */
export const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { ...headers, 'cache-control': 'no-store' } });

/** What the gateway does with an answer of Electric's: sends it on, or answers itself, by its headers and what it said. */
type Answer = 'pass' | ((headers: Headers, said: string) => Response);
/** Electric asks to be left alone for a while: the client waits as long as it says. */
const wait =
  (status: 429 | 503): Answer =>
  (headers) => {
    const after = headers.get('retry-after');
    return refuse(status, 'feed_busy', 'the feed is busy: try again shortly', after === null ? {} : { 'retry-after': after });
  };
/** What a client asks again after: nothing is known to be wrong with its request. */
export const unavailable = (): Response => refuse(502, 'feed_unavailable', "the feed can't be read right now");

/**
 * What the app writes into every question to Electric, and no client can: which of it Electric doesn't take, or null when its
 * 400 is about something else. Right after a migration that is a new column: Electric looks at its tables about once a minute.
 */
const APPS_PART = ['table', 'where', 'params', 'columns'];
function appsPartOf(said: string): Readonly<Record<string, unknown>> | null {
  const errors = (parsed(said) as { errors?: unknown } | null | undefined)?.errors;
  if (typeof errors !== 'object' || errors === null || Array.isArray(errors)) return null;
  const about = Object.keys(errors);
  return about.length > 0 && about.every((name) => APPS_PART.includes(name)) ? (errors as Record<string, unknown>) : null;
}
const NOT_READY = 'feed_not_ready';

/**
 * What Electric's answer becomes, by its status. Only these are told apart; every other one is a 502, a refused secret
 * included: a 401 would tell the browser that nobody is signed in. No error of Electric's is sent on, because it can quote
 * the rule.
 */
const ANSWERS: Readonly<Record<number, Answer>> = {
  200: 'pass',
  204: 'pass',
  // Start over: the client needs the handle of the feed that replaces this one.
  409: 'pass',
  // About the app's own part it is no fault of the client's: said as one, every open page would drop its rows at a deploy.
  400: (_headers, said) =>
    appsPartOf(said) === null
      ? refuse(400, 'feed_request_refused', "the feed can't be read like that: start it again from offset -1")
      : refuse(503, NOT_READY, "the feed isn't ready yet: try again shortly"),
  429: wait(429),
  503: wait(503),
};

/** Makes the gateway. Throws when Electric's address is no URL, so an app that could not serve a feed doesn't start. */
export function createShapeGateway(options: ShapeGatewayOptions): ShapeGateway {
  const { electricUrl, electricSecret, fetch: ask = (url, init) => fetch(url, init), stopping, longestWaitMs = LONGEST_WAIT_MS, askAgainMs = ASK_AGAIN_MS } = options;
  const problem = serverAddressProblem(electricUrl);
  // Not quoted: it may hold a password.
  if (problem !== null) throw new Error(`Electric's address: ${problem}.`);
  const base = new URL(electricUrl);
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/v1/shape`;
  // A blank one is none (`electricSecretProblem`), and is not sent as if it were one.
  if (electricSecret !== undefined && electricSecret.trim() !== '') base.searchParams.set('secret', electricSecret);

  /** Electric's address for this person's feed, and where the client has read it to. */
  const upstreamUrl = ({ table, where, params, columns, log }: OpenFeed, query: URLSearchParams): URL => {
    const url = new URL(base);
    for (const name of EVENT_STREAMS) {
      if (query.has(name)) throw new BadRequestError(`${name}: a feed has no event stream: ask with live=true`, { code: 'no_event_stream' });
    }
    // Refused and not put right: a client that takes the feed for the other kind would wait for rows that never come.
    if (query.getAll('log').some((asked) => asked !== log)) {
      throw new BadRequestError(`log: this feed is read with log=${log}`, { code: 'wrong_log' });
    }
    for (const name of PROTOCOL_PARAMS) {
      const [value, second] = query.getAll(name);
      if (second !== undefined) throw new BadRequestError(`${name}: given twice`, { code: 'repeated_parameter' });
      if (value !== undefined) url.searchParams.set(name, value);
    }
    url.searchParams.set('log', log);
    url.searchParams.set('table', table);
    url.searchParams.set('where', where);
    for (const [n, value] of Object.entries(params)) url.searchParams.set(`params[${n}]`, value);
    url.searchParams.set('columns', columns.map((name) => `"${name.replaceAll('"', '""')}"`).join(','));
    return url;
  };

  const untilStopped = endedByStop(stopping);

  /** The feeds whose table Electric doesn't know as the app does. Each is a line in the log once, until the feed is read again. */
  const notReady = new Set<string>();

  /** Counted, so that the log says how often it happens without anybody counting its lines. */
  let askedAgain = 0;
  const askingAgain = (feed: string): void => {
    askedAgain += 1;
    logger.warn(`the feed ${feed}: Electric had not begun to answer after ${askAgainMs} ms and is asked once more (number ${askedAgain} since the app started)`);
  };

  return async (request, feed, gone) => {
    try {
      const wrong = wrongMethod(request.method);
      if (wrong !== null) return wrong;
      const query = new URL(request.url).searchParams;
      const subset = await subsetOf(request, query, feed);
      const url = upstreamUrl(feed, query);
      const callers = gone === undefined ? [request.signal] : [request.signal, gone];
      // Any `live` but a plain no: how Electric reads the word is its own affair.
      const longestWait = query.has('live') && query.get('live') !== 'false' ? longestWaitMs : null;
      return await relay({ feed: feed.id, callers, untilStopped, longestWait, askAgainMs, askingAgain, notReady, ask, url, subset });
    } catch (error) {
      if (error instanceof BodyRefused) return error.response;
      throw error;
    }
  };
}

/** Has `leave` run if the app stops, until what it answers is called. */
export type UntilStopped = (leave: () => void) => () => void;

/**
 * One listener on `stopping` for every request that waits, and none when none does: a listener each would have Node 20 warn of
 * a leak at the eleventh feed held open.
 */
export function endedByStop(stopping: AbortSignal | undefined): UntilStopped {
  if (stopping === undefined) return () => () => {};
  const waiting = new Set<() => void>();
  const stop = (): void => {
    for (const leave of waiting) leave();
  };
  return (leave) => {
    if (stopping.aborted) leave();
    else {
      if (waiting.size === 0) stopping.addEventListener('abort', stop, { once: true });
      waiting.add(leave);
    }
    return () => {
      if (waiting.delete(leave) && waiting.size === 0) stopping.removeEventListener('abort', stop);
    };
  };
}

/** An answer to a body that isn't one: its status is not one an application error has. */
class BodyRefused extends Error {
  constructor(readonly response: Response) {
    super('the body was refused');
  }
}

/** The subset the request asks for, parsed and printed again, or null when it asks for the feed. */
async function subsetOf(request: Request, query: URLSearchParams, { queryableColumns }: OpenFeed): Promise<Subset | null> {
  const inQuery = [...new Set(query.keys())].filter((name) => name.startsWith(SUBSET_PREFIX));
  if (request.method === 'GET' && inQuery.length === 0) return null;
  if (queryableColumns === undefined) {
    throw new BadRequestError('this feed is read whole: it has no subsets', { code: 'subset_not_allowed' });
  }
  if (request.method === 'GET') return parseSubset(fromQuery(query, inQuery), queryableColumns);
  if (inQuery.length > 0) throw subsetRefused(inQuery[0]!, 'a POST carries its subset in the body');
  return parseSubset(await jsonObject(request), queryableColumns);
}

/** A key's value as a query writes it, to what a body holds. One it can't read is left as text, which is then refused. */
const FROM_QUERY: Readonly<Record<string, (text: string) => unknown>> = {
  params: (text) => parsed(text) ?? text,
  limit: (text) => (/^\d{1,15}$/.test(text) ? Number(text) : text),
  offset: (text) => (/^\d{1,15}$/.test(text) ? Number(text) : text),
};

function fromQuery(query: URLSearchParams, names: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    names.map((name) => {
      const key = name.slice(SUBSET_PREFIX.length);
      const [text, second] = query.getAll(name);
      if (second !== undefined) throw subsetRefused(name, 'given twice');
      if (!(SUBSET_KEYS as readonly string[]).includes(key)) throw subsetRefused(name, `a subset has only ${SUBSET_KEYS.join(', ')}`);
      return [key, Object.hasOwn(FROM_QUERY, key) ? FROM_QUERY[key]!(text!) : text];
    }),
  );
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The body, which is a JSON object of at most {@link MAX_SUBSET_BYTES}, counted as it is read. */
async function jsonObject(request: Request): Promise<Readonly<Record<string, unknown>>> {
  const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/json') throw new BodyRefused(refuse(415, 'not_json', 'send the subset as application/json'));
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  const reader = request.body?.getReader();
  // A caller who leaves half way fails the read. Nobody hears the answer, and it is no fault of the app's.
  const next = () => reader?.read().catch(() => { throw new BadRequestError('the subset did not arrive whole', { code: 'subset_refused' }); });
  for (let read = await next(); read !== undefined && !read.done; read = await next()) {
    size += read.value.byteLength;
    if (size > MAX_SUBSET_BYTES) {
      await reader!.cancel().catch(() => undefined);
      throw new BodyRefused(refuse(413, 'subset_too_large', `a subset is at most ${MAX_SUBSET_BYTES} bytes`));
    }
    text += decoder.decode(read.value, { stream: true });
  }
  const body = parsed(text + decoder.decode());
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestError('the subset is no JSON object', { code: 'subset_refused' });
  }
  return body as Readonly<Record<string, unknown>>;
}

/** Electric's words on a table and its columns hold only their names. Those on a rule can quote it, so of that only the kind is said. */
function notReadyLine(feed: string, unknown: Readonly<Record<string, unknown>>): string {
  const about = Object.entries(unknown).map(([part, said]) => (part === 'columns' || part === 'table' ? `${part}: ${String(said).slice(0, 300)}` : part));
  return (
    `the feed ${feed}: Electric doesn't know its table as the app does (${about.join('; ')}). After a migration that lasts up to a minute, and open pages keep their rows. ` +
    'If it lasts, a migration or electric.sql has not run on this database: `codegen project sync --check --database-url` says which.'
  );
}

/** What kind of error it was. Never its message: a failed `fetch`'s quotes the address on Node, Electric's secret and all, and a failed statement's its values. */
export function codeOf(error: unknown): string {
  const code = (from: unknown): unknown => (typeof from === 'object' && from !== null && 'code' in from ? from.code : undefined);
  const found = code(error) ?? code((error as { cause?: unknown } | null)?.cause);
  return typeof found === 'string' ? found : error instanceof Error ? error.name : 'unknown';
}

/** The answer to a request, or null when none has begun after `ms`: the request is then ended. It ends with `leaves` as well. */
async function unlessLate(send: (signal: AbortSignal) => Promise<Response>, leaves: AbortSignal, ms: number): Promise<Response | null> {
  const own = new AbortController();
  // Kept: an answer that has begun is read under this signal.
  leaves.addEventListener('abort', () => own.abort(), { once: true });
  let late = false;
  const limit = setTimeout(() => {
    late = true;
    own.abort();
  }, ms);
  try {
    const answer = await send(own.signal);
    return late ? null : answer;
  } catch (error) {
    if (late && !leaves.aborted) return null;
    throw error;
  } finally {
    clearTimeout(limit);
  }
}

/** Asks Electric, and streams its answer until it ends or the client leaves. A stop ends it only until Electric has answered. */
async function relay(input: {
  /** The feed's name, for the log. */
  feed: string;
  /** Each aborts when the caller leaves. */
  callers: readonly AbortSignal[];
  /** A stop ends the request only while it waits for Electric. */
  untilStopped: UntilStopped;
  /** The most milliseconds until Electric begins to answer, or null for a request that may take its time. */
  longestWait: number | null;
  /** The milliseconds after which one that may take its time is asked once more. */
  askAgainMs: number;
  /** Told when it is, with the feed's name. */
  askingAgain: (feed: string) => void;
  notReady: Set<string>;
  ask: NonNullable<ShapeGatewayOptions['fetch']>;
  url: URL;
  subset: Subset | null;
}): Promise<Response> {
  const { feed, callers, untilStopped, longestWait, askAgainMs, askingAgain, notReady, ask, url, subset } = input;
  const upstream = new AbortController();
  const leave = (): void => upstream.abort();
  if (callers.some((caller) => caller.aborted)) leave();
  else for (const caller of callers) caller.addEventListener('abort', leave, { once: true });
  const stopHeard = untilStopped(leave);
  const tooLong = (): void => {
    logger.warn(`the feed ${feed}: Electric did not answer within ${longestWait} ms`);
    leave();
  };
  const limit = longestWait === null || upstream.signal.aborted ? undefined : setTimeout(tooLong, longestWait);
  const answered = (): void => {
    clearTimeout(limit);
    stopHeard();
  };
  const finish = (): void => {
    for (const caller of callers) caller.removeEventListener('abort', leave);
    answered();
  };
  if (upstream.signal.aborted) {
    // Nobody is there to read it, or the app is stopping, so Electric isn't asked.
    finish();
    return unavailable();
  }

  const send = (signal: AbortSignal): Promise<Response> =>
    ask(url, {
      // A subset is always asked one way, whichever way the client did.
      ...(subset === null ? { method: 'GET' } : { method: 'POST', body: JSON.stringify(subset), headers: { 'content-type': 'application/json' } }),
      // Followed, a redirect would take the secret with it.
      redirect: 'manual',
      signal,
    });
  let answer: Response;
  try {
    let first: Response | null = null;
    if (longestWait === null) {
      first = await unlessLate(send, upstream.signal, askAgainMs);
      if (first === null) askingAgain(feed);
    }
    answer = first ?? (await send(upstream.signal));
  } catch (error) {
    finish();
    if (!upstream.signal.aborted) logger.error(`the feed ${feed}: Electric can't be reached (${codeOf(error)})`);
    return unavailable();
  }

  const instead = Object.hasOwn(ANSWERS, answer.status) ? ANSWERS[answer.status]! : unavailable;
  if (instead !== 'pass') {
    const said = await answer.text().catch(() => '');
    finish();
    const unknown = answer.status === 400 ? appsPartOf(said) : null;
    if (unknown === null) logger.warn(`the feed ${feed}: Electric answered ${answer.status}`);
    else if (!notReady.has(feed)) {
      notReady.add(feed);
      logger.warn(notReadyLine(feed, unknown));
    }
    // It can quote the rule: a workspace's id, or a value somebody filtered by. So it isn't left to the logger that is bound.
    if (logLevelEnabled('debug')) logger.debug(`the feed ${feed}: ${said.slice(0, 500)}`);
    return instead(answer.headers, said);
  }
  notReady.delete(feed);

  answered();
  // Let go of while Electric was answering: what would be left of the body must not go out as a whole one.
  if (upstream.signal.aborted) {
    finish();
    return unavailable();
  }

  const type = answer.headers.get('content-type');
  // Electric lets a shared cache keep its answers, and a browser for a week. Who may read is asked on every request, which no
  // cache does, and what was deleted would stay on the reader's disk.
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (type !== null) headers.set('content-type', type);
  for (const name of SHAPE_RESPONSE_HEADERS) {
    const value = answer.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (answer.body === null || answer.status === 204) {
    finish();
    return new Response(null, { status: answer.status, headers });
  }
  return new Response(until(answer.body, upstream.signal, finish, leave), { status: answer.status, headers });
}

/**
 * `body`, until it ends or `signal` says that the caller has left. It then just ends: nobody is there to take it for a whole
 * one, and a failure would be a line in the log for every page closed. When Electric breaks off it fails, so that it isn't.
 */
function until(body: ReadableStream<Uint8Array>, signal: AbortSignal, finish: () => void, leave: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let over = false;
  const end = (): void => {
    over = true;
    finish();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const stop = (): void => {
        if (over) return;
        end();
        void reader.cancel().catch(() => undefined);
        controller.close();
      };
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (over) return;
        if (!done) return controller.enqueue(value);
        end();
        controller.close();
      } catch (error) {
        if (over) return;
        end();
        controller.error(error);
      }
    },
    cancel() {
      end();
      leave();
      return reader.cancel().catch(() => undefined);
    },
  });
}
