/**
 * The jobs subsystem in a generated Nest app (JOBS-3): `@pattern-stack/jobs` on the app's Postgres, run in process.
 * It replaces ADR-022's `JobsDomainModule` + `JobWorkerModule`.
 *
 * A `@Global()` host module: it binds the tokens `@pattern-stack/jobs/nest`'s `JobsModule` reads (the app's Drizzle
 * client, the package's job tables, the app's job definitions, the limiter config, the tenants and the tenant run
 * scope, over the app's `ACCESS`), imports `JobsModule.forRoot({ executor: 'in-process' })`, and provides `JobStarter`. The executor's loop
 * starts after every module's init when this process is a worker (`worker: true`, the embedded mode; a standalone
 * `worker.ts` passes true and the HTTP process false). The app's entry owns SIGTERM: `app.close()` drains it.
 *
 * Pools are limiters: `jobs.pools.<name>.concurrency` in `codegen.config.yaml` is the limiter `<name>`'s `inFlight`,
 * and a job's step names its pool as `step({ limiter: '<name>' })`. Priority is a pool of its own (codegen-targets
 * d36): work that must not wait names a limiter nothing else fills.
 */
import { type DynamicModule, Global, Module } from '@nestjs/common';
import type { JobEntry } from '@pattern-stack/jobs';
import {
  JOBS_DEFINITIONS,
  JOBS_DRIZZLE,
  JOBS_LIMITER_CONFIG,
  JOBS_MAX_USD_PER_RUN,
  JOBS_RUN_SCOPE,
  JOBS_TABLES,
  JOBS_TENANTS,
  JobsModule,
  JobsService,
  type JobsTenants,
} from '@pattern-stack/jobs/nest';
import type { LimiterConfig } from '@pattern-stack/jobs/ports';
import { jobTables } from '@pattern-stack/jobs/postgres';

import { ACCESS, DRIZZLE } from '../../constants/tokens';
import { useNestLogger } from '../../nest-logger';
import { IN_PROCESS_DEFAULTS, type InProcessKnobs } from './in-process-defaults';
import { JobStarter } from './job-starter';
import { tenantRunScope } from './tenant-run-scope';

export interface JobsEngineOptions {
  /**
   * Every job this app runs: the generated `jobDefinitions`. `@pattern-stack/jobs/nest` builds each `jobFactory`
   * entry with its dependencies resolved from the app's container (any module's providers, through `ModuleRef`).
   */
  definitions: readonly JobEntry[];
  /** Start the executor's loop in this process. */
  worker: boolean;
  /** The pools: each limiter a step names, by name. */
  limiters?: Readonly<Record<string, LimiterConfig>>;
  /** The in-process executor's knobs (poll, open-run sweep, lease, drain window). */
  inProcess?: InProcessKnobs;
  /** The most any run may spend (`JOBS_MAX_USD_PER_RUN`, J-3 §1.7): every start's `maxUsd` is capped at it. */
  maxUsdPerRun?: number;
}

// The runtime's logger port prints through Nest's Logger in a Nest app (PW-0): `JobStarter`'s lines go through it.
useNestLogger();

/** Every tenant id is a tenant: the app's own auth decides who may start what before a start reaches the engine. */
const anyTenant: JobsTenants = { findById: async (id) => ({ id }) };

@Global()
@Module({})
export class JobsEngineModule {
  static forRoot(options: JobsEngineOptions): DynamicModule {
    return {
      module: JobsEngineModule,
      imports: [
        JobsModule.forRoot({
          executor: 'in-process',
          worker: options.worker,
          inProcess: { ...IN_PROCESS_DEFAULTS, ...options.inProcess },
        }),
      ],
      providers: [
        { provide: JOBS_DRIZZLE, useExisting: DRIZZLE },
        { provide: JOBS_TABLES, useValue: jobTables },
        { provide: JOBS_DEFINITIONS, useValue: options.definitions },
        { provide: JOBS_LIMITER_CONFIG, useValue: options.limiters ?? {} },
        ...(options.maxUsdPerRun === undefined ? [] : [{ provide: JOBS_MAX_USD_PER_RUN, useValue: options.maxUsdPerRun }]),
        { provide: JOBS_TENANTS, useValue: anyTenant },
        { provide: JOBS_RUN_SCOPE, useFactory: tenantRunScope, inject: [ACCESS] },
        JobStarter,
      ],
      exports: [
        JOBS_DRIZZLE,
        JOBS_TABLES,
        JOBS_DEFINITIONS,
        JOBS_LIMITER_CONFIG,
        JOBS_TENANTS,
        JOBS_RUN_SCOPE,
        JobStarter,
        JobsModule,
      ],
    };
  }
}

export { JobsService };
