/**
 * SYNC-LOCK-1 between processes: two that start at once, one that is killed, and clocks that are an hour off.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { test, expect, beforeAll, beforeEach, afterEach, afterAll } from 'bun:test';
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

const children: ChildProcessWithoutNullStreams[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

const HOUR = 3_600_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A syncing process. `next()` is its next answer; a process that ends first answers `{ exited }`. */
function child(env: { timing?: object; offset?: number } = {}) {
  const process_ = spawn(process.execPath, [join(import.meta.dir, 'sync-lock.child.ts')], {
    env: { ...process.env, RUN_TIMING: JSON.stringify(env.timing ?? {}), CLOCK_OFFSET_MS: String(env.offset ?? 0) },
  });
  children.push(process_);
  const answers: any[] = [];
  const waiting: ((answer: any) => void)[] = [];
  const answer = (value: any) => (waiting.length > 0 ? waiting.shift()!(value) : void answers.push(value));
  let errors = '';
  process_.stderr.on('data', (chunk) => (errors += chunk));
  createInterface({ input: process_.stdout }).on('line', (line) => {
    if (line.startsWith('{')) answer(JSON.parse(line));
  });
  process_.on('exit', (_code, signal) => answer({ exited: signal ?? errors }));
  return {
    send: (command: object) => void process_.stdin.write(`${JSON.stringify(command)}\n`),
    go: () => void process_.stdin.write('go\n'),
    kill: () => process_.kill('SIGKILL'),
    next: () => (answers.length > 0 ? Promise.resolve(answers.shift()) : new Promise<any>((resolve) => waiting.push(resolve))),
  };
}

d('one run at a time, between processes (SYNC-LOCK-1)', () => {
  test('two processes start at once, ten times: one runs, one is refused, and no event is doubled', async () => {
    const id = await h.subscription();
    const pair = [child(), child()];
    for (let round = 0; round < 10; round++) {
      const changes = [h.change(`r${round}-1`, 2 * round + 1), h.change(`r${round}-2`, 2 * round + 2)];
      for (const one of pair) one.send({ run: id, changes, hold: true });
      const first = await Promise.all(pair.map((one) => one.next()));
      expect(first.map((a) => Object.keys(a)[0]).sort()).toEqual(['held', 'refused']);
      expect(first.find((a) => a.refused).refused).toBe('integration_already_running');
      const winner = pair[first.findIndex((a) => a.held)]!;
      winner.go();
      expect((await winner.next()).result).toMatchObject({ status: 'success', recordsProcessed: 2 });
    }
    const events = await h.eventsByRecord();
    expect(events).toHaveLength(20);
    expect(new Set(events).size).toBe(20);
  }, 50_000);

  test('killed in the middle of a run: refused until the lease ends, then every row and event is there once', async () => {
    const id = await h.subscription();
    const changes = [h.change('t-1', 1), h.change('t-2', 2), h.change('t-3', 3)];
    // Started first: loading a process takes seconds, and the lease it has to meet is running.
    const next = child();
    next.send({ ready: true });
    expect(await next.next()).toEqual({ ready: true });
    const dead = child({ timing: { leaseSeconds: 3, renewMs: 500 } });
    dead.send({ run: id, changes, die: 'row' });
    expect(await dead.next()).toEqual({ exited: 'SIGKILL' });

    next.send({ run: id, changes });
    expect(await next.next()).toEqual({ refused: 'integration_already_running' });
    await sleep(3200);
    next.send({ run: id, changes });
    expect((await next.next()).result).toMatchObject({ status: 'success', recordsProcessed: 3 });

    const [old, last] = await h.runs(id);
    expect([old.status, old.error, last.status]).toEqual(['failed', 'its lease ended', 'success']);
    expect((await h.tickets()).map((t) => t.external_id)).toEqual(['t-1', 't-2', 't-3']);
    expect(await h.eventsByRecord()).toEqual(['ticket_created t-1', 'ticket_created t-2', 'ticket_created t-3']);
  });

  test('killed between saving the cursor and closing the run: neither is there', async () => {
    const id = await h.subscription();
    const dead = child();
    dead.send({ run: id, changes: [h.change('t-1', 1)], die: 'end' });
    expect(await dead.next()).toEqual({ exited: 'SIGKILL' });

    expect(await h.cursorOf(id)).toBeNull();
    expect((await h.runs(id)).map((r) => r.status)).toEqual(['running']);
    expect(await h.tickets()).toHaveLength(1);
  });

  test('a clock that is an hour off takes nothing over early and holds on to nothing', async () => {
    const timing = { leaseSeconds: 2, renewMs: 500 };
    const changes = [h.change('t-1', 1)];
    for (const [holds, asks] of [[-HOUR, HOUR], [HOUR, -HOUR]] as const) {
      const id = await h.subscription();
      const holder = child({ timing, offset: holds });
      holder.send({ run: id, changes, hold: true });
      expect(await holder.next()).toEqual({ held: true });
      const other = child({ timing, offset: asks });
      other.send({ run: id, changes });
      expect(await other.next()).toEqual({ refused: 'integration_already_running' });
      holder.kill();
      await sleep(2500);
      other.send({ run: id, changes });
      expect((await other.next()).result).toMatchObject({ status: 'success' });
    }
  }, 40_000);
});
