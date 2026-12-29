/**
 * The pattern-stack smoke's sync check (SYNC-TX-1), on Postgres, copied into the project's `src/` beside
 * `crud-check.ts`. A record's row, event and log row are one transaction on this wiring's `integration` and `events`
 * systems. The source and the sink are stand-ins: a record is a reminder in a workspace and an `invoice_created` event.
 * Two modes, one per process:
 *
 * - `kill <url>`: import two records, and end as under `kill -9` after the second one's event, before its log row.
 *   Prints the subscription's id.
 * - `resume <url> <subscription id>`: a run whose publish fails for the second record stops before it; the next finishes.
 *   Each record has its row once and its event once.
 *
 * And `app.stop()` (SYNC-LOCK-1), with records of its own:
 *
 * - `stop <url>`: a run inside a job's step is ended before its second record, closed `failed`, and the job is left, not
 *   failed; the stopped app refuses a new run (`app_is_stopping`); a new one finishes the job, whose step syncs both.
 */
import { eq, sql } from 'drizzle-orm';

import { composeApp } from './compose';
import { reminders } from './modules/billing/reminders/reminder.entity';
import {
  IntegrationRunner,
  integrationSubscriptions,
  type Change,
  type IChangeSource,
  type IIntegrationChangeEmitter,
  type IIntegrationSink,
} from './shared/subsystems/integration/core';
import { systemActor } from './shared/base-classes/tenant-context';

const WORKSPACE = '00000000-0000-4000-8000-0000000000e1';
/** An external id and the aggregate its event names. No other check of this smoke writes a reminder for them: one that is there is unchanged, and sends no event. */
const RECORDS = { 'kill-1': '00000000-0000-4000-8000-0000000000f1', 'kill-2': '00000000-0000-4000-8000-0000000000f2' } as const;
type ExternalId = keyof typeof RECORDS;
/** `name` is what the differ compares (the sink's `compares`): the external id is the record's identity. */
type Row = { externalId: ExternalId; name: string };

const assert = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`sync-check: ${what}`);
};

const changes: Change<Row>[] = (Object.keys(RECORDS) as ExternalId[]).map((externalId, i) => ({
  externalId,
  operation: 'created',
  record: { externalId, name: externalId },
  cursor: { at: i + 1 },
  source: 'poll',
}));

function assemble(url: string, onEvent: (externalId: ExternalId) => Promise<void>) {
  const app = composeApp({ databaseUrl: url });
  const { db } = app.system('database');
  const source: IChangeSource<Row> = {
    label: 'sync-check',
    async *listChanges(_subscription, cursor) {
      yield* changes.filter((c) => (c.cursor as { at: number }).at > ((cursor as { at: number } | null)?.at ?? 0));
    },
  };
  const sink: IIntegrationSink<Row> = {
    compares: { externalId: 'not_compared', name: 'value' },
    findByExternalId: async (_userId, externalId) => {
      const found = await db.select().from(reminders).where(eq(reminders.body, `from ${externalId}`));
      return found.length > 0 ? { record: { externalId: externalId as ExternalId, name: externalId }, deleted: null } : null;
    },
    upsertByExternalId: async (_userId, record, _provider, tx) => {
      await tx!.insert(reminders).values({ body: `from ${record.externalId}`, workspaceId: WORKSPACE });
      return { id: RECORDS[record.externalId], saved: record };
    },
    deleteByExternalId: async () => null,
  };
  const emitter: IIntegrationChangeEmitter = {
    emitChange: async ({ entityId, externalId, tx }) => {
      await app.system('events').typed.publish('invoice_created', entityId, { invoiceId: entityId, amountCents: 1 }, { tx: tx as never });
      await onEvent(externalId as ExternalId);
    },
  };
  const runner = new IntegrationRunner<Row>({ ...app.system('integration'), source, sink, emitter });
  const run = (id: string) =>
    runner.execute({ subscription: { id, domain: 'reminder' }, userId: 'sync-check', provider: 'sync-check', direction: 'inbound', action: 'poll', tenantId: WORKSPACE });
  /** How often each record's row and event are there. */
  const written = () =>
    app.system('access').runAs(systemActor(WORKSPACE), async () => {
      const rows = await db.select().from(reminders);
      const events = await db.execute<{ aggregate_id: string }>(sql`SELECT aggregate_id FROM domain_events WHERE type = 'invoice_created'`);
      return (Object.entries(RECORDS) as [ExternalId, string][]).map(([externalId, aggregate]) => ({
        externalId,
        rows: rows.filter((r) => r.body === `from ${externalId}`).length,
        events: events.rows.filter((e) => e.aggregate_id === aggregate).length,
      }));
    });
  return { db, run, written };
}

async function kill(url: string): Promise<void> {
  const app = assemble(url, async (externalId) => {
    if (externalId !== 'kill-2') return;
    process.kill(process.pid, 'SIGKILL');
    await new Promise(() => setInterval(() => {}, 1000));
  });
  const [subscription] = await app.db
    .insert(integrationSubscriptions)
    .values({ connectionId: 'sync-check', adapter: 'sync-check', domain: 'reminder', tenantId: WORKSPACE })
    .returning({ id: integrationSubscriptions.id });
  console.log(`subscription ${subscription!.id}`);
  const result = await app.run(subscription!.id);
  throw new Error(`sync-check: the process should have been killed in kill-2: ${JSON.stringify(result)}`);
}

async function resume(url: string, subscriptionId: string): Promise<void> {
  let refuses = true;
  const app = assemble(url, async (externalId) => {
    if (refuses && externalId === 'kill-2') throw new Error('refused');
  });
  // As if the killed run's lease had run out, so that the next run takes over at once (SYNC-LOCK-1).
  await app.db.execute(sql`UPDATE integration_runs SET lease_until = clock_timestamp() WHERE status = 'running'`);
  const stopped = await app.run(subscriptionId);
  assert(stopped.status === 'failed' && stopped.error === "stopped before record 'kill-2': refused", `the run stops before kill-2: ${JSON.stringify(stopped)}`);
  const before = await app.written();
  assert(JSON.stringify(before.map((w) => [w.rows, w.events])) === '[[1,1],[0,0]]', `only kill-1 is there: ${JSON.stringify(before)}`);

  refuses = false;
  const next = await app.run(subscriptionId);
  assert(next.status === 'success', `the next run finishes: ${JSON.stringify(next)}`);
  const after = await app.written();
  assert(after.every((w) => w.rows === 1 && w.events === 1), `each row once and each event once: ${JSON.stringify(after)}`);
}

type Stopped = { externalId: string; name: string };
const STOPPED: Change<Stopped>[] = ['s-1', 's-2'].map((externalId, i) => ({
  externalId,
  operation: 'created',
  record: { externalId, name: externalId },
  cursor: { at: i + 1 },
  source: 'poll',
}));

/** A composition that syncs `STOPPED` into reminders. `beforeSecond` holds the source before its second record. */
function syncing(url: string, beforeSecond: () => Promise<void> = async () => {}) {
  const app = composeApp({ databaseUrl: url });
  const { db } = app.system('database');
  const sink: IIntegrationSink<Stopped> = {
    compares: { externalId: 'not_compared', name: 'value' },
    findByExternalId: async () => null,
    upsertByExternalId: async (_userId, record, _provider, tx) => {
      await tx!.insert(reminders).values({ body: `from ${record.externalId}`, workspaceId: WORKSPACE });
      return { id: record.externalId, saved: record };
    },
    deleteByExternalId: async () => null,
  };
  const source: IChangeSource<Stopped> = {
    label: 'sync-stop',
    async *listChanges() {
      yield STOPPED[0]!;
      await beforeSecond();
      yield STOPPED[1]!;
    },
  };
  const runner = new IntegrationRunner<Stopped>({ ...app.system('integration'), source, sink });
  const run = (id: string) =>
    runner.execute({ subscription: { id, domain: 'reminder' }, userId: 'sync-check', provider: 'sync-check', direction: 'inbound', action: 'poll', tenantId: WORKSPACE });
  return { app, db, run };
}

async function stop(url: string): Promise<void> {
  let reached!: () => void;
  let open!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  let id = '';
  const one = syncing(url, () => (reached(), opened));
  (globalThis as unknown as { smokeSyncRun: () => Promise<string> }).smokeSyncRun = async () => (await one.run(id)).status;
  const [subscription] = await one.db
    .insert(integrationSubscriptions)
    .values({ connectionId: 'sync-stop', adapter: 'sync-stop', domain: 'reminder', tenantId: WORKSPACE })
    .returning({ id: integrationSubscriptions.id });
  id = subscription!.id;
  await one.app.start();
  await one.app.system('jobs').starter.start('smoke.sync', {}, { tenantId: WORKSPACE });
  await arrived;
  // Asked at once; the source answers afterwards, so what ends the run is the ask.
  const stopped = one.app.stop();
  open();
  await stopped;

  const refused = await one.run(id).then(() => 'ran', (err: { code?: string }) => err.code);
  assert(refused === 'app_is_stopping', `a stopped app refuses a run: ${refused}`);
  const next = syncing(url);
  // Its own composition, never started: `app.stop()` closes its database's pool.
  const reads = syncing(url).db;
  const runs = async () =>
    (await reads.execute<{ status: string; error: string | null }>(sql`SELECT status, error FROM integration_runs WHERE subscription_id = ${id} ORDER BY started_at`)).rows;
  const job = async () =>
    (await reads.execute<{ status: string; attempts: number }>(sql`SELECT r.status, s.attempts FROM job_runs r JOIN job_run_steps s ON s.run_id = r.id WHERE r.job_key = 'smoke.sync'`)).rows;
  const closed = await runs();
  assert(JSON.stringify(closed) === JSON.stringify([{ status: 'failed', error: 'stopped: the app is stopping' }]), `the run is closed as stopped: ${JSON.stringify(closed)}`);
  const left = await job();
  assert(JSON.stringify(left) === JSON.stringify([{ status: 'running', attempts: 0 }]), `the job is left, its attempt not spent: ${JSON.stringify(left)}`);

  let result: Awaited<ReturnType<typeof next.run>> | undefined;
  (globalThis as unknown as { smokeSyncRun: () => Promise<string> }).smokeSyncRun = async () => (result = await next.run(id)).status;
  await next.app.start();
  for (let waited = 0; waited < 20_000 && (await job())[0]?.status !== 'completed'; waited += 100) await new Promise((r) => setTimeout(r, 100));
  await next.app.stop();
  const finished = await job();
  assert(finished[0]?.status === 'completed', `another process finishes the job: ${JSON.stringify(finished)}`);
  assert(result?.status === 'success' && result.recordsProcessed === 2, `its run starts at once and reads both: ${JSON.stringify(result)}`);
}

const [mode, url, subscriptionId] = process.argv.slice(2);
if (mode === 'kill') await kill(url!);
else if (mode === 'stop') await stop(url!);
else await resume(url!, subscriptionId!);
process.exit(0);
