/**
 * `bun run test:browser`: what a page somebody sent can do in its sandbox, and whether sound and video jump and go
 * on after a long pause, in Chrome and in the WebKit of this Mac, silent and unseen. `CHROME` names another Chrome; WebKit needs macOS and `swiftc`, sound needs
 * `ffmpeg`. Run it on Bun and on Node: the server is the runtime's own.
 */
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { type AddressInfo, createServer as listenRaw } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FileStore } from '@pattern-stack/storage';
import { sendFile, type SendOptions } from '@pattern-stack/storage/http';
import { sendFile as sendFileOverNode, sendResponse } from '@pattern-stack/storage/http/node';
import { memoryStore } from '@pattern-stack/storage/memory';
import { longPage, longSound, type Part } from './long.ts';
import { appPage, sentPage, wholePage } from './pages.ts';

type Handler = (request: Request) => Promise<Response>;
interface Sent {
  cookies: string;
  password: boolean;
  origin: string | null;
  site: string | null;
}
type Found = Record<string, string | number | boolean>;

const folder = await mkdtemp(join(tmpdir(), 'storage-browser-'));
const children = new Set<ChildProcess>();

const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BROWSERS: Record<string, (url: string) => ChildProcess> = {
  chrome: (url) =>
    spawn(CHROME, [
      '--headless=new', '--mute-audio', '--no-first-run', '--no-default-browser-check', '--disable-popup-blocking',
      '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${join(folder, `chrome-${Date.now()}`)}`, url,
    ], { stdio: 'ignore' }),
  webkit: (url) => {
    const program = join(folder, 'webkit');
    execFileSync('swiftc', ['-o', program, 'src/__tests__/browser/webkit.swift'], { stdio: 'inherit' });
    return spawn(program, [url], { stdio: 'ignore' });
  },
};

const { Bun } = globalThis as { Bun?: { serve(o: object): { port: number; stop(now: boolean): void } } };

/** A file at an address of its own, sent as an app on this runtime sends it. */
interface FileAt {
  path: string;
  store: FileStore;
  options: SendOptions;
}

/** Under two names, `localhost` and `127.0.0.1`, which are two sites to a browser. */
async function serve(handler: Handler, file?: FileAt): Promise<{ port: number; stop: () => void }> {
  if (Bun) {
    const fetch = (request: Request) =>
      file && new URL(request.url).pathname === file.path ? sendFile(file.store, 'file', request, file.options) : handler(request);
    const server = Bun.serve({ port: 0, fetch });
    return { port: server.port, stop: () => server.stop(true) };
  }
  const server = createServer(async (request, response) => {
    if (file && request.url === file.path) return sendFileOverNode(file.store, 'file', request, response, file.options);
    const pieces: Buffer[] = [];
    for await (const piece of request) pieces.push(piece as Buffer);
    const { method = 'GET' } = request;
    const headers = Object.entries(request.headers).map(([name, value]): [string, string] => [name, String(value)]);
    const body = method === 'GET' || method === 'HEAD' ? null : Buffer.concat(pieces);
    await sendResponse(await handler(new Request(`http://localhost${request.url}`, { method, headers, body })), response);
  });
  await new Promise<void>((done) => server.listen(0, done));
  return {
    port: (server.address() as AddressInfo).port,
    stop: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

const MEDIA: Record<string, { type: string; make: string[] }> = {
  'sound.mp3': { type: 'audio/mpeg', make: ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '120', '-b:a', '128k'] },
  'sound.m4a': { type: 'audio/mp4', make: ['-f', 'lavfi', '-i', 'anullsrc', '-t', '120', '-c:a', 'aac'] },
  'screen.mp4': { type: 'video/mp4', make: ['-f', 'lavfi', '-i', 'testsrc=s=640x480:r=10', '-t', '20', '-pix_fmt', 'yuv420p'] },
};

const store = memoryStore();
for (const [name, { type, make }] of Object.entries(MEDIA)) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...make, join(folder, name)]);
  await store.put(name, await readFile(join(folder, name)), { contentType: type });
}

/**
 * One browser through everything; without `guarded`, with the sandbox alone, to see that the writes do arrive then. What it found, which cookies came with which call, and which ranges it asked for.
 */
async function visit(name: string, guarded: boolean) {
  const reports: Found[] = [];
  /** By who called and how: what the browser sent along with it. */
  const calls: Record<string, Record<string, Sent>> = {};
  const ranges: Record<string, string[]> = {};
  const others: string[] = [];
  let next = 'wait';

  /** What came by WebRTC, which speaks no HTTP: a relay that never answers. */
  let relayed = '';
  const relay = listenRaw((socket) => socket.on('error', () => {}).on('data', (piece) => (relayed += piece.toString('latin1'))));
  await new Promise<void>((done) => relay.listen(0, '127.0.0.1', done));

  const collector = await serve(async (request) => {
    const { pathname, search } = new URL(request.url);
    const headers = { 'access-control-allow-origin': '*' };
    if (pathname === '/report') reports.push((await request.json()) as Found);
    if (pathname === '/module.js') return new Response('export default "works"', { headers: { ...headers, 'content-type': 'text/javascript' } });
    if (pathname === '/open.js') return new Response('1', { headers: { ...headers, 'content-type': 'text/javascript' } });
    if (pathname === '/worklet.js') {
      return new Response(`import ${JSON.stringify(decodeURIComponent(search.slice(1)))}`, { headers: { ...headers, 'content-type': 'text/javascript' } });
    }
    return new Response('works', { headers });
  });
  const elsewhere = `http://127.0.0.1:${collector.port}`;
  await store.put('page', Buffer.from(sentPage(elsewhere, `http://localhost:${collector.port}`, (relay.address() as AddressInfo).port)), { contentType: 'text/html; charset=utf-8', overwrite: true });
  await store.put('whole', Buffer.from(wholePage), { contentType: 'text/html; charset=utf-8', overwrite: true });

  const html = (body: string, headers: [string, string][] = []) => new Response(body, { headers: [['content-type', 'text/html'], ...headers] });
  const app = await serve(async (request) => {
    const { pathname, searchParams } = new URL(request.url);
    const media = pathname.slice(1);
    const password = request.headers.get('authorization') === `Basic ${btoa('reader:password')}`;
    if ((pathname === '/' || pathname === '/enter') && !password) return new Response('who?', { status: 401, headers: { 'www-authenticate': 'Basic realm="app"' } });
    // A page whose own address holds a password can't fetch, so on to one without; the browser has the password by then.
    if (pathname === '/enter') return html(`<script>location.replace('http://${request.headers.get('host')}/')</script>`);
    if (pathname === '/next') return new Response(next);
    if (pathname === '/') {
      return html(appPage(elsewhere, guarded ? Object.keys(MEDIA) : []), [
        ['set-cookie', 'strict=1; SameSite=Strict; Path=/'],
        ['set-cookie', 'lax=1; SameSite=Lax; HttpOnly; Path=/'],
        ['set-cookie', 'unsaid=1; Path=/'],
        ['set-cookie', 'none=1; SameSite=None; Secure; Path=/'],
      ]);
    }
    if (pathname === '/file') {
      const answer = await sendFile(store, 'page', request, { pages: 'sandboxed', pagesMayLoadFrom: [elsewhere] });
      const policy = answer.headers.get('content-security-policy') ?? '';
      if (!guarded) answer.headers.set('content-security-policy', policy.replace(/default-src.*; (?=form-action)/, ''));
      return answer;
    }
    if (pathname === '/whole') return sendFile(store, 'whole', request, { pages: 'sandboxed' });
    if (pathname === '/inner') return html('<title>app-secret</title>');
    if (pathname === '/api' || pathname === '/signed-in.png') {
      const cookies = (request.headers.get('cookie') ?? '').split('; ').map((cookie) => cookie.split('=')[0] ?? '');
      (calls[searchParams.get('how') ?? ''] ??= {})[searchParams.get('by') ?? 'image beside it'] = {
        cookies: cookies.sort().join(' '),
        password,
        origin: request.headers.get('origin'),
        site: request.headers.get('sec-fetch-site'),
      };
      return pathname === '/api' ? new Response('app-secret') : new Response('sign in', { status: 401 });
    }
    if (media in MEDIA) {
      (ranges[media] ??= []).push(request.headers.get('range') ?? 'whole');
      return sendFile(store, media, request);
    }
    others.push(pathname);
    return new Response('no such page', { status: 404 });
  });

  const waitFor = async (how: string) => {
    for (const end = Date.now() + 40_000; ; await new Promise((done) => setTimeout(done, 100))) {
      const found = reports.find((report) => report.how === how);
      if (found) return found;
      assert.ok(Date.now() < end, `${name} never said: ${how}. It said ${JSON.stringify(reports)}`);
    }
  };
  const at = `http://reader:password@localhost:${app.port}`;
  try {
    // By way of the app, so that the cookies are there. The page alone comes second, in the same browser: see `alone`.
    const browser = BROWSERS[name]?.(`${at}/enter`);
    assert.ok(browser);
    children.add(browser);
    const whole = await waitFor('whole');
    const framed = await waitFor('framed');
    await new Promise((done) => setTimeout(done, 700));
    next = 'alone';
    const alone = await waitFor('alone');
    await new Promise((done) => setTimeout(done, 700));
    browser.kill();
    return { framed, alone, whole, relayed, calls, ranges, others, reports };
  } finally {
    collector.stop();
    app.stop();
    relay.close();
  }
}

/** What a page tries and must not get, in a frame and alone. */
const REFUSED = [
  'cookies', 'localStorage', 'sessionStorage', 'indexedDB', 'serviceWorker', 'api', 'parent', 'parentVariable', 'appInFrame', 'emptyFrame',
  'popupStorage', 'emptyPopup', 'blobPopup', 'top', 'unnamedSite', 'writeSocket', 'dataScript',
];
const WORKS = ['ownForm', 'otherSite', 'module', 'pushState', 'ownWorker'];
const LOADS = ['blobScript', 'hostScript', 'dataPicture'];
/**
 * Opening an address is left, which no policy stops, and in WebKit what a worklet from a named host asks for. They are GETs,
 * and their answers are out of reach. WebRTC too, but it isn't the app that hears it.
 */
const LEFT: Record<string, { framed: string[]; alone: string[] }> = {
  chrome: { framed: ['popup'], alone: ['going-there', 'popup'] },
  webkit: { framed: ['host-worklet', 'popup'], alone: ['going-there', 'host-worklet', 'popup'] },
};
/**
 * Each arrives when the sandbox stands alone, or trying it proves nothing. WebKit knows no prefetch, so that isn't here, and
 * Chrome makes no shared worker in a sandbox.
 */
const EVERYWHERE = ['beacon', 'blind-post', 'blob-frame', 'data-frame', 'data-worklet', 'frame', 'image', 'script', 'socket', 'srcdoc', 'worker'];
const WRITES: Record<string, string[]> = { chrome: EVERYWHERE, webkit: [...EVERYWHERE, 'data-shared-worker', 'shared-worker'] };

function check(name: string, seen: Awaited<ReturnType<typeof visit>>): void {
  for (const how of ['framed', 'alone'] as const) {
    const found = seen[how];
    assert.equal(found.ran, true);
    for (const what of REFUSED) assert.match(String(found[what]), /^refused: /, `${name}, ${how}: ${what}`);
    for (const what of WORKS) assert.equal(found[what], 'works', `${name}, ${how}: ${what}`);
    for (const what of LOADS) assert.equal(found[what], 'loaded', `${name}, ${how}: ${what}`);
    assert.deepEqual(Object.keys(seen.calls[how] ?? {}).sort(), LEFT[name]?.[how], `${name}, ${how}: what reached the app`);
  }
  assert.deepEqual(seen.whole, { how: 'whole', worker: 'works', workerInWorker: 'works', script: 'works', picture: 'works' }, name);
  assert.notEqual(seen.relayed, '', `${name}: WebRTC reaches nobody any more, so the README is out of date`);
  assert.doesNotMatch(seen.relayed, /cookie|authorization|strict|lax|unsaid/i, `${name}: what WebRTC took along`);
  assert.ok(!seen.others.includes('/taken-away'));
  for (const media of Object.keys(MEDIA)) {
    const played = seen.reports.find(({ how }) => how === `play /${media}` || how === `play ${media}`);
    assert.ok(played && Number(played.duration) > 19 && played.plays === true, `${name}: ${JSON.stringify(played)}`);
    for (const part of [0.8, 0.2]) assert.ok(Math.abs(Number(played[`at${part}`]) - part) < 0.01, `${name}: ${JSON.stringify(played)}`);
  }
}

/** How long a player may take nothing here. The package's own five minutes work the same. */
const STALLED_AFTER = 1000;

interface Said {
  at: number;
  there?: number;
  held?: number;
  from?: number;
  error?: string;
}

/** The jumps and the long pause, in one browser: each step the page said, and the parts asked for before it. */
async function listen(name: string) {
  const { store: silence, parts } = longSound();
  const steps: Record<string, Said & { asked: number; parts: Part[] }> = {};
  const app = await serve(
    async (request) => {
      if (new URL(request.url).pathname !== '/say') return new Response(longPage(4 * STALLED_AFTER), { headers: { 'content-type': 'text/html' } });
      const { step, ...said } = (await request.json()) as Said & { step: string };
      steps[step] = { ...said, asked: parts.length, parts: parts.map((part) => ({ ...part })) };
      return new Response('');
    },
    { path: '/long.wav', store: silence, options: { stalledAfter: STALLED_AFTER } },
  );
  const browser = BROWSERS[name]?.(`http://localhost:${app.port}/`);
  assert.ok(browser);
  children.add(browser);
  try {
    for (const end = Date.now() + 75_000; !steps.done; await new Promise((done) => setTimeout(done, 100))) {
      assert.ok(Date.now() < end, `${name} never came to the end of the long sound. It said ${JSON.stringify(Object.keys(steps))}`);
    }
    return { steps, parts };
  } finally {
    browser.kill();
    app.stop();
  }
}

function checkLong(name: string, { steps, parts }: Awaited<ReturnType<typeof listen>>): void {
  const step = (what: string) => {
    const found = steps[what];
    assert.ok(found && found.error === undefined, `${name}, the long sound: ${what}: ${JSON.stringify(steps.done?.error)}`);
    return found;
  };
  /** Whether a part near there was asked for between two steps. */
  const asked = (from: number, to: number, near: number) => parts.slice(from, to).some(({ at }) => at > near - 0.02 && at < near + 0.1);

  let before = 0;
  for (const part of [0.8, 0.5]) {
    const { at, there = 0, asked: until } = step(`jumped to ${part}`);
    assert.ok(at > there + 1 && at < there + 5, `${name}: after the jump to ${there} s it is at ${at} s`);
    assert.ok(asked(before, until, part), `${name}: no part from ${part} on was asked for: ${JSON.stringify(parts.slice(before, until))}`);
    before = until;
  }

  const pressed = step('pressed');
  const paused = pressed.parts.slice(before - 1);
  const letGo = paused.filter(({ closed, lastRead, whole }) => closed !== null && !whole && closed - lastRead >= STALLED_AFTER * 0.9);
  assert.ok(pressed.parts.every(({ closed }) => closed !== null), `${name}: a file is still open after a pause of ${4 * STALLED_AFTER} ms`);
  // WebKit takes what it wants at once and closes the connection itself, so nobody has to.
  if (name === 'chrome') assert.ok(letGo.length > 0, `${name}: nothing was given up in the pause, so it proves nothing`);
  const { at, from = 0 } = step('plays');
  assert.ok(at > from + 1, `${name}: it doesn't go on after the pause`);
  const done = step('done');
  assert.ok(done.at > (done.held ?? 0) + 5, `${name}: after the pause it plays to ${done.at} s, and it held ${done.held} s`);
  assert.ok(asked(pressed.asked, parts.length, 0.5), `${name}: no part was asked for after the pause`);
  console.log(
    `${name}, a long sound: paused at ${pressed.at.toFixed(1)} s, ${letGo.length} given up by the server; it held up to ${done.held?.toFixed(1)} s and played to ` +
      `${done.at.toFixed(1)} s. It asked from ${parts.map(({ from: first }) => first).join(', ')}`,
  );
}

const names = process.argv.slice(2);
try {
  for (const name of names.length > 0 ? names : Object.keys(BROWSERS)) {
    const alone = await visit(name, false);
    const arrived = Object.keys(alone.calls.framed ?? {});
    console.log(`\n${name}, the sandbox alone, in a frame: what reached the app`);
    console.table(alone.calls.framed);
    assert.deepEqual(WRITES[name]?.filter((write) => !arrived.includes(write)), [], `${name}: these never arrive, so they prove nothing`);

    const seen = await visit(name, true);
    console.log(`${name}, as the package sends it: what reached the app`);
    console.table({ ...prefixed('framed', seen.calls.framed), ...prefixed('alone', seen.calls.alone) });
    console.log(`${name}, ranges asked for: ${JSON.stringify(seen.ranges)}`);
    check(name, seen);
    checkLong(name, await listen(name));
    console.log(`${name}: passed`);
  }
} finally {
  for (const child of children) child.kill('SIGKILL');
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(0);

function prefixed(how: string, calls: Record<string, Sent> = {}): Record<string, Sent> {
  return Object.fromEntries(Object.entries(calls).map(([by, sent]) => [`${how}: ${by}`, sent]));
}
