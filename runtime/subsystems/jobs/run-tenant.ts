/**
 * Whose work a run is (ACCESS-2b-1): the one rule both starters follow. A run keeps its tenant as a required string, so
 * `null` (the rows that belong to no tenant) and none are each a word there; `systemActor` reads them back.
 *
 * - The caller's `tenantId`: a tenant, or `null`. A step may hand on its own run's, word and all.
 * - Left out, with **nobody signed in**: refused, in every app (`tenantOfStart`, a sync's rule too).
 * - Left out, the ambient requester's: a start inside a tenant's request stays in it.
 * - Left out, and that somebody has none: in an app with no tenant-scoped entity there is nothing to say, and the run is
 *   `SYSTEM_TENANT`'s. In an app that has one it is refused, because its reads would come back empty and its writes would
 *   belong to nobody, and nothing would say so.
 *
 * What nobody asked for (a schedule, an event's trigger) is started by the bridge, which always names a tenant.
 */
import { SYSTEM_TENANT } from '@pattern-stack/jobs';
import type { GrantResolver } from '../../access/grant-resolver';
import { MissingTenantIdError, NO_TENANT, tenantOfStart } from '../../base-classes/tenant-context';

/** A job was started and nobody said whose work it is. In a request, it is the person's to fix, as a missing tenant is. */
export class MissingRunTenantError extends MissingTenantIdError {
  constructor(readonly jobKey: string) {
    super(`job '${jobKey}'`);
    this.message =
      `job '${jobKey}' was started with no tenant, and whoever is asking names none here. This app's rows belong to tenants, so ` +
      'say whose work it is: start(…, { tenantId }), or { tenantId: null } for rows that belong to none ' +
      "(only an entity with 'tenant_scoped: { nullable: true }' has any).";
  }
}

export function runTenant(jobKey: string, asked: string | null | undefined, access: Pick<GrantResolver, 'tenants'>): string {
  const tenant = tenantOfStart({ asked, what: `job '${jobKey}'`, write: (it) => `start(…, { ${it} })`, tenants: access.tenants });
  if (tenant === null) return SYSTEM_TENANT;
  if (tenant === undefined) {
    if (access.tenants) throw new MissingRunTenantError(jobKey);
    return SYSTEM_TENANT;
  }
  // The bridge says it for an event that names no tenant. In an app without tenants there is nothing to tell apart.
  return tenant === NO_TENANT && !access.tenants ? SYSTEM_TENANT : tenant;
}
