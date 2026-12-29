/**
 * A Nest app that syncs, for `sync-stop.test.ts`: `IntegrationModule`, the jobs engine and a route, with shutdown hooks.
 * Its source gives one record, then waits until the app is stopping (or 3 seconds, so that a run nobody asks to stop
 * goes on and shows itself) before the second. It prints `listening <port>` once it serves and `waiting` when the source
 * waits.
 *
 *   sync-stop.child.ts job <subscription id> [<another>]   starts the job whose step syncs; with another id, queues a
 *                                                          second job once the app is stopping
 *   sync-stop.child.ts request                             `POST /sync/<subscription id>` syncs, and answers
 *   sync-stop.child.ts worker                              starts nothing: it runs what the jobs engine finds
 *
 * The job's step is the guide's, and has one attempt, so a stop that spent it would fail the job.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Controller, Global, Inject, Module, Param, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { defineJob, step } from '@pattern-stack/jobs';
import { z } from 'zod';

import { ACCESS, DRIZZLE } from '@shared/constants/tokens';
import { KnownErrorsModule } from '@shared/nest-error-filter';
import { testAccess } from '@shared/access/testing';
import {
  ExecuteIntegrationUseCase,
  IntegrationModule,
  INTEGRATION_CHANGE_SOURCE,
  INTEGRATION_RUNS_IN_HAND,
  INTEGRATION_SINK,
  type RunsInHand,
} from '@shared/subsystems/integration';
import { JobStarter } from '@shared/subsystems/jobs/job-starter';
import { JobsEngineModule } from '@shared/subsystems/jobs/jobs-engine.module';
import { TicketRepository } from '@gen/modules/tickets/ticket.repository';
import { TicketSink } from '@gen/integrations/crm/sinks/ticket.sink';

import { change, PROVIDER } from './sync-record.harness';
import { getTestDb } from './setup';

const [mode, subscriptionId, second] = process.argv.slice(2);
let runs: RunsInHand;
let sync: ExecuteIntegrationUseCase<any>;

const execute = (id: string) =>
  sync.execute({ subscription: { id, domain: 'ticket' }, userId: randomUUID(), provider: PROVIDER, direction: 'inbound', action: 'poll', tenantId: null });

const source = {
  label: 'tickets',
  async *listChanges() {
    yield change('t-1', 1);
    process.stdout.write('waiting\n');
    for (let waited = 0; !runs.asked && waited < 3000; waited += 20) await new Promise((r) => setTimeout(r, 20));
    if (second && runs.asked) {
      // Another process (a schedule, a person) puts a job in the queue while this app waits for its source.
      await app.get(JobStarter).start('sync.stop', { id: second }, { tenantId: null });
      // Long enough for this app's engine to take it.
      await new Promise((r) => setTimeout(r, 1500));
    }
    yield change('t-2', 2);
  },
};

const syncJob = defineJob({
  key: 'sync.stop',
  input: z.object({ id: z.string() }),
  output: z.object({ status: z.string() }),
  limits: { maxItems: 1, maxUsd: 1, maxCalls: 1, maxDurationMs: 60_000 },
  steps: (s) => s.add('sync', step({
    retry: { initialIntervalMs: 100, backoffCoefficient: 1, maximumAttempts: 1 },
    run: async (ctx) => {
      try {
        const result = await execute(ctx.input.id);
        if (result.status === 'failed') throw new Error(`sync ${result.runId} failed: ${result.error}`);
        return { status: result.status };
      } catch (error) {
        process.stdout.write(`threw ${ctx.input.id} ${(error as { code?: string }).code}\n`);
        throw error;
      }
    },
  })),
});

@Global()
@Module({
  providers: [
    { provide: DRIZZLE, useFactory: getTestDb },
    { provide: ACCESS, useFactory: () => testAccess() },
  ],
  exports: [DRIZZLE, ACCESS],
})
class BaseModule {}

@Controller('sync')
class SyncController {
  constructor(@Inject(ExecuteIntegrationUseCase) private readonly useCase: ExecuteIntegrationUseCase<any>) {}

  @Post(':id')
  run(@Param('id') id: string) {
    sync = this.useCase;
    return execute(id);
  }
}

@Module({
  imports: [BaseModule, KnownErrorsModule, IntegrationModule.forRoot({ backend: 'drizzle' }), JobsEngineModule.forRoot({ definitions: [syncJob], worker: true })],
  controllers: [SyncController],
  providers: [
    { provide: INTEGRATION_CHANGE_SOURCE, useValue: source },
    { provide: INTEGRATION_SINK, useFactory: (db: any) => new TicketSink(new TicketRepository(db), PROVIDER), inject: [DRIZZLE] },
    ExecuteIntegrationUseCase,
  ],
})
class AppModule {}

const app = await NestFactory.create(AppModule, { logger: false });
app.enableShutdownHooks();
runs = app.get(INTEGRATION_RUNS_IN_HAND);
sync = app.get(ExecuteIntegrationUseCase);
await app.listen(0, '127.0.0.1');
process.stdout.write(`listening ${(app.getHttpServer().address() as { port: number }).port}\n`);
if (mode === 'job') await app.get(JobStarter).start('sync.stop', { id: subscriptionId! }, { tenantId: null });
