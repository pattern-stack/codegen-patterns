/**
 * The pattern-stack smoke's jobs check (J-1), on Postgres, copied into the project's `src/` beside `crud-check.ts`.
 * Compiled with the project, so every key it reads is the composition's real API. Four modes, one per process:
 *
 * - `publish <url>`: a person creates a reminder in a tenant, then, in none, an account and an invoice, which writes `invoice_created` to the outbox. Nothing
 *   is started here, so whatever reacts to it runs in the next process, where nobody is asking. Prints the invoice's id.
 * - `bridge <url> <invoiceId>`: compose and start; the event's drain starts `invoice.follow_up` in the event's transaction
 *   (trigger `event`), the executor's sweep picks it up, and its steps read the invoice and its account through the
 *   `billing` and `crm` modules the `jobDeps` module provided.
 * - `start-slow <url> <marker>`: compose and start; start `smoke.slow` in a tenant; print its run id; stay up until killed.
 * - `resume <url> <marker> <runId>`: compose and start (a second process, after the first was killed mid-`wait`);
 *   release the step; the run completes, `first` having run once and `wait` twice, in the run's tenant still.
 *
 * In the last three no person is asking, and the tripwire holds that every statement on an entity runs as the app itself.
 */
import fs from 'node:fs';
import { SYSTEM_TENANT } from '@pattern-stack/jobs';

import { composeApp } from './compose';
import { NO_TENANT, systemActor } from './shared/base-classes/tenant-context';

const TENANT = '00000000-0000-4000-8000-0000000000a1';
const ANOTHER_TENANT = '00000000-0000-4000-8000-0000000000a2';

const assert = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`jobs-check: ${what}`);
};

async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await probe();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`jobs-check: timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function publish(url: string): Promise<void> {
  const app = composeApp({ databaseUrl: url });
  const person = { userId: '00000000-0000-4000-8000-0000000000b1', roles: ['member'] };
  const access = app.system('access');
  await access.runAs({ ...person, tenantId: ANOTHER_TENANT }, () => app.module('billing').reminder.useCases.create.execute({ body: "a tenant's" }));
  const invoice = await access.runAs(person, async () => {
    const account = await app.module('crm').account.useCases.create.execute({ name: 'Bridge Co', status: 'active' });
    return app.module('billing').invoice.useCases.create.execute({ amountCents: 500, accountId: account.id });
  });
  console.log(`invoice ${invoice.id}`);
}

async function bridge(url: string, invoiceId: string): Promise<void> {
  const app = composeApp({ databaseUrl: url });
  assert(app.order.indexOf('jobs') < app.order.indexOf('events'), `the events system is composed after jobs: ${app.order.join(', ')}`);
  assert(app.order.at(-1) === 'jobDeps', `the jobDeps module is composed last: ${app.order.join(', ')}`);
  await app.start();
  try {
    const jobs = app.system('jobs');
    const ended = (what: string, tenantId: string) =>
      until(what, 20_000, async () => {
        for (const r of await jobs.store.listRuns({ tenantId, jobKey: 'invoice.follow_up', limit: 20 })) {
          const input = (await jobs.store.runInput(r.id)) as { invoiceId: string };
          if (input.invoiceId === invoiceId && ['completed', 'failed'].includes(r.status)) return r;
        }
        return undefined;
      });
    // crud-check's invoices started runs too: this invoice's is the one whose input names it. An invoice belongs to no
    // tenant and nobody named one, so the event says null, and so does its run (`SYSTEM_TENANT`).
    const run = await ended('the bridge-started run to end', SYSTEM_TENANT);
    assert(run.status === 'completed', `the bridge-started run completes: ${run.status}, ${JSON.stringify(run.error)}`);
    assert(run.trigger === 'event', `the bridge's run records an event trigger: ${run.trigger}`);
    const { accountName } = (await jobs.store.stepOutput(run.id, 'account')) as { accountName: string };
    assert(accountName === 'Bridge Co', `the factory's step read through billing and crm: ${accountName}`);
    const asked = async (id: string) => ((await jobs.store.stepOutput(id, 'reminders')) as { asked: string }).asked;
    assert((await asked(run.id)) === '0 reminders', `a run in no tenant sees no tenant's rows: ${await asked(run.id)}`);
    // Null is an answer. A run nobody named a tenant for (a scheduled tick's) has none at all, and can't read such rows.
    await jobs.starter.start('invoice.follow_up', { invoiceId }, { tenantId: NO_TENANT });
    const unnamed = await ended('the run nobody named a tenant for to end', NO_TENANT);
    assert(unnamed.status === 'completed', `the run nobody named a tenant for completes: ${unnamed.status}, ${JSON.stringify(unnamed.error)}`);
    assert((await asked(unnamed.id)) === 'MissingTenantIdError', `a run nobody named a tenant for can't read a tenant's rows: ${await asked(unnamed.id)}`);
    console.log(`bridge: invoice_created started ${run.id} (trigger event); its step read '${accountName}'`);
  } finally {
    await app.stop();
  }
}

async function startSlow(url: string, marker: string): Promise<void> {
  const app = composeApp({ databaseUrl: url });
  await app.start();
  const { starter } = app.system('jobs');
  const start = () => starter.start('smoke.slow', { marker }).then(() => 'started', (err: Error) => err.message);
  const byNobody = await start();
  assert(byNobody.startsWith("job 'smoke.slow' was started with nobody signed in"), `a start nobody signed in for names the tenant: ${byNobody}`);
  const inNone = await app.system('access').runAs(systemActor(undefined), start);
  assert(inNone.startsWith("job 'smoke.slow' was started with no tenant"), `in an app that has tenants, a start says whose work it is: ${inNone}`);
  await app
    .system('access')
    .runAs(systemActor(ANOTHER_TENANT), () => app.module('billing').reminder.useCases.create.execute({ body: "another tenant's" }));
  const { run } = await starter.start('smoke.slow', { marker }, { tenantId: TENANT });
  console.log(`run ${run.id}`);
  // Stay up, mid-step, until the parent kills this process (SIGKILL: no stop, the lease is left to lapse).
  await new Promise(() => undefined);
}

async function resume(url: string, marker: string, runId: string): Promise<void> {
  const app = composeApp({ databaseUrl: url });
  fs.writeFileSync(`${marker}.release`, '');
  await app.start();
  try {
    const jobs = app.system('jobs');
    await until(`run ${runId} to complete after the restart`, 30_000, async () =>
      (await jobs.store.getRun(runId)).status === 'completed' ? true : undefined,
    );
    const output = (await jobs.store.stepOutput(runId, 'wait')) as { firstRuns: number; waitAttempts: number; reminders: string[] };
    assert(output.firstRuns === 1, `the completed step was not run again: first ran ${output.firstRuns} times`);
    assert(output.waitAttempts === 2, `the killed step ran again in the new process: ${output.waitAttempts} attempts`);
    assert(
      JSON.stringify(output.reminders) === JSON.stringify([`for ${TENANT}`]),
      `each step works in the run's tenant, and sees no other's rows: ${JSON.stringify(output.reminders)}`,
    );
    console.log(`resume: ${runId} completed after the restart (first ran once, wait twice)`);
  } finally {
    await app.stop();
  }
}

const [mode, url, ...rest] = process.argv.slice(2);
const MODES: Readonly<Record<string, (url: string, ...rest: string[]) => Promise<void>>> = {
  publish,
  bridge: (at, invoiceId) => bridge(at, invoiceId!),
  'start-slow': (at, marker) => startSlow(at, marker!),
  resume: (at, marker, runId) => resume(at, marker!, runId!),
};
const run = MODES[mode ?? ''];
if (!run || !url) throw new Error(`usage: jobs-check <${Object.keys(MODES).join('|')}> <database url> [invoice id | marker] [run id]`);
await run(url, ...rest);
process.exit(0);
