/**
 * The gateway in front of Electric (SYNC-2, `docs/specs/SYNC-2.md`). A browser reaches a feed only through this, with a
 * token the mint signed, and Electric is asked only for what the token says.
 *
 * It is access control: what isn't known here is refused or left out, never passed on. Web standards only (`Request`,
 * `Response`, `fetch`), so it runs in Hono, in Nest (`./nest`) or alone in an edge worker; it knows no entity and no person.
 */
import { AppError, BadRequestError, codedErrorBody, errorBody, type ErrorBodyStatus } from '../errors';
import { createLogger, logLevelEnabled } from '../logger';
import { feedVerifier, TOKEN_REFUSALS, tokenRefused, type OpenedToken, type SignedShape } from './feed-token';
import { serverAddressProblem } from './setting-checks';
import { parseSubset, SUBSET_KEYS, subsetRefused, type Subset } from './subset';

const logger = createLogger('sync');

export interface ShapeGatewayOptions {
  /** Electric's address; `/v1/shape` is added. */
  readonly electricUrl: string;
  /** Electric's own secret, when it has one. It is added here, and never leaves the server. */
  readonly electricSecret?: string | undefined;
  /** What the mint signs with. */
  readonly tokenSecret: string;
  readonly fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  readonly now?: () => Date;
}

/** `gone` aborts when the caller leaves, for a server that doesn't say it on `request.signal`. */
export type ShapeGateway = (request: Request, gone?: AbortSignal) => Promise<Response>;

/**
 * The Electric client's own protocol parameters (`ELECTRIC_PROTOCOL_QUERY_PARAMS` of `@electric-sql/client`), without the
 * subset's: where a feed was read to, and how to wait. The only ones of a request's that are sent on.
 */
const PROTOCOL_PARAMS = ['live', 'live_sse', 'experimental_live_sse', 'handle', 'offset', 'cursor', 'expired_handle', 'log', 'cache-buster'] as const;

const SUBSET_PREFIX = 'subset__';

/** The largest subset a `POST` may carry. */
export const MAX_SUBSET_BYTES = 1024 * 1024;

/**
 * The headers of Electric's answer that are sent on: what the Electric client reads. An API on another origin than the
 * page lists them as exposed in its CORS settings.
 */
export const SHAPE_RESPONSE_HEADERS = [
  'electric-cursor',
  'electric-handle',
  'electric-has-data',
  'electric-offset',
  'electric-schema',
  'electric-up-to-date',
] as const;

/** An answer of the gateway's own, never cached. */
function refuse(status: ErrorBodyStatus, code: string, message: string, headers: Record<string, string> = {}): Response {
  return json(status, codedErrorBody(status, code, undefined, message), headers);
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { ...headers, 'cache-control': 'no-store' } });

/** What the gateway does with an answer of Electric's. */
type Answer = (answer: Response) => Response | 'pass';
const pass: Answer = () => 'pass';
/** Electric asks to be left alone for a while: the client waits as long as it says. */
const wait =
  (status: 429 | 503): Answer =>
  ({ headers }) => {
    const after = headers.get('retry-after');
    return refuse(status, 'feed_busy', 'the feed is busy: try again shortly', after === null ? {} : { 'retry-after': after });
  };
const unavailable = (): Response => refuse(502, 'feed_unavailable', "the feed can't be read right now");

/**
 * What Electric's answer becomes, by its status. Only these are told apart; every other one is a 502, a refused secret
 * included: a 401 would send the browser for new tokens for ever. No error of Electric's is sent on, because it can quote
 * the rule.
 */
const ANSWERS: Readonly<Record<number, Answer>> = {
  200: pass,
  204: pass,
  // Start over: the client needs the handle of the feed that replaces this one.
  409: pass,
  400: () => refuse(400, 'feed_request_refused', "the feed can't be read like that: start it again from offset -1"),
  429: wait(429),
  503: wait(503),
};

/**
 * Makes the gateway. Throws when the token secret is too short or Electric's address is no URL, so an app that could not
 * serve a feed doesn't start.
 */
export function createShapeGateway(options: ShapeGatewayOptions): ShapeGateway {
  const { electricUrl, electricSecret, fetch: ask = (url, init) => fetch(url, init), now = () => new Date() } = options;
  const verifier = feedVerifier(options.tokenSecret);
  const problem = serverAddressProblem(electricUrl);
  // Not quoted: it may hold a password.
  if (problem !== null) throw new Error(`Electric's address: ${problem}.`);
  const base = new URL(electricUrl);
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/v1/shape`;
  if (electricSecret !== undefined) base.searchParams.set('secret', electricSecret);

  /** Electric's address for what the token says, and where the client has read it to. */
  const upstreamUrl = ({ table, where, params, columns }: SignedShape, query: URLSearchParams): URL => {
    const url = new URL(base);
    for (const name of PROTOCOL_PARAMS) {
      const [value, second] = query.getAll(name);
      if (second !== undefined) throw new BadRequestError(`${name}: given twice`, { code: 'repeated_parameter' });
      if (value !== undefined) url.searchParams.set(name, value);
    }
    url.searchParams.set('table', table);
    if (where !== null) url.searchParams.set('where', where);
    for (const [n, value] of Object.entries(params)) url.searchParams.set(`params[${n}]`, value);
    url.searchParams.set('columns', columns.map((name) => `"${name.replaceAll('"', '""')}"`).join(','));
    return url;
  };

  return async (request, gone) => {
    try {
      if (request.method !== 'GET' && request.method !== 'POST') {
        return refuse(405, 'method_not_allowed', 'a feed is read with GET or POST', { allow: 'GET, POST' });
      }
      const opened = await verifier.open(bearer(request), now());
      const query = new URL(request.url).searchParams;
      const subset = await subsetOf(request, query, opened.shape);
      const url = upstreamUrl(opened.shape, query);
      return await relay({ feed: opened.feed, callers: gone === undefined ? [request.signal] : [request.signal, gone], ask, url, subset, open: remaining(opened, now()) });
    } catch (error) {
      if (error instanceof BodyRefused) return error.response;
      if (error instanceof AppError) return json(error.status, errorBody(error), error.status === 401 ? { 'www-authenticate': 'Bearer' } : {});
      throw error;
    }
  };
}

const remaining = ({ expiresAt }: OpenedToken, now: Date): number => Math.max(0, expiresAt.getTime() - now.getTime());

function bearer(request: Request): string {
  const token = /^Bearer +(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (token === undefined) throw tokenRefused('token_missing');
  return token;
}

/** An answer to a body that isn't one: its status is not one an application error has. */
class BodyRefused extends Error {
  constructor(readonly response: Response) {
    super('the body was refused');
  }
}

/** The subset the request asks for, parsed and printed again, or null when it asks for the feed. */
async function subsetOf(request: Request, query: URLSearchParams, shape: SignedShape): Promise<Subset | null> {
  const inQuery = [...new Set(query.keys())].filter((name) => name.startsWith(SUBSET_PREFIX));
  if (request.method === 'GET' && inQuery.length === 0) return null;
  if (shape.queryableColumns === undefined) {
    throw new BadRequestError('this feed is read whole: it has no subsets', { code: 'subset_not_allowed' });
  }
  if (request.method === 'GET') return parseSubset(fromQuery(query, inQuery), shape.queryableColumns);
  if (inQuery.length > 0) throw subsetRefused(inQuery[0]!, 'a POST carries its subset in the body');
  return parseSubset(await jsonObject(request), shape.queryableColumns);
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
  const chunks: Uint8Array[] = [];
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
    chunks.push(read.value);
  }
  const body = parsed(await new Blob(chunks as BlobPart[]).text());
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestError('the subset is no JSON object', { code: 'subset_refused' });
  }
  return body as Readonly<Record<string, unknown>>;
}

/** What kind of error a failed `fetch` was. Never its message: Node's quotes the address, Electric's secret and all. */
function codeOf(error: unknown): string {
  const code = (from: unknown): unknown => (typeof from === 'object' && from !== null && 'code' in from ? from.code : undefined);
  const found = code(error) ?? code((error as { cause?: unknown } | null)?.cause);
  return typeof found === 'string' ? found : error instanceof Error ? error.name : 'unknown';
}

const EXPIRED = Symbol('the token expired');

/** Asks Electric, and streams its answer until it ends, the client leaves, or the token expires. */
async function relay(input: {
  /** The feed's name, for the log. */
  feed: string;
  /** Each aborts when the caller leaves. */
  callers: readonly AbortSignal[];
  ask: NonNullable<ShapeGatewayOptions['fetch']>;
  url: URL;
  subset: Subset | null;
  /** The milliseconds the token still has. */
  open: number;
}): Promise<Response> {
  const { feed, callers, ask, url, subset, open } = input;
  const upstream = new AbortController();
  const leave = (): void => upstream.abort();
  const expiry = setTimeout(() => upstream.abort(EXPIRED), open);
  const finish = (): void => {
    clearTimeout(expiry);
    for (const caller of callers) caller.removeEventListener('abort', leave);
  };
  if (callers.some((caller) => caller.aborted)) leave();
  for (const caller of callers) caller.addEventListener('abort', leave, { once: true });
  if (upstream.signal.aborted) {
    // Nobody is there to read it, so Electric isn't asked.
    finish();
    return unavailable();
  }

  let answer: Response;
  try {
    answer = await ask(url, {
      // A subset is always asked one way, whichever way the client did.
      ...(subset === null ? { method: 'GET' } : { method: 'POST', body: JSON.stringify(subset), headers: { 'content-type': 'application/json' } }),
      // Followed, a redirect would take the secret with it.
      redirect: 'manual',
      signal: upstream.signal,
    });
  } catch (error) {
    finish();
    if (upstream.signal.reason === EXPIRED) return refuse(401, 'token_expired', TOKEN_REFUSALS.token_expired);
    if (!upstream.signal.aborted) logger.error(`the feed ${feed}: Electric can't be reached (${codeOf(error)})`);
    return unavailable();
  }

  const instead = (Object.hasOwn(ANSWERS, answer.status) ? ANSWERS[answer.status]! : unavailable)(answer);
  if (instead !== 'pass') {
    const said = await answer.text().catch(() => '');
    finish();
    logger.warn(`the feed ${feed}: Electric answered ${answer.status}`);
    // It can quote the rule: a workspace's id, or a value somebody filtered by. So it isn't left to the logger that is bound.
    if (logLevelEnabled('debug')) logger.debug(`the feed ${feed}: ${said.slice(0, 500)}`);
    return instead;
  }

  const type = answer.headers.get('content-type');
  const events = type?.startsWith('text/event-stream') ?? false;
  const headers = new Headers({ 'cache-control': cacheControl(answer.headers.get('cache-control'), events, subset !== null) });
  if (type !== null) headers.set('content-type', type);
  for (const name of SHAPE_RESPONSE_HEADERS) {
    const value = answer.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (answer.body === null || answer.status === 204) {
    finish();
    return new Response(null, { status: answer.status, headers });
  }
  return new Response(until(answer.body, upstream.signal, events, finish, () => upstream.abort()), { status: answer.status, headers });
}

/**
 * How long an answer may be kept, and by whom. Electric says `public`, so that a shared cache can answer everyone who asks
 * for the same feed. Here the right to read is in the token, which a shared cache doesn't check, so only the caller's own
 * browser may keep it.
 */
function cacheControl(electric: string | null, events: boolean, subset: boolean): string {
  if (subset) return 'no-store';
  if (events) return 'no-store, no-transform';
  if (electric === null) return 'no-store';
  const shared = /^(?:public|private|s-maxage(?:=.*)?|proxy-revalidate)$/i;
  return ['private', ...electric.split(',').map((directive) => directive.trim()).filter((directive) => directive !== '' && !shared.test(directive))].join(', ');
}

/**
 * `body`, until it ends or `signal` says stop. An event stream then ends as one does, and the client asks again. Any other
 * answer fails: ended early it would look whole.
 */
function until(body: ReadableStream<Uint8Array>, signal: AbortSignal, events: boolean, finish: () => void, leave: () => void): ReadableStream<Uint8Array> {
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
        if (events) controller.close();
        else controller.error(new Error('the answer was cut: its token expired, or the caller left'));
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
