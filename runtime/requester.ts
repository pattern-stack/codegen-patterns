/**
 * The requester port (ID-1): who a request is, and in which workspace. Framework-free, so every way in shares it.
 *
 * A way in that is a Hono route takes `requesterStep` (`runtime/http/hono.ts`). Any other that has a request reads its facts
 * (`factsOf`), calls `resolveRequester(port, access, facts)`, refuses a requester who names nobody (`namesNobody`), and runs
 * the rest of the request inside `enterRequest(requester, …)`, itself inside `withNoRequester` where the request arrives there. A refusal is thrown as
 * the application error every way in already knows how to answer (`requesterError`, one table). A job's step or an agent
 * that acts for a person has no request: it calls the identity `requester` system's `runAs({ principalId, workspaceId }, fn)`.
 */
import type { GrantResolver } from './access/grant-resolver';
import { SYSTEM_IS_THE_APPS, SYSTEM_ROLE } from './access/names';
import { fromSignIn, isTheAppItself, namesNobody, systemActor, tenantOf, withNoRequester, type RequesterContext } from './base-classes/tenant-context';
import { BadRequestError, CONSUMER_SETUP_URL, ForbiddenError, UnauthorizedError, type AppError, type AppErrorOptions } from './errors';
import { createLogger } from './logger';

const logger = createLogger('requester');

/** What a way in knows about a request: `factsOf` a web `Request`, `requestFacts` of a plain header map. */
export interface RequestFacts {
  /** A request header, by case-insensitive name. */
  header(name: string): string | undefined;
  /** The URL path, without the query string. */
  path: string;
}

/** Why a request has no requester. Each carries what to do instead, so every way in can print it. */
export interface RequesterRefusal {
  readonly reason: 'unauthenticated' | 'not-a-member' | 'bad-workspace';
  readonly detail: string;
  readonly instead: string;
}

/**
 * `signedInAs`: the user's id, where somebody is signed in and only the workspace they named was refused. What needs no
 * workspace runs as them all the same (`inNoWorkspace`); anything else is refused. Beside `unauthenticated` it says nothing.
 */
export type RequesterOutcome =
  | { readonly requester: RequesterContext }
  | { readonly refusal: RequesterRefusal; readonly signedInAs?: string };

export interface RequesterPort {
  /**
   * Who the request is, and in which workspace. A request that names no workspace resolves to `{ userId }` with no
   * `tenantId`, so a tenant-scoped read then throws, by design.
   */
  resolve(request: RequestFacts): Promise<RequesterOutcome>;
}

/** Who the principal is, from the app's sign-in. Null: nobody signed in. */
export interface PrincipalSource {
  principalOf(request: RequestFacts): Promise<string | null>;
}

/**
 * Who a request is, as its one look-up answered, for what needs somebody: the requester, or, thrown, the error it is refused
 * with (a 401 for one that names nobody), or what crashed.
 * The HTTP layer asks once for each request and hands this to whatever answers for itself.
 */
export type WhoIsAsking = () => Promise<RequesterContext>;

/**
 * What a way in that answers whole requests gives the HTTP layer to mount (tRPC, MCP; ADR-051): a web `Request` in, a
 * `Response` out. `endpoint` is where it was reached, as the request spelled it: `/trpc`, or `/w/<id>/trpc`. It answers a
 * refusal in its own words, and runs what it runs inside `enterRequest(await who(), …)`.
 */
export type WayInHandler = (request: Request, endpoint: string, who: WhoIsAsking) => Promise<Response>;

/** `RequestFacts` over a plain header map (tests, a CLI): names are matched case-insensitively. */
export function requestFacts(path: string, headers: Readonly<Record<string, string | undefined>> = {}): RequestFacts {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { path, header: (name) => lower.get(name.toLowerCase()) };
}

/**
 * The facts of a web `Request`. The path is decoded as the router decodes it, a broken escape included, so a path that
 * reaches a workspace's route is read here as naming that workspace, however its characters were sent.
 */
export function factsOf(request: Pick<Request, 'url' | 'headers'>): RequestFacts {
  return { path: decodedPath(new URL(request.url).pathname), header: (name) => request.headers.get(name) ?? undefined };
}

/** Each run of escapes that decodes, decoded; one that doesn't stays as sent, and `%25` stays an escape. */
function decodedPath(path: string): string {
  return path.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
    try {
      return decodeURI(escapes.replaceAll('%25', '%2525'));
    } catch {
      return escapes;
    }
  });
}

/** Each refusal's error, so its status: a reason added to `RequesterRefusal` doesn't compile until it is here. */
const REQUESTER_ERRORS: Readonly<Record<RequesterRefusal['reason'], new (message: string, options: AppErrorOptions) => AppError>> = {
  unauthenticated: UnauthorizedError,
  'not-a-member': ForbiddenError,
  'bad-workspace': BadRequestError,
};

/** A refusal as the application error every way in answers: its reason is the body's `code`, its `instead` in the message. `cause` is for a log. */
export function requesterError({ reason, detail, instead }: RequesterRefusal, cause?: unknown): AppError {
  return new REQUESTER_ERRORS[reason](`${detail}: ${instead}`, { code: reason, cause });
}

/** Who was refused only for the workspace they named: them, in no workspace. By the error their request is refused with. */
const IN_NO_WORKSPACE = new WeakMap<object, RequesterContext>();

/**
 * Who a refused request is from, for the operations that ask nothing of a workspace (your own workspaces, who you are, a new
 * workspace): somebody signed in who named one they aren't in. They act in no workspace and with no role. Null for any
 * other error: nobody signed in, or a crash.
 */
export function inNoWorkspace(refused: unknown): RequesterContext | null {
  return typeof refused === 'object' && refused !== null ? (IN_NO_WORKSPACE.get(refused) ?? null) : null;
}

/** A query that failed names its parameters in its message (Drizzle's error, over the driver's own): a key, a session id. */
export async function withoutCredentials<T>(lookUp: () => PromiseLike<T> | T): Promise<T> {
  try {
    return await lookUp();
  } catch (err: unknown) {
    const failed = err as { params?: unknown; cause?: unknown } | null;
    throw typeof failed === 'object' && failed?.params !== undefined && failed.cause ? failed.cause : err;
  }
}

/** Said once for each access step: a token's role names, passed through, may hold the app's own. */
const TOLD = new WeakSet<GrantResolver>();
function sayItIsTheApps(access: GrantResolver): void {
  if (TOLD.has(access)) return;
  TOLD.add(access);
  logger.warn(SYSTEM_IS_THE_APPS);
}

/**
 * Finds out who is asking, on either target: `lookUp` is the app's sign-in, and what it returns becomes the requester of the
 * request (ACCESS-2b-2).
 *
 * `lookUp` runs as the app itself (`systemActor(undefined)`), in no tenant, whatever context the request started in: a
 * sign-in may read a user-tracked entity to find a key's owner, and is never somebody else while it does. What it returns is
 * not the app and says only what a sign-in may (`fromSignIn`), names no job run's word for a tenant, and gets its grants here, whatever grants it brings.
 * What it throws goes on without a failed query's parameters, which here are somebody's credentials: it will be logged.
 */
export async function signedIn(access: GrantResolver, lookUp: () => PromiseLike<RequesterContext> | RequesterContext): Promise<RequesterContext> {
  return await withNoRequester(() =>
    access.runAs(systemActor(undefined), async () => {
      const answer = await withoutCredentials(lookUp);
      // A job run's two words for having no tenant mean something to the app's own work, and nothing a request may say: a
      // port that copies a header unchecked would put whoever sends one among the rows that belong to nobody (ACCESS-2b-1).
      const { tenantId } = answer;
      if (tenantOf(tenantId) !== tenantId) {
        throw requesterError({ reason: 'bad-workspace', detail: `'${tenantId}' isn't a workspace id`, instead: 'name the workspace this request acts in' });
      }
      if (answer.roles?.includes(SYSTEM_ROLE) && !isTheAppItself(answer)) sayItIsTheApps(access);
      return await access.withGrants(fromSignIn(answer));
    }),
  );
}

/**
 * Who a request is and what they may do, or the error to answer it with, thrown: the one call every way in makes before
 * it runs anything. What it returns goes to `enterRequest(…)`. A port that answers with neither is a bug and throws, so
 * a request never runs with no requester by accident. `access` is the app's `access` system: the requester's roles
 * become its grants here, once for every way in (`signedIn`, ACCESS-2a).
 *
 * An app with no port (`null`) refuses every request, because there nobody can say who they are. A port that answers with a
 * requester who names nobody (`namesNobody`) is let go on as that: a route the author mounts may be for strangers. What
 * needs somebody asks `namesNobody` itself, as `requesterStep` and Nest's `SignedInGuard` do.
 */
export async function resolveRequester(port: RequesterPort | null, access: GrantResolver, facts: RequestFacts): Promise<RequesterContext> {
  if (port === null) throw nobodySignedIn();
  return await signedIn(access, async () => {
    const outcome = await port.resolve(facts);
    if ('refusal' in outcome) {
      const error = requesterError(outcome.refusal);
      // No role, said, so that the app's default role isn't theirs either (ACCESS-2a).
      const person = fromSignIn({ userId: outcome.signedInAs, roles: [] });
      if (outcome.refusal.reason !== 'unauthenticated' && !namesNobody(person)) IN_NO_WORKSPACE.set(error, await access.withGrants(person));
      throw error;
    }
    if (!outcome.requester) throw new Error('The requester port resolved a request to neither a requester nor a refusal.');
    return outcome.requester;
  });
}

/**
 * The 401 a request gets when nobody is signed in and what it asks for needs somebody: `needs` says what, a permission
 * say. One code for all of them, the port's own refusals included.
 */
export function nobodySignedIn(needs = 'somebody who is'): UnauthorizedError {
  const code: RequesterRefusal['reason'] = 'unauthenticated';
  return new UnauthorizedError(`nobody is signed in, and this needs ${needs}: sign in, then try again`, { code });
}

/**
 * What an app gives over HTTP that needs somebody: the entities with a way in, by name, its live feeds, and whether it has
 * the routes that connect an outside account (AUTH-2).
 */
export interface Served {
  readonly routed: readonly string[];
  readonly feeds?: readonly string[];
  readonly connect?: boolean;
}

/** How an app binds its sign-in on one target, and how it says that it is for everybody (left out where that isn't what is wrong). */
export interface SignInWords {
  readonly bind: string;
  readonly open?: string;
}

/**
 * Refuses to serve an app nobody could ever sign in to, because every request for what it gives would be a 401: the one check,
 * which each target makes before it listens (`createApp`, Nest's `AccessModule`) and tells whether a sign-in is bound. An app that
 * gives nothing which needs somebody passes. An app for everybody says so with a role, so that what a stranger may do is printed with the rest.
 */
export function refuseToServeNobody(signInIsBound: boolean, served: Served, words: SignInWords): void {
  if (signInIsBound || (served.routed.length + (served.feeds?.length ?? 0) === 0 && !served.connect)) return;
  throw nobodyCanSignIn(served, words);
}

/**
 * The error an app nobody can sign in to stops with: what would be closed, if it serves anything, and what to do. A role for
 * strangers opens no live feed, which needs a person, so an app of feeds alone isn't told of it.
 */
export function nobodyCanSignIn({ routed, feeds = [], connect }: Served, { bind, open }: SignInWords): Error {
  const closed = [
    ...(routed.length > 0 ? [`every route of ${listed(routed)}`] : []),
    ...(feeds.length > 0 ? [`every live feed (${listed(feeds)})`] : []),
    ...(connect ? ['connecting an account'] : []),
  ];
  const forEverybody =
    open && routed.length > 0
      ? `Is it for everybody? Declare a role 'public' under access.roles in codegen.config.yaml, with what a stranger may do, and ${open}. `
      : '';
  const wouldBeClosed = closed.length > 0 ? `, so ${listed(closed)} would answer 401` : '';
  return new Error(
    `nobody can sign in to this app${wouldBeClosed}. ${bind} ${forEverybody}` +
      `Examples, and a sign-in for development, are under 'An app nobody can sign in to' in ${CONSUMER_SETUP_URL}`,
  );
}

/** `a`, `a and b`, `a, b and c`, and past four the first three and how many more. Never of an empty list. */
function listed(names: readonly string[]): string {
  const shown = names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
  return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
}

/** The 403 a key with a role and no person gets, where the rows belong to a person. */
export function personRequired(): ForbiddenError {
  return new ForbiddenError('this needs a person: sign in as one', { code: 'person_required' });
}

/** The code of the 400 a request gets when it names no workspace and asks for what is in one. */
export const WORKSPACE_REQUIRED = 'workspace_required';

/**
 * That 400: the one place it is built, for identity's own operations and for every command (`refusalOf`). `instead` is
 * how this app's requests name a workspace, when the caller knows (identity's workspace source does).
 */
export function workspaceRequired(instead = 'name the workspace this request acts in'): BadRequestError {
  return new BadRequestError(`this needs a workspace: ${instead}`, { code: WORKSPACE_REQUIRED });
}
