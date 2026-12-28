/**
 * How a generated app starts a job run (JOBS-3), framework-free (J-1): the one entry point app code, the event bridge
 * and `IEventFlow.publishAndStart` call, over `@pattern-stack/jobs`. A pattern-stack app gets it from the `jobs`
 * system (`app.system('jobs').starter`); the Nest host's `JobStarter` is the same start over `JobsService`.
 *
 * - Outside a transaction, the run is created through the jobs store and submitted to this process's executor.
 * - Inside the caller's transaction (`tx`), the run is created over a store built on that transaction, so it commits
 *   or rolls back with the caller's own writes (the bridge marks its delivery in the same transaction: exactly once
 *   comes from the transaction, never from the dedupe window). It is not submitted: before the commit no other
 *   connection can see it, and the executor's open-run sweep finds it after (JOBS-3, change 1).
 *
 * The tenant is the run's (`./run-tenant`): the caller's `tenantId`; when it names none (`undefined`), the ambient
 * requester's tenant (a request handler's, ADR-042), so a start inside a tenant's request never lands in another
 * partition. With nobody signed in the start is refused, and so it is in an app that has tenants when the requester has none.
 *
 * A job does what the role `system` may do, whoever started it. So whoever may start it is decided by the service method
 * that starts it, before the start.
 *
 * The rest is the package's system start (`@pattern-stack/jobs/host` `startSystemRun`), the one the Nest
 * `JobsService.startSystemRun` runs too: the budget (the job's limits unless the caller names one; a job without
 * limits needs `budget.maxItems`), a process that is no worker never submitting (`worker: false`, so no job code runs
 * here without a lease heartbeat), and a failed submit logged, not thrown (the sweep resubmits it).
 */
import type { Collision, Registry, Run, RunTrigger } from '@pattern-stack/jobs';
import { type AskedBudget, startSystemRun } from '@pattern-stack/jobs/host';
import type { Clock, EventSink, Executor, JobStore, RunScope } from '@pattern-stack/jobs/ports';
import { type JobDatabase, type JobTables, PostgresJobStore } from '@pattern-stack/jobs/postgres';

import type { GrantResolver } from '../../access/grant-resolver';
import { personSignedIn, tryGetRequester } from '../../base-classes/tenant-context';
import { createLogger } from '../../logger';
import { runTenant } from './run-tenant';

export interface JobStartOptions {
  /**
   * The run's tenant. `null`: the rows that belong to no tenant. Omitted: the ambient requester's; when it has none, an
   * app that has tenants refuses the start. **With nobody signed in (a public route, a script) it has to be given**, in
   * every app: the run does what `system` may do, so the code that starts it says so.
   */
  tenantId?: string | null;
  /** At most one open run per tenant, job and key; what a start finding one does is `collision`. */
  dedupeKey?: string;
  collision?: Collision;
  dedupeWindowMs?: number;
  /** Default `'agent'` (app code); the bridge passes `'event'`, a scheduler `'schedule'`. */
  trigger?: RunTrigger;
  /** Who the run's record says started it. Omitted: the person signed in, if one is. `null`: nobody. */
  requestedBy?: string | null;
  budget?: AskedBudget;
  dryRun?: boolean;
}

/**
 * `asked` when the caller says (`null` included), else the person signed in: who is really there (`actedBy`) before who
 * they act as. Never the app itself or a key with no user id, else null.
 */
export function startedBy(asked: string | null | undefined): string | null {
  if (asked !== undefined) return asked;
  const requester = tryGetRequester();
  return personSignedIn({ userId: requester?.actedBy ?? requester?.userId }) ?? null;
}

/** What a starter is built from: the engine's parts. */
export interface JobRunStarterParts {
  /** The app's access step: whether its work has to name a tenant. */
  access: Pick<GrantResolver, 'tenants'>;
  registry: Registry;
  store: JobStore;
  executor: Executor;
  tables: JobTables;
  clock: Clock;
  events: EventSink;
  around?: RunScope;
  /** Whether this process runs the executor's loop. Omitted: it does. */
  worker?: boolean;
}

export class JobRunStarter {
  private readonly logger = createLogger('JobStarter');

  constructor(private readonly parts: JobRunStarterParts) {}

  /** Whether this process registers the job: the bridge skips a trigger whose job it doesn't have. */
  has(jobKey: string): boolean {
    return this.parts.registry.has(jobKey);
  }

  async start(
    jobKey: string,
    input: unknown,
    options: JobStartOptions = {},
    tx?: unknown,
  ): Promise<{ run: Run; created: boolean }> {
    const { worker } = this.parts;
    return startSystemRun(
      { ...this.parts, worker, warn: (m) => this.logger.warn(m) },
      {
        jobKey,
        input,
        tenantId: runTenant(jobKey, options.tenantId, this.parts.access),
        trigger: options.trigger ?? 'agent',
        requestedBy: startedBy(options.requestedBy),
        budget: options.budget,
        dedupeKey: options.dedupeKey,
        collision: options.collision,
        dedupeWindowMs: options.dedupeWindowMs,
        dryRun: options.dryRun,
      },
      // In the caller's transaction: it commits with the caller's writes, and the sweep finds it after.
      tx ? { inStore: new PostgresJobStore(tx as JobDatabase, this.parts.tables) } : {},
    );
  }
}
