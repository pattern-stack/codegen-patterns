/**
 * Which addresses the app answers at (HONO-2): the `main.ts` that `project init` writes, run as it is, and the same `createApp`
 * under `Bun.serve`. Copied into the smoke project's `src/`; the compile half type-checks it, `--postgres <url>` runs it.
 */
import { spawn } from 'node:child_process';
import { connect, createServer, type AddressInfo } from 'node:net';
import { composeApp } from './compose';
import { createApp } from './generated/http';

const same = (actual: unknown, expected: unknown, what: string): void => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`addresses-check: ${what}: got ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);
};

/** The project's own types don't have Bun's. */
const { Bun: BunServer } = globalThis as unknown as {
  Bun: { serve(options: { port: number; hostname: string; fetch: unknown }): { port: number; stop(now: boolean): Promise<void> } };
};

type Headers = Readonly<Record<string, string>>;
/** By hand: no client sends a `Host` of somebody else's. The refusal's code, or the status. */
const ask = (port: number, method: string, path: string, headers: Headers) =>
  new Promise<string>((done, failed) => {
    let text = '';
    const socket = connect(port, '127.0.0.1');
    socket.on('data', (chunk) => (text += String(chunk)));
    socket.on('error', failed);
    socket.on('close', () => done(/"code":"(foreign_\w+)"/.exec(text)?.[1] ?? /^HTTP\/1\.\d (\d+)/.exec(text)?.[1] ?? 'nothing'));
    const body = method === 'GET' ? '' : '{}';
    const sent = { ...headers, connection: 'close', 'content-type': 'application/json', 'content-length': String(body.length) };
    socket.write(`${method} ${path} HTTP/1.1\r\n${Object.entries(sent).map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n${body}`);
  });

/** REST, tRPC, MCP, the workspace commands, the document's address and one that isn't there. */
const EVERYTHING = [
  ['GET', '/projects'], ['POST', '/projects'], ['GET', '/trpc/projects.list'], ['POST', '/trpc/projects.create'], ['POST', '/mcp'], ['GET', '/mcp'],
  ['POST', '/workspaces'], ['GET', '/docs-json'], ['GET', '/nope'],
] as const;

async function answersItsOwnAlone(port: number, server: string): Promise<void> {
  const own = `localhost:${port}`;
  const named = `some-site.example:${port}`;
  for (const [method, path] of EVERYTHING) {
    const what = `${server}: ${method} ${path}`;
    same(await ask(port, method, path, { host: named }), 'foreign_host', `${what}, sent to another name`);
    same(await ask(port, method, path, { host: named, origin: `http://${named}`, 'sec-fetch-site': 'same-origin' }), 'foreign_host', `${what}, from a page that points a name of its own here`);
    same(await ask(port, method, path, { host: own, origin: 'https://some-site.example', 'sec-fetch-site': 'cross-site' }), 'foreign_page', `${what}, from another site's page`);
  }
  // Asked for as it should be, each goes on to who is asking, which nobody says here: the check comes first, and stops no one else.
  for (const [method, path] of [['GET', '/projects'], ['POST', '/projects'], ['POST', '/trpc/projects.create'], ['POST', '/mcp'], ['POST', '/workspaces']] as const) {
    const right: Headers[] = [{ host: own }, { host: `127.0.0.1:${port}` }, { host: own, origin: `http://${own}`, 'sec-fetch-site': 'same-origin' }];
    for (const headers of right) {
      same(await ask(port, method, path, headers), '401', `${server}: ${method} ${path} with ${JSON.stringify(headers)}`);
    }
  }
}

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });

/** `bun src/main.ts`, while `use` runs; what it printed. */
async function main(url: string, env: Headers, use: (port: number) => Promise<void>): Promise<string> {
  const port = await freePort();
  // The three addresses' settings are this check's own, whatever is set around it.
  const { HTTP_LISTEN_ON: _on, HTTP_HOSTS: _hosts, HTTP_ORIGINS: _origins, ...around } = process.env;
  const child = spawn('bun', ['src/main.ts'], { env: { ...around, DATABASE_URL: url, PORT: String(port), ...env } });
  let out = '';
  child.stdout.on('data', (chunk) => (out += String(chunk)));
  child.stderr.on('data', (chunk) => (out += String(chunk)));
  const exited = new Promise<number | null>((done) => child.on('exit', done));
  try {
    for (let i = 0; i < 300 && !out.includes('listening on http') && child.exitCode === null; i++) await new Promise((next) => setTimeout(next, 100));
    same(out.includes(`listening on http://${env['HTTP_LISTEN_ON'] ?? '127.0.0.1'}:${port}. HTTP_LISTEN_ON and PORT change it`), true, `main.ts says where it listens: ${out}`);
    await use(port);
  } finally {
    child.kill('SIGTERM');
  }
  same(await exited, 0, `main.ts stops cleanly: ${out}`);
  return out;
}

const times = (text: string, said: string): number => text.split(said).length - 1;

export async function addressesCheck(url: string): Promise<void> {
  const alone = await main(url, {}, (port) => answersItsOwnAlone(port, 'main.ts'));
  same(times(alone, 'HTTP_HOSTS is empty'), 0, `for this machine alone there is nothing to warn of: ${alone}`);
  same(times(alone, 'behind a proxy on it, set HTTP_HOSTS'), 1, `but the start says what a proxy here needs: ${alone}`);
  same([times(alone, 'refused a request (403)'), times(alone, "was sent to 'some-site.example'")], [2, 1], `of all the refused, the first name and the first page are logged: ${alone}`);

  const deployed = await main(url, { HTTP_LISTEN_ON: '0.0.0.0' }, async (port) => {
    same(await ask(port, 'POST', '/projects', { host: 'app.example.com' }), '401', 'deployed, by any name');
    const behind = { host: 'backend:3000', origin: 'https://app.example.com' };
    same(await ask(port, 'POST', '/projects', { ...behind, 'sec-fetch-site': 'same-origin' }), '401', "deployed, its own page behind a proxy that changes Host");
    for (let i = 0; i < 2; i++) same(await ask(port, 'POST', '/projects', behind), 'foreign_page', 'the same over plain http');
  });
  same(times(deployed, 'listens beyond this machine, and HTTP_HOSTS is empty'), 1, `one warning at the start: ${deployed}`);
  same(times(deployed, "refused a request (403): this request comes from 'https://app.example.com'"), 1, `and the first refusal, once: ${deployed}`);

  const named = await main(url, { HTTP_LISTEN_ON: '0.0.0.0', HTTP_HOSTS: 'app.example.com', HTTP_ORIGINS: 'https://pages.example.com' }, async (port) => {
    same(await ask(port, 'POST', '/projects', { host: 'app.example.com', origin: 'https://pages.example.com', 'sec-fetch-site': 'same-site' }), '401', 'a page the app names, on a host it names');
    same(await ask(port, 'POST', '/projects', { host: 'some-site.example' }), 'foreign_host', 'with HTTP_HOSTS, no other name');
  });
  same(times(named, 'HTTP_HOSTS is empty'), 0, `nothing left to warn of: ${named}`);

  const app = composeApp({ databaseUrl: url });
  await app.start();
  const server = BunServer.serve({ port: 0, hostname: '127.0.0.1', fetch: createApp(app, { listenOn: '127.0.0.1' }).fetch });
  try {
    await answersItsOwnAlone(server.port, 'Bun.serve');
  } finally {
    await server.stop(true);
    await app.stop();
  }
}

if (import.meta.main) {
  const url = process.argv[2];
  if (!url) throw new Error('usage: bun src/addresses-check.ts <postgres url>');
  await addressesCheck(url);
  console.log('addresses-check: OK');
}
