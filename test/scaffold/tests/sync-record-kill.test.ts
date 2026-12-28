/**
 * SYNC-TX-1: a sync killed at each step of a record. After the next run every row is there once, and every event once.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { join } from 'node:path';
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

let h: typeof import('./sync-record.harness');
let truncateAll: any;
let closeDb: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ truncateAll, closeDb } = await import('./setup'));
  h = await import('./sync-record.harness');
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

/** What `t-1` has had after the run that reads it again, by what it was to the killed one. */
const AFTER = {
  new: { event: 'ticket_created t-1', title: 'ticket t-1', deleted: false },
  changed: { event: 'ticket_edited t-1', title: 'mended', deleted: false },
  deleted: { event: 'ticket_deleted t-1', title: 'ticket t-1', deleted: true },
} as const;

d('a sync killed in the middle (SYNC-TX-1)', () => {
  for (const kind of ['new', 'changed', 'deleted'] as const) {
    for (const point of ['before-row', 'after-row', 'after-event', 'after-log', 'after-commit'] as const) {
      test(`${point}, a ${kind} record: the next run leaves each row once and each event once`, async () => {
        const id = await h.subscription();
        if (kind !== 'new') {
          await h.sync(await h.subscription(), [h.change('t-1', 1)]);
          await h.rows('DELETE FROM domain_events');
        }

        const child = Bun.spawn([process.execPath, join(import.meta.dir, 'sync-record.child.ts'), 'kill', point, id, kind], {
          env: process.env,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 30_000,
        });
        await child.exited;
        // Killed where it says, not ended some other way.
        expect({ signal: child.signalCode, err: child.signalCode === 'SIGKILL' ? '' : await new Response(child.stderr).text() }).toEqual({ signal: 'SIGKILL', err: '' });

        // The dead run holds its subscription until its lease ends; `sync-lock-processes.test.ts` waits one out.
        await h.endLeases();
        const next = await h.sync(id, h.targetOf(kind));
        expect(next).toMatchObject({ status: 'success', recordsFound: 3, recordsFailed: 0 });
        const tickets = await h.tickets();
        expect(tickets.map((t) => [t.external_id, t.title, t.deleted_at !== null])).toEqual([
          ['t-0', 'ticket t-0', false],
          ['t-1', AFTER[kind].title, AFTER[kind].deleted],
          ['t-2', 'ticket t-2', false],
        ]);
        expect(await h.eventsByRecord()).toEqual(['ticket_created t-0', AFTER[kind].event, 'ticket_created t-2'].sort());
      });
    }
  }
});
