/**
 * Requester resolvers (ID-1): how the requester is checked. One row per way, in `REQUESTER_RESOLVERS`.
 *
 * `lookup` checks on every request: the principal from the app's `PrincipalSource`, the workspace from the workspace
 * source, and the principal's role there from the requester cache (which a membership change evicts at once).
 */
import type { GrantResolver } from '../../access/grant-resolver';
import { systemActor, tenantOf, type RequesterContext } from '../../base-classes/tenant-context';
import { requesterError, type PrincipalSource, type RequestFacts, type RequesterOutcome, type RequesterPort } from '../../requester';
import type { RequesterCache } from './requester-cache';
import { isGuid, type WorkspaceSource } from './workspace-sources';
import type { RequesterResolverName } from './names';

/** A person, and the workspace they act in: none, and they have no tenant and no role. */
export interface Principal {
  readonly principalId: string;
  readonly workspaceId?: string | null;
}

/** The port, plus the way in for work that has no request (a job's step, an agent, a script) and acts for a person. */
export interface RequesterResolver extends RequesterPort {
  /**
   * Run `fn` as this person, with what their role in the workspace grants: the same check a request gets, by ids. A
   * refusal is thrown as `requesterError`, before `fn` runs.
   */
  runAs<T>(who: Principal, fn: () => PromiseLike<T> | T): Promise<T>;
}

export interface RequesterResolverDeps {
  /** The app's access step: what a role grants, and who looks a membership up. */
  access: GrantResolver;
  principals: PrincipalSource;
  workspaces: WorkspaceSource;
  cache: RequesterCache;
}

export class LookupRequesterResolver implements RequesterResolver {
  constructor(private readonly deps: RequesterResolverDeps) {}

  async resolve(request: RequestFacts): Promise<RequesterOutcome> {
    const principalId = await this.deps.principals.principalOf(request);
    if (!principalId) {
      return {
        refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in, then send the request again' },
      };
    }
    const named = this.deps.workspaces.workspaceOf(request);
    if (named && 'malformed' in named) {
      return {
        refusal: {
          reason: 'bad-workspace',
          detail: `'${named.malformed}' isn't a workspace id`,
          instead: this.deps.workspaces.instead,
        },
        ...(isGuid(principalId) ? { signedInAs: principalId.toLowerCase() } : {}),
      };
    }
    return this.check({ principalId, workspaceId: named?.workspaceId ?? null });
  }

  async runAs<T>(who: Principal, fn: () => PromiseLike<T> | T): Promise<T> {
    // A step may name its own run's tenant, which can be a word for having none.
    const outcome = await this.check({ ...who, workspaceId: tenantOf(who.workspaceId) });
    if ('refusal' in outcome) {
      // The words are a person's to read, also where a route answers with them. The ids are in the cause, which only a log shows.
      throw requesterError(outcome.refusal, new Error(`user ${who.principalId}, workspace ${who.workspaceId ?? 'none'}`));
    }
    return this.deps.access.runAs(outcome.requester, fn);
  }

  private async check(who: Principal): Promise<RequesterOutcome> {
    // A principal is a user row's id, and the membership lookup reads a uuid column: anything else is no principal.
    if (!isGuid(who.principalId)) {
      return {
        refusal: {
          reason: 'unauthenticated',
          // Whoever builds the app meets this one, before anybody else can sign in. What the source returned may be an email.
          detail: 'your sign-in named no user of this app, only something that is no user id',
          instead: "the app's principal source has to return the user's id (a uuid)",
        },
      };
    }
    const principalId = who.principalId.toLowerCase();
    // Roles are a workspace's. In none, there are none: said, so that the app's default role is not theirs (ACCESS-2a).
    if (!who.workspaceId) return { requester: { userId: principalId, roles: [] } satisfies RequesterContext };
    if (!isGuid(who.workspaceId)) {
      return {
        refusal: {
          reason: 'bad-workspace',
          detail: `'${who.workspaceId}' isn't a workspace id`,
          instead: this.deps.workspaces.instead,
        },
      };
    }
    const workspaceId = who.workspaceId.toLowerCase();
    // Finding out who somebody is is the app's own work, and has no tenant yet (ACCESS-2b-1).
    const role = await this.deps.access.runAs(systemActor(undefined), () => this.deps.cache.role({ principalId, workspaceId }));
    if (role === null) {
      return {
        refusal: {
          reason: 'not-a-member',
          detail: "you aren't a member of this workspace",
          instead: 'choose one you belong to, or ask an owner of this one to add you',
        },
        signedInAs: principalId,
      };
    }
    return { requester: { userId: principalId, tenantId: workspaceId, roles: [role] } satisfies RequesterContext };
  }
}

/** The rows. Adding a resolver is adding a name in `names.ts` and its row here. */
export const REQUESTER_RESOLVERS: Readonly<Record<RequesterResolverName, (deps: RequesterResolverDeps) => RequesterResolver>> = {
  lookup: (deps) => new LookupRequesterResolver(deps),
};
