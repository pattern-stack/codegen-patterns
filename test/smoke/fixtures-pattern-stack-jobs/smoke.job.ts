/**
 * The pattern-stack smoke's jobs (J-1), copied into the project's `src/jobs/` before `entity new`:
 *
 * - `invoiceFollowUp`, a job FACTORY whose dependencies are two of the composition's modules (`billing` and `crm`),
 *   started by the bridge on `invoice_created` (its `jobTriggers` below): its steps read the invoice, then its account,
 *   and write a person in a transaction. The event names no tenant, so neither does the run: the last step can't read a
 *   tenant-scoped entity.
 * - `smokeSlow`, a job of two steps for the kill-and-restart check: `first` records each time it runs, and writes a
 *   reminder; `wait` records each attempt, holds until a release file exists, and reads the reminders back. A process
 *   killed inside `wait` leaves the run open, and the next process resumes it from `wait` (so `first` ran once, `wait`
 *   twice), in the run's tenant.
 *
 * Each asks for a permission after it has touched a table: a step runs as the app itself, with what the role `system`
 * grants (ACCESS-2b-1). After, so that a scope that sets no actor reaches the tables first, where the tripwire names it.
 */
import fs from 'node:fs';
import { defineJob, injected, jobFactory, step } from '@pattern-stack/jobs';
import { z } from 'zod';

import type { Permission } from '../generated/permissions';
import type { BillingModule } from '../modules/billing/module';
import type { CrmModule } from '../modules/crm/module';
import { Access } from '../shared/access/index';
import { jobTriggers } from '../shared/subsystems/bridge/core';

const LIMITS = { maxItems: 10, maxUsd: 1, maxCalls: 10, maxDurationMs: 120_000 };

const access = new Access<Permission>();

export const invoiceFollowUp = jobFactory({
  deps: { billing: injected<BillingModule>('billing'), crm: injected<CrmModule>('crm') },
  create: ({ billing, crm }) =>
    defineJob({
      key: 'invoice.follow_up',
      input: z.object({ invoiceId: z.string() }),
      output: z.object({ asked: z.string() }),
      limits: LIMITS,
      steps: (s) =>
        s
          .add(
            'account',
            step({
              run: async (ctx) => {
                const invoice = await billing.invoice.useCases.findById.execute(ctx.input.invoiceId);
                const account = await crm.account.useCases.findById.execute(invoice.accountId);
                return { accountName: account.name };
              },
            }),
          )
          .add(
            'bookkeeper',
            step({
              run: async () => {
                const person = await crm.person.useCases.create.execute({ displayName: 'Book Keeper', firstName: 'Book' });
                access.require('invoice.read');
                return { personId: person.id };
              },
            }),
          )
          .add(
            'reminders',
            step({
              run: async () => {
                const refused = await billing.reminder.service.list().then(() => 'nothing', (err: Error) => err.name);
                return { asked: refused };
              },
            }),
          ),
    }),
});

export const invoiceFollowUpTriggers = jobTriggers('invoice.follow_up', [
  { event: 'invoice_created', map: (e) => ({ invoiceId: e.aggregateId }) },
]);

const append = (file: string) => fs.appendFileSync(file, 'x');
const count = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').length : 0);

export const smokeSlow = jobFactory({
  deps: { billing: injected<BillingModule>('billing') },
  create: ({ billing }) =>
    defineJob({
      key: 'smoke.slow',
      input: z.object({ marker: z.string() }),
      output: z.object({ firstRuns: z.number(), waitAttempts: z.number(), reminders: z.array(z.string()) }),
      limits: LIMITS,
      steps: (s) =>
        s
          .add(
            'first',
            step({
              run: async (ctx) => {
                append(`${ctx.input.marker}.first`);
                const { body } = await billing.reminder.useCases.create.execute({ body: `for ${ctx.tenantId}` });
                access.require('reminder.create');
                return { body };
              },
            }),
          )
          .add(
            'wait',
            step({
              run: async (ctx) => {
                append(`${ctx.input.marker}.attempts`);
                while (!fs.existsSync(`${ctx.input.marker}.release`)) await new Promise((r) => setTimeout(r, 100));
                const reminders = await billing.reminder.service.list();
                access.require('reminder.read');
                return {
                  firstRuns: count(`${ctx.input.marker}.first`),
                  waitAttempts: count(`${ctx.input.marker}.attempts`),
                  reminders: reminders.map((r) => r.body),
                };
              },
            }),
          ),
    }),
});
