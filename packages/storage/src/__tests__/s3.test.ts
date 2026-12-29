/** What the S3 adapter does with answers no well store gives. The real stores have their own run: `test:stores`. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, writeFile } from 'node:fs/promises';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BadSettingsError, FileExistsError, type FileStore, StoreUnavailableError } from '@pattern-stack/storage';
import { type S3Limits, s3Store } from '@pattern-stack/storage/s3';
import { newFolder } from './_folder.ts';

const SECRETS = { bucket: 'hush-bucket', accessKeyId: 'hush-key-id', secretAccessKey: 'hush-secret' };
/** Uploads have hardly longer than the rest, so that a test which waits for a limit is soon over. */
const LIMITS = { answerWithin: 900, completeWithin: 900, slowestUpload: 100 * 1024 * 1024 };
const DATE = 'Wed, 01 Jan 2025 00:00:00 GMT';

interface Answer {
  status: number;
  headers?: Record<string, string | number>;
  body?: string;
}

/** A store that answers each request, named as `GET /path?query`, as the test says; `null` is no answer at all. */
async function answering(answer: (request: string) => Answer | null): Promise<{ store: FileStore; asked: string[] }> {
  const asked: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket.on('error', () => {}));
    let got = '';
    let answered = false;
    socket.on('data', (part) => {
      got += part.toString('latin1');
      const end = got.indexOf('\r\n\r\n');
      const length = Number(/^content-length: (\d+)/im.exec(got)?.[1] ?? 0);
      if (answered || end < 0 || got.length < end + 4 + length) return;
      answered = true;
      const [method, path] = got.split(' ', 2);
      const request = `${method} ${path?.replace(`/${SECRETS.bucket}`, '')}`;
      asked.push(request);
      const given = answer(request);
      if (!given) return;
      const { status, headers = {}, body = '' } = given;
      const all = { 'content-length': Buffer.byteLength(body), connection: 'close', ...headers };
      const lines = Object.entries(all).map(([name, value]) => `${name}: ${value}\r\n`);
      socket.end(`HTTP/1.1 ${status} Whatever\r\n${lines.join('')}\r\n${body}`);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { store: await storeAt((server.address() as AddressInfo).port), asked };
}

const storeAt = (port: number, limits: Partial<S3Limits> = LIMITS) =>
  s3Store({ ...SECRETS, region: 'us-east-1', endpoint: `http://127.0.0.1:${port}`, pathStyle: true }, limits);

const refusing = (status: number, code: string): Answer => ({
  status,
  headers: { 'content-type': 'application/xml' },
  body: `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${SECRETS.bucket} ${SECRETS.accessKeyId}</Message></Error>`,
});
const aFile = (headers: Answer['headers'] = {}): Answer => ({ status: 200, headers: { 'last-modified': DATE, etag: '"e"', ...headers } });

const calls = (store: FileStore): Record<string, () => Promise<unknown>> => ({
  put: () => store.put('a', new Uint8Array(3)),
  'put, writing over': () => store.put('a', new Uint8Array(3), { overwrite: true }),
  'put, in parts': () => store.put('a', new Uint8Array(6 * 1024 * 1024)),
  'put, in parts, writing over': () => store.put('a', new Uint8Array(6 * 1024 * 1024), { overwrite: true }),
  get: () => store.get('a'),
  head: () => store.head('a'),
  delete: () => store.delete('a'),
  list: () => store.list(),
});

async function unavailable(work: Promise<unknown>, reason: RegExp, what = 'it'): Promise<void> {
  await assert.rejects(work, (error) => {
    assert.ok(error instanceof StoreUnavailableError, `${what}: ${String(error)}`);
    assert.match(error.reason, reason, what);
    const said = Object.getOwnPropertyNames(error).map((name) => `${name}: ${String(Reflect.get(error, name))}`).join('\n');
    assert.doesNotMatch(said, /hush|127\.0\.0\.1/, what);
    return true;
  });
}

test('without the client, opening an S3 store says what to install, and the others open', async () => {
  const folder = await newFolder();
  // The package as an app gets it, where no `node_modules` lies above it.
  const entry = fileURLToPath(import.meta.resolve('@pattern-stack/storage'));
  await cp(join(entry, '..'), join(folder, 'package'), { recursive: true });
  await writeFile(join(folder, 'package.json'), '{"type":"module"}');
  await writeFile(
    join(folder, 'app.js'),
    `import { openStore } from './package/${entry.endsWith('.ts') ? 'index.ts' : 'index.js'}';
     await openStore({ backend: 'memory' });
     const settings = { backend: 's3', bucket: 'b', region: 'r', accessKeyId: 'k', secretAccessKey: 's' };
     await openStore(settings).catch((error) => console.log(error.code, error.message));`,
  );
  // Bun would otherwise fetch what is missing by itself.
  const flags = 'bun' in process.versions ? ['--no-install'] : [];
  const { stdout } = await promisify(execFile)(process.execPath, [...flags, join(folder, 'app.js')], { cwd: folder });
  assert.match(stdout, /^bad_settings .*needs the package '@aws-sdk\/client-s3'/);
});

test("an 'endpoint' that is no plain address is refused, and not said", async () => {
  for (const endpoint of ['hush', 'ftp://hush', 'https://user:hush@files.example.com', 'http://files.example.com/?hush=1']) {
    await assert.rejects(s3Store({ ...SECRETS, region: 'r', endpoint }), (error) => {
      assert.ok(error instanceof BadSettingsError);
      assert.match(error.message, /'endpoint'/);
      assert.doesNotMatch(error.message, /hush/);
      return true;
    });
  }
});

test('a store that is down', async () => {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  const store = await storeAt(port);
  await Promise.all(Object.entries(calls(store)).map(([what, call]) => unavailable(call(), /^ECONNREFUSED$/, what)));
});

test('a store that takes the connection and never answers', async () => {
  const { store } = await answering(() => null);
  const start = Date.now();
  await Promise.all(Object.entries(calls(store)).map(([what, call]) => unavailable(call(), /^it did not answer in time$/, what)));
  assert.ok(Date.now() - start < 6000, `it took ${Date.now() - start} ms`);
});

test('a slow upload that moves is not cut off, whole or in parts, and one that stands still is', async () => {
  const MB = 1024 * 1024;
  const RATE = 4 * MB;
  let tries = 0;
  // Reads each request at that rate, then answers.
  const slow = createServer((socket) => {
    let head = '';
    let total = Number.POSITIVE_INFINITY;
    let got = 0;
    const began = Date.now();
    after(() => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', (part) => {
      if (total === Number.POSITIVE_INFINITY) {
        head += part.toString('latin1');
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        total = end + 4 + Number(/^content-length: (\d+)/im.exec(head)?.[1] ?? 0);
        if (head.startsWith('PUT')) tries++;
        got = head.length;
      } else {
        got += part.length;
      }
      if (got >= total) {
        const xml = '<?xml version="1.0"?><R><UploadId>U</UploadId><ETag>"e"</ETag></R>';
        socket.end(`HTTP/1.1 200 OK\r\netag: "e"\r\nconnection: close\r\ncontent-length: ${xml.length}\r\n\r\n${xml}`);
        return;
      }
      socket.pause();
      setTimeout(() => socket.resume(), Math.max(0, (got / RATE) * 1000 - (Date.now() - began)));
    });
  });
  await new Promise<void>((done) => slow.listen(0, '127.0.0.1', done));
  after(() => slow.close());
  // 300 ms for a try, and 5 MB take 1250.
  const store = await storeAt((slow.address() as AddressInfo).port, { answerWithin: 900, completeWithin: 900, slowestUpload: 2 * MB });
  await store.put('whole', new Uint8Array(5 * MB), { overwrite: true });
  assert.equal(tries, 1, 'one try was enough');
  tries = 0;
  await store.put('parts', new Uint8Array(6 * MB), { overwrite: true });
  assert.equal(tries, 2, 'one try for each part');

  const still = createServer((socket) => void socket.on('error', () => {}).pause());
  await new Promise<void>((done) => still.listen(0, '127.0.0.1', done));
  after(() => still.close());
  const began = Date.now();
  await unavailable((await storeAt((still.address() as AddressInfo).port, { ...LIMITS, slowestUpload: 10 * MB })).put('a', new Uint8Array(5 * MB)), /^it did not answer in time$/);
  assert.ok(Date.now() - began < 6000, `it took ${Date.now() - began} ms`);
});

test('something that is no S3 store', async () => {
  const page = { headers: { 'content-type': 'text/html' }, body: '<html><p>hush, 127.0.0.1' };
  for (const status of [200, 302, 404, 500]) {
    const { store } = await answering(() => ({ status, ...page }));
    for (const what of ['get', 'list', 'put, in parts', 'put, in parts, writing over']) {
      await unavailable(calls(store)[what]?.() ?? Promise.resolve(), /./, `${what}, ${status}`);
    }
  }
});

test('a bucket that is not there is an error, not an empty store', async () => {
  const { store } = await answering((request) => (request.startsWith('HEAD') ? { status: 404 } : refusing(404, 'NoSuchBucket')));
  for (const [what, call] of Object.entries(calls(store))) await unavailable(call(), /^NoSuchBucket$/, what);
});

test('a write refused because of another at the same time (409) is tried again', async () => {
  let refusals = 2;
  const { store, asked } = await answering(() => (refusals-- > 0 ? refusing(409, 'ConditionalRequestConflict') : aFile()));
  await store.put('a', new Uint8Array(3));
  assert.equal(asked.length, 3);
});

test('and when it stays refused, what is there decides', async () => {
  for (const there of [true, false]) {
    const { store } = await answering((request) => {
      if (request.startsWith('PUT')) return refusing(409, 'ConditionalRequestConflict');
      return there || request === 'HEAD /' ? aFile() : { status: 404 };
    });
    const put = store.put('a', new Uint8Array(3));
    if (there) await assert.rejects(put, FileExistsError);
    else await unavailable(put, /^ConditionalRequestConflict$/);
  }
});

test('a file that breaks off, and another range than asked for, are errors and not wrong bytes', async () => {
  const short = await answering(() => ({ ...aFile({ 'content-length': 10, 'content-range': 'bytes 0-9/10' }), status: 206, body: 'half' }));
  await unavailable(new Response((await short.store.get('a')).body).text(), /./);
  const whole = await answering(() => ({ ...aFile(), body: '0123456789' }));
  await unavailable(whole.store.get('a', { range: { offset: 5 } }), /another range/);
});

test('a page of nothing but files that are not ours is passed over', async () => {
  const page = (more: boolean, ...keys: string[]): Answer => ({
    status: 200,
    body: `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? '<NextContinuationToken>T</NextContinuationToken>' : ''}${keys
      .map((key) => `<Contents><Key>${key}</Key><Size>1</Size><LastModified>2025-01-01T00:00:00.000Z</LastModified></Contents>`)
      .join('')}</ListBucketResult>`,
  });
  const { store, asked } = await answering((request) => (request.includes('continuation-token=T') ? page(false, 'b') : page(true, 'a a', 'a/')));
  const { files, next, passedOver } = await store.list();
  assert.deepEqual([files.map(({ key }) => key), next, asked.length], [['b'], null, 2]);
  assert.deepEqual(passedOver, { count: 2, names: ['a a', 'a/'] });
});
