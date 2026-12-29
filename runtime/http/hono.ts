/**
 * The Hono view of the generated commands (H-1b, `docs/specs/H-1.md`). Framework-free apart from `hono` itself, and
 * runtime-neutral (Bun and Node).
 *
 * A generated route hands its command what the request sent and what its path carries (`runRouted`), and answers with
 * `answer`: a result with the route's success status, a refusal with the status its body names (the error owner's)
 * and that body (the Nest target's, byte for byte). What a route checks before it binds, and what
 * the app answers outside any route, are Nest's too: a malformed `:id` (`ParseUUIDPipe`), an unknown route, a crash.
 *
 * Who is asking is looked up once for every request, before any route (`whoIsAsking`, ACCESS-2b-2), so a route the author
 * mounts runs as whoever signed in, or as nobody. Every route that runs a command or gives a live feed has a step of
 * its own before it, which answers a refusal (`requesterStep`, WAYS-1). It is an argument of each `<entity>Routes`, of
 * `commandRoutes` and of `feedRoutes`, so a route can't be mounted without saying what runs before it.
 */
import type { IncomingMessage } from 'node:http';
import { Duplex } from 'node:stream';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { z } from 'zod';
import type { Command, Outcome } from '@pattern-stack/wiring/commands';
import { FIELDS_VERSION_HEADER, fieldsVersionOf } from '../base-classes/custom-fields';
import { enterRequest, namesNobody, NOBODY, withNoRequester, type RequesterContext } from '../base-classes/tenant-context';
import { attempt, invalidInput, invokeCommand, type CommandHttp, type WorkspaceFree } from '../commands';
import { crashLine, logCrash } from '../database-steps';
import { BadRequestError, errorBody, ForbiddenError, type ErrorBodyStatus } from '../errors';
import { knownErrorAnswer } from '../known-errors';
import { createLogger } from '../logger';
import { addressCheck, type AddressCheckOptions } from './origin';
export { useApiPage, type ApiPageOptions } from './api-page';
import { isJsonBody, NOT_JSON } from './request';
import { leavesBodyUnread } from './unread-body';
import type { GrantResolver } from '../access/grant-resolver';
import { factsOf, inNoWorkspace, nobodySignedIn, refuseToServeNobody, resolveRequester, type RequesterPort, type Served, type SignInWords, type WayInHandler, type WhoIsAsking } from '../requester';

const logger = createLogger('http');

/**
 * `@hono/node-server` before 2.1 ends the connection of a request whose body nobody read to its end with `socket.destroySoon()`.
 * Bun's server sockets have no such method, so that call threw outside every handler and ended the process: one request,
 * from anybody, was enough. They are `Duplex` streams, so the method is given to those, once, where it is missing (on Node a
 * socket has its own). Not to each request's socket: an app that wraps `createApp`'s `fetch` need not hand that on.
 */
if (!('destroySoon' in Duplex.prototype)) {
  Object.defineProperty(Duplex.prototype, 'destroySoon', {
    configurable: true,
    writable: true,
    value(this: Duplex) {
      this.destroy();
    },
  });
}

/** The content type Nest's JSON answers carry (Express's `res.json`): Hono's `c.json` names no charset. */
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/** An HTTP error status a refusal's body names (4xx). */
type RefusalStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422;

/** A status a JSON answer is sent with: a body-less one (204, 304) is a compile error. */
type JsonStatus = Exclude<SuccessStatus, 204> | ErrorBodyStatus | 500;

/** A JSON answer, typed as Nest's are. Every JSON answer the Hono app sends goes through it. */
export function nestJson(c: Context, body: unknown, status: JsonStatus): Response {
  return c.newResponse(JSON.stringify(body), status, { 'content-type': JSON_CONTENT_TYPE });
}

/** A result's status: what a route answers when its command succeeds (`SUCCESS_STATUS`). */
export type SuccessStatus = CommandHttp['success'];

/**
 * The answer to a command's outcome. A refusal answers with the status its own body names: every body a refusal
 * carries is built by its error's owner (`errorBody`, `constraintViolationBody`, `validationErrorBody`), each with its
 * `statusCode`, so the status can't drift from the body. A refusal whose body names none is a crash (500).
 */
export function answer(c: Context, outcome: Outcome<unknown>, success: SuccessStatus): Response {
  if (outcome.ok) {
    // A 204 has no body. Neither has a nil result: Nest's adapter sends nothing for one.
    if (success === 204 || outcome.result === undefined || outcome.result === null) return c.body(null, success);
    // A list of custom fields says its version, as a live feed does.
    const version = fieldsVersionOf(outcome.result);
    if (version !== undefined) c.header(FIELDS_VERSION_HEADER, version);
    return nestJson(c, outcome.result, success);
  }
  const { reason, data } = outcome.refusal;
  const status = data?.['statusCode'];
  if (typeof status !== 'number' || status < 400 || status > 499) {
    throw new Error(`answer: refusal '${reason}' carries no 4xx statusCode in its body (${JSON.stringify(data)})`);
  }
  return nestJson(c, data, status as RefusalStatus);
}

/** `ParseUUIDPipe`'s check (Nest's default, any version): 8-4-4-4-12 hex. */
const UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

/** A malformed `:id`'s answer, or null when it is well formed: the body `ParseUUIDPipe` throws. */
export function badId(c: Context, id: string): Response | null {
  if (UUID.test(id)) return null;
  return nestJson(c, errorBody(new BadRequestError('Validation failed (uuid is expected)')), 400);
}

/**
 * The request body, as the Nest target reads it. An empty one is `{}`; one that isn't sent as `application/json` is a 400
 * (`isJsonBody`, which Nest's `JsonBodyGuard` asks too). The rest is Express's `body-parser.json`, strict: a body whose
 * first character is not `{` or `[`, or that is malformed, is a 400 with the parser's message (built the way body-parser
 * builds it, from `JSON.parse`).
 */
export async function jsonBody(c: Context): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  const refuse = (message: string) => ({ ok: false as const, response: nestJson(c, errorBody(new BadRequestError(message)), 400) });
  const text = await c.req.text();
  if (!isJsonBody(c.req.header('content-type'), text.length === 0)) return refuse(NOT_JSON);
  if (text.length === 0) return { ok: true, body: {} };
  const first = /^[\x20\x09\x0a\x0d]*([^\x20\x09\x0a\x0d])/.exec(text)?.[1];
  if (first !== '{' && first !== '[') return refuse(strictViolationMessage(text, first));
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch (err: unknown) {
    return refuse(err instanceof Error ? err.message : 'Malformed JSON');
  }
}

/** body-parser's message for a top level that isn't an object or array: `JSON.parse`'s, at that character. */
function strictViolationMessage(text: string, char: string | undefined): string {
  const index = char === undefined ? -1 : text.indexOf(char);
  const partial = index === -1 ? '' : text.slice(0, index) + '#'.repeat(text.length - index);
  try {
    JSON.parse(partial);
    return 'strict violation';
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'strict violation';
    return message.replace(/#+/g, (placeholder) => text.slice(index, index + placeholder.length));
  }
}

/**
 * The query, as Express's parser reads a flat query: a repeated key is an array of its values, a single one a string.
 * (Express also nests bracket keys, `a[b]=1`; the generated list and search queries have none.)
 */
export function queryOf(c: Context): Record<string, string | string[]> {
  // `fromEntries`, so that a name such as `__proto__` is a key like any other, which the schema refuses.
  return Object.fromEntries(Object.entries(c.req.queries()).map(([key, values]) => [key, values.length === 1 ? values[0]! : values]));
}

/**
 * An HTTP/2 request's `:authority`, which `@hono/node-server` leaves out of the headers. It is read from the request Node's server
 * took in, because only that says which HTTP it was: over HTTP/1 there is a `Host`, or nothing to go by.
 */
function authorityOf(c: Context): string | null {
  const { incoming } = (c.env ?? {}) as { incoming?: { httpVersionMajor?: number; headers?: Readonly<Record<string, unknown>> } };
  const authority = incoming?.httpVersionMajor === 2 ? incoming.headers?.[':authority'] : undefined;
  return typeof authority === 'string' ? authority : null;
}

/**
 * A header on the answer a route gave. Hono's own `c.header` copies that answer first, and under `@hono/node-server` the copy has
 * the headers it was made with, not one added since (`no-store`). On Node, nobody may write on an answer a route got from `fetch`
 * and passes on, so a copy of that one is written on.
 */
function writeHeader(c: Context, name: string, value: string): void {
  try {
    c.res.headers.set(name, value);
  } catch {
    const { body, status, statusText } = c.res;
    const headers = new Headers(c.res.headers);
    headers.set(name, value);
    c.res = undefined;
    c.res = new Response(body, { status, statusText, headers });
  }
}

/** An answer that leaves its request's body unread closes the connection (`./unread-body`). The first thing on the app, so it holds for whatever answers. */
export function useCloseOnUnreadBody(app: Hono): void {
  app.use('*', async (c, next) => {
    await next();
    // What `@hono/node-server` adds; another server has none.
    const { incoming } = (c.env ?? {}) as { incoming?: IncomingMessage };
    if (incoming !== undefined && leavesBodyUnread(incoming)) writeHeader(c, 'connection', 'close');
  });
}

/**
 * Refuses a request sent to a name that isn't the app's, or by a page that isn't (`./origin`), before anything of the app sees it,
 * who is asking included. Before every route: what is put on the app later, by the app's own `main.ts` too, is behind it.
 */
export function useAddressCheck(app: Hono, options: Omit<AddressCheckOptions, 'warn'>): void {
  const refusalOf = addressCheck({ ...options, warn: (message) => logger.warn(message) });
  app.use('*', async (c, next) => {
    const refusal = refusalOf({ method: c.req.raw.method, headers: c.req.raw.headers, authority: authorityOf(c) });
    if (refusal === null) return next();
    c.header('cache-control', 'no-store');
    return nestJson(c, errorBody(refusal), 403);
  });
}

/**
 * Installs Nest's answers outside any command: an unknown route (404 `Cannot GET /x`), an error the runtime knows, thrown by
 * a route the author mounted (its own status and body, as Nest's `KnownErrorsModule` answers it), and a crash (500).
 */
export function useNestFallbacks(app: Hono): void {
  app.notFound((c) => {
    // Nest names the request's original URL, query string included.
    const url = new URL(c.req.url);
    return nestJson(c, { message: `Cannot ${c.req.method} ${url.pathname}${url.search}`, error: 'Not Found', statusCode: 404 }, 404);
  });
  app.onError((err, c) => {
    const known = knownErrorAnswer(err);
    if (known) return nestJson(c, known.body, known.status);
    // A crash is the server's fault: logged, and answered without its detail, as Nest's exception filter does.
    logCrash(logger, `${c.req.method} ${c.req.path}`, err);
    return nestJson(c, { statusCode: 500, message: 'Internal server error' }, 500);
  });
}

/** What a request holds: the query or the body it sent, and what its path carries. */
export interface RoutedRequest {
  readonly sent: unknown;
  /** The fields a hand-written command's path carries. Its schema checks them. */
  readonly path?: Readonly<Record<string, unknown>>;
  /** A row's id, in the path of an entity's route: checked as `ParseUUIDPipe` checks it. */
  readonly id?: string;
}

/** A plain object's schema without `fields`, of those it has: Zod refuses to leave out one it doesn't. */
function without(input: z.ZodObject, fields: readonly string[]): z.ZodObject {
  return input.omit(Object.fromEntries(fields.filter((field) => field in input.shape).map((field) => [field, true])) as never);
}

/** Each command's input without the fields its path carries. Made once: a command's route never changes. */
const sentSchemas = new WeakMap<object, z.ZodType | null>();

/**
 * `null` where there is none to make. Only a plain object can lose a field: one with a rule across its fields
 * (`.refine()`), a union or a transform is a hand-written command's, and `invokeCommand` checks it whole.
 */
function sentSchema(command: Pick<Command<never>, 'input'>, path: Readonly<Record<string, unknown>>): z.ZodType | null {
  const known = sentSchemas.get(command);
  if (known !== undefined) return known;
  // The wiring types an input by what it does (`safeParse`); a command's is a Zod schema.
  const input = command.input as unknown as z.ZodObject;
  const { type, checks = [] } = input._zod.def;
  const plain = type === 'object' && checks.length === 0;
  const schema = plain ? without(input, Object.keys(path)) : null;
  sentSchemas.set(command, schema);
  return schema;
}

/**
 * Runs a routed command, and answers with its outcome. What was sent is checked first, without the path's fields, as
 * Nest's pipes check a query or a body: an `id` in either is a key the request doesn't take, and never the path's. The
 * path's own is checked after it, the order Nest's pipes run in.
 */
export async function runRouted<Apis, I, T>(
  c: Context,
  command: Command<Apis, I, T>,
  apis: Apis,
  { sent, id, path = id === undefined ? {} : { id } }: RoutedRequest,
  success: SuccessStatus,
): Promise<Response> {
  if (Object.keys(path).length > 0) {
    const checked = sentSchema(command as never, path)?.safeParse(sent);
    if (checked && !checked.success) return answer(c, { ok: false, refusal: invalidInput(checked.error.issues) }, success);
  }
  const malformed = id === undefined ? null : badId(c, id);
  if (malformed) return malformed;
  const input = typeof sent === 'object' && sent !== null && !Array.isArray(sent) ? { ...sent, ...path } : sent;
  return answer(c, await invokeCommand(command, apis, input, {}), success);
}

/** What the look-up of a request answered, and which port was asked (null: an app with none). One entry per request. */
interface Asked {
  readonly port: RequesterPort | null;
  /**
   * Who needs somebody asks this: a command's route, tRPC, MCP. It throws what the port refused with, what crashed it, and,
   * for a requester that names nobody, the 401 Nest's guard has.
   */
  readonly who: WhoIsAsking;
}
const ASKED = new WeakMap<Context, Asked>();

/** Forgets what the look-up of a request answered, so that the next step that needs somebody looks them up anew: for one that has waited. */
export const forgetWhoAsked = (c: Context): void => void ASKED.delete(c);

type Answered = { readonly requester: RequesterContext } | { readonly error: unknown };

const lookUp = (c: Context, port: RequesterPort | null, access: GrantResolver): Promise<Answered> =>
  resolveRequester(port, access, factsOf(c.req.raw)).then(
    (requester) => ({ requester }),
    (error: unknown) => {
      // Said here, whatever answers the request: the mistake is the app's, and a route the author mounts says only that nobody is signed in.
      if (isNotGranted(error)) {
        logger.warn(crashLine(`${c.req.method} ${c.req.path}: nobody is signed in, because the look-up of who is asking may not do what it needs`, error));
      }
      return { error };
    },
  );

/** The look-up runs as the app, so a service that refuses it names a grant the app forgot. What a port refuses of its own has another code. */
const isNotGranted = (error: unknown): boolean => error instanceof ForbiddenError && error.code === 'not_granted';

const somebodyIn = (answered: Answered): WhoIsAsking => async () => {
  if ('error' in answered) throw answered.error;
  if (namesNobody(answered.requester)) throw nobodySignedIn();
  return answered.requester;
};

/**
 * Nothing keeps an answer: what it says depends on who asked, and a browser's Back button would show it to whoever is signed in
 * by then. A `cache-control` the answer has already is the app's, and stands.
 */
function keepNoAnswer(c: Context): void {
  if (!c.res.headers.has('cache-control')) writeHeader(c, 'cache-control', 'no-store');
}

/**
 * Who is asking, for every request and before any route (ACCESS-2b-2): by the app's requester port, and what they may do by
 * its `access` system. It turns no request away. One the port refuses goes on as `NOBODY`, so an unknown route is still a
 * 404, the OpenAPI document is still public, and a route the author mounts decides for itself. `requesterStep` answers the
 * refusal where a command runs. So does it answer a port that throws; where nothing does, a crash is logged here. A look-up
 * that wasn't granted what it reads is logged on every route (`lookUp`).
 *
 * With no port (`null`) every request is from nobody, and whatever needs somebody refuses it.
 *
 * Nothing keeps an answer (`keepNoAnswer`), unless it says itself who may.
 */
export function whoIsAsking(port: RequesterPort | null, access: GrantResolver): MiddlewareHandler {
  return async (c, next) => {
    const answered = await lookUp(c, port, access);
    const who = somebodyIn(answered);
    let heard = false;
    ASKED.set(c, { port, who: () => ((heard = true), who()) });
    // The request arrives here: nothing of the context it started in is left.
    await withNoRequester(() => enterRequest('requester' in answered ? answered.requester : NOBODY, next));
    if ('error' in answered && !heard && knownErrorAnswer(answered.error) === null) {
      logger.error(crashLine(`${c.req.method} ${c.req.path} ran as nobody, because the look-up of who is asking crashed`, answered.error));
    }
    keepNoAnswer(c);
  };
}

const SIGN_IN_WORDS: SignInWords = {
  bind:
    'Pass your sign-in, createApp(app, { listenOn, requester }), or run `codegen subsystem install identity`. A middleware of your own is not one: ' +
    'let the requester port read the same session or token.',
  open: "pass a port that answers { requester: { roles: ['public'] } }",
};

/** Refuses to make an app nobody could ever sign in to: `createApp`'s first line, where the app passes its own port. */
export function assertSignIn(port: RequesterPort | undefined, served: Served): void {
  refuseToServeNobody(port !== undefined, served, SIGN_IN_WORDS);
}

/**
 * The step before every route that runs a command or gives a live feed, and before a route of your own that needs somebody: it
 * answers the refusal the port gave (401, 403, 400: `requesterError`'s) and a port's nobody (401), so the route never runs, and
 * runs it as who the port says. It sits on the routes themselves. Behind `whoIsAsking` with the same port nothing is asked twice. With no
 * port (`null`) every request is refused.
 */
export function requesterStep(port: RequesterPort | null, access: GrantResolver): MiddlewareHandler {
  return async (c, next) => {
    const asked = ASKED.get(c);
    const resolved = await attempt(asked?.port === port ? asked.who : somebodyIn(await lookUp(c, port, access)));
    if (!resolved.ok) return answer(c, resolved, 200);
    const enter = () => enterRequest(resolved.result, next);
    // Behind `whoIsAsking` the request has arrived already, and keeps who is really there (`actedBy`). With no such step it arrives here.
    await (asked ? enter() : withNoRequester(enter));
  };
}

/**
 * Before the step of a command that needs no workspace: somebody refused only for the workspace they named is let on to it, in
 * none. It changes what this one request's look-up says, behind `whoIsAsking`; everybody else is refused by the step as ever.
 */
const inAnyWorkspaceOrNone: MiddlewareHandler = async (c, next) => {
  const asked = ASKED.get(c);
  if (asked) {
    const who: WhoIsAsking = () =>
      asked.who().catch((refused: unknown) => {
        const person = inNoWorkspace(refused);
        if (person === null) throw refused;
        return person;
      });
    ASKED.set(c, { ...asked, who });
  }
  await next();
};

/** A command in the app's table, routed when it carries its HTTP binding. */
type TableCommand<Apis> = Command<Apis> & WorkspaceFree & { readonly http?: CommandHttp };
type RoutedCommand<Apis> = TableCommand<Apis> & { readonly http: CommandHttp };

const routedOf = <Apis>(commands: readonly TableCommand<Apis>[]): RoutedCommand<Apis>[] =>
  commands.filter((command): command is RoutedCommand<Apis> => command.http !== undefined);

/**
 * The routes of the commands that carry their own HTTP binding (the hand-written ones, as the workspace commands do; an
 * entity's generated commands have their routes in its `<entity>.routes.ts`): the same view, bound at runtime by each
 * command's `binding`. A command with no binding has no route.
 */
export function commandRoutes<Apis>(commands: readonly TableCommand<Apis>[], apis: Apis, step: MiddlewareHandler): Hono {
  const app = new Hono();
  for (const command of routedOf(commands)) {
    const { verb, path, binding, success } = command.http;
    if (command.needsNoWorkspace) app.on(verb, path, inAnyWorkspaceOrNone);
    app.on(verb, path, step, async (c) => {
      const query = queryOf(c);
      const read = binding.body ? await jsonBody(c) : { ok: true as const, body: {} };
      if (!read.ok) return read.response;
      const fields = binding.query === 'all' ? query : Object.fromEntries(binding.query.map((name) => [name, query[name]]));
      const sent = typeof read.body === 'object' && read.body !== null && !Array.isArray(read.body) ? { ...read.body, ...fields } : read.body;
      const path = Object.fromEntries(binding.path.map((name) => [name, c.req.param(name)]));
      return runRouted(c, command, apis, { sent, path }, success);
    });
  }
  return app;
}

/**
 * Mounts a way in that answers whole requests (tRPC, MCP): at `path` under the workspace's `prefix`, and at the root, where
 * a call that needs no workspace answers. The handler is handed who is asking, as the step before every route looked it up
 * (`whoIsAsking`), so it can refuse in its own words.
 */
export function mountWayIn(app: Hono, { path, prefix, handler }: { path: string; prefix: string; handler: WayInHandler }): void {
  for (const at of new Set([`${prefix}${path}`, path])) {
    const depth = at.split('/').length;
    const serve = async (c: Context) => {
      const asked = ASKED.get(c);
      if (!asked) throw new Error(`${path}: nothing has looked up who is asking. Mount whoIsAsking(port, access) before it, as createApp does.`);
      return handler(await withBodyRead(c.req.raw), new URL(c.req.url).pathname.split('/').slice(0, depth).join('/'), asked.who);
    };
    app.all(at, serve);
    app.all(`${at}/*`, serve);
  }
}

/**
 * The request with its body in memory. Under Bun's own server a body that somebody has looked at (`useNestBodyLimit` does)
 * can no longer be copied once the handler has waited for something, and a way in waits for who is asking before its
 * library copies the request: every MCP call was a 400. The body is at most `BODY_LIMIT_BYTES` here.
 */
async function withBodyRead(request: Request): Promise<Request> {
  return request.body === null ? request : new Request(request, { body: await request.arrayBuffer() });
}

/** Nest's JSON body parser's limit (body-parser's default, 100kb): a larger body is refused before it is read. */
export const BODY_LIMIT_BYTES = 100 * 1024;

/**
 * Caps every request body at `BODY_LIMIT_BYTES`, answering Nest's 413 for a larger one, so a client can't make the
 * server buffer an unbounded body (Nest's parser refuses it the same way).
 */
export function useNestBodyLimit(app: Hono): void {
  app.use(
    '*',
    bodyLimit({
      maxSize: BODY_LIMIT_BYTES,
      onError: (c) => {
        // It answers before `whoIsAsking`, which says so for every other answer.
        c.header('cache-control', 'no-store');
        return nestJson(c, { message: 'request entity too large', statusCode: 413 }, 413);
      },
    }),
  );
}

/**
 * The OpenAPI document as Nest's `DocumentBuilder` writes it around the same paths and components: OpenAPI `3.0.0`,
 * an `info` with an empty `description` and `contact`, and empty `servers` and `tags`. The registry's `build` writes
 * the paths and components; this is only the envelope, so the two documents differ in nothing a client reads.
 */
export function nestOpenApiDocument<D extends { info: object }>(document: D): D {
  return {
    ...document,
    openapi: '3.0.0',
    info: { description: '', contact: {}, ...document.info },
    tags: [],
    servers: [],
  };
}

/** What the document's builders below need of the `OpenApiRegistry`. */
interface OpenApiPaths {
  registerPath(path: string, method: 'get' | 'post' | 'patch' | 'delete' | 'put', spec: Record<string, unknown>): void;
}

/** `/w/:workspaceId` as OpenAPI writes it, `/w/{workspaceId}`. */
const openApiPath = (path: string): string => path.replace(/:([A-Za-z_]\w*)/g, '{$1}');

/** A path's own parameters (`:workspaceId`), as an operation lists them. */
const pathParameters = (path: string): object[] =>
  [...path.matchAll(/:([A-Za-z_]\w*)/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string' } }));

/**
 * The registry as an entity registers its operations on it when its routes are mounted under `prefix`: each path starts
 * with it, and each operation lists its parameters. No prefix: the registry's own.
 */
export function pathsUnder(prefix: string, openApi: OpenApiPaths): OpenApiPaths {
  if (prefix === '') return openApi;
  return {
    registerPath: (path, method, spec) =>
      openApi.registerPath(`${openApiPath(prefix)}${path}`, method, {
        ...spec,
        parameters: [...pathParameters(prefix), ...((spec['parameters'] as object[] | undefined) ?? [])],
      }),
  };
}

const VERB_METHODS = { GET: 'get', POST: 'post', PATCH: 'patch', DELETE: 'delete' } as const satisfies Record<CommandHttp['verb'], string>;

/**
 * The operations of the commands `commandRoutes` mounts, from the commands themselves: the body is the command's own
 * input schema without the fields the path carries. A command describes no result, so its success has no schema.
 */
export function registerCommandPaths<Apis>(
  openApi: OpenApiPaths & { registerSchema(name: string, schema: z.ZodType): void },
  commands: readonly TableCommand<Apis>[],
): void {
  const error = { description: '', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponseDto' } } } };
  for (const { name, summary, input, http } of routedOf(commands)) {
    const words = name.split(/[ -]/).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('');
    // The wiring types an input by what it does (`safeParse`); a routed command's is a Zod object.
    const fields = input as unknown as z.ZodObject;
    const { path, query } = http.binding;
    const parameters = [
      ...pathParameters(http.path),
      ...(query === 'all' ? Object.keys(fields.shape).filter((field) => !path.includes(field)) : query).map((field) => ({
        name: field,
        in: 'query',
        required: false,
        schema: { type: 'string' },
      })),
    ];
    if (http.binding.body) {
      openApi.registerSchema(`${words}Input`, without(fields, path));
    }
    openApi.registerPath(openApiPath(http.path), VERB_METHODS[http.verb], {
      summary,
      operationId: words[0]!.toLowerCase() + words.slice(1),
      tags: [http.tag],
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(http.binding.body
        ? { requestBody: { required: true, content: { 'application/json': { schema: { $ref: `#/components/schemas/${words}Input` } } } } }
        : {}),
      responses: { [http.success]: { description: '' }, 400: error, 401: error, 403: error },
      security: [{ bearer: [] }],
    });
  }
}
