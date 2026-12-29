import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createFileStore, type FileStore, FileStoreError } from '@pattern-stack/storage';
import { errorResponse, type ReceivedFile, type ReceiveOptions, receiveFile } from '@pattern-stack/storage/http';
import { localStore } from '@pattern-stack/storage/local';
import { memoryStore } from '@pattern-stack/storage/memory';
import { newFolder } from './_folder.ts';
import { rawClient, SERVERS, until } from './_server.ts';

const codeOf = (outcome: unknown) => (outcome instanceof FileStoreError ? outcome.code : outcome);

for (const [serverName, serve] of Object.entries(SERVERS)) {
  // New ones for each server, so that no key is taken by the server before.
  const stores = { memory: memoryStore(), 'local folder': localStore({ folder: await newFolder() }) };
  for (const [storeName, store] of Object.entries(stores)) {
    const on = (what: string) => `${serverName}, ${storeName}: ${what}`;
    const start = async (key: string, receive?: Partial<ReceiveOptions>) => {
      const outcomes: (ReceivedFile | Error)[] = [];
      const at = await serve({ store, key, ...(receive && { receive }), received: (outcome) => outcomes.push(outcome) });
      return { at, outcomes };
    };

    test(on('keeps the body as it is, and says what came'), async () => {
      const { at } = await start('taken');
      const body = Buffer.alloc(3_000_000, 'sound');
      const got = await fetch(at, { method: 'PUT', body, headers: { 'content-type': 'audio/mpeg' } });
      assert.equal(got.status, 201);
      const sha256 = createHash('sha256').update(body).digest('hex');
      assert.deepEqual(await got.json(), { key: 'taken', size: body.length, sha256, contentType: 'audio/mpeg' });
      assert.equal((await store.head('taken'))?.contentType, 'audio/mpeg');
      const back = await fetch(at);
      assert.equal(Buffer.compare(Buffer.from(await back.arrayBuffer()), body), 0);
    });

    test(on('an empty body is an empty file, of no known type'), async () => {
      const { at } = await start('empty');
      const got = await fetch(at, { method: 'PUT', body: '', headers: { 'content-type': '' } });
      assert.equal(got.status, 201);
      assert.deepEqual([(await store.head('empty'))?.size, (await store.head('empty'))?.contentType], [0, 'application/octet-stream']);
    });

    test(on('a file as long as it may be, and one byte more'), async () => {
      const { at } = await start('limit', { maxSize: 100_000 });
      const put = (size: number) => fetch(at, { method: 'PUT', body: Buffer.alloc(size) });
      assert.equal((await put(100_000)).status, 201);
      await store.delete('limit');
      const refused = await put(100_001);
      assert.equal(refused.status, 413);
      assert.equal(await refused.text(), 'The file is too large.\n');
      assert.equal(await store.head('limit'), null);
    });

    test(on('too large by what it says is refused before a byte of it came'), async () => {
      const { at } = await start('said', { maxSize: 1000 });
      const socket = await rawClient(at, ['PUT / HTTP/1.1', 'content-length: 1001']);
      await until('an answer', () => socket.got().includes('\r\n\r\n'));
      assert.match(socket.got(), /^HTTP\/1.1 413 /);
    });

    test(on('too large without saying so is refused as soon as it is'), async () => {
      const { at } = await start('unsaid', { maxSize: 1000 });
      const socket = await rawClient(at, ['PUT / HTTP/1.1', 'transfer-encoding: chunked']);
      socket.write(`3e8\r\n${'x'.repeat(1000)}\r\n`);
      await new Promise((done) => setTimeout(done, 100));
      assert.equal(socket.got(), '');
      socket.write('1\r\nx\r\n');
      await until('an answer', () => socket.got().includes('\r\n\r\n'));
      assert.match(socket.got(), /^HTTP\/1.1 413 /);
      assert.equal(await store.head('unsaid'), null);
    });

    for (const how of ['content-length: 2000000', 'transfer-encoding: chunked']) {
      test(on(`a sender who goes away leaves nothing, and what was there stays (${how})`), async () => {
        const key = `gone/${how.length}`;
        await store.put(key, Buffer.from('before'));
        const { at, outcomes } = await start(key, { overwrite: true });
        const socket = await rawClient(at, ['PUT / HTTP/1.1', how]);
        socket.write(`186a0\r\n${'x'.repeat(100_000)}\r\n`);
        await new Promise((done) => setTimeout(done, 100));
        assert.equal(outcomes.length, 0);
        socket.destroy();
        await until('the app hears of it', () => outcomes.length > 0);
        assert.equal(codeOf(outcomes[0]), 'sender_gone');
        assert.equal((await store.head(key))?.size, 6);
      });
    }

    test(on('a sender who sends no more is given up'), async () => {
      const { at, outcomes } = await start('stalled', { stalledAfter: 200 });
      const socket = await rawClient(at, ['PUT / HTTP/1.1', 'content-length: 2000000']);
      socket.write('x'.repeat(100_000));
      await until('an answer', () => socket.got().includes('\r\n\r\n'));
      assert.match(socket.got(), /^HTTP\/1.1 408 /);
      assert.equal(codeOf(outcomes[0]), 'sender_stalled');
      assert.equal(await store.head('stalled'), null);
    });

    test(on('a taken key is refused, and the sender hears it, however much they send'), async () => {
      const { at } = await start('new');
      const put = (body: string | Uint8Array<ArrayBuffer>) => fetch(at, { method: 'PUT', body });
      assert.equal((await put('first')).status, 201);
      for (const body of ['second', new Uint8Array(20_000_000)]) {
        const refused = await put(body);
        assert.deepEqual([refused.status, await refused.text()], [409, 'There is such a file already.\n']);
      }
      assert.equal((await store.head('new'))?.size, 5);
    });

    test(on('over a file, when the app says so'), async () => {
      const { at } = await start('over', { overwrite: true });
      for (const body of ['first', 'the second']) {
        assert.equal((await fetch(at, { method: 'PUT', body })).status, 201);
        assert.equal(await (await fetch(at)).text(), body);
      }
    });
  }

  test(`${serverName}: a store that fails while the file comes is an answer, not a broken connection`, async () => {
    const store = fullAfter(100_000);
    const at = await serve({ store });
    const got = await fetch(at, { method: 'PUT', body: Buffer.alloc(300_000) });
    assert.equal(got.status, 503);
    assert.doesNotMatch(await got.text(), /ENOSPC/);
  });

  test(`${serverName}: who hears an answer only after sending it all, as browsers do, needn't wait for it`, async () => {
    const at = await serve({ store: fullAfter(1_000_000) });
    const size = 30_000_000;
    const socket = await rawClient(at, ['PUT / HTTP/1.1', `content-length: ${size}`]);
    let sent = false;
    socket.write(Buffer.alloc(size), () => (sent = true));
    await until('all is sent, and answered', () => sent && socket.got().includes('\r\n\r\n'), 2500);
    assert.match(socket.got(), /^HTTP\/1.1 503 /);
  });

  const refusals: Record<string, Partial<ReceiveOptions>> = {
    'at once': { allowedTypes: ['image/png'] },
    'in the middle': { maxSize: 1000 },
  };
  for (const [when, receive] of Object.entries(refusals)) {
    test(`${serverName}: who was refused ${when} and sends on and on is cut off, but by Bun.serve`, async () => {
      const at = await serve({ store: memoryStore(), receive: { ...receive, stalledAfter: 400 } });
      const socket = await rawClient(at, ['PUT / HTTP/1.1', 'content-type: text/plain', 'transfer-encoding: chunked']);
      const sending = setInterval(() => socket.write(`3e8\r\n${'x'.repeat(1000)}\r\n`), 20);
      try {
        await until('an answer', () => /^HTTP\/1.1 41[35] /.test(socket.got()));
        if (serverName === 'Bun.serve') {
          // Once it has answered, Bun throws away whatever comes, for ever, and hands nobody a way to stop it (1.4.5, 1.5.0).
          await new Promise((done) => setTimeout(done, 1500));
          assert.ok(!socket.closed, 'Bun ends it now, so the README is out of date');
        } else await until('the end of the connection', () => socket.closed, 3000);
      } finally {
        clearInterval(sending);
      }
    });
  }
}

/** A store on a disk that is full after so many bytes. */
function fullAfter(size: number): FileStore {
  return createFileStore({
    async write(_key, body) {
      let taken = 0;
      for await (const piece of body) if ((taken += piece.length) > size) throw Object.assign(new Error('/secret/path'), { code: 'ENOSPC' });
    },
    read: async () => null,
    head: async () => null,
    delete: async () => {},
    list: async () => ({ files: [], next: null, passedOver: { count: 0, names: [] } }),
  });
}

const put = (headers: Record<string, string>, options: Partial<ReceiveOptions> = {}, body = 'x') =>
  receiveFile(memoryStore(), 'a', new Request('http://localhost/', { method: 'PUT', body, headers }), { maxSize: 10, ...options });

test('only the types the app takes', async () => {
  const allowedTypes = ['image/png', 'audio/*'];
  for (const type of ['image/png', 'IMAGE/PNG', 'audio/mpeg', 'audio/ogg; codecs=opus']) {
    assert.equal((await put({ 'content-type': type }, { allowedTypes })).contentType, type);
  }
  for (const type of ['image/jpeg', 'text/html', 'image/pngx', 'audio', 'text/html;audio/*', '']) {
    await assert.rejects(put({ 'content-type': type }, { allowedTypes }), { code: 'type_not_allowed' }, type);
  }
});

test('no forms, nothing packed, no type that is none', async () => {
  const refused = { 'content-type': 'multipart/form-data; boundary=x', 'content-encoding': 'gzip', 'Content-Type': 'what is this' };
  for (const [name, value] of Object.entries(refused)) {
    await assert.rejects(put({ [name]: value }), (error) => errorResponse(error).status === 415);
  }
});

test('mistakes of the app are said to the app', async () => {
  await assert.rejects(put({}, { maxSize: undefined as never }), { code: 'bad_option' });
  await assert.rejects(put({}, { maxSize: Number.NaN }), { code: 'bad_option' });
  const read = new Request('http://localhost/', { method: 'PUT', body: '{}' });
  await read.text();
  await assert.rejects(receiveFile(memoryStore(), 'a', read, { maxSize: 10 }), /has read the body already/);
  assert.throws(() => errorResponse(new TypeError('a bug')), TypeError);
});
