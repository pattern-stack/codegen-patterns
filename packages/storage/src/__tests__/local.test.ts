import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, open, opendir, readdir, readFile, stat, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BadSettingsError, FileExistsError, type FileStore, StoreUnavailableError } from '@pattern-stack/storage';
import { localStore } from '@pattern-stack/storage/local';
import { newFolder } from './_folder.ts';

const WRITER = fileURLToPath(new URL(`./_writer${extname(import.meta.url)}`, import.meta.url));
const start = (...args: string[]) => spawn(process.execPath, [WRITER, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });

async function outputOf(...args: string[]): Promise<string> {
  const child = start(...args);
  let output = '';
  child.stdout.on('data', (part) => {
    output += part;
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, `the other process ended with ${code}`);
  return output;
}

const textOf = async (store: FileStore, key: string) => new Response((await store.get(key)).body).text();
const keysOf = async (store: FileStore) => (await store.list()).files.map(({ key }) => key);
const bytes = (text: string) => new Uint8Array(Buffer.from(text));

test('how the files lie on disk', async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  for (const key of ['2026/report.pdf', '2026/report.pdf/a', '2026/Report.PDf']) await store.put(key, bytes(key));
  assert.deepEqual((await readdir(join(folder, 'files/2026'))).sort(), ['report.pdf', 'report.pdf,818@', 'report.pdf@']);
  assert.deepEqual(await readdir(join(folder, 'files/2026/report.pdf')), ['a@']);
  assert.deepEqual(await readdir(join(folder, 'tmp')), []);
  const raw = await readFile(join(folder, 'files/2026/report.pdf@'), 'latin1');
  assert.equal(raw.slice(0, 46), 'pattern-stack file 1\napplication/octet-stream\n');
  assert.equal(raw.slice(512), '2026/report.pdf');
});

test('a new file beside a folder of its name, and where that folder was', async () => {
  const store = localStore({ folder: await newFolder() });
  await store.put('a/b/c', bytes('c'));
  await store.put('a', bytes('a'));
  await store.delete('a/b/c');
  await store.put('a/b', bytes('b'));
  for (const key of ['a', 'a/b']) await assert.rejects(store.put(key, bytes('again')), FileExistsError);
  assert.deepEqual([await textOf(store, 'a'), await textOf(store, 'a/b')], ['a', 'b']);
});

test('deleting the last file of a folder takes the folder away, and no other', async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  for (const key of ['a/b/c/d', 'a/e']) await store.put(key, bytes(key));
  await store.delete('a/b/c/d');
  assert.deepEqual(await readdir(join(folder, 'files/a')), ['e@']);
  await store.delete('a/e');
  assert.deepEqual(await readdir(join(folder, 'files')), []);
});

test('what is not ours in the folder is passed over, and told', async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  await store.put('a', bytes('a'));
  const files = join(folder, 'files');
  const names = ['.DS_Store', 'a', 'readme', 'B@', 'b,0@', 'c,zz@', '@', '..@', 'x y@'];
  for (const name of names) await writeFile(join(files, name), '');
  await writeFile(join(files, 'empty@'), '');
  await mkdir(join(files, 'folder@'));
  await mkdir(join(files, 'lost+found'));
  const { files: listed, passedOver } = await store.list();
  assert.deepEqual(listed.map(({ key }) => key), ['a']);
  assert.equal(passedOver.count, 12);
  assert.deepEqual(passedOver.names.sort(), [...names, 'empty', 'folder@', 'lost+found'].sort());
});

test('a file of ours that was cut off is told by its key, on the page where it would stand', async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  for (const key of ['a', 'b/Contract.pdf', 'c', 'd']) await store.put(key, bytes(key));
  for (const name of ['b/contract.pdf,800@', 'd@']) await truncate(join(folder, 'files', name), 300);
  const pages = [await store.list({ limit: 1 }), await store.list({ limit: 1, after: 'a' })];
  assert.deepEqual(
    pages.map(({ files, passedOver, next }) => [files.map(({ key }) => key), passedOver, next]),
    [[['a'], { count: 0, names: [] }, 'a'], [['c'], { count: 2, names: ['b/Contract.pdf', 'd'] }, null]],
  );
  await assert.rejects(store.head('b/Contract.pdf'), StoreUnavailableError);
});

test("a file in somebody else's folders, deeper than a key is long, is told and not listed", async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  await store.put('a', bytes('a'));
  const one = await readFile(join(folder, 'files/a@'));
  const deep = Array.from({ length: 5 }, () => 'd'.repeat(90)).join('/');
  await mkdir(join(folder, 'files', deep), { recursive: true });
  await writeFile(join(folder, 'files', deep, 'x@'), one);
  const { files, passedOver } = await store.list();
  assert.deepEqual([files.map(({ key }) => key), passedOver], [['a'], { count: 1, names: [`${deep}/x`] }]);
});

test('a folder that is not there yet is an empty store', async () => {
  const store = localStore({ folder: join(await newFolder(), 'not/yet') });
  assert.deepEqual(await store.list(), { files: [], next: null, passedOver: { count: 0, names: [] } });
  assert.equal(await store.head('a'), null);
  await store.delete('a');
  await store.put('a', bytes('a'));
  assert.deepEqual(await keysOf(store), ['a']);
});

test('an opened file is read to its end, whatever becomes of its key', async () => {
  const store = localStore({ folder: await newFolder() });
  const old = new Uint8Array(3 * 1024 * 1024).fill(1);
  await store.put('file', old, { contentType: 'text/old' });
  const [first, second] = [await store.get('file'), await store.get('file')];
  await store.put('file', bytes('new'), { overwrite: true });
  const readFirst = new Uint8Array(await new Response(first.body).arrayBuffer());
  await store.delete('file');
  const readSecond = new Uint8Array(await new Response(second.body).arrayBuffer());
  assert.equal(Buffer.compare(readFirst, old), 0);
  assert.equal(Buffer.compare(readSecond, old), 0);
});

test('between processes, a new key has one winner', async () => {
  const folder = await newFolder();
  const names = ['a', 'b', 'c', 'd'];
  const keys = 40;
  const won = await Promise.all(
    names.map(async (name) => JSON.parse(await outputOf(folder, 'race', name, `${keys}`)) as number[]),
  );
  assert.deepEqual(won.flat().sort((a, b) => a - b), Array.from({ length: keys }, (_, i) => i));
  const store = localStore({ folder });
  for (const [i, name] of names.entries()) {
    for (const key of won[i] ?? []) {
      assert.equal(await textOf(store, `race/${key}`), name);
      assert.equal((await store.head(`race/${key}`))?.contentType, `text/${name}`);
    }
  }
});

test('processes that fill and empty one folder do not get in each other\'s way', async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  const names = ['a', 'b', 'c', 'd'];
  let running = true;
  const looking = (async () => {
    while (running) await store.list({ prefix: 'churn/' });
  })();
  try {
    await Promise.all(names.map((name) => outputOf(folder, 'churn', name, '40')));
  } finally {
    running = false;
    await looking;
  }
  assert.deepEqual(await keysOf(store), names.map((name) => `churn/deep/er/${name}`));
});

test('a process killed while it writes leaves the old file, and nothing a list shows', async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  await store.put('file', bytes('old'), { contentType: 'text/plain' });
  const child = start(folder, 'hang', 'file');
  await once(child.stdout, 'data');
  child.kill('SIGKILL');
  await once(child, 'close');

  const [leftover, ...more] = await readdir(join(folder, 'tmp'));
  assert.ok(leftover && more.length === 0, 'the killed process left one file behind');
  assert.deepEqual(await keysOf(store), ['file']);
  assert.equal(await textOf(store, 'file'), 'old');
  assert.equal((await store.head('file'))?.contentType, 'text/plain');

  // A young one may be somebody's; one of two days ago is taken away by the next process that writes.
  const path = join(folder, 'tmp', leftover);
  await localStore({ folder }).put('other', bytes('x'));
  await new Promise((done) => setTimeout(done, 100));
  assert.ok((await stat(path)).size > 0);
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await utimes(path, old, old);
  await localStore({ folder }).put('another', bytes('x'));
  for (let tries = 0; (await readdir(join(folder, 'tmp'))).length > 0; tries++) {
    assert.ok(tries < 100, 'the leftover is still there');
    await new Promise((done) => setTimeout(done, 20));
  }
});

test('a store that runs on takes away later what a crash left just before it began', async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  const leftover = join(folder, 'tmp/left-by-a-crash');
  await mkdir(join(folder, 'tmp'));
  await writeFile(leftover, 'half');
  const minutes = (count: number) => count * 60 * 1000;
  const almostADay = new Date(Date.now() - minutes(23 * 60 + 30));
  await utimes(leftover, almostADay, almostADay);
  await store.put('first', bytes('x'));
  await new Promise((done) => setTimeout(done, 100));
  assert.ok((await stat(leftover)).size > 0, 'a young one may be somebody\'s');
  // Only an hour on: the store's own new files get their time from the system, and must not look a day old.
  const real = Date.now;
  Date.now = () => real() + minutes(61);
  try {
    await store.put('second', bytes('x'));
    for (let tries = 0; (await readdir(join(folder, 'tmp'))).length > 0; tries++) {
      assert.ok(tries < 100, 'the leftover is still there');
      await new Promise((done) => setTimeout(done, 20));
    }
  } finally {
    Date.now = real;
  }
});

test('a source that fails while the store still opens its file does not end the process', async () => {
  assert.equal(await outputOf(await newFolder(), 'early'), 'ENOENT');
});

test('an error says what is wrong, never where the folder is', async () => {
  const folder = await newFolder();
  const file = join(folder, 'a-file');
  await writeFile(file, '');
  const store = localStore({ folder: file });
  const calls = {
    put: () => store.put('a', bytes('a')),
    get: () => store.get('a'),
    head: () => store.head('a'),
    delete: () => store.delete('a'),
    list: () => store.list(),
  };
  for (const [name, call] of Object.entries(calls)) {
    await assert.rejects(call(), (error) => {
      assert.ok(error instanceof StoreUnavailableError, `${name}: ${String(error)}`);
      assert.equal(error.code, 'store_unavailable');
      assert.equal(error.reason, 'ENOTDIR');
      const everything = Object.getOwnPropertyNames(error).filter((property) => property !== 'stack');
      assert.ok(!everything.some((property) => String(Reflect.get(error, property)).includes(folder)));
      return true;
    });
  }
});

/** Runs `work` while the system answers every sync of a folder with this error. */
async function whileFolderSyncFails(code: string, work: () => Promise<void>): Promise<void> {
  const handle = await open(fileURLToPath(import.meta.url), 'r');
  const prototype = Object.getPrototypeOf(handle) as typeof handle;
  await handle.close();
  const real = prototype.sync;
  let refused = 0;
  prototype.sync = async function (this: typeof handle) {
    if (!(await this.stat()).isDirectory()) return real.call(this);
    refused++;
    throw Object.assign(new Error(`${code}: fsync`), { code });
  };
  try {
    await work();
  } finally {
    prototype.sync = real;
  }
  assert.ok(refused > 0, 'no folder was synced, so nothing was tested');
}

for (const code of ['EINVAL', 'ENOTSUP']) {
  test(`a file system that can't sync a folder (${code}) keeps files all the same`, async () => {
    const folder = await newFolder();
    const store = localStore({ folder });
    await whileFolderSyncFails(code, async () => {
      for (const text of ['1', '2']) await store.put('a/over', bytes(text), { overwrite: true });
      await store.put('b/new', bytes('3'));
      await assert.rejects(store.put('b/new', bytes('4')), FileExistsError);
      assert.equal(await textOf(store, 'a/over'), '2');
      assert.equal(await textOf(store, 'b/new'), '3');
      assert.deepEqual(await readdir(join(folder, 'tmp')), []);
      await store.delete('a/over');
      assert.deepEqual(await readdir(join(folder, 'files')), ['b']);
    });
  });
}

test('a folder sync that really fails is told, as what it is', async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  await store.put('old', bytes('x'));
  const isDiskError = (error: unknown) => error instanceof StoreUnavailableError && error.reason === 'EIO';
  await whileFolderSyncFails('EIO', async () => {
    await assert.rejects(store.put('a/over', bytes('1'), { overwrite: true }), isDiskError);
    await assert.rejects(store.put('a/new', bytes('1')), isDiskError);
    await assert.rejects(store.delete('old'), isDiskError);
  });
  assert.deepEqual(await readdir(join(folder, 'tmp')), []);
});

// Root may delete anywhere, so there the system can't be made to refuse.
test('a temporary name that stays behind does not make a saved file an error', { skip: process.getuid?.() === 0 }, async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  const unfinished = join(folder, 'tmp');
  async function* body() {
    yield bytes('saved');
    await chmod(unfinished, 0o555);
  }
  try {
    await store.put('file', body());
    assert.equal((await readdir(unfinished)).length, 1);
  } finally {
    await chmod(unfinished, 0o755);
  }
  assert.equal(await textOf(store, 'file'), 'saved');
  assert.deepEqual(await keysOf(store), ['file']);
});

test('a damaged file is an error, not wrong bytes', async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  const path = join(folder, 'files/file@');
  await store.put('file', new Uint8Array(1024 * 1024));
  const open = await store.get('file');
  await truncate(path, 300 * 1024);
  await assert.rejects(new Response(open.body).arrayBuffer(), StoreUnavailableError);
  await writeFile(path, 'x'.repeat(1000));
  await assert.rejects(store.get('file'), StoreUnavailableError);
  await assert.rejects(store.head('file'), StoreUnavailableError);
});

test('a folder that lies too deep is refused when the store is made', () => {
  assert.throws(() => localStore({ folder: `/${'deep/'.repeat(1000)}` }), BadSettingsError);
});

/** Counts, while `work` runs, how many folders are opened and how many names are read out of them. */
async function looksOf(work: () => Promise<unknown>): Promise<{ folders: number; names: number }> {
  const one = await opendir(tmpdir());
  const prototype = Object.getPrototypeOf(one) as typeof one;
  await one.close();
  const real = prototype[Symbol.asyncIterator];
  const looks = { folders: 0, names: 0 };
  prototype[Symbol.asyncIterator] = async function* (this: typeof one) {
    looks.folders++;
    for await (const entry of real.call(this)) {
      looks.names++;
      yield entry;
    }
  } as typeof real;
  try {
    await work();
  } finally {
    prototype[Symbol.asyncIterator] = real;
  }
  assert.ok(looks.folders > 0, 'no folder was read, so nothing was counted');
  return looks;
}

test('a folder with more names than are held at once is listed in order, each page for one look at each name', async () => {
  const folder = await newFolder();
  const store = localStore({ folder });
  await store.put('n/0000', bytes('x'));
  const one = await readFile(join(folder, 'files/n/0000@'));
  const names = Array.from({ length: 4500 }, (_, i) => String(i).padStart(4, '0'));
  // Straight to disk: through the store it would take the disk's time for each.
  for (let i = 0; i < names.length; i += 100) {
    await Promise.all(names.slice(i, i + 100).map((name) => writeFile(join(folder, `files/n/${name}@`), one)));
  }
  const listed: string[] = [];
  const once = { folders: 1, names: names.length };
  for (let after: string | null = ''; after !== null; ) {
    let next: string | null = null;
    const looks = await looksOf(async () => {
      const page = await store.list({ prefix: 'n/', after: after ?? '' });
      listed.push(...page.files.map(({ key }) => key));
      next = page.next;
    });
    assert.deepEqual(looks, once, `the page after '${after}'`);
    after = next;
  }
  assert.deepEqual(listed, names.map((name) => `n/${name}`));
  // Neither does it matter how far back the prefix lies, or the one file asked for.
  assert.deepEqual(await looksOf(() => store.list({ prefix: 'n/44' })), once);
  assert.deepEqual(await looksOf(() => store.list({ prefix: 'n/', after: 'n/4400', limit: 1 })), once);
});
