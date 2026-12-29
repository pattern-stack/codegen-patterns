/**
 * The process `sync-record-kill.test.ts` kills in the middle of a sync, and `sync-record.test.ts` reads the log of
 * (under `bun`), or reads what Node's driver wrote (bundled, under `node`).
 *
 *   bun sync-record.child.ts kill <point> <subscription id> <new|changed|deleted>
 *   bun sync-record.child.ts refused - <subscription id> -
 *   node <bundle>.js cut - <subscription id> -      prints the run's result
 */
import { closeDb } from './setup';
import { change, sync, targetOf, type Point, type Kind, type Parts } from './sync-record.harness';

/** The process ends here, as under `kill -9`: nothing after it runs, and Postgres sees a closed connection. */
async function die(): Promise<void> {
  process.kill(process.pid, 'SIGKILL');
  await new Promise(() => setInterval(() => {}, 1000));
}

/** `part[method]` kills the process before or after the call `at` says is the record's. */
function killAt(part: any, method: string, when: 'before' | 'after', at: (args: any[], call: number) => boolean): void {
  const real = part[method].bind(part);
  let calls = 0;
  part[method] = async (...args: any[]) => {
    const mine = at(args, ++calls);
    if (mine && when === 'before') await die();
    const result = await real(...args);
    if (mine && when === 'after') await die();
    return result;
  };
}

/** The record the kill is at is `t-1`, the second the run reads. */
const KILL: Record<Point, (parts: Parts) => void> = {
  'before-row': (p) => atRow(p, 'before'),
  'after-row': (p) => atRow(p, 'after'),
  'after-event': (p) => killAt(p.emitter, 'emitChange', 'after', ([n]) => n.externalId === 't-1'),
  'after-log': (p) => killAt(p.recorder, 'recordItem', 'after', ([item]) => item.externalId === 't-1'),
  'after-commit': (p) => killAt(p.recorder, 'transaction', 'after', (_args, call) => call === 2),
};

function atRow(parts: Parts, when: 'before' | 'after'): void {
  killAt(parts.sink, 'upsertByExternalId', when, ([, record]) => record.externalId === 't-1');
  killAt(parts.sink, 'softDeleteByExternalId', when, ([, externalId]) => externalId === 't-1');
}

const [mode, point, id, kind] = process.argv.slice(2) as ['kill' | 'refused' | 'cut', Point, string, Kind];

if (mode === 'cut') {
  // A provider that cuts a title at a fixed length, in the middle of an emoji.
  const result = await sync(id, [change('t-1', 1), change('t-2', 2, { title: 'hi \ud83d' }), change('t-3', 3)]);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  await closeDb();
} else {
  if (mode === 'refused') await sync(id, [change('t-1', 1), change('t-2', 2, { amount: 'he said "secret" ok' }), change('t-3', 3)]);
  else await sync(id, targetOf(kind), { arm: (parts) => KILL[point](parts) });
  process.exit(0);
}
