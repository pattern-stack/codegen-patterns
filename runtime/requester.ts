/**
 * The requester port (ID-1): who a request is, and in which workspace. Framework-free, so every way in shares it.
 *
 * A way in that has a request (HTTP, `runtime/http/hono.ts`; tRPC, MCP and the live feeds the same way, WAYS-1)
 * reads its facts (`factsOf`), calls `resolveRequester(port, access, facts)`, and runs the rest of the request inside
 * `withRequester(requester, …)`. A refusal is thrown as the application error every way in already knows how to answer
 * (`requesterError`, one table). A job's step or an agent that acts for a person has no request: it calls the identity
 * `requester` system's `runAs({ principalId, workspaceId }, fn)`.
 */
import type { GrantResolver } from './access/grant-resolver';
import { namesNobody, tenantOf, withNoRequester, type RequesterContext } from './base-classes/tenant-context';
import { BadRequestError, ForbiddenError, UnauthorizedError, type AppError, type AppErrorOptions } from './errors';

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

export type RequesterOutcome = { readonly requester: RequesterContext } | { readonly refusal: RequesterRefusal };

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
 * What a way in that answers whole requests gives the HTTP layer to mount (tRPC, MCP; ADR-051): a web `Request` in, a
 * `Response` out. `endpoint` is where it was reached, as the request spelled it: `/trpc`, or `/w/<id>/trpc`.
 */
export type WayInHandler = (request: Request, endpoint: string) => Promise<Response>;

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

/** A refusal as the application error every way in answers: its reason is the body's `code`, its `instead` in the message. */
export function requesterError({ reason, detail, instead }: RequesterRefusal): AppError {
  return new REQUESTER_ERRORS[reason](`${detail}: ${instead}`, { code: reason });
}

/**
 * Who a request is and what they may do, or the error to answer it with, thrown: the one call every way in makes before
 * it runs anything. What it returns goes to `withRequester(…)`. A port that answers with neither is a bug and throws, so
 * a request never runs with no requester by accident. `access` is the app's `access` system: the requester's roles
 * become its grants here, once for every way in, whatever grants the port gave (ACCESS-2a). The look-up runs with no
 * requester, whatever context the request started in: a port that reads a scoped table enters the context it needs itself.
 *
 * Nobody is refused: a requester that names no user and no role (`namesNobody`, what Nest's `SignedInGuard` asks), and every
 * request of an app that has no port (`null`), because there nobody can say who they are.
 */
export async function resolveRequester(port: RequesterPort | null, access: GrantResolver, facts: RequestFacts): Promise<RequesterContext> {
  if (port === null) throw nobodySignedIn();
  return await withNoRequester(async () => {
    const outcome = await port.resolve(facts);
    if ('refusal' in outcome) throw requesterError(outcome.refusal);
    if (!outcome.requester) throw new Error('The requester port resolved a request to neither a requester nor a refusal.');
    if (namesNobody(outcome.requester)) throw nobodySignedIn();
    // A job run's two words for having no tenant mean something to the app's own work, and nothing a request may say: a
    // port that copies a header unchecked would put whoever sends one among the rows that belong to nobody (ACCESS-2b-1).
    const { tenantId } = outcome.requester;
    if (tenantOf(tenantId) !== tenantId) {
      throw requesterError({ reason: 'bad-workspace', detail: `'${tenantId}' isn't a workspace id`, instead: 'name the workspace this request acts in' });
    }
    return await access.withGrants(outcome.requester);
  });
}

/**
 * The 401 a request gets when nobody is signed in and what it asks for needs somebody. One code for all of them, the port's
 * own refusals included.
 */
export function nobodySignedIn(needs = 'somebody who is'): UnauthorizedError {
  const code: RequesterRefusal['reason'] = 'unauthenticated';
  return new UnauthorizedError(`nobody is signed in, and this needs ${needs}: sign in, then try again`, { code });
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
