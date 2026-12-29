/** Readers and senders who are slow, stop, or leave, with a file of 200 MB that would show in memory if it were held. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFileStore, type StoreDriver } from '@pattern-stack/storage';
import { localStore } from '@pattern-stack/storage/local';
import { newFolder, openHandles } from './_folder.ts';
import { needsBackpressure, rawClient, SERVERS, until } from './_server.ts';

const MB = 1024 * 1024;
const SIZE = 200 * MB;
/** What the system's own buffers, the server's and ours may hold together. Measured: 1 to 5 MB. */
const HELD = 12 * MB;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Says how much was read of its file or taken of a new one, which it takes only when told to. */
function counting() {
  const seen = { read: 0, closed: 0, taken: 0, failed: false, go: () => {} };
  const mayGo = new Promise<void>((done) => (seen.go = done));
  const driver: StoreDriver = {
    async write(_key, body) {
      try {
        for await (const piece of body) {
          seen.taken += piece.length;
          await mayGo;
        }
      } catch (error) {
        seen.failed = true;
        throw error;
      }
    },
    read: async (key) => ({
      facts: { key, size: SIZE, contentType: 'audio/mpeg', modifiedAt: new Date() },
      range: { offset: 0, length: SIZE },
      source: {
        async read() {
          await pause(0);
          const piece = new Uint8Array(Math.min(256 * 1024, SIZE - seen.read));
          seen.read += piece.length;
          return piece;
        },
        async close() {
          seen.closed++;
        },
      },
    }),
    head: async () => null,
    delete: async () => {},
    list: async () => ({ files: [], next: null, passedOver: { count: 0, names: [] } }),
  };
  return { seen, store: createFileStore(driver) };
}

for (const [name, serve] of Object.entries(SERVERS)) {
  const reader = async (at: string) => {
    const socket = await rawClient(at, ['GET / HTTP/1.1']);
    await until('the file begins', () => socket.got() !== '');
    socket.pause();
    return socket;
  };

  test(`${name}: a reader who stops is waited for, and one who leaves frees the file`, async () => {
    needsBackpressure();
    const { seen, store } = counting();
    const socket = await reader(await serve({ store }));
    await pause(700);
    assert.ok(seen.read < HELD, `${seen.read / MB} MB were read for somebody who takes nothing`);
    assert.equal(seen.closed, 0);
    socket.destroy();
    await until('the file is closed', () => seen.closed === 1);
  });

  test(`${name}: a reader who stopped and goes on gets it all`, async () => {
    needsBackpressure();
    const { seen, store } = counting();
    const socket = await reader(await serve({ store }));
    await pause(200);
    socket.removeAllListeners('data');
    let more = 0;
    socket.on('data', (part) => (more += part.length));
    socket.resume();
    await until('the rest', () => more > SIZE - HELD && seen.closed === 1, 30_000);
    assert.equal(seen.read, SIZE);
  });

  test(`${name}: a reader who takes nothing for too long is let go`, async () => {
    needsBackpressure();
    const { seen, store } = counting();
    const socket = await reader(await serve({ store, send: { stalledAfter: 300 } }));
    await until('the file is closed', () => seen.closed === 1);
    socket.resume();
    await until('the connection too', () => socket.closed);
  });

  test(`${name}: a sender is held back by a slow store, and one who leaves is noticed`, async () => {
    needsBackpressure();
    const { seen, store } = counting();
    const outcomes: unknown[] = [];
    const socket = await rawClient(await serve({ store, received: (outcome) => outcomes.push(outcome) }), ['PUT / HTTP/1.1', `content-length: ${SIZE}`]);
    const piece = Buffer.alloc(256 * 1024);
    let gone = 0;
    const send = () => {
      while (gone < SIZE) {
        gone += piece.length;
        if (!socket.write(piece)) return;
      }
    };
    socket.on('drain', send);
    send();
    await pause(700);
    const sent = gone - socket.writableLength;
    assert.ok(sent < HELD, `${sent / MB} MB were taken in front of a store that takes nothing`);
    socket.destroy();
    seen.go();
    await until('the store hears of it', () => seen.failed && outcomes.length === 1);
    assert.ok(outcomes[0] instanceof Error);
  });

  test(`${name}: twenty readers and senders who leave the local folder in the middle leave nothing open`, async () => {
    needsBackpressure();
    const folder = await newFolder();
    const store = localStore({ folder });
    await store.put('a', new Uint8Array(20 * MB));
    const outcomes: unknown[] = [];
    const at = await serve({ store, receive: { overwrite: true }, received: (outcome) => outcomes.push(outcome) });
    const before = await openHandles();
    const sockets = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        if (i % 2) return reader(at);
        const socket = await rawClient(at, ['PUT / HTTP/1.1', `content-length: ${20 * MB}`]);
        socket.write(Buffer.alloc(MB));
        return socket;
      }),
    );
    await pause(200);
    assert.deepEqual(outcomes, [], 'they leave in the middle, and not after a refusal');
    for (const socket of sockets) socket.destroy();
    await until('all is closed', async () => (await openHandles()) <= before);
    assert.equal((await store.head('a'))?.size, 20 * MB);
  });

  for (const during of ['before', 'read'] as const) {
    test(`${name}: a reader who is gone before the file is open leaves nothing open (${during})`, async () => {
      const { seen, store, arrived, go } = opening(during);
      const at = await serve({ store, before: seen.before });
      const sockets = await Promise.all(Array.from({ length: 10 }, () => rawClient(at, ['GET / HTTP/1.1'])));
      await until('all have asked', () => arrived() === 10);
      for (const socket of sockets) socket.destroy();
      await pause(100);
      go();
      await pause(200);
      await until('what was opened is closed', () => seen.opened === seen.closed, 2000);
    });
  }

  test(`${name}: a reader who leaves while the store works on a piece is no error of the store`, async () => {
    const heard: unknown[] = [];
    const { seen, store } = opening('read', 200);
    seen.go();
    const at = await serve({ store, send: { onError: (error) => heard.push(error) } });
    const sockets = await Promise.all(Array.from({ length: 5 }, () => reader(at)));
    await pause(50);
    for (const socket of sockets) socket.destroy();
    await until('the files are closed', () => seen.closed === 5);
    await pause(400);
    assert.deepEqual(heard, []);
  });
}

/** A store whose files, or the app before them, wait for a sign; and whose every piece but the first takes a while. */
function opening(waits: 'before' | 'read', piece = 0) {
  const seen = { opened: 0, closed: 0, go: () => {}, before: async () => {} };
  const sign = new Promise<void>((done) => (seen.go = done));
  let arrived = 0;
  const wait = async () => {
    arrived++;
    await sign;
  };
  if (waits === 'before') seen.before = wait;
  const store = createFileStore({
    write: async () => {},
    head: async () => null,
    delete: async () => {},
    list: async () => ({ files: [], next: null, passedOver: { count: 0, names: [] } }),
    async read(key) {
      if (waits === 'read') await wait();
      seen.opened++;
      let pieces = 0;
      return {
        facts: { key, size: SIZE, contentType: 'audio/mpeg', modifiedAt: new Date() },
        range: { offset: 0, length: SIZE },
        source: {
          async read() {
            if (pieces++ > 0) await pause(piece);
            return new Uint8Array(200_000);
          },
          async close() {
            seen.closed++;
          },
        },
      };
    },
  });
  return { seen, store, arrived: () => arrived, go: () => seen.go() };
}
