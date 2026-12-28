import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createFileStore, FileStoreError, StoreUnavailableError } from '@pattern-stack/storage';
import { sendFile, type SendOptions } from '@pattern-stack/storage/http';
import { sendResponse } from '@pattern-stack/storage/http/node';
import { localStore } from '@pattern-stack/storage/local';
import { memoryStore } from '@pattern-stack/storage/memory';
import { newFolder } from './_folder.ts';
import { rawClient, SERVERS, until } from './_server.ts';

/**
 * Bun drops the length of a body that comes in pieces and sends it chunked, whatever the headers say (1.4.0 to 1.5.0). A
 * HEAD and a `content-range` still tell the size. `node:http` on Bun sends it.
 */
function saysLength(server: string, got: Response, length: number): void {
  const said = got.headers.get('content-length');
  if (server !== 'Bun.serve' || said !== null) assert.equal(said, String(length));
}

const TEXT = '0123456789abcdefghij';
const stores = { memory: memoryStore(), 'local folder': localStore({ folder: await newFolder() }) };

for (const [serverName, serve] of Object.entries(SERVERS)) {
  for (const [storeName, store] of Object.entries(stores)) {
    const on = (what: string) => `${serverName}, ${storeName}: ${what}`;
    const url = async (key: string, contentType: string, send?: SendOptions, body = TEXT) => {
      await store.put(key, Buffer.from(body), { contentType, overwrite: true });
      return serve({ store, key, ...(send && { send }) });
    };

    test(on('a whole file, and only its headers'), async () => {
      const at = await url('whole', 'image/png', { etag: 'abc' });
      const modified = (await store.head('whole'))?.modifiedAt.toUTCString();
      for (const method of ['GET', 'HEAD']) {
        const got = await fetch(at, { method });
        assert.equal(got.status, 200, method);
        const { headers } = got;
        if (method === 'HEAD') assert.equal(headers.get('content-length'), '20');
        else saysLength(serverName, got, 20);
        assert.equal(headers.get('content-type'), 'image/png');
        assert.equal(headers.get('accept-ranges'), 'bytes');
        assert.equal(headers.get('etag'), '"abc"');
        assert.equal(headers.get('last-modified'), modified);
        assert.equal(headers.get('cache-control'), 'private, no-cache');
        assert.equal(headers.get('x-content-type-options'), 'nosniff');
        assert.equal(headers.get('content-disposition'), 'inline');
        assert.equal(await got.text(), method === 'GET' ? TEXT : '');
      }
    });

    test(on('one range'), async () => {
      const at = await url('range', 'audio/mpeg');
      const cases: Record<string, [status: number, range: string | null, body: string | null]> = {
        // How Chrome and Safari begin, and how both jump.
        'bytes=0-': [206, 'bytes 0-19/20', TEXT],
        'bytes=0-1': [206, 'bytes 0-1/20', '01'],
        'bytes=5-': [206, 'bytes 5-19/20', TEXT.slice(5)],
        'bytes=5-7': [206, 'bytes 5-7/20', '567'],
        'bytes=19-19': [206, 'bytes 19-19/20', 'j'],
        'bytes=15-99999999999999999999999': [206, 'bytes 15-19/20', 'fghij'],
        'bytes=0-9007199254740991': [206, 'bytes 0-19/20', TEXT],
        'bytes=-3': [206, 'bytes 17-19/20', 'hij'],
        'bytes=-50': [206, 'bytes 0-19/20', TEXT],
        'bytes=20-': [416, 'bytes */20', null],
        'bytes=99999999999999999999999-': [416, 'bytes */20', null],
        'bytes=-0': [416, 'bytes */20', null],
        // Whole: several, one backwards, and what is no range.
        'bytes=0-1,5-6': [200, null, TEXT],
        'bytes=7-5': [200, null, TEXT],
        'bytes=-': [200, null, TEXT],
        'bytes=a-b': [200, null, TEXT],
        'lines=0-1': [200, null, TEXT],
      };
      for (const [range, [status, contentRange, body]] of Object.entries(cases)) {
        const got = await fetch(at, { headers: { range } });
        assert.equal(got.status, status, range);
        assert.equal(got.headers.get('content-range'), contentRange, range);
        const text = await got.text();
        if (body !== null) {
          assert.equal(text, body, range);
          saysLength(serverName, got, body.length);
        }
        assert.equal(/no-transform/.test(got.headers.get('cache-control') ?? ''), status === 206, range);
      }
      const head = await fetch(at, { method: 'HEAD', headers: { range: 'bytes=0-1' } });
      assert.deepEqual([head.status, head.headers.get('content-length')], [200, '20']);
    });

    test(on('an empty file, also when a range of it is asked for'), async () => {
      const at = await url('empty', 'audio/mpeg', undefined, '');
      for (const range of [undefined, 'bytes=0-', 'bytes=0-1']) {
        const got = await fetch(at, range ? { headers: { range } } : {});
        assert.deepEqual([got.status, await got.text()], [200, ''], range);
        saysLength(serverName, got, 0);
      }
    });

    test(on('a range only of the same content'), async () => {
      const at = await url('same', 'audio/mpeg', { etag: 'one' });
      const modified = (await store.head('same'))?.modifiedAt.toUTCString() ?? '';
      const statuses: Record<string, number> = {
        '"one"': 206,
        '"two"': 200,
        'W/"one"': 200,
        [modified]: 206,
        'Wed, 01 Jan 2025 00:00:00 GMT': 200,
        nonsense: 200,
      };
      for (const [ifRange, status] of Object.entries(statuses)) {
        const got = await fetch(at, { headers: { range: 'bytes=5-7', 'if-range': ifRange } });
        assert.equal(got.status, status, ifRange);
        assert.equal(await got.text(), status === 206 ? '567' : TEXT, ifRange);
      }
    });

    test(on('nothing again for a reader who has it'), async () => {
      const at = await url('kept', 'text/html', { etag: 'one', pages: 'sandboxed' });
      const modified = (await store.head('kept'))?.modifiedAt.toUTCString() ?? '';
      const cases: [headers: Record<string, string>, status: number][] = [
        [{ 'if-none-match': '"one"' }, 304],
        [{ 'if-none-match': '"zero", W/"one"' }, 304],
        [{ 'if-none-match': '*' }, 304],
        [{ 'if-none-match': '"two"' }, 200],
        [{ 'if-none-match': '"two"', 'if-modified-since': modified }, 200],
        [{ 'if-modified-since': modified }, 304],
        [{ 'if-modified-since': 'Wed, 01 Jan 2025 00:00:00 GMT' }, 200],
        [{ 'if-modified-since': 'nonsense' }, 200],
        [{ 'if-none-match': '"one"', range: 'bytes=0-1' }, 304],
      ];
      for (const [headers, status] of cases) {
        for (const method of ['GET', 'HEAD']) {
          const got = await fetch(at, { method, headers });
          assert.equal(got.status, status, `${method} ${JSON.stringify(headers)}`);
          assert.equal(got.headers.get('etag'), '"one"');
          assert.match(got.headers.get('content-security-policy') ?? '', /^sandbox /);
          await got.text();
        }
      }
    });
  }

  test(`${serverName}: a file that isn't there, and other methods`, async () => {
    const heard: unknown[] = [];
    const at = await serve({ store: stores.memory, key: 'secret-name', send: { onError: (error) => heard.push(error) } });
    for (const init of [{}, { method: 'HEAD' }, { headers: { range: 'bytes=0-' } }, { headers: { 'if-none-match': '*' } }]) {
      const got = await fetch(at, init);
      assert.equal(got.status, 404);
      assert.doesNotMatch(await got.text(), /secret-name/);
      assert.equal(got.headers.get('cache-control'), 'no-store');
    }
    assert.equal(heard.length, 4);
    assert.ok(heard.every((error) => error instanceof FileStoreError && error.code === 'file_not_found'));
    const posted = await fetch(at, { method: 'POST', body: 'x' });
    assert.deepEqual([posted.status, posted.headers.get('allow')], [405, 'GET, HEAD']);
  });

  test(`${serverName}: a store that fails in the middle breaks off, and the app hears why`, async () => {
    const heard: unknown[] = [];
    let reads = 0;
    const store = createFileStore({
      ...nothing,
      read: async (key) => ({
        facts: { key, size: 1_000_000, contentType: 'audio/mpeg', modifiedAt: new Date() },
        range: { offset: 0, length: 1_000_000 },
        source: {
          async read() {
            if (++reads > 2) throw new StoreUnavailableError('EIO');
            return new Uint8Array(1000);
          },
          async close() {},
        },
      }),
    });
    const at = await serve({ store, send: { onError: (error) => heard.push(error) } });
    const socket = await rawClient(at, ['GET / HTTP/1.1']);
    await new Promise((done) => socket.once('close', done));
    // Without the end of a chunked body, or short of its length: nobody takes it for whole.
    assert.ok(socket.got().length < 10_000);
    assert.doesNotMatch(socket.got(), /\r\n0\r\n\r\n$/);
    assert.doesNotMatch(socket.got(), /EIO/);
    assert.deepEqual(heard.map((error) => (error as StoreUnavailableError).reason), ['EIO']);
  });
}

const nothing = {
  write: async () => {},
  read: async () => null,
  head: async () => null,
  delete: async () => {},
  list: async () => ({ files: [], next: null, passedOver: { count: 0, names: [] } }),
};

test('the answer itself says how long it is', async () => {
  assert.equal((await headersFor('image/png')).get('content-length'), '20');
});

async function headersFor(contentType: string, options?: SendOptions): Promise<Headers> {
  await stores.memory.put('typed', Buffer.from(TEXT), { contentType, overwrite: true });
  return (await sendFile(stores.memory, 'typed', new Request('http://localhost/'), options)).headers;
}

test('what a browser shows and what it saves', async () => {
  const shown = ['image/png', 'image/jpeg', 'image/webp', 'audio/mpeg', 'audio/mp4', 'video/mp4', 'video/quicktime', 'text/plain', 'application/pdf'];
  const saved = [
    'text/html', 'TEXT/HTML', 'text/html; charset=utf-8', 'application/xhtml+xml', 'image/svg+xml', 'text/xml', 'application/xml',
    'application/rss+xml', 'image/anything', 'video/x+xml', 'text/css', 'text/javascript', 'multipart/x-mixed-replace', 'application/octet-stream', 'text/plainer',
  ];
  for (const type of shown) assert.equal((await headersFor(type)).get('content-disposition'), 'inline', type);
  for (const type of saved) {
    const headers = await headersFor(type);
    assert.equal(headers.get('content-disposition'), 'attachment', type);
    assert.equal(headers.get('content-security-policy'), 'sandbox', type);
  }
  assert.equal((await headersFor('image/png', { download: true })).get('content-disposition'), 'attachment');
});

test('pages are shown only when the app says so, and shut in', async () => {
  for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml']) {
    const headers = await headersFor(type, { pages: 'sandboxed' });
    assert.equal(headers.get('content-disposition'), 'inline');
    // Word for word, because `test:browser` proved these words, and one more could undo them.
    assert.equal(
      headers.get('content-security-policy'),
      'sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox; ' +
        "default-src 'unsafe-inline' 'unsafe-eval' data: blob:; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; form-action 'none'",
    );
    const open = await headersFor(type, { pages: 'with-the-rights-of-this-address' });
    assert.deepEqual([open.get('content-disposition'), open.get('content-security-policy')], ['inline', null]);
  }
  // The option is about pages, and lets nothing else through.
  assert.equal((await headersFor('text/xml', { pages: 'sandboxed' })).get('content-disposition'), 'attachment');
});

test('a page may load from the hosts the app names, and from no other', async () => {
  const pagesMayLoadFrom = ['https://cdn.example.com', 'https://fonts.example.com:8443', 'http://localhost:3000'];
  const policy = (await headersFor('text/html', { pages: 'sandboxed', pagesMayLoadFrom })).get('content-security-policy');
  const hosts = 'https://cdn.example.com https://fonts.example.com:8443 http://localhost:3000';
  const loads = `default-src 'unsafe-inline' 'unsafe-eval' data: blob: ${hosts}; script-src 'unsafe-inline' 'unsafe-eval' blob: ${hosts}`;
  assert.ok(policy?.endsWith(`; ${loads}; worker-src blob:; form-action 'none'`), policy ?? 'none');
  const refused = [
    '*', 'https://*', 'https://*.example.com', 'https:', "'self'", "'none'", 'cdn.example.com', 'http://cdn.example.com', 'https://cdn.example.com/',
    'https://cdn.example.com/lib', 'https://a.com https://b.com', 'https://a.com;', 'https://a.com,b', 'https://a@b.com', 'data:', '', 'https://a.com\n',
  ];
  const asked: string[] = [];
  const store = { ...stores.memory, get: async (key: string) => stores.memory.get(asked[asked.push(key) - 1] ?? key) };
  for (const origin of refused) {
    const options: SendOptions = { pages: 'sandboxed', pagesMayLoadFrom: ['https://cdn.example.com', origin] };
    await assert.rejects(sendFile(store, 'typed', new Request('http://localhost/'), options), { code: 'bad_option' }, origin);
  }
  assert.deepEqual(asked, []);
});

test("a type can't smuggle in a second one", async () => {
  const types: Record<string, string> = {
    'image/png;a,text/html': 'image/png',
    'image/png; a="b", text/html': 'image/png',
    'text/plain; charset=utf-8,text/html': 'text/plain',
    'text/plain;charset=UTF-8': 'text/plain; charset=UTF-8',
    'text/html; charset="utf-8"; x=y': 'text/html; charset=utf-8',
    'text/javascript': 'application/octet-stream',
    'application/x-javascript; charset=utf-8': 'application/octet-stream',
  };
  for (const [kept, sent] of Object.entries(types)) assert.equal((await headersFor(kept)).get('content-type'), sent, kept);
});

test('a name to save it under, with any letters', async () => {
  const names: Record<string, string> = {
    'report.pdf': `filename="report.pdf"; filename*=UTF-8''report.pdf`,
    'Größe "neu" 100%.pdf': `filename="Gr__e _neu_ 100_.pdf"; filename*=UTF-8''Gr%C3%B6%C3%9Fe%20%22neu%22%20100%25.pdf`,
    "日本 (it's).png": `filename="__ (it's).png"; filename*=UTF-8''%E6%97%A5%E6%9C%AC%20%28it%27s%29.png`,
    '../../etc/a\r\nset-cookie: b': `filename=".._.._etc_a__set-cookie: b"; filename*=UTF-8''.._.._etc_a__set-cookie%3A%20b`,
    // A sign that turns the letters after it around, so that `gnp.exe` reads `exe.png`; and half a character.
    'a\u202egnp.exe\ud800': `filename="a_gnp.exe_"; filename*=UTF-8''a_gnp.exe%EF%BF%BD`,
  };
  for (const [fileName, says] of Object.entries(names)) {
    assert.equal((await headersFor('image/png', { fileName })).get('content-disposition'), `inline; ${says}`);
  }
});

test("a mistake in the app's options is thrown, not sent", async () => {
  for (const etag of ['', '"quoted"', 'two words', 'ä']) await assert.rejects(headersFor('image/png', { etag }), { code: 'bad_option' });
});

test('a file written over between the look and the opening is sent whole, never a wrong part', async () => {
  const store = memoryStore();
  await store.put('a', Buffer.from('old content'));
  const racing = { ...store, head: async (key: string) => {
    const facts = await store.head(key);
    await store.put(key, Buffer.from('new, and longer'), { overwrite: true });
    return facts;
  } };
  const got = await sendFile(racing, 'a', new Request('http://localhost/', { headers: { range: 'bytes=-3' } }));
  assert.deepEqual([got.status, await got.text()], [200, 'new, and longer']);
});

test('an answer that nobody begins to take closes its file, long before a reader would be given up', async () => {
  let closed = false;
  const store = createFileStore({
    ...nothing,
    read: async (key) => ({
      facts: { key, size: 5, contentType: 'text/plain', modifiedAt: new Date() },
      range: { offset: 0, length: 5 },
      source: { read: async () => new Uint8Array(5), close: async () => void (closed = true) },
    }),
  });
  await sendFile(store, 'a', new Request('http://localhost/'));
  await until('the file is closed', () => closed, 12_000);
});

test('a store that fails to close the file of a reader who left is heard', async () => {
  const heard: unknown[] = [];
  const store = createFileStore({
    ...nothing,
    read: async (key) => ({
      facts: { key, size: 5, contentType: 'text/plain', modifiedAt: new Date() },
      range: { offset: 0, length: 5 },
      source: { read: async () => new Uint8Array(1), close: () => Promise.reject(Object.assign(new Error('x'), { code: 'EIO' })) },
    }),
  });
  const got = await sendFile(store, 'a', new Request('http://localhost/'), { onError: (error) => heard.push(error) });
  await got.body?.cancel();
  assert.deepEqual(heard.map((error) => (error as StoreUnavailableError).reason), ['EIO']);
});

test("over Node's response, every cookie of an answer goes out", async () => {
  const headers: [string, string][] = [['set-cookie', 'a=1'], ['x-one', '1'], ['set-cookie', 'b=2']];
  const server = createServer((_, response) => void sendResponse(new Response('x', { headers }), response));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const got = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    assert.deepEqual([got.headers.getSetCookie(), got.headers.get('x-one'), await got.text()], [['a=1', 'b=2'], '1', 'x']);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
