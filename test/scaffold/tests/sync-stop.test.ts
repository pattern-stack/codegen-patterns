/**
 * SYNC-LOCK-1: stopping a Nest app (SIGTERM) ends a run in the middle, in a real process: one inside a job's step and
 * one a request holds open. The run is closed, the cursor is saved, and the next run starts at once. A job is not
 * failed: another process finishes it.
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

/** The app. `line(start)` is its first line that starts so; a process that ends first fails the test with its stderr. */
function app(...args: string[]) {
  const process_ = spawn(process.execPath, [join(import.meta.dir, 'sync-stop.child.ts'), ...args]);
  children.push(process_);
  let errors = '';
  process_.stderr.on('data', (chunk) => (errors += chunk));
  const lines: string[] = [];
  let woken: () => void = () => {};
  createInterface({ input: process_.stdout }).on('line', (line) => {
    lines.push(line);
    woken();
  });
  const exited = new Promise<void>((resolve) => process_.on('exit', () => (resolve(), woken())));
  return {
    exited,
    stop: () => process_.kill('SIGTERM'),
    async line(start: string): Promise<string> {
      for (;;) {
        const found = lines.find((l) => l.startsWith(start));
        if (found) return found;
        if (process_.exitCode !== null || process_.signalCode !== null) throw new Error(`the app ended before '${start}': ${errors}`);
        await new Promise<void>((resolve) => (woken = resolve));
      }
    },
  };
}

/** The run is closed as stopped, the record in hand is kept, and the next run of the subscription starts at once. */
async function stoppedAndTakenUp(id: string): Promise<void> {
  expect((await h.runs(id)).map((r) => [r.status, r.error])).toEqual([['failed', 'stopped: the app is stopping']]);
  expect((await h.tickets()).map((t) => t.external_id)).toEqual(['t-1']);
  // The cursor a broken source gets: before the last time settled, which the record left out may share.
  expect(await h.cursorOf(id)).toBeNull();
  expect(await h.sync(id, [h.change('t-1', 1), h.change('t-2', 2)])).toMatchObject({ status: 'success', recordsProcessed: 2 });
}

const jobs = async () =>
  (await h.rows(`SELECT r.status, s.attempts FROM job_runs r LEFT JOIN job_run_steps s ON s.run_id = r.id WHERE r.job_key = 'sync.stop' ORDER BY r.created_at`))
    .map((j) => [j.status, j.attempts]);
const syncRuns = async (id: string) => (await h.runs(id)).map((r) => [r.status, r.error]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const times = <T>(count: number, value: T) => Array.from({ length: count }, () => value);

/** A second process, with nothing to start, until the jobs are done. */
async function finishedByAnother(count: number): Promise<void> {
  const two = app('worker');
  await two.line('listening');
  for (let waited = 0; waited < 20_000; waited += 100) {
    if ((await jobs()).every(([status]) => status === 'completed' || status === 'failed')) break;
    await sleep(100);
  }
  expect(await jobs()).toEqual(times(count, ['completed', 1]));
}

d('stopping a Nest app ends its runs (SYNC-LOCK-1)', () => {
  test("a run inside a job's step: the job is left, and another process finishes it", async () => {
    const id = await h.subscription();
    const one = app('job', id);
    await one.line('waiting');
    one.stop();
    await one.line(`threw ${id} app_is_stopping`);
    await one.exited;
    expect(await jobs()).toEqual([['running', 0]]);
    expect(await syncRuns(id)).toEqual([['failed', 'stopped: the app is stopping']]);

    await finishedByAnother(1);
    expect(await syncRuns(id)).toEqual([['failed', 'stopped: the app is stopping'], ['success', null]]);
    expect((await h.tickets()).map((t) => t.external_id)).toEqual(['t-1', 't-2']);
  }, 60_000);

  test('a job queued while the app stops is taken, refused and left too', async () => {
    const [id, second] = [await h.subscription(), await h.subscription()];
    const one = app('job', id, second);
    await one.line('waiting');
    one.stop();
    await one.line(`threw ${second} app_is_stopping`);
    await one.exited;
    expect(await jobs()).toEqual(times(2, ['running', 0]));
    expect(await syncRuns(second)).toEqual([]);

    await finishedByAnother(2);
    expect(await syncRuns(second)).toEqual([['success', null]]);
  }, 60_000);

  test('a run a request holds open, which is answered 409', async () => {
    const id = await h.subscription();
    const one = app('request');
    const port = (await one.line('listening')).split(' ')[1];
    const answer = fetch(`http://127.0.0.1:${port}/sync/${id}`, { method: 'POST', headers: { connection: 'close' } }).then(
      async (r) => ({ status: r.status, body: await r.json() }),
    );
    await one.line('waiting');
    one.stop();
    expect(await answer).toMatchObject({ status: 409, body: { code: 'app_is_stopping' } });
    await one.exited;
    await stoppedAndTakenUp(id);
  }, 40_000);
});
