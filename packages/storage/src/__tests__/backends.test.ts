import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import {
  BadSettingsError,
  createFileStore,
  openStore,
  type StorageSettings,
  type StoreDriver,
  StoreUnavailableError,
} from '@pattern-stack/storage';
import { newFolder } from './_folder.ts';

test('each backend opens by its settings', async () => {
  const all: StorageSettings[] = [{ backend: 'memory' }, { backend: 'local', folder: join(await newFolder(), 'x') }];
  for (const settings of all) {
    const store = await openStore(settings);
    await store.put('a', new Uint8Array([1]));
    assert.equal((await store.head('a'))?.size, 1);
  }
  assert.equal(await (await openStore({ backend: 'memory' })).head('a'), null, 'every memory store is its own');
});

test('wrong settings are refused by name, and no value is said', async () => {
  const s3 = { backend: 's3', bucket: 'hush', region: 'hush', accessKeyId: 'hush', secretAccessKey: 'hush' };
  const wrong: [settings: unknown, message: RegExp][] = [
    [{ backend: 'ftp' }, /one of: memory, local, s3/],
    [{ backend: 'toString' }, /one of/],
    [{}, /one of/],
    [{ backend: 'local' }, /'local' store needs the setting 'folder'/],
    [{ backend: 'local', folder: '' }, /'folder'/],
    [{ backend: 'local', folder: 7 }, /'folder'/],
    [{ backend: 'local', folder: '/x', secret: 'hush' }, /no setting 'secret'; it has: folder/],
    [{ backend: 'memory', folder: 'hush' }, /no setting 'folder'; it has none/],
    [{ backend: 's3', region: 'hush' }, /'s3' store needs the setting 'bucket'/],
    [{ ...s3, secretAccessKey: undefined }, /'secretAccessKey'/],
    [{ ...s3, endpoint: '' }, /'endpoint'/],
    [{ ...s3, endpoint: 'hush' }, /'endpoint'/],
    [{ ...s3, pathStyle: 'hush' }, /'pathStyle' is true or false/],
    [{ ...s3, folder: 'hush' }, /no setting 'folder'; it has: bucket, region/],
  ];
  for (const [settings, message] of wrong) {
    await assert.rejects(openStore(settings as StorageSettings), (error) => {
      assert.ok(error instanceof BadSettingsError);
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /hush/);
      return true;
    });
  }
});

test('what an adapter throws comes out named, without its message', async () => {
  const fails = () => Promise.reject(Object.assign(new Error('connect 10.0.0.7 with key hush'), { code: 'ECONNREFUSED' }));
  const driver: StoreDriver = { write: fails, read: fails, head: fails, delete: fails, list: fails };
  const store = createFileStore(driver);
  for (const work of [store.put('a', new Uint8Array(1)), store.get('a'), store.head('a'), store.delete('a'), store.list()]) {
    await assert.rejects(work, (error) => {
      assert.ok(error instanceof StoreUnavailableError);
      assert.equal(error.message, 'The file store failed: ECONNREFUSED.');
      return true;
    });
  }
});

test('a source is told when nobody reads on, and an adapter that skips bytes is found out', async () => {
  let told = 0;
  const source = () =>
    new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(10)),
      cancel: () => {
        told++;
      },
    });
  const write = (body: () => Promise<void>) => createFileStore({ write: body } as unknown as StoreDriver);
  await assert.rejects(write(() => Promise.reject(new Error('full'))).put('a', source()), /full/);
  await assert.rejects(write(() => Promise.resolve()).put('a', source()), /without reading its body/);
  assert.equal(told, 2);
  const node = Readable.from([new Uint8Array(10)]);
  await assert.rejects(write(() => Promise.reject(new Error('full'))).put('a', node), /full/);
  assert.equal(node.destroyed, true);
});
