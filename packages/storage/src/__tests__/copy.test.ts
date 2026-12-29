import assert from 'node:assert/strict';
import { appendFile, mkdir, readdir, readFile, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BadOptionError,
  type FileStore,
  type OpenFile,
  type PutOptions,
  ReportFileError,
  StoreUnavailableError,
} from '@pattern-stack/storage';
import { copyFiles, type CopyNumbers, type CopyOptions, type Finding } from '@pattern-stack/storage/copy';
import { localStore } from '@pattern-stack/storage/local';
import { memoryStore } from '@pattern-stack/storage/memory';
import { newFolder } from './_folder.ts';

const bytes = (text: string) => new Uint8Array(Buffer.from(text));
const textOf = async (store: FileStore, key: string) => new Response((await store.get(key)).body).text();
const HOUR = 60 * 60 * 1000;
const NOTHING = { count: 0, names: [] };

async function filled(files: Record<string, string>, store = memoryStore(), options?: PutOptions): Promise<FileStore> {
  for (const [key, text] of Object.entries(files)) await store.put(key, bytes(text), options);
  return store;
}

/** The same store, with every file an hour older: proofs count only for files that have lain still. */
function aged(store: FileStore): FileStore {
  const older = <T extends { modifiedAt: Date }>(file: T): T => ({ ...file, modifiedAt: new Date(file.modifiedAt.getTime() - HOUR) });
  return {
    ...store,
    get: async (...args) => older(await store.get(...args)),
    head: async (key) => {
      const facts = await store.head(key);
      return facts && older(facts);
    },
    list: async (options) => {
      const page = await store.list(options);
      return { ...page, files: page.files.map(older) };
    },
  };
}

/** Runs a copy, and holds what it told against what it answered. */
async function copy(options: CopyOptions) {
  const told: Finding[] = [];
  const answer = await copyFiles({ ...options, onFinding: (finding) => void told.push(finding) });
  const { bytesRead, ...counts } = answer.numbers;
  assert.equal(told.length, counts.different + counts.changed + counts.failed + counts.passedOver + counts.deleted + counts.onlyInTarget);
  const some = Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0));
  return { ...answer, bytesRead, counts: some, told: told.map(({ outcome, key }) => `${outcome} ${key}`).sort(), whys: told.map(({ why }) => why) };
}

const flipped = (piece: Uint8Array) => {
  const other = new Uint8Array(piece);
  other[0] = (other[0] ?? 0) ^ 1;
  return other;
};
const withBody = (file: OpenFile, change: (piece: Uint8Array) => Uint8Array<ArrayBuffer>): OpenFile => ({
  ...file,
  body: file.body.pipeThrough(new TransformStream({ transform: (piece, controller) => controller.enqueue(change(piece)) })),
});

test('from memory to a folder and back: every file, its bytes and its type', async () => {
  const from = memoryStore();
  const big = new Uint8Array(3 * 1024 * 1024 + 1).map((_, i) => i % 251);
  await from.put('big/file.bin', big, { contentType: 'application/x-big' });
  await filled({ empty: '', 'a/b': 'one', a: 'two', A: 'three', 'a-b': 'four' }, from, { contentType: 'text/plain; charset=utf-8' });
  const folder = localStore({ folder: await newFolder() });
  const back = memoryStore();
  for (const [source, target] of [[from, folder], [folder, back]] as const) {
    const { ok, counts, stopped, bytesRead } = await copy({ from: source, to: target });
    assert.deepEqual({ ok, counts, stopped }, { ok: true, counts: { copied: 6 }, stopped: null });
    assert.equal(bytesRead, 2 * (big.length + 15), 'read once there and once back');
  }
  for (const { key } of (await from.list()).files) {
    const [sent, arrived] = [await from.get(key), await back.get(key)];
    assert.equal(arrived.contentType, sent.contentType);
    const [one, other] = [await new Response(sent.body).arrayBuffer(), await new Response(arrived.body).arrayBuffer()];
    assert.equal(Buffer.compare(new Uint8Array(one), new Uint8Array(other)), 0, key);
  }
  assert.equal((await back.list()).files.length, 6);
});

test('a second run without a report compares by reading, and writes nothing', async () => {
  const from = await filled({ a: 'one', b: 'two' });
  const to = memoryStore();
  await copy({ from, to });
  const readOnly: FileStore = { ...to, put: () => assert.fail('it wrote'), delete: () => assert.fail('it deleted') };
  const { ok, counts, bytesRead } = await copy({ from, to: readOnly });
  assert.deepEqual({ ok, counts, bytesRead }, { ok: true, counts: { already: 2 }, bytesRead: 12 });
});

test('what differs in the target is told by name and left alone, and the run goes on', async () => {
  const files = { bytes: 'one', size: 'one', type: 'one', zebra: 'new' };
  const from = await filled(files);
  const to = await filled({ bytes: 'two', size: 'longer', other: 'mine' });
  await to.put('type', bytes('one'), { contentType: 'text/html' });
  const first = await copy({ from, to });
  assert.equal(first.ok, false);
  assert.deepEqual(first.told, ['different bytes', 'different size', 'different type', 'onlyInTarget other']);
  assert.deepEqual(first.findings.different.map(({ key, why }) => [key, why]).sort(), [['bytes', 'other bytes'], ['size', 'another size'], ['type', 'another type']]);
  assert.deepEqual(first.counts, { copied: 1, different: 3, onlyInTarget: 1 });
  assert.deepEqual([await textOf(to, 'bytes'), await textOf(to, 'size'), await textOf(to, 'other')], ['two', 'longer', 'mine']);

  const second = await copy({ from, to, overwrite: true });
  assert.deepEqual([second.ok, second.counts], [true, { copied: 3, already: 1, onlyInTarget: 1 }]);
  for (const [key, text] of Object.entries(files)) assert.equal(await textOf(to, key), text);
  assert.equal((await to.head('type'))?.contentType, 'application/octet-stream');
});

test('what the source holds and its list passes over: told, and not everything is there', async () => {
  const good = await filled(many(1500));
  const names = ['My invoice (1).pdf', 'M\u00fcller.pdf'];
  const from: FileStore = {
    ...good,
    // More than the page names.
    list: async (options) => ({ ...(await good.list(options)), passedOver: options?.after ? NOTHING : { count: 7, names } }),
  };
  const told: Finding[] = [];
  const answer = await copyFiles({ from, to: memoryStore(), onFinding: (finding) => void told.push(finding) });
  assert.deepEqual([answer.ok, answer.stopped, answer.numbers.copied, answer.numbers.passedOver], [false, null, 1500, 7]);
  assert.deepEqual(told.map(({ outcome, key }) => [outcome, key]), names.map((name) => ['passedOver', name]));
  assert.deepEqual(answer.findings.passedOver, told);
  // In the target it is nobody's loss.
  assert.equal((await copyFiles({ from: good, to: { ...memoryStore(), list: from.list } })).numbers.passedOver, 0);
});

test('a damaged file in a folder is not left out in silence', async () => {
  const folder = await newFolder();
  const from = await filled({ 'contract.pdf': 'x'.repeat(5000), good: 'one' }, localStore({ folder }));
  await truncate(join(folder, 'files/contract.pdf@'), 300);
  const { ok, counts, told } = await copy({ from, to: memoryStore() });
  assert.deepEqual([ok, counts, told], [false, { copied: 1, passedOver: 1 }, ['passedOver contract.pdf']]);
});

test('files only in the target are told and not touched, over many pages', async () => {
  const names = (first: number, count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k/${10_000 + first + i}`, 'x']));
  const from = await filled(names(1500, 1200));
  const to = await filled(names(0, 4000));
  const { ok, counts, told, findings } = await copy({ from, to });
  assert.deepEqual([ok, counts], [true, { already: 1200, onlyInTarget: 2800 }]);
  assert.equal(new Set(told).size, 2800, 'each is told once');
  assert.equal(findings.onlyInTarget.length, 1000, 'the answer keeps the first');
  assert.equal((await to.list({ after: 'k/13998' })).files.length, 1);
});

test('a target that lies is found out', async () => {
  const lies: Record<string, (good: FileStore) => FileStore> = {
    'keeps a wrong byte': (good) => ({
      ...good,
      async put(key, body, options) {
        const all = new Uint8Array(await new Response(body as ReadableStream).arrayBuffer());
        const stored = await good.put(key, all, options);
        await good.put(key, flipped(all), { contentType: options?.contentType ?? '', overwrite: true });
        return stored;
      },
    }),
    'gives a wrong byte': (good) => ({ ...good, get: async (...args) => withBody(await good.get(...args), flipped) }),
    'forgets the type': (good) => ({ ...good, put: (key, body, options) => good.put(key, body, { ...options, contentType: 'text/other' }) }),
    'keeps only the beginning': (good) => ({
      ...good,
      async put(key, body, options) {
        const stored = await good.put(key, body, options);
        await good.put(key, bytes('o'), { overwrite: true });
        return stored;
      },
    }),
    'says another size': (good) => ({ ...good, get: async (...args) => ({ ...(await good.get(...args)), size: 2 }) }),
    'keeps nothing': (good) => ({
      ...good,
      async put(key, body, options) {
        const stored = await good.put(key, body, options);
        await good.delete(key);
        return stored;
      },
    }),
    'reads nothing': (good) => ({ ...good, put: async (key) => ({ key, size: 3, sha256: '' }) }),
  };
  for (const [name, lie] of Object.entries(lies)) {
    const report = join(await newFolder(), 'report');
    const { ok, told } = await copy({ from: await filled({ a: 'one' }), to: lie(memoryStore()), report });
    assert.deepEqual([ok, told], [false, ['failed a']], `one that ${name}`);
    assert.ok(!(await readFile(report, 'utf8')).includes('sha256'), 'nothing is proved');
  }
});

test('a source that gives fewer bytes than it says leaves nothing in the target', async () => {
  const good = await filled({ a: 'one', b: 'two' });
  const from: FileStore = {
    ...good,
    get: async (key) => (key === 'a' ? withBody(await good.get(key), () => new Uint8Array(1)) : good.get(key)),
  };
  const to = memoryStore();
  const { told, counts } = await copy({ from, to });
  assert.deepEqual([told, counts], [['failed a'], { copied: 1, failed: 1 }]);
  assert.equal(await to.head('a'), null);
});

test('a source in use: what is deleted or changed during the run is told as such', async () => {
  const good = await filled({ after: 'one', before: 'one', changed: 'one', middle: 'one', still: 'one' });
  const to = memoryStore();
  let looked = 0;
  const from: FileStore = {
    ...good,
    async get(key) {
      if (key === 'before') await good.delete(key);
      const file = await good.get(key);
      if (key !== 'middle') return file;
      // As S3 does: the rest of the old file is gone.
      await good.put(key, bytes('longer'), { overwrite: true });
      return { ...file, body: new ReadableStream({ pull: () => Promise.reject(new StoreUnavailableError('the file was changed')) }) };
    },
    async head(key) {
      looked++;
      if (key === 'after') await good.delete(key);
      if (key === 'changed') await good.put(key, bytes('longer'), { overwrite: true });
      return good.head(key);
    },
  };
  const { ok, told, counts, stopped } = await copy({ from, to });
  assert.ok(looked > 0);
  assert.deepEqual([ok, stopped, counts], [false, null, { copied: 1, changed: 2, deleted: 2 }]);
  assert.deepEqual(told, ['changed changed', 'changed middle', 'deleted after', 'deleted before']);
  assert.equal(await to.head('middle'), null);
});

test('only deleted files: everything the source has is there', async () => {
  const good = await filled({ a: 'one', b: 'two' });
  const from: FileStore = {
    ...good,
    async get(key) {
      if (key === 'a') await good.delete(key);
      return good.get(key);
    },
  };
  const { ok, counts } = await copy({ from, to: memoryStore() });
  assert.deepEqual([ok, counts], [true, { copied: 1, deleted: 1 }]);
});

test('a file that somebody else puts into the target meanwhile is written over only by leave', async () => {
  for (const [theirs, outcome] of [['one', 'already'], ['two', 'different']] as const) {
    for (const overwrite of [false, true]) {
      const good = memoryStore();
      let puts = 0;
      const to: FileStore = {
        ...good,
        async put(key, body, options) {
          if (puts++ === 0) await good.put(key, bytes(theirs));
          return good.put(key, body, options);
        },
      };
      const { counts } = await copy({ from: await filled({ a: 'one' }), to, overwrite });
      assert.deepEqual(counts, overwrite ? { copied: 1 } : { [outcome]: 1 });
      assert.equal(await textOf(good, 'a'), overwrite ? 'one' : theirs);
    }
  }
});

test('a target that takes the folder `a` for a file: `a` goes first, and later only by writing over', async () => {
  const good = memoryStore();
  const to: FileStore = {
    ...good,
    async put(key, body, options) {
      await new Promise((done) => setTimeout(done, key === 'a' ? 20 : 0));
      if (!options?.overwrite && (await good.list({ prefix: `${key}/` })).files.length > 0) throw new StoreUnavailableError('no');
      return good.put(key, body, options);
    },
  };
  const from = await filled({ a: 'one', 'a/b': 'two', 'a/c': 'three' });
  assert.deepEqual((await copy({ from, to })).counts, { copied: 3 });
  await good.delete('a');
  const { told, whys } = await copy({ from, to });
  assert.deepEqual(told, ['failed a']);
  assert.deepEqual(whys, ['the target says: The file store failed: no.']);
  assert.deepEqual((await copy({ from, to, overwrite: true })).counts, { copied: 1, already: 2 });
});

const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`f/${1000 + i}`, 'some bytes']));
const down = () => Promise.reject(new StoreUnavailableError('ECONNREFUSED'));

test('one file that fails does not end the run', async () => {
  const good = await filled(many(100));
  const from: FileStore = {
    ...good,
    get: async (key) => {
      if (key.endsWith('7')) throw key === 'f/1007' ? new TypeError('/secret/path') : new StoreUnavailableError('EIO');
      return good.get(key);
    },
  };
  const { ok, counts, stopped, whys } = await copy({ from, to: memoryStore() });
  assert.deepEqual([ok, counts, stopped], [false, { copied: 90, failed: 10 }, null]);
  assert.ok(whys.includes('the source says: an unexpected error (TypeError)'));
  assert.ok(whys.includes('the source says: The file store failed: EIO.'));
});

test('a store that goes down ends the run soon, and says which one', async () => {
  for (const side of ['from', 'to'] as const) {
    let calls = 0;
    let dead = Number.POSITIVE_INFINITY;
    const dying = (good: FileStore): FileStore => {
      const unlessDead = <A extends unknown[], T>(work: (...args: A) => Promise<T>) => (...args: A) => (++calls > dead ? down() : work(...args));
      return { put: unlessDead(good.put), get: unlessDead(good.get), head: unlessDead(good.head), delete: unlessDead(good.delete), list: unlessDead(good.list) };
    };
    const stores = { from: await filled(many(500)), to: memoryStore() };
    dead = 100;
    const { ok, stopped, counts } = await copy({ ...stores, [side]: dying(stores[side]) });
    assert.equal(ok, false);
    assert.deepEqual(stopped, { store: side, why: 'The file store failed: ECONNREFUSED.' });
    assert.ok((counts.copied ?? 0) > 10);
    assert.equal(counts.failed, undefined, 'a store that is down is no fault of a file');
    assert.ok(calls < 150, `it was asked ${calls} times`);
  }
});

test('a target that is full, though it answers, ends the run', async () => {
  let puts = 0;
  const good = memoryStore();
  const to: FileStore = {
    ...good,
    put: (...args) => (++puts > 50 ? Promise.reject(new StoreUnavailableError('ENOSPC')) : good.put(...args)),
  };
  const { stopped, counts } = await copy({ from: await filled(many(500)), to });
  assert.deepEqual(stopped, { store: 'to', why: 'The file store failed: ENOSPC.' });
  assert.equal(counts.copied, 50);
  assert.ok(puts < 100, `it was asked ${puts} times`);
});

test('a list that fails, or lies, ends the run', async () => {
  const good = await filled(many(1500));
  const lists: Record<string, FileStore['list']> = {
    'fails later': (options) => (options?.after ? down() : good.list(options)),
    'is out of order': async (options) => {
      const page = await good.list(options);
      return { ...page, files: page.files.reverse() };
    },
    'goes round': async () => ({ files: [], next: 'f', passedOver: NOTHING }),
    'is empty all at once': async (options) => (options?.after || options?.limit === 1 ? { files: [], next: null, passedOver: NOTHING } : good.list(options)),
  };
  for (const [name, list] of Object.entries(lists)) {
    const { ok, stopped } = await copy({ from: { ...good, list }, to: memoryStore() });
    assert.deepEqual([ok, stopped?.store], [false, 'from'], `a list that ${name}`);
  }
});

test('no more files at once than asked for, and a file passes piece by piece', async () => {
  let open = 0;
  let most = 0;
  let given = 0;
  let ahead = 0;
  const files = await filled(many(30));
  const PIECES = 200;
  const from: FileStore = {
    ...files,
    async get(key) {
      open++;
      most = Math.max(most, open);
      const facts = await files.head(key);
      assert.ok(facts);
      let left = PIECES;
      const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
        {
          pull(controller) {
            given++;
            controller.enqueue(new Uint8Array(1000));
            if (--left === 0) controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return { ...facts, size: PIECES * 1000, range: { offset: 0, length: PIECES * 1000 }, body };
    },
  };
  const kept = memoryStore();
  const to: FileStore = {
    ...kept,
    async put(key, body, options) {
      const counted = async function* () {
        for await (const piece of body as AsyncIterable<Uint8Array>) {
          given--;
          ahead = Math.max(ahead, given);
          yield piece;
        }
      };
      const stored = await kept.put(key, counted(), options);
      open--;
      return stored;
    },
  };
  // The facts of `head` are those of the small file, so each is told as changed; the copying is what counts here.
  await copy({ from, to, atOnce: 3 });
  assert.equal(most, 3);
  assert.ok(ahead <= 6, `${ahead} pieces were read ahead`);
  for (const atOnce of [0, 65, 1.5, Number.NaN]) await assert.rejects(copyFiles({ from, to, atOnce }), BadOptionError);
});

test('a mistake in a callback is thrown, and the copy ends', async () => {
  const mistake = new Error('mine');
  const fail = () => {
    throw mistake;
  };
  const from = await filled(many(50));
  for (const on of [{ onProgress: fail }, { onFinding: fail }, { onFinding: async () => fail() }]) {
    await assert.rejects(copyFiles({ from, to: await filled({ a: 'x' }), ...on }), (error) => error === mistake);
  }
});

test('the numbers go on while a long file passes', async () => {
  const seen: CopyNumbers[] = [];
  const from = memoryStore();
  await from.put('long', new Uint8Array(1024 * 1024));
  await copyFiles({ from, to: memoryStore(), onProgress: (numbers) => void seen.push(numbers) });
  assert.ok(seen.length > 20);
  assert.deepEqual([seen[0]?.copied, seen.at(-1)?.copied], [0, 1]);
});

const linesOf = async (report: string) => (await readFile(report, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));

test('with a report, what is proved is not read again, and what changed since is', async () => {
  const report = join(await newFolder(), 'report');
  const plain = await filled({ a: 'one', b: 'two', c: 'three', d: 'four' });
  const from = aged(plain);
  const to = memoryStore();
  assert.deepEqual((await copy({ from, to, report })).counts, { copied: 4 });
  const [header, ...proofs] = await linesOf(report);
  assert.deepEqual(Object.keys(header), ['report']);
  const a = proofs.find(({ key }) => key === 'a');
  assert.deepEqual([a.size, a.sha256.length, Math.abs(Date.parse(a.at) - Date.now()) < 60_000], [3, 64, true]);

  const again = await copy({ from, to, report });
  assert.deepEqual([again.ok, again.counts, again.bytesRead], [true, { already: 4 }, 0]);

  await new Promise((done) => setTimeout(done, 5));
  await plain.put('a', bytes('ONE'), { overwrite: true });
  await to.put('b', bytes('TWO'), { overwrite: true });
  await to.delete('c');
  const third = await copy({ from, to, report });
  assert.deepEqual([third.told, third.counts], [['different a', 'different b'], { copied: 1, already: 1, different: 2 }]);
  assert.deepEqual((await copy({ from, to, report, overwrite: true })).counts, { copied: 2, already: 2 });
  assert.equal((await copy({ from, to, report })).bytesRead, 0);
  assert.equal(new Set((await linesOf(report)).map(({ key }) => key)).size, 5);
});

test('a proof does not count for a source file that was written just before', async () => {
  const report = join(await newFolder(), 'report');
  const from = await filled({ a: 'one' });
  const to = memoryStore();
  await copy({ from, to, report });
  const { counts, bytesRead } = await copy({ from, to, report });
  assert.deepEqual([counts, bytesRead], [{ already: 1 }, 6]);
});

test('a time told to the second is the same as one told to the millisecond', async () => {
  const report = join(await newFolder(), 'report');
  const good = aged(await filled({ a: 'one' }));
  const from: FileStore = {
    ...good,
    get: async (key) => {
      const file = await good.get(key);
      return { ...file, modifiedAt: new Date(Math.floor(file.modifiedAt.getTime() / 1000) * 1000) };
    },
  };
  const to = memoryStore();
  await copy({ from, to, report });
  assert.equal((await copy({ from, to, report })).bytesRead, 0);
});

test('a crash in the middle of a line spoils nothing but that line', async () => {
  const from = aged(await filled({ a: 'one', b: 'two', c: 'three' }));
  const to = memoryStore();
  const report = join(await newFolder(), 'report');
  await copy({ from, to, report });
  const whole = await readFile(report, 'utf8');
  const header = whole.indexOf('\n') + 1;
  const last = whole.trimEnd().lastIndexOf('\n') + 1;
  // Cut anywhere in the last line, and in the first one.
  for (const length of [last, last + 1, last + 30, whole.length - 1, header, header - 1, 5, 0]) {
    await writeFile(report, whole.slice(0, length));
    const proved = length >= last ? 2 : 0;
    const { ok, counts, bytesRead } = await copy({ from, to, report });
    assert.deepEqual([ok, counts], [true, { already: 3 }], `cut at ${length}`);
    assert.equal(bytesRead === 0, false);
    assert.ok(proved === 2 ? bytesRead <= 10 : bytesRead === 22, `cut at ${length}, it read ${bytesRead} bytes`);
    assert.equal((await copy({ from, to, report })).bytesRead, 0, 'the next run has a whole report again');
  }
  // Two crashes, one after the other, and a line that is no proof.
  await writeFile(report, whole.slice(0, last + 30));
  await copy({ from, to, report });
  await appendFile(report, `{"key":"a","size":3}\nnonsense \xff\n${whole.slice(header, header + 40)}`, 'latin1');
  assert.equal((await copy({ from, to, report })).bytesRead, 0);
  for (const line of await linesOf(report)) assert.ok(line.report || line.sha256);
});

test('another file is never taken for a report, and stays as it is', async () => {
  const folder = await newFolder();
  const [from, to] = [await filled({ a: 'one' }), memoryStore()];
  const settings = join(folder, 'settings.json');
  await writeFile(settings, '{"backend":"memory"}');
  await mkdir(join(folder, 'sub'));
  for (const report of [settings, join(folder, 'sub'), join(folder, 'not/there')]) {
    await assert.rejects(copyFiles({ from, to, report }), (error) => {
      assert.ok(error instanceof ReportFileError);
      assert.ok(!`${error.message} ${error.reason}`.includes(folder));
      return true;
    });
  }
  assert.equal(await readFile(settings, 'utf8'), '{"backend":"memory"}');
  assert.deepEqual((await readdir(folder)).sort(), ['settings.json', 'sub']);
  assert.equal(await to.head('a'), null);
});

test('very many files, the first of them slow: the report is read in order all the same', async () => {
  const COUNT = 25_000;
  const plain = memoryStore();
  const key = (i: number) => `k/${100_000 + i}`;
  for (let i = 0; i < COUNT; i++) await plain.put(key(i), bytes('x'));
  const good = aged(plain);
  let begun = 0;
  let mostBegun = 0;
  const from: FileStore = {
    ...good,
    async get(name) {
      begun++;
      if (name !== key(0)) return good.get(name);
      // Until the others stand still, because no more may begin.
      for (let before = -1; before !== begun; ) {
        before = begun;
        await new Promise((done) => setTimeout(done, 300));
      }
      mostBegun = begun;
      return good.get(name);
    },
  };
  const to = memoryStore();
  const report = join(await newFolder(), 'report');
  const first = await copy({ from, to, report });
  assert.deepEqual([first.ok, first.counts], [true, { copied: COUNT }]);
  assert.equal(mostBegun, 10_000);
  const second = await copy({ from: good, to, report });
  assert.deepEqual([second.counts, second.bytesRead], [{ already: COUNT }, 0]);
  assert.equal((await linesOf(report)).filter(({ key }) => key).length, COUNT);
});
