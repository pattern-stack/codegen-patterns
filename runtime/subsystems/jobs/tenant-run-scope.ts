/**
 * The run scope codegen's generated apps hand `@pattern-stack/jobs` (JOBS-3, the review's change 4): every call into
 * a job's code runs as the app's own actor, in the run's tenant, with what the role `system` grants (ACCESS-2b-1). A job
 * has no request, so the engine is the boundary: every entity-repository read and write inside a step is scoped to the
 * tenant that owns the run (ADR-042).
 *
 * A run's two words that aren't a tenant are read by `tenantOf`, never here: `SYSTEM_TENANT` is the null-tenant partition, and
 * `NO_TENANT` is none, where a tenant-scoped read throws. The user axis is `superuser`: a run carries no acting user to
 * scope by, so entering with the system actor under the default `'user'` scope would filter every `user_tracking`
 * repository to a user that does not exist. A step acting for a particular user carries that user in its input and runs
 * that part as them (`runAs`).
 *
 * It is entered for each advance and each chunk, so a changed role takes effect at the next one.
 */
import type { RunScope } from '@pattern-stack/jobs/ports';

import type { GrantResolver } from '../../access/grant-resolver';
import { systemActor } from '../../base-classes/tenant-context';

export const tenantRunScope =
  (access: GrantResolver): RunScope =>
  (target, fn) =>
    access.runAs(systemActor(target.tenantId), fn);
