/**
 * One real store, through the whole contract and what is S3's own. `run.ts` starts the store and this file, and says in
 * `STORAGE_TEST_STORE` where it is: `bun run test:stores`.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { after, test } from 'node:test';
import { DeleteObjectCommand, ListMultipartUploadsCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  FileExistsError,
  type FileStore,
  FileTooLargeError,
  openStore,
  StoreUnavailableError,
} from '@pattern-stack/storage';
import { s3Store } from '@pattern-stack/storage/s3';
import { fileStoreContract } from '@pattern-stack/storage/testing';
import { openHandles } from '../_folder.ts';
import type { TestStore } from './run.ts';

const { name, container, admin, otherBucket, settings } = JSON.parse(process.env.STORAGE_TEST_STORE ?? '{}') as TestStore;
const { endpoint } = settings;
const MB = 1024 * 1024;

const store = await openStore({ backend: 's3', ...settings });
/** Looks at what the bucket's own key may not see. */
const adminClient = new S3Client({ endpoint, region: settings.region, forcePathStyle: true, credentials: admin });

const layOther = async (Key: string) => {
  const it = { Bucket: settings.bucket, Key };
  await adminClient.send(new PutObjectCommand({ ...it, Body: 'x' }));
  return async () => void (await adminClient.send(new DeleteObjectCommand(it)));
};

for (const { name: what, run, slow } of fileStoreContract(() => ({ store, openHandles, layOther }))) {
  test(`${name}: ${what}`, { timeout: slow ? 300_000 : 60_000 }, run);
}

const bytes = (size: number, first = 1) => {
  const all = new Uint8Array(size);
  for (let i = 0; i < size; i += 1000) all[i] = first + i / 1000;
  return all;
};
async function* streamed(all: Uint8Array, fails?: Error) {
  for (let at = 0; at < all.length; at += 700_000) yield all.subarray(at, at + 700_000);
  if (fails) throw fails;
}
const contentOf = async (from: FileStore, key: string) =>
  new Uint8Array(await new Response((await from.get(key)).body).arrayBuffer());
const unfinished = async () => {
  const { Uploads = [] } = await adminClient.send(new ListMultipartUploadsCommand({ Bucket: settings.bucket }));
  return Uploads.map(({ Key }) => Key);
};

test(`${name}: a file written over while it is read: the old one if it is short, else an error, never both`, async () => {
  for (const size of [2 * MB, 2 * MB + 1]) {
    await store.put('own/changed', bytes(size, 1), { overwrite: true });
    const { body } = await store.get('own/changed');
    await store.put('own/changed', bytes(size, 2), { overwrite: true });
    const read = new Response(body).arrayBuffer();
    if (size === 2 * MB) assert.equal(Buffer.compare(new Uint8Array(await read), bytes(size, 1)), 0);
    else await assert.rejects(read, (error) => error instanceof StoreUnavailableError && /was changed/.test(error.reason));
  }
  await store.delete('own/changed');
});

test(`${name}: files as long as one part, or two, or a byte more or less`, async () => {
  for (const size of [5 * MB - 1, 5 * MB, 5 * MB + 1, 10 * MB, 10 * MB + 1]) {
    await store.put('own/sizes', streamed(bytes(size)), { overwrite: true });
    assert.equal(Buffer.compare(await contentOf(store, 'own/sizes'), bytes(size)), 0, `${size} bytes`);
  }
  await store.delete('own/sizes');
});

test(`${name}: a write in parts that fails leaves no parts behind`, async () => {
  const broke = new Error('the sender hung up');
  await assert.rejects(store.put('own/broken', streamed(bytes(12 * MB), broke)), (error) => error === broke);
  // Two at once, so that the loser has sent all its parts when it is refused.
  const both = [store.put('own/two', streamed(bytes(11 * MB))), store.put('own/two', streamed(bytes(11 * MB)))];
  const refused = (await Promise.allSettled(both)).filter((result) => result.status === 'rejected');
  assert.equal(refused.length, 1);
  assert.ok(refused[0]?.reason instanceof FileExistsError);
  assert.deepEqual(await unfinished(), []);
  await store.delete('own/two');
});

test(`${name}: a file with more parts than S3 takes is refused by name, and nothing is left`, async () => {
  const small = await s3Store(settings, { maxParts: 2 });
  await small.put('own/large', streamed(bytes(10 * MB)));
  await small.delete('own/large');
  for (const body of [streamed(bytes(10 * MB + 1)), bytes(10 * MB + 1)]) {
    await assert.rejects(small.put('own/large', body), (error) => {
      assert.ok(error instanceof FileTooLargeError);
      assert.deepEqual([error.code, error.limit, error.key], ['file_too_large', 10 * MB, 'own/large']);
      return true;
    });
  }
  assert.equal(await store.head('own/large'), null);
  assert.deepEqual(await unfinished(), []);
});

test(`${name}: a write whose answer is lost is no failure, and is not taken for somebody else's`, async () => {
  let lose: (request: string) => boolean = () => false;
  let lost = 0;
  const target = new URL(endpoint);
  const sockets = new Set<Socket>();
  // Of plain sockets: a server of `node:http` on Bun doesn't close a connection it was told to destroy.
  const proxy = createServer((client) => {
    const upstream = connect({ host: target.hostname, port: Number(target.port) });
    let losing = false;
    for (const socket of [client, upstream]) sockets.add(socket.on('error', () => {}));
    client.on('data', (part) => {
      const line = /^[A-Z]+ \/\S* HTTP/.exec(part.toString('latin1', 0, 2000))?.[0];
      if (line) losing = lose(line);
      upstream.write(part);
    });
    upstream.on('data', (part) => {
      if (!losing) {
        client.write(part);
        return;
      }
      // It answers, so the work is done.
      losing = false;
      lost++;
      client.destroy();
      upstream.destroy();
    });
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
  try {
    const { port } = proxy.address() as AddressInfo;
    const through = await s3Store({ ...settings, endpoint: `http://127.0.0.1:${port}` });
    const putting = (line: string) => line.startsWith('PUT');
    const completing = (line: string) => line.startsWith('POST') && line.includes('uploadId=');
    for (const [size, decides] of [[10, putting], [6 * MB, completing]] as const) {
      for (const overwrite of [false, true]) {
        // Once: the client's own retry meets the file. Three times: it never hears that it is there.
        for (const times of [1, 3]) {
          lost = 0;
          lose = (line) => lost < times && decides(line);
          const key = `own/lost-${size}-${overwrite}-${times}`;
          await through.put(key, streamed(bytes(size)), { overwrite });
          assert.equal(lost, times);
          assert.equal((await store.head(key))?.size, size);
          await assert.rejects(through.put(key, streamed(bytes(size))), FileExistsError);
          await store.delete(key);
        }
      }
    }
    assert.deepEqual(await unfinished(), []);
  } finally {
    for (const socket of sockets) socket.destroy();
    proxy.close();
  }
});

test(`${name}: a new file beside a folder of its name, and where that folder was`, async () => {
  // SeaweedFS 4.59 takes the folder for a file, and keeps it when it is empty. If it is written there now, that is mended:
  // say so in the README, and drop this difference.
  const refuses = name === 'seaweedfs';
  for (const size of [3, 6 * MB]) {
    for (const deleted of [false, true]) {
      const key = `own/beside-${randomUUID()}`;
      await store.put(`${key}/b`, bytes(3));
      if (deleted) await store.delete(`${key}/b`);
      const writing = store.put(key, streamed(bytes(size)));
      if (refuses) {
        await assert.rejects(writing, (error) => error instanceof StoreUnavailableError && error.reason === 'it calls the key taken, though no file is there');
        assert.equal(await store.head(key), null);
        await store.put(key, streamed(bytes(size)), { overwrite: true });
      } else {
        await writing;
      }
      await assert.rejects(store.put(key, bytes(3)), FileExistsError);
      assert.equal((await store.head(key))?.size, size);
      for (const each of [key, `${key}/b`]) await store.delete(each);
    }
  }
  assert.deepEqual(await unfinished(), []);
});

test(`${name}: what the key may not do is an error without secrets, never 'not there'`, async () => {
  const wrong: Record<string, typeof settings> = {
    'another bucket': { ...settings, bucket: otherBucket },
    'no such bucket': { ...settings, bucket: 'no-such-bucket' },
    'a wrong password': { ...settings, secretAccessKey: 'wrong-secret' },
    'an unknown key': { ...settings, accessKeyId: 'UNKNOWNKEYID' },
  };
  for (const [what, others] of Object.entries(wrong)) {
    const refusing = await s3Store(others);
    const calls = {
      put: () => refusing.put('own/a', bytes(3)),
      putOver: () => refusing.put('own/a', bytes(3), { overwrite: true }),
      putInParts: () => refusing.put('own/a', bytes(6 * MB)),
      putInPartsOver: () => refusing.put('own/a', bytes(6 * MB), { overwrite: true }),
      get: () => refusing.get('own/a'),
      head: () => refusing.head('own/a'),
      delete: () => refusing.delete('own/a'),
      list: () => refusing.list(),
    };
    for (const [method, call] of Object.entries(calls)) {
      await assert.rejects(call(), (error) => {
        assert.ok(error instanceof StoreUnavailableError, `${method} with ${what}: ${String(error)}`);
        assert.match(error.reason, /^[A-Za-z]+$|^HTTP 40[34]$/);
        const said = Object.getOwnPropertyNames(error).map((property) => String(Reflect.get(error, property))).join('\n');
        for (const secret of [others.bucket, others.accessKeyId, others.secretAccessKey, new URL(endpoint).host]) {
          assert.ok(!said.includes(secret), `${method} with ${what} says '${secret}'`);
        }
        return true;
      });
    }
  }
});

test(`${name}: others' files with names of their own are passed over, and told`, async () => {
  const others = ['own/names/', 'own/names/a b', 'own/names/c+d', 'own/names/z z', 'own/names/ä'];
  const takeAway: (() => Promise<void>)[] = [];
  for (const key of [...others, 'own/names/b']) takeAway.push(await layOther(key));
  const keys: string[] = [];
  const told: string[] = [];
  for (let after: string | null = ''; after !== null; ) {
    const page = await store.list({ prefix: 'own/names/', after, limit: 1 });
    keys.push(...page.files.map(({ key }) => key));
    told.push(...page.passedOver.names);
    after = page.next;
  }
  assert.deepEqual(keys, ['own/names/b']);
  assert.deepEqual(told, others);
  // The copies' test asks for every file, so none of these may be left.
  for (const undo of takeAway) await undo();
});

test(`${name}: a store that hangs is an error in good time, also in the middle of a file`, { timeout: 60_000 }, async () => {
  const impatient = await s3Store(settings, { answerWithin: 1500, completeWithin: 1500 });
  await impatient.put('own/hang', bytes(40 * MB));
  const reader = (await impatient.get('own/hang')).body.getReader();
  await reader.read();
  const calls = {
    head: () => impatient.head('own/hang'),
    get: () => impatient.get('own/hang'),
    list: () => impatient.list(),
    delete: () => impatient.delete('own/none'),
    put: () => impatient.put('own/new', bytes(3)),
    'the rest of a file': async () => {
      while (!(await reader.read()).done);
    },
  };
  execFileSync('docker', ['pause', container]);
  try {
    const start = Date.now();
    await Promise.all(
      Object.entries(calls).map(([method, call]) =>
        assert.rejects(call(), (error) => {
          assert.ok(error instanceof StoreUnavailableError, `${method}: ${String(error)}`);
          assert.equal(error.reason, 'it did not answer in time', method);
          return true;
        }),
      ),
    );
    assert.ok(Date.now() - start < 10_000, `it took ${Date.now() - start} ms`);
  } finally {
    execFileSync('docker', ['unpause', container]);
  }
  assert.equal((await store.head('own/hang'))?.size, 40 * MB);
  await store.delete('own/hang');
});

after(() => adminClient.destroy());
