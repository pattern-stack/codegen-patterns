/** Files over HTTP out of a real store and into it. `run.ts` starts both, as for `s3.stores.ts`. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { ListMultipartUploadsCommand, S3Client } from '@aws-sdk/client-s3';
import { openStore } from '@pattern-stack/storage';
import { s3Store } from '@pattern-stack/storage/s3';
import { openHandles } from '../_folder.ts';
import { needsBackpressure, rawClient, SERVERS, until } from '../_server.ts';
import type { TestStore } from './run.ts';

const { name, admin, settings } = JSON.parse(process.env.STORAGE_TEST_STORE ?? '{}') as TestStore;
const MB = 1024 * 1024;
const store = await openStore({ backend: 's3', ...settings });
const adminClient = new S3Client({
  endpoint: settings.endpoint,
  region: settings.region,
  forcePathStyle: true,
  credentials: admin,
});
after(() => adminClient.destroy());

const unfinished = async (key: string) => {
  const { Uploads = [] } = await adminClient.send(new ListMultipartUploadsCommand({ Bucket: settings.bucket }));
  return Uploads.filter(({ Key }) => Key === key).length;
};
const sound = Buffer.alloc(9 * MB, 'a sound of nine megabytes. ');

for (const [serverName, serve] of Object.entries(SERVERS)) {
  const on = (what: string) => `${name}, ${serverName}: ${what}`;
  const keyFor = (what: string) => `http/${serverName.replace(/[^A-Za-z]/g, '')}/${what}`;

  test(on('a sound goes in and comes out, whole and in the parts a player asks for'), async () => {
    const key = keyFor('sound');
    const at = await serve({ store, key, send: { etag: 'one' } });
    const put = await fetch(at, { method: 'PUT', body: sound, headers: { 'content-type': 'audio/mpeg' } });
    assert.equal(put.status, 201);
    const whole = await fetch(at);
    assert.equal(whole.headers.get('content-type'), 'audio/mpeg');
    assert.equal(Buffer.compare(Buffer.from(await whole.arrayBuffer()), sound), 0);
    // Over the seams of the 2 MB in which the store is asked, and the last bytes.
    for (const [first, last] of [[0, 1], [2 * MB - 5, 2 * MB + 5], [MB, 7 * MB], [sound.length - 3, sound.length - 1]] as const) {
      const part = await fetch(at, { headers: { range: `bytes=${first}-${last}`, 'if-range': '"one"' } });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get('content-range'), `bytes ${first}-${last}/${sound.length}`);
      assert.equal(Buffer.compare(Buffer.from(await part.arrayBuffer()), sound.subarray(first, last + 1)), 0);
    }
    const final = await fetch(at, { headers: { range: 'bytes=-4' } });
    assert.equal(await final.text(), sound.subarray(-4).toString());
    const beyond = await fetch(at, { headers: { range: `bytes=${sound.length}-` } });
    assert.deepEqual([beyond.status, beyond.headers.get('content-range')], [416, `bytes */${sound.length}`]);
    assert.equal((await fetch(at, { headers: { 'if-none-match': '"one"' } })).status, 304);
    assert.equal((await fetch(at, { method: 'HEAD' })).headers.get('content-length'), String(sound.length));
    await store.delete(key);
    assert.equal((await fetch(at)).status, 404);
  });

  test(on('a sender who leaves after the first parts leaves no file and no parts'), async () => {
    const key = keyFor('gone');
    const outcomes: unknown[] = [];
    const at = await serve({ store, key, received: (outcome) => outcomes.push(outcome) });
    const socket = await rawClient(at, ['PUT / HTTP/1.1', `content-length: ${20 * MB}`]);
    socket.write(sound);
    await until('the first part is up', async () => (await unfinished(key)) === 1, 10_000);
    socket.destroy();
    await until('the app hears of it', () => outcomes.length === 1);
    assert.equal((outcomes[0] as { code?: string }).code, 'sender_gone');
    assert.deepEqual([await store.head(key), await unfinished(key)], [null, 0]);
  });

  test(on('too large in the middle leaves no file and no parts'), async () => {
    const key = keyFor('large');
    const at = await serve({ store, key, receive: { maxSize: 8 * MB } });
    const socket = await rawClient(at, ['PUT / HTTP/1.1', 'transfer-encoding: chunked']);
    socket.write(`${sound.length.toString(16)}\r\n`);
    socket.write(sound);
    await until('an answer', () => socket.got().includes('\r\n\r\n'), 10_000);
    assert.match(socket.got(), /^HTTP\/1.1 413 /);
    assert.deepEqual([await store.head(key), await unfinished(key)], [null, 0]);
  });

  test(on('readers who stop and leave hold no connection to the store'), async () => {
    needsBackpressure();
    const key = keyFor('left');
    await store.put(key, sound);
    const at = await serve({ store, key });
    await (await fetch(at)).arrayBuffer();
    const before = await openHandles();
    for (let i = 0; i < 10; i++) {
      const socket = await rawClient(at, ['GET / HTTP/1.1']);
      await until('the file begins', () => socket.got() !== '');
      socket.pause();
      socket.destroy();
    }
    await until('all is closed', async () => (await openHandles()) <= before + 1, 10_000);
    await store.delete(key);
  });

  test(on('a store that refuses is a plain 503'), async () => {
    const refusing = await s3Store({ ...settings, secretAccessKey: 'wrong-secret' });
    const heard: unknown[] = [];
    const at = await serve({ store: refusing, send: { onError: (error) => heard.push(error) } });
    for (const init of [{}, { method: 'PUT', body: 'x' }]) {
      const got = await fetch(at, init);
      assert.deepEqual([got.status, await got.text()], [503, 'Files are out of reach at the moment.\n']);
    }
    assert.equal((heard[0] as { code?: string }).code, 'store_unavailable');
  });
}
