/**
 * A stop of the `main.ts` that `project init` writes, with a live feed held open (HONO-2): SIGTERM, and it exits 0 at once,
 * with the feed's caller told to ask again. Electric is made up: it takes the request and never answers. Copied into the smoke
 * project's `src/`; the compile half type-checks it, `--postgres <url>` runs it. The principal is the `X-Smoke-Principal` header.
 */
import { spawn } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { composeApp } from './compose';
import { systemActor } from './shared/base-classes/tenant-context';

const same = (actual: unknown, expected: unknown, what: string): void => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`stop-check: ${what}: got ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);
};

/** The project's own types don't have Bun's. */
const { Bun: BunServer } = globalThis as unknown as {
  Bun: { serve(options: { port: number; hostname: string; idleTimeout: number; fetch: (request: Request) => Promise<Response> }): { port: number; stop(now: boolean): Promise<void> } };
};

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });

const soon = async (there: () => boolean, what: string) => {
  for (let i = 0; i < 300 && !there(); i++) await new Promise((next) => setTimeout(next, 100));
  same(there(), true, what);
};

export async function stopCheck(url: string): Promise<void> {
  // Who asks, and in which workspace.
  const app = composeApp({ databaseUrl: url });
  await app.start();
  const created = await app.system('access').runAs(systemActor(null), () => app.module('identity').user.useCases.create.execute({ email: 'ada@stop.test', displayName: 'ada' }));
  const ada = created.id;
  await app.stop();

  const held = { asked: 0, ended: 0 };
  const electric = BunServer.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 30,
    fetch: (request) => {
      held.asked += 1;
      request.signal.addEventListener('abort', () => (held.ended += 1));
      return new Promise<Response>(() => undefined);
    },
  });
  const port = await freePort();
  const env = { ...process.env, DATABASE_URL: url, PORT: String(port), ELECTRIC_URL: `http://127.0.0.1:${electric.port}`, ELECTRIC_INSECURE: 'true' };
  // With the tripwire of this check (`watched`), whose report it adds to: the app's own work is held too.
  const child = spawn('bun', ['--preload', './src/actor-tripwire.ts', 'src/main.ts'], { env });
  let out = '';
  child.stdout.on('data', (chunk) => (out += String(chunk)));
  child.stderr.on('data', (chunk) => (out += String(chunk)));
  const exited = new Promise<number | null>((done) => child.on('exit', done));
  try {
    await soon(() => out.includes('listening on http') || child.exitCode !== null, `main.ts listens: ${out}`);
    const base = `http://127.0.0.1:${port}`;
    const who = { 'X-Smoke-Principal': ada };
    const created = await fetch(`${base}/workspaces`, { method: 'POST', headers: { ...who, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'stop', slug: 'stop' }) });
    same(created.status, 201, `a workspace: ${out}`);
    const { workspace } = (await created.json()) as { workspace: { id: string } };

    const feed = fetch(`${base}/sync/shape?feed=projects&offset=-1&live=true`, { headers: { ...who, 'X-Workspace': workspace.id } });
    await soon(() => held.asked === 1, `the feed's request reaches Electric: ${out}`);
    const from = Date.now();
    child.kill('SIGTERM');
    const answer = await feed;
    same([answer.status, ((await answer.json()) as { code: string }).code], [502, 'feed_unavailable'], 'the feed is told to ask again');
    same(await exited, 0, `main.ts stops cleanly with a feed open: ${out}`);
    same(Date.now() - from < 3000, true, `and at once: ${Date.now() - from} ms`);
    await soon(() => held.ended === 1, "Electric's side is let go");
  } finally {
    child.kill('SIGKILL');
    await electric.stop(true);
  }
}

if (import.meta.main) {
  const url = process.argv[2];
  if (!url) throw new Error('usage: bun src/stop-check.ts <postgres url>');
  await stopCheck(url);
  console.log('stop-check: OK');
}
