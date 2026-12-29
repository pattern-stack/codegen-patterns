/**
 * A request with two `Cookie` lines (AUTH-2), which HTTP/2 and some proxies send: what each server makes of them, under Node
 * and under Bun, over a raw socket. The callback reads two cookies, the connect's key and the app's session, so each is sent
 * on a line of its own, in both orders.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { headerOf, rawRequest, type ServerName } from './_oauth-app';

/**
 * Ann started the connect. What a callback answers when both lines are read, on every server and runtime. Bun's `node:http`
 * keeps the last line alone, so on Nest the request's boundary joins them (`joinCookieLines`, `nest-access.module.ts`).
 */
const CALLBACKS = [
  { signedIn: 'ann', first: 'session', status: 302 },
  // With the last line alone, the connect's cookie is lost and she is refused.
  { signedIn: 'ann', first: 'connect', status: 302 },
  // With the last line alone, Bob isn't seen, and the callback passes.
  { signedIn: 'bob', first: 'session', status: 403 },
  { signedIn: 'bob', first: 'connect', status: 403 },
] as const;

const hasNode = spawnSync('node', ['--version']).status === 0;

// Inside the repository, where Node finds the packages.
const built = resolve(import.meta.dir, `../../../../../test/tmp/serve-connect-${process.pid}.mjs`);
beforeAll(() => {
  mkdirSync(dirname(built), { recursive: true });
  const build = spawnSync(
    'bun',
    ['build', `${import.meta.dir}/fixtures/serve-connect.ts`, '--target', 'node', '--packages', 'external', '--outfile', built],
    { encoding: 'utf8' },
  );
  if (build.status !== 0) throw new Error(build.stderr);
}, 30_000);
afterAll(() => rmSync(built, { force: true }));

for (const runtime of ['node', 'bun'] as const) {
  const missing = runtime === 'node' && !hasNode;
  describe.skipIf(missing)(`two \`Cookie\` lines under ${runtime}${missing ? ' (skipped: there is no `node` on this machine)' : ''}`, () => {
    let app: ChildProcess;
    let ports: Record<ServerName, number>;
    beforeAll(async () => {
      app = spawn(runtime, [built], { stdio: ['ignore', 'pipe', 'pipe'] });
      let said = '';
      app.stderr!.on('data', (chunk) => (said += String(chunk)));
      ports = await new Promise((ready, failed) => {
        let text = '';
        app.stdout!.on('data', (chunk) => {
          const line = /ports (\{.*\})/.exec((text += String(chunk)));
          if (line) ready(JSON.parse(line[1]!) as Record<ServerName, number>);
        });
        app.once('error', failed);
        app.once('exit', (code) => failed(new Error(`the app exited (${code}): ${said}`)));
      });
    }, 30_000);
    afterAll(() => void app?.kill());

    for (const server of ['Express', 'Fastify', 'Hono'] as const satisfies readonly ServerName[]) {
      it(`${server} reads both`, async () => {
        const port = ports[server];
        const host = `host: 127.0.0.1:${port}`;
        for (const { signedIn, first, status } of CALLBACKS) {
          const connect = await rawRequest(port, '/auth/crm/connect', [host, 'cookie: session=ann']);
          const state = new URL(headerOf(connect, 'location')!).searchParams.get('state')!;
          const lines = [`cookie: session=${signedIn}`, `cookie: ${headerOf(connect, 'set-cookie')!.split(';')[0]}`];
          if (first === 'connect') lines.reverse();
          const callback = await rawRequest(port, `/auth/crm/callback?code=c&state=${state}`, [host, ...lines]);
          expect([signedIn, first, callback.status]).toEqual([signedIn, first, status]);
        }
      });
    }
  });
}
