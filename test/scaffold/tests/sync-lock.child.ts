/**
 * A process that syncs, for `sync-lock-processes.test.ts`. It reads one command a line on stdin and answers one a line:
 *
 *   { run: <subscription id>, changes, hold?: true, die?: 'row' | 'end' }
 *   → { held: true }             the source waits, until a line `go`
 *   → { result }  |  { refused: <code> }
 *   { ready: true } → { ready: true }     once the process has loaded
 *
 * `die` kills the process: `row`, after the second record's row is written and before its log row; `end`, after the
 * cursor is saved and before the run is closed. `RUN_TIMING` sets the lease's times and `CLOCK_OFFSET_MS` moves this
 * process's clock.
 */
const offset = Number(process.env.CLOCK_OFFSET_MS ?? 0);
if (offset !== 0) {
  const Real = Date;
  globalThis.Date = class extends Real {
    constructor(...args: any[]) {
      if (args.length === 0) super(Real.now() + offset);
      else super(...(args as [number]));
    }
    static override now() {
      return Real.now() + offset;
    }
  } as DateConstructor;
}

const { createInterface } = await import('node:readline');
const { RUN_TIMING } = await import('@shared/subsystems/integration/run-lease');
const { closeDb } = await import('./setup');
const { gate, sync } = await import('./sync-record.harness');
Object.assign(RUN_TIMING, JSON.parse(process.env.RUN_TIMING ?? '{}'));

/** As under `kill -9`: nothing after it runs. */
async function die(): Promise<void> {
  process.kill(process.pid, 'SIGKILL');
  await new Promise(() => setInterval(() => {}, 1000));
}

const say = (answer: object) => process.stdout.write(`${JSON.stringify(answer)}\n`);
let go: (() => void) | undefined;

async function run(command: { run: string; changes: any[]; hold?: boolean; die?: 'row' | 'end' }): Promise<void> {
  const held = gate();
  go = held.open;
  try {
    const result = await sync(command.run, command.changes, {
      before: (n) => {
        if (n !== 0 || !command.hold) return Promise.resolve();
        say({ held: true });
        return held.at();
      },
      arm: (parts) => {
        if (command.die === 'end') {
          const put = parts.cursors.put.bind(parts.cursors);
          parts.cursors.put = async (...args) => (await put(...args), die());
        }
        if (command.die !== 'row') return;
        const upsert = parts.sink.upsertByExternalId.bind(parts.sink);
        let written = 0;
        parts.sink.upsertByExternalId = async (userId: string, record: unknown, provider: string, tx: unknown) => {
          const saved = await upsert(userId, record, provider, tx);
          if (++written === 2) await die();
          return saved;
        };
      },
    });
    say({ result });
  } catch (error: any) {
    say({ refused: error.code ?? String(error) });
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  if (line === 'go') go?.();
  else {
    const command = JSON.parse(line);
    if (command.ready) say({ ready: true });
    else void run(command);
  }
}
await closeDb();
