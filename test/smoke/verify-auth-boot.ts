#!/usr/bin/env bun
/**
 * ADR-043: verify the closed-by-default data plane end-to-end against the REAL
 * vendored auth runtime in the smoke project.
 *
 * Runs inside the smoke harness's tmp project (passed as argv[2]) AFTER
 * `subsystem install auth` has vendored the auth runtime and `verify-auth-boot`
 * has copied `auth-probe.module.ts` into `src/`.
 *
 * Boots a real HTTP app from the AuthProbeModule (which imports AuthModule —
 * binding the global AuthenticatedGuard — and a dev IUserContext), wires the
 * RequesterContext boundary, and asserts BOTH directions:
 *
 *   - negative: GET /probe/guarded with NO Authorization → 401 (the #557 guard).
 *   - positive: GET /probe/guarded WITH Authorization → 200 AND the body carries
 *     the ambient userId — proving the verified principal propagated THROUGH the
 *     guard into handler-scope ALS context (what BaseRepository scopes off).
 *   - public:   GET /probe/public with no auth → 200 (the @Public escape hatch).
 *
 * Then an OAuth connect through the vendored AuthController (AUTH-1): the browser
 * that started it finishes it, and a browser without its cookie is refused and
 * nothing is saved.
 *
 * With `feeds` as argv[3], the app also serves the project's live feed (`feed-probe.module.ts`), over a made-up Electric
 * on a port of its own:
 *
 *   - /sync/shape with nobody signed in → 401 in the feeds' own words, and Electric isn't asked.
 *   - /sync/shape signed in, for a feed there is none of → 404 from the feeds' own route, whose body carries a code.
 *   - /sync/shape signed in → 200 and Electric's answer, for this app's own table.
 *
 * Why a probe module, not the generated AppModule? AuthModule.forRoot constructs
 * EnvEncryptionKey at init and the generated AppModule wires DB-backed modules;
 * the probe isolates the PR2 mechanism (guard + boundary + ALS) cheaply and
 * deterministically.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function fail(msg: string): never {
  console.error(`[auth-verify] FAIL: ${msg}`);
  process.exit(1);
}

const NOTICES = [{ key: '"public"."notices"/"1"', value: { id: '1', title: 'hello' }, headers: { operation: 'insert' } }];

/** Electric, as far as the gateway is concerned: it answers every request with the same rows, and keeps what it was asked. */
function madeUpElectric(): { asked: URL[]; stop(): Promise<void> } {
  const asked: URL[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      asked.push(new URL(request.url));
      return Response.json(NOTICES, { headers: { 'electric-handle': 'h1', 'electric-offset': '0_0' } });
    },
  });
  process.env.ELECTRIC_URL = `http://127.0.0.1:${server.port}`;
  process.env.ELECTRIC_SECRET = 'electric-own';
  return { asked, stop: () => server.stop(true) };
}

/** The feed, behind the guard: for whoever is signed in. */
async function verifyFeed(base: string, asked: readonly URL[]): Promise<void> {
  const signedIn = { authorization: 'Bearer probe-token' };
  const read = async (feed: string, headers: Record<string, string>, method = 'GET') => {
    const res = await fetch(`${base}/sync/shape?feed=${feed}&offset=-1`, { method, headers });
    if (res.headers.get('cache-control') !== 'no-store') fail(`${method} /sync/shape: its answer may be kept (${res.status})`);
    return { status: res.status, text: await res.text() };
  };

  for (const method of ['GET', 'POST']) {
    for (const headers of [{}, { authorization: 'Bearer nonsense' }] as Record<string, string>[]) {
      const { status, text } = await read('notices', headers, method);
      if (status !== 401 || (JSON.parse(text) as { code?: string }).code !== 'unauthenticated') {
        fail(`${method} /sync/shape with nobody signed in: expected a 401 unauthenticated, got ${status} ${text}`);
      }
    }
    const { status, text } = await read('nothing', signedIn, method);
    if (status !== 404 || (JSON.parse(text) as { code?: string }).code !== 'unknown_feed') {
      fail(`${method} /sync/shape, a feed there is none of: expected a 404 unknown_feed, got ${status} ${text}`);
    }
  }
  if (asked.length !== 0) fail(`Electric was asked ${asked.length} times for a feed nobody may read`);

  const opened = await read('notices', signedIn);
  if (opened.status !== 200 || opened.text !== JSON.stringify(NOTICES)) {
    fail(`GET /sync/shape, signed in: expected 200 and Electric's rows, got ${opened.status} ${opened.text}`);
  }
  if (asked.length !== 1 || asked[0]?.searchParams.get('table') !== '"notices"' || asked[0].searchParams.get('secret') !== 'electric-own') {
    fail(`Electric was asked for something else: ${asked.map((url) => url.search).join(' ')}`);
  }
  console.log('feeds OK (nobody signed in: 401 · signed in: 200, and 404 for a feed there is none of)');
}

/** An answer nobody expected, whole: Nest's own 404 ("Cannot GET …") says the route isn't mounted, anything else that another server answered. */
async function answerOf(res: Response): Promise<string> {
  const headers = JSON.stringify(Object.fromEntries(res.headers));
  return `${res.status} from ${res.url}\n  headers: ${headers}\n  body: ${(await res.text()).slice(0, 500)}`;
}

async function main(): Promise<void> {
  const tmpDir = process.argv[2];
  if (!tmpDir) fail('usage: verify-auth-boot.ts <tmpDir> [feeds]');
  const electric = process.argv[3] === 'feeds' ? madeUpElectric() : null;
  process.chdir(tmpDir);

  // EnvEncryptionKey (AuthModule encryptionKey: 'env') needs a 32-byte base64 key.
  process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY =
    process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY ??
    Buffer.alloc(32, 7).toString('base64');

  const nestCoreUrl = pathToFileURL(
    path.join(tmpDir, 'node_modules', '@nestjs', 'core', 'index.js'),
  ).href;
  const nestCommonUrl = pathToFileURL(
    path.join(tmpDir, 'node_modules', '@nestjs', 'common', 'index.js'),
  ).href;
  const { NestFactory } = (await import(nestCoreUrl)) as typeof import('@nestjs/core');
  await import(nestCommonUrl);

  const probeUrl = pathToFileURL(
    path.join(tmpDir, 'src', 'auth-probe.module.ts'),
  ).href;
  const feedProbeUrl = pathToFileURL(
    path.join(tmpDir, 'src', 'feed-probe.module.ts'),
  ).href;
  const authUrl = pathToFileURL(
    path.join(tmpDir, 'src', 'shared', 'subsystems', 'auth', 'index.ts'),
  ).href;
  const { AuthProbeModule, savedGrants } = (await import(probeUrl)) as {
    AuthProbeModule: unknown;
    savedGrants: { userId: string; accessToken: string }[];
  };
  const { installRequesterContext } = (await import(authUrl)) as {
    installRequesterContext: (app: unknown) => void;
  };

  const AppModule =
    electric === null
      ? AuthProbeModule
      : ((await import(feedProbeUrl)) as { FeedProbeModule: unknown }).FeedProbeModule;

  const app = (await NestFactory.create(AppModule as never, {
    logger: false,
    abortOnError: false,
  })) as {
    use: (...args: unknown[]) => unknown;
    listen: (port: number, host: string) => Promise<unknown>;
    getUrl: () => Promise<string>;
    close: () => Promise<void>;
  };
  installRequesterContext(app);
  // On 127.0.0.1 alone, where the check calls it. A port that is free on every address (`listen(0)`) can still be another
  // process's on 127.0.0.1, whose server then answers: a 404 for the guarded route, about once in 300 on a busy machine.
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();

  try {
    // ── negative: guarded route, no credentials → 401 ──
    const anon = await fetch(`${base}/probe/guarded`);
    if (anon.status !== 401) {
      fail(`guarded route without auth: expected 401, got ${await answerOf(anon)}`);
    }

    // ── positive: guarded route, with credentials → 200 + ambient userId ──
    const authed = await fetch(`${base}/probe/guarded`, {
      headers: { authorization: 'Bearer probe-token' },
    });
    if (authed.status !== 200) {
      fail(`guarded route with auth: expected 200, got ${await answerOf(authed)}`);
    }
    const body = (await authed.json()) as { userId?: string | null };
    if (body.userId !== 'probe-user') {
      fail(
        `guarded route with auth: principal did not propagate through the guard ` +
          `into ALS (expected userId 'probe-user', got ${JSON.stringify(body.userId)})`,
      );
    }

    // ── @Public escape hatch: reachable with no credentials → 200 ──
    const pub = await fetch(`${base}/probe/public`);
    if (pub.status !== 200) {
      fail(`@Public route without auth: expected 200, got ${await answerOf(pub)}`);
    }

    // ── an OAuth connect: refused in another browser, finished in the one that started it ──
    const connect = async (): Promise<{ state: string; cookie: string }> => {
      const res = await fetch(`${base}/auth/probe/connect`, {
        redirect: 'manual',
        headers: { authorization: 'Bearer probe-token' },
      });
      const state = new URL(res.headers.get('location') ?? 'http://none').searchParams.get('state');
      const cookie = res.headers.getSetCookie()[0]?.split(';')[0];
      if (res.status !== 302 || !state || !cookie) {
        fail(`connect: expected a redirect to the provider and a cookie, got ${res.status}`);
      }
      return { state, cookie };
    };
    const callback = (state: string, cookie?: string): Promise<Response> =>
      fetch(`${base}/auth/probe/callback?code=c1&state=${state}`, {
        redirect: 'manual',
        headers: cookie ? { cookie } : {},
      });

    const elsewhere = await callback((await connect()).state);
    if (elsewhere.status !== 403 || savedGrants.length !== 0) {
      fail(`callback in another browser: expected 403 and nothing saved, got ${elsewhere.status}, saved ${savedGrants.length}`);
    }
    const own = await connect();
    const finished = await callback(own.state, own.cookie);
    const [saved] = savedGrants;
    if (finished.status !== 302 || saved?.userId !== 'probe-user' || saved.accessToken !== 'token for c1') {
      fail(`callback in the browser that started it: expected 302 and the grant saved, got ${finished.status}, ${JSON.stringify(savedGrants)}`);
    }

    if (electric !== null) await verifyFeed(base, electric.asked);

    console.log(
      'auth boot OK (401 unauth · 200 authed+scoped · 200 public · OAuth connect: 403 in another browser, saved in its own)',
    );
  } finally {
    await app.close();
    await electric?.stop();
  }
}

main().catch((err) => {
  console.error('[auth-verify] unexpected error:', err);
  process.exit(1);
});
