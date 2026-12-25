/**
 * Who a Nest request is from (`IUserContext`): the app's sign-in, bound under `AUTH_USER_CONTEXT` in its AppModule.
 *
 * The port is universal and the implementation is always the app's: a session (`req.session.user.id`), a bearer token's
 * subject, an API key looked up in a table. So nothing ships a default. The boundary `AccessModule` installs asks it for
 * every request (`nest-access.module.ts`): before any line of `main.ts`, and, where that finds nobody, again before the guards. So a
 * session a middleware puts on the request is found, when it is set up in `main.ts` or in AppModule's own `configure()`: from another
 * module it comes too late. The first time it is missing. **The first answer that names somebody is final**, so when a header names
 * them and the session says the rest (`actedBy` too), throw while there is no session. It runs as the app itself, in no tenant, so it may read a
 * user-tracked entity. A tenant-scoped one throws: read it inside `withTenantScope(tenantId, fn)`, or inside `withAllTenants(fn)`
 * when the key says the tenant, and build the answer after that call. Only what a sign-in may say comes through (`fromSignIn`).
 *
 * When nobody is signed in, answer with no user or throw a 401: the request goes on as `NOBODY`, which the guard refuses on
 * any route that isn't `@Public()`. Anything else thrown means nobody too, and is logged when the second time finds nobody either.
 *
 * `req` is `unknown` so this file needs no `express` or `fastify` type. The implementation narrows it.
 */
import type { RequesterContext } from './base-classes/tenant-context';

export interface IUserContext {
  getCurrentUserId(req: unknown): Promise<string>;
  /**
   * Who is asking in full: the tenant they act in, their access `roles`, whose rows they see. When it is left out, the
   * requester is `{ userId: await getCurrentUserId(req), organizationId: null }`. When it is there, only this is asked: an
   * OAuth connect is for the user it names too.
   *
   * - `tenantId`: the tenant the request acts in. Left out or blank, what is in one answers 400 `workspace_required`.
   * - `roles` (ADR-049): they become the request's grants. Left out, the app's `access.default_role`; `[]` means none. An API
   *   key may name a role and no `userId`: it is signed in, and holds what the role grants.
   * - `actedBy`: who is really there, when you let an admin act as `userId`. It grants nothing. Without it nobody can tell, and an
   *   OAuth connect saves the admin's own account as that user's.
   * - `scope`, for org-shared (`'org'`) or admin (`'superuser'`) visibility: resolve `organizationId` and the `orgUserIds`
   *   member list here, at the trust boundary, so repositories stay single-table. The list includes the requester. Which
   *   scope a requester may claim is this method's to decide: the repository trusts what it returns.
   *
   * Say who signed in; don't build the answer from the requester this runs as, which is the app's own.
   */
  resolveRequester?(req: unknown): Promise<RequesterContext>;
}
