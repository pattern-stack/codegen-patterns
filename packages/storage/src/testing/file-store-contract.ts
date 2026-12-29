import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  BadKeyError,
  BadOptionError,
  FileExistsError,
  FileNotFoundError,
  type FileStoreError,
  RangeNotSatisfiableError,
  StoreUnavailableError,
} from '../errors.ts';
import type { FileBody, FilePage, FileStore, ListOptions } from '../file-store.ts';
import { MAX_KEY_LENGTH, MAX_SEGMENT_LENGTH } from '../keys.ts';
import { bytesOf, heldMemory, inPieces, pattern, readAll, sha256 } from './bytes.ts';

/** A store under test. It needn't be empty: every case keeps to a prefix of its own and takes its files away. */
export interface FileStoreHarness {
  store: FileStore;
  /** The store itself is this process's memory, so a big file does make it grow. Leave it out for any other. */
  keepsFilesInMemory?: boolean;
  /** How many files or connections the store has open now, if that can be counted. */
  openHandles?(): Promise<number>;
  /**
   * Puts something into the store past this package, as somebody else would, under a name that is no key (`a b`). Answers
   * how to take it away. Leave it out only for a store that nobody else can reach.
   */
  layOther?(name: string): Promise<() => Promise<void>>;
}

/** One case. Framework-free: register each with your runner (`test(c.name, c.run)`). */
export interface ContractCase {
  name: string;
  /** Moves many files or many bytes. Give it minutes over a network, or leave it out of a quick run and say so. */
  slow: boolean;
  run: () => Promise<void>;
}

interface Bench extends FileStoreHarness {
  /** A key, or a beginning of keys, of this case alone. */
  at(name: string): string;
}

const KB = 1024;
const MB = 1024 * KB;
/** Over 5 MB, S3 takes a file in parts: another path through an adapter. */
const IN_PARTS = 6 * MB;

/**
 * What every file store does. Give a function that answers a store; it is called once for each case, and may answer the
 * same store every time.
 */
export function fileStoreContract(open: () => FileStoreHarness | Promise<FileStoreHarness>): ContractCase[] {
  return CASES.map(({ name, slow = false, check }) => ({
    name,
    slow,
    async run() {
      const harness = await open();
      const own = `contract-${randomUUID()}/`;
      const bench: Bench = { ...harness, at: (rest) => own + rest };
      try {
        await check(bench);
      } finally {
        await clear(harness.store, own);
      }
    },
  }));
}

const CASES: { name: string; slow?: boolean; check: (bench: Bench) => Promise<void> }[] = [
  {
    name: 'bytes come back as they went in',
    async check({ store, at }) {
      for (const size of [1, 1000, 64 * KB, 256 * KB + 1, MB]) {
        const bytes = pattern(size);
        await store.put(at(`of-${size}`), bytes);
        const file = await store.get(at(`of-${size}`));
        assert.equal(file.key, at(`of-${size}`));
        assert.equal(file.size, size);
        assert.deepEqual(file.range, { offset: 0, length: size });
        assertSame(await readAll(file.body), bytes);
      }
    },
  },
  {
    name: 'a stream comes back as it went in, however it was cut',
    async check({ store, at }) {
      const bytes = pattern(700 * KB);
      const cut = (...sizes: number[]) => {
        let from = 0;
        return [...sizes, bytes.length].map((size) => bytes.subarray(from, (from += size)));
      };
      const web = (pieces: Uint8Array[]) =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            const piece = pieces.shift();
            if (piece) controller.enqueue(piece);
            else controller.close();
          },
        });
      const bodies: Record<string, FileBody> = {
        'a-web-stream': web(cut(1, 2, 3, 500 * KB)),
        'a-generator': inPieces(...cut(7, 0, 0, 300 * KB, 1)),
        'one-piece': inPieces(bytes),
      };
      for (const [name, body] of Object.entries(bodies)) {
        const stored = await store.put(at(name), body);
        assert.deepEqual(stored, { key: at(name), size: bytes.length, sha256: sha256(bytes) });
        assertSame(await contentOf(store, at(name)), bytes);
      }
    },
  },
  {
    name: 'put answers the key, the size and the SHA-256',
    async check({ store, at }) {
      assert.deepEqual(await store.put(at('abc'), bytesOf('abc')), {
        key: at('abc'),
        size: 3,
        sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      });
    },
  },
  {
    name: 'the type is kept',
    async check({ store, at }) {
      const types = ['image/png', 'text/plain; charset=utf-8', 'multipart/mixed; boundary="a b\\c"', 'application/vnd.x+json'];
      for (const [i, contentType] of types.entries()) {
        await store.put(at(`${i}`), bytesOf('x'), { contentType });
        assert.equal((await store.head(at(`${i}`)))?.contentType, contentType);
        const file = await store.get(at(`${i}`));
        await file.body.cancel();
        assert.equal(file.contentType, contentType);
      }
    },
  },
  {
    name: 'without a type it is application/octet-stream',
    async check({ store, at }) {
      await store.put(at('page.html'), bytesOf('<p>'));
      assert.equal((await store.head(at('page.html')))?.contentType, 'application/octet-stream');
    },
  },
  {
    name: 'an empty file is a file',
    async check({ store, at }) {
      const bodies: Record<string, FileBody> = { bytes: new Uint8Array(0), stream: inPieces() };
      for (const [name, body] of Object.entries(bodies)) {
        const stored = await store.put(at(name), body, { contentType: 'text/plain' });
        assert.deepEqual(stored, { key: at(name), size: 0, sha256: sha256(new Uint8Array(0)) });
        const file = await store.get(at(name));
        assert.deepEqual([file.size, file.contentType, file.range], [0, 'text/plain', { offset: 0, length: 0 }]);
        assert.equal((await readAll(file.body)).length, 0);
        assert.equal((await store.head(at(name)))?.size, 0);
      }
      assert.deepEqual((await store.list({ prefix: at('') })).files.map((file) => file.size), [0, 0]);
    },
  },
  {
    name: 'a range gives those bytes and says which',
    async check({ store, at }) {
      const bytes = pattern(600 * KB);
      await store.put(at('file'), bytes, { contentType: 'audio/mpeg' });
      const ranges: [offset: number, length: number | undefined, given: number][] = [
        [0, undefined, bytes.length],
        [100, undefined, bytes.length - 100],
        [0, 1, 1],
        [5, 10, 10],
        [255 * KB, 300 * KB, 300 * KB],
        [bytes.length - 1, 1, 1],
        [bytes.length - 10, 1000, 10],
        [bytes.length - 1, undefined, 1],
      ];
      for (const [offset, length, given] of ranges) {
        const file = await store.get(at('file'), { range: length === undefined ? { offset } : { offset, length } });
        assert.deepEqual(file.range, { offset, length: given });
        assert.deepEqual([file.size, file.contentType], [bytes.length, 'audio/mpeg']);
        assertSame(await readAll(file.body), bytes.subarray(offset, offset + given));
      }
    },
  },
  {
    name: 'a range that begins at or after the end is refused, with the size',
    async check({ store, at }) {
      await store.put(at('ten'), pattern(10));
      await store.put(at('empty'), pattern(0));
      for (const [name, offset, size] of [['ten', 10, 10], ['ten', 5000, 10], ['empty', 0, 0]] as const) {
        const error = await refusal(store.get(at(name), { range: { offset } }), RangeNotSatisfiableError);
        assert.deepEqual([error.code, error.size, error.key], ['range_not_satisfiable', size, at(name)]);
      }
      await refusal(store.get(at('none'), { range: { offset: 0 } }), FileNotFoundError);
    },
  },
  {
    name: 'a file that is not there: get throws, head answers null, delete is silent',
    async check({ store, at }) {
      const error = await refusal(store.get(at('none')), FileNotFoundError);
      assert.deepEqual([error.code, error.key], ['file_not_found', at('none')]);
      assert.equal(await store.head(at('none')), null);
      await store.delete(at('none'));
      await store.delete(at('no/folder/either'));
    },
  },
  {
    name: 'delete takes away that file and no other',
    async check({ store, at }) {
      for (const name of ['a', 'a/b', 'a/c', 'ab']) await store.put(at(name), bytesOf(name));
      await store.delete(at('a/b'));
      await store.delete(at('a'));
      assert.equal(await store.head(at('a')), null);
      await refusal(store.get(at('a/b')), FileNotFoundError);
      assert.deepEqual(await keysUnder(store, at('')), [at('a/c'), at('ab')]);
      assert.equal(await textOf(store, at('a/c')), 'a/c');
      await store.put(at('a/b'), bytesOf('again'));
      assert.equal(await textOf(store, at('a/b')), 'again');
    },
  },
  {
    name: 'with overwrite, put writes over a file, its type too',
    async check({ store, at }) {
      await store.put(at('file'), bytesOf('the first, a longer one'), { contentType: 'text/plain' });
      await store.put(at('file'), bytesOf('second'), { contentType: 'text/html', overwrite: true });
      assert.equal(await textOf(store, at('file')), 'second');
      const { size, contentType } = (await store.head(at('file'))) ?? {};
      assert.deepEqual([size, contentType], [6, 'text/html']);
      await store.put(at('file'), bytesOf('third'), { overwrite: true });
      assert.equal((await store.head(at('file')))?.contentType, 'application/octet-stream');
      await store.put(at('new'), bytesOf('new'), { overwrite: true });
      assert.equal(await textOf(store, at('new')), 'new');
      assert.deepEqual(await keysUnder(store, at('')), [at('file'), at('new')]);
    },
  },
  {
    name: 'the old file is readable until the new one is whole',
    async check({ store, at }) {
      for (const size of [100, IN_PARTS]) {
        const key = at(`of-${size}`);
        const fresh = at(`fresh-${size}`);
        const next = pattern(size, 2);
        await store.put(key, bytesOf('old'), { contentType: 'text/old' });
        let looks = 0;
        const oldIsThere = async () => {
          assert.equal(await textOf(store, key), 'old');
          const { size: before, contentType } = (await store.head(key)) ?? {};
          assert.deepEqual([before, contentType], [3, 'text/old']);
          looks++;
        };
        const nothingIsThere = async () => {
          assert.equal(await store.head(fresh), null);
          assert.ok(!(await keysUnder(store, at(''))).includes(fresh), 'half a file is not listed');
          looks++;
        };
        await store.put(key, inTwo(next, oldIsThere), { contentType: 'text/new', overwrite: true });
        await store.put(fresh, inTwo(next, nothingIsThere));
        assert.equal(looks, 2);
        assertSame(await contentOf(store, key), next);
        assertSame(await contentOf(store, fresh), next);
      }
    },
  },
  {
    name: 'a file written over or deleted while it is read: the old one or an error, never a mix',
    async check({ store, at }) {
      const old = pattern(IN_PARTS, 1);
      const changes: Record<string, (key: string) => Promise<unknown>> = {
        'written-over': (key) => store.put(key, pattern(IN_PARTS, 2), { overwrite: true }),
        deleted: (key) => store.delete(key),
      };
      for (const [name, change] of Object.entries(changes)) {
        await store.put(at(name), old);
        const reader = (await store.get(at(name))).body.getReader();
        const pieces = [(await reader.read()).value ?? bytesOf('')];
        await change(at(name));
        try {
          for (let step = await reader.read(); !step.done; step = await reader.read()) pieces.push(step.value);
        } catch (error) {
          assert.ok(error instanceof StoreUnavailableError, `${name}: ${String(error)}`);
          continue;
        }
        assertSame(new Uint8Array(Buffer.concat(pieces)), old);
      }
    },
  },
  {
    name: 'a taken key is refused, and its file stays as it is',
    async check({ store, at }) {
      await store.put(at('file'), bytesOf('first'), { contentType: 'text/plain' });
      for (const body of [bytesOf('second'), inPieces(bytesOf('sec'), bytesOf('ond')), pattern(IN_PARTS)]) {
        const error = await refusal(store.put(at('file'), body, { contentType: 'text/html' }), FileExistsError);
        assert.deepEqual([error.code, error.key], ['file_exists', at('file')]);
      }
      await refusal(store.put(at('file'), bytesOf('second'), { overwrite: false }), FileExistsError);
      assert.equal(await textOf(store, at('file')), 'first');
      assert.equal((await store.head(at('file')))?.contentType, 'text/plain');
      await store.delete(at('file'));
      await store.put(at('file'), bytesOf('third'));
      assert.equal(await textOf(store, at('file')), 'third');
    },
  },
  {
    name: 'many writers of a new key at once: exactly one wins',
    async check({ store, at }) {
      for (const [round, size] of [10, 10, 10, 10, 10, IN_PARTS].entries()) {
        const key = at(`round-${round}`);
        const writers = Array.from({ length: size === IN_PARTS ? 2 : 8 }, (_, i) => pattern(size, i + 1));
        const together = meeting(writers.length);
        const results = await Promise.allSettled(
          writers.map((bytes, i) => store.put(key, inTwo(bytes, together), { contentType: `text/${i}` })),
        );
        const won = results.flatMap((result, i) => (result.status === 'fulfilled' ? [i] : []));
        assert.equal(won.length, 1, `${won.length} writers were told that they won`);
        for (const result of results) {
          if (result.status === 'rejected') assert.ok(result.reason instanceof FileExistsError, String(result.reason));
        }
        const winner = won[0] ?? 0;
        assertSame(await contentOf(store, key), writers[winner] ?? bytesOf(''));
        assert.equal((await store.head(key))?.contentType, `text/${winner}`);
      }
    },
  },
  {
    name: 'with many writers at once, a file and its type belong together',
    async check({ store, at }) {
      const key = at('file');
      const bodies = Array.from({ length: 6 }, (_, i) => pattern(1000 + i, i + 1));
      const fits = async () => {
        const file = await store.get(key);
        const writer = Number(file.contentType.slice('text/'.length));
        assert.equal(file.size, 1000 + writer);
        assertSame(await readAll(file.body), bodies[writer] ?? bytesOf(''));
      };
      await store.put(key, bodies[0] ?? bytesOf(''), { contentType: 'text/0' });
      for (let round = 0; round < 5; round++) {
        await Promise.all([
          ...bodies.map((bytes, i) => store.put(key, bytes, { contentType: `text/${i}`, overwrite: true })),
          ...bodies.map(fits),
        ]);
        await fits();
      }
    },
  },
  {
    name: 'a source that breaks leaves the old file, or none, and its own error',
    async check({ store, at }) {
      await store.put(at('old'), bytesOf('old'), { contentType: 'text/plain' });
      for (const size of [0, 100, IN_PARTS]) {
        for (const name of ['old', 'new']) {
          for (const overwrite of name === 'new' ? [false, true] : [true]) {
            const broke = new Error('the sender hung up');
            const body = async function* () {
              if (size > 0) yield pattern(size);
              throw broke;
            };
            await assert.rejects(store.put(at(name), body(), { overwrite }), (error) => error === broke);
          }
        }
      }
      const web = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytesOf('half'));
        },
        pull(controller) {
          controller.error(new Error('gone'));
        },
      });
      await assert.rejects(store.put(at('new'), web), /gone/);
      // What JavaScript lets through: a Node stream with an encoding gives texts.
      const texts = inPieces(bytesOf('half'), 'text' as unknown as Uint8Array);
      await refusal(store.put(at('new'), texts), BadOptionError);
      assert.equal(await textOf(store, at('old')), 'old');
      assert.equal((await store.head(at('old')))?.contentType, 'text/plain');
      assert.equal(await store.head(at('new')), null);
      assert.deepEqual(await keysUnder(store, at('')), [at('old')]);
    },
  },
  {
    name: 'a Node stream that fails before it is read: its own error, and the process goes on',
    async check({ store, at }) {
      for (const overwrite of [false, true]) {
        const broke = new Error('no such file');
        const body = new Readable({ read() {} });
        // Nobody listening would end the process, and this run with it. So it is noted instead.
        let unheard = false;
        const emit = body.emit.bind(body);
        body.emit = (event: string | symbol, ...args: unknown[]) => {
          if (event !== 'error' || body.listenerCount('error') > 0) return emit(event, ...args);
          unheard = true;
          return false;
        };
        body.destroy(broke);
        await assert.rejects(store.put(at('file'), body, { overwrite }), (error) => error === broke);
        assert.ok(!unheard, 'nobody listened when the source failed');
        assert.equal(await store.head(at('file')), null);
      }
    },
  },
  {
    name: 'a put that is refused lets go of its source',
    async check({ store, at }) {
      await store.put(at('taken'), bytesOf('x'));
      const refusals: Record<string, (body: FileBody) => Promise<unknown>> = {
        'a bad key': (body) => refusal(store.put(at('a b'), body), BadKeyError),
        'a bad type': (body) => refusal(store.put(at('new'), body, { contentType: 'png' }), BadOptionError),
        'a taken key': (body) => refusal(store.put(at('taken'), body), FileExistsError),
      };
      for (const [why, refused] of Object.entries(refusals)) {
        const node = new Readable({ read() {} });
        node.push(bytesOf('more to come'));
        if (why === 'a taken key') node.push(null);
        await refused(node);
        assert.ok(node.destroyed, `${why}: the Node stream is still open`);
        if (why === 'a taken key') continue;
        let cancelled = false;
        await refused(new ReadableStream({ cancel: () => void (cancelled = true) }));
        assert.ok(cancelled, `${why}: the web stream was not cancelled`);
      }
    },
  },
  {
    name: 'a buffer that is changed afterwards changes no file',
    async check({ store, at }) {
      const mine = bytesOf('mine');
      await store.put(at('bytes'), mine);
      mine.fill(0);
      assert.equal(await textOf(store, at('bytes')), 'mine');
      const read = await contentOf(store, at('bytes'));
      read.fill(0);
      const { value } = await (await store.get(at('bytes'))).body.getReader().read();
      value?.fill(0);
      assert.equal(await textOf(store, at('bytes')), 'mine');
      // A source with one buffer for all its pieces.
      const reused = async function* () {
        const buffer = new Uint8Array(3);
        for (const text of ['one', 'two', 'six']) {
          buffer.set(bytesOf(text));
          yield buffer;
        }
      };
      const stored = await store.put(at('stream'), reused());
      assert.equal(await textOf(store, at('stream')), 'onetwosix');
      assert.equal(stored.sha256, sha256(bytesOf('onetwosix')));
    },
  },
  {
    name: 'the facts are the same from head, get and list',
    async check({ store, at }) {
      await store.put(at('file'), pattern(1234), { contentType: 'image/png' });
      const head = await store.head(at('file'));
      assert.ok(head);
      const { body, range: _, ...opened } = await store.get(at('file'));
      await body.cancel();
      const { contentType, ...listed } = head;
      assert.deepEqual({ key: head.key, size: head.size, contentType }, { key: at('file'), size: 1234, contentType: 'image/png' });
      assert.ok(Math.abs(head.modifiedAt.getTime() - Date.now()) < 24 * 60 * 60 * 1000, 'modified about now');
      // To the second: HTTP has no finer time, an S3 list does.
      const coarse = <T extends { modifiedAt: Date }>(facts: T) => ({
        ...facts,
        modifiedAt: Math.floor(facts.modifiedAt.getTime() / 1000),
      });
      assert.deepEqual(coarse(opened), coarse(head));
      const page = await store.list({ prefix: at('') });
      assert.deepEqual(page.files.map(coarse), [coarse(listed)]);
    },
  },
  {
    name: 'a list is in the order of the keys, by their bytes',
    async check({ store, at }) {
      const names = ['B', 'Z/a', '_', 'a', 'a-b', 'a.b', 'a/b', 'a/b-c', 'a/b/c', 'a0', 'aB', 'a_', 'aa', 'b', 'b/A', 'b/a', '-', '0', '10', '9'];
      // Not in their order, but `a` before `a/b`: the other way round has a case of its own.
      const mixed = [...names].reverse().sort((a, b) => a.length - b.length);
      for (const name of mixed) await store.put(at(name), bytesOf(name));
      const inOrder = names.map(at).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      assert.deepEqual(await keysUnder(store, at('')), inOrder);
      const order = (first: string, second: string) => inOrder.indexOf(at(first)) < inOrder.indexOf(at(second));
      assert.ok(order('a-b', 'a/b') && order('a/b', 'a0') && order('B', 'a'), 'the case itself has the order right');
    },
  },
  {
    name: 'pages of any size: no gap and no double',
    async check({ store, at }) {
      const names = ['A', 'a', 'a-b', 'a/b/c', 'a/b/d', 'a/c', 'a0', 'b/c/d/e', 'b/d', 'c'];
      for (const name of names) await store.put(at(name), bytesOf(name));
      for (let limit = 1; limit <= names.length + 1; limit++) {
        const pages = await pagesOf(store, { prefix: at(''), limit });
        assert.ok(pages.every(({ files }) => files.length <= limit));
        assert.deepEqual(pages.flatMap(keysOf), names.map(at), `with ${limit} to a page`);
      }
    },
  },
  {
    name: 'after: only what comes later, also when that key is not there',
    async check({ store, at }) {
      const names = ['a', 'a/b', 'a/d', 'b', 'c/d'];
      for (const name of names) await store.put(at(name), bytesOf(name));
      for (const after of ['a', 'a/', 'a/b', 'a/c', 'a/d', 'a/d/e', 'a0', 'b', 'b-', 'c', 'c/', 'c/d', 'd', 'Z']) {
        assert.deepEqual(
          keysOf(await store.list({ prefix: at(''), after: at(after) })),
          names.filter((name) => name > after).map(at),
          `after '${after}'`,
        );
      }
      const early = await store.list({ prefix: at('b'), after: at('a/b') });
      assert.deepEqual(keysOf(early), [at('b')], 'an after that lies before the prefix');
      const late = await store.list({ prefix: at('a'), after: at('b') });
      assert.deepEqual(late, { files: [], next: null, passedOver: { count: 0, names: [] } }, 'an after that lies behind the prefix');
    },
  },
  {
    name: 'a prefix need not be a folder',
    async check({ store, at }) {
      const names = ['photos', 'photos-old/1', 'photos/2025-12/a', 'photos/2026-01/a', 'photos/2026-02', 'photos/2026/a', 'Photos/2026-01/a'];
      for (const name of names) await store.put(at(name), bytesOf(name));
      for (const prefix of ['p', 'P', 'photos', 'photos/', 'photos/2026-', 'photos/2026-01/', 'photos/2026-01/a', 'photos/2026-01/ab', 'x', 'x/y']) {
        assert.deepEqual(
          await keysUnder(store, at(prefix)),
          names.filter((name) => name.startsWith(prefix)).sort().map(at),
          `under '${prefix}'`,
        );
      }
    },
  },
  {
    name: 'a list of more files than one page holds',
    slow: true,
    async check({ store, at }) {
      const names = Array.from({ length: 1010 }, (_, i) => `${i % 3 === 0 ? 'x/' : ''}${i}`);
      await inTurns(16, names, async (name) => {
        await store.put(at(name), bytesOf(name));
      });
      const pages = await pagesOf(store, { prefix: at('') });
      assert.ok(pages.length > 1 && pages.every(({ files }) => files.length <= 1000));
      assert.deepEqual(pages.flatMap(keysOf), names.map(at).sort());
    },
  },
  {
    name: 'what is no file here is passed over, and each page says what',
    async check({ store, at, layOther }) {
      const files = ['b', 'd', 'd/e', 'f'];
      for (const name of files) await store.put(at(name), bytesOf(name));
      const nothing = { count: 0, names: [] };
      assert.deepEqual((await store.list({ prefix: at('') })).passedOver, nothing);
      if (!layOther) return;
      const takeAway: (() => Promise<void>)[] = [];
      try {
        const others = ['a a', 'c (1).pdf', 'c c', 'd d', 'd/x x', 'z z'];
        for (const name of others) takeAway.push(await layOther(at(name)));
        for (let limit = 1; limit <= files.length + 1; limit++) {
          const pages = await pagesOf(store, { prefix: at(''), limit });
          assert.deepEqual(pages.flatMap(keysOf), files.map(at), `with ${limit} to a page`);
          let after = '';
          for (const { passedOver, next } of pages) {
            assert.equal(passedOver.count, passedOver.names.length);
            for (const name of passedOver.names) assert.ok(name > after && (next === null || name < next), `'${name}' is on the wrong page`);
            after = next ?? '';
          }
          assert.deepEqual(pages.flatMap(({ passedOver }) => passedOver.names).sort(), others.map(at), `with ${limit} to a page`);
        }
        assert.deepEqual((await store.list({ prefix: at('d') })).passedOver, { count: 2, names: ['d d', 'd/x x'].map(at) });
        assert.deepEqual((await store.list({ prefix: at('b') })).passedOver, nothing);
        for (let i = 0; i < 25; i++) takeAway.push(await layOther(at(`many/${i} ${i}`)));
        const { files: none, passedOver } = await store.list({ prefix: at('many/') });
        assert.deepEqual([none.length, passedOver.count, passedOver.names.length], [0, 25, 20], 'all are counted, and the first few named');
      } finally {
        for (const undo of takeAway) await undo();
      }
    },
  },
  {
    name: '`A` and `a` are two files',
    async check({ store, at }) {
      const names = ['A', 'AB/c', 'Ab/c', 'a', 'ab/C', 'ab/c'];
      for (const name of names) await store.put(at(name), bytesOf(name));
      for (const name of names) assert.equal(await textOf(store, at(name)), name);
      assert.deepEqual(await keysUnder(store, at('')), names.map(at));
      await store.delete(at('A'));
      assert.equal(await store.head(at('A')), null);
      assert.equal(await textOf(store, at('a')), 'a');
    },
  },
  {
    name: '`a` and `a/b` are both files, whichever came first',
    async check({ store, at }) {
      const names = ['a', 'a/b', 'a/b/c'];
      // SeaweedFS 4.59 calls a new `a` taken where `a/b` is, so there it takes `overwrite`; `s3.stores.ts` holds what it does without.
      for (const [folder, order, overwrite] of [['up/', names, false], ['down/', [...names].reverse(), true]] as const) {
        for (const name of order) await store.put(at(folder + name), bytesOf(name), { overwrite });
        for (const name of names) assert.equal(await textOf(store, at(folder + name)), name);
        assert.deepEqual(await keysUnder(store, at(folder)), names.map((name) => at(folder + name)));
        await store.delete(at(`${folder}a/b`));
        assert.deepEqual(await keysUnder(store, at(folder)), [at(`${folder}a`), at(`${folder}a/b/c`)]);
      }
    },
  },
  {
    name: 'the longest keys, and odd ones',
    async check({ store, at }) {
      const room = MAX_KEY_LENGTH - at('').length;
      const odd = ['...', '..a', '.hidden', '-', '_', 'a.', 'con', 'a..b/c'];
      const long = [
        'M'.repeat(MAX_SEGMENT_LENGTH),
        'x/Y/'.repeat(room).slice(0, room - 1).replace(/\/$/, 'z'),
        'A/'.repeat(room).slice(0, room - 1).replace(/\/$/, 'B'),
        `${'n'.repeat(MAX_SEGMENT_LENGTH)}/${'N'.repeat(room - MAX_SEGMENT_LENGTH - 1)}`,
      ];
      for (const name of [...odd, ...long]) {
        await store.put(at(name), bytesOf(name));
        assert.equal(await textOf(store, at(name)), name);
      }
      assert.deepEqual(await keysUnder(store, at('')), [...odd, ...long].map(at).sort());
    },
  },
  {
    name: 'every bad key is refused by every method',
    async check({ store, at }) {
      const notBeginnings = [
        '/a', 'a//b', '//', 'a/./b', 'a/../b', '../a', './a', 'a b', 'a\\b', 'a\0', 'a\n', 'ä', 'a%2e', 'a:b', 'a?b', 'a#b', 'a*', 'a~', 'a@', 'a,1', '😀',
        'k'.repeat(MAX_KEY_LENGTH + 1),
        's'.repeat(MAX_SEGMENT_LENGTH + 1),
        ...[undefined, null, 7, {}, ['a']].map((value) => value as unknown as string),
      ];
      const onlyNotKeys = ['', 'a/', '.', '..', 'a/.', 'a/..'];
      const refused = async (work: Promise<unknown>, what: string) => {
        const error = await refusal(work, BadKeyError, what);
        assert.equal(error.code, 'bad_key');
      };
      for (const key of [...notBeginnings, ...onlyNotKeys]) {
        const what = JSON.stringify(key) ?? 'undefined';
        await refused(store.put(key, bytesOf('x')), `put ${what}`);
        await refused(store.put(key, inPieces(bytesOf('x')), { overwrite: true }), `put ${what}`);
        await refused(store.get(key), `get ${what}`);
        await refused(store.head(key), `head ${what}`);
        await refused(store.delete(key), `delete ${what}`);
      }
      // An absent `prefix` or `after` is allowed.
      for (const value of notBeginnings.filter((value) => value !== undefined)) {
        await refused(store.list({ prefix: value }), `list with the prefix ${JSON.stringify(value)}`);
        await refused(store.list({ after: value }), `list after ${JSON.stringify(value)}`);
      }
      for (const value of ['', at(''), at('.'), at('..'), at('a/.')]) {
        await store.list({ prefix: value, after: value, limit: 1 });
      }
    },
  },
  {
    name: 'every bad option is refused',
    async check({ store, at }) {
      await store.put(at('file'), pattern(10));
      for (const limit of [0, -1, 1.5, 1001, Number.NaN]) await refusal(store.list({ limit }), BadOptionError);
      const ranges = [{ offset: -1 }, { offset: 0.5 }, { offset: 0, length: 0 }, { offset: 0, length: -1 }, { offset: Number.NaN }];
      for (const range of ranges) await refusal(store.get(at('file'), { range }), BadOptionError);
      for (const contentType of ['', 'png', 'image/', 'text/plain\r\nx: y', 'text/plain; n=ä', `text/${'x'.repeat(300)}`]) {
        const error = await refusal(store.put(at('new'), bytesOf('x'), { contentType }), BadOptionError);
        assert.equal(error.code, 'bad_option');
      }
      for (const body of ['text', null, 7, {}].map((value) => value as unknown as FileBody)) {
        await refusal(store.put(at('new'), body), BadOptionError);
      }
      assert.deepEqual(await keysUnder(store, at('')), [at('file')]);
    },
  },
  {
    name: 'a reader that stops half way leaves nothing open',
    async check({ store, at, openHandles }) {
      const bytes = pattern(2 * MB);
      await store.put(at('file'), bytes);
      await contentOf(store, at('file'));
      const before = await openHandles?.();
      // More often than a client has connections, so that a store that keeps them stops here.
      for (let i = 0; i < 60; i++) {
        await (await store.get(at('file'))).body.cancel();

        const reader = (await store.get(at('file'))).body.getReader();
        await reader.read();
        await reader.cancel();

        const waiting = (await store.get(at('file'))).body.getReader();
        const read = waiting.read();
        await waiting.cancel();
        await read;

        for await (const _ of (await store.get(at('file'), { range: { offset: 1 } })).body) break;

        await refusal(store.get(at('file'), { range: { offset: bytes.length } }), RangeNotSatisfiableError);
      }
      assertSame(await contentOf(store, at('file')), bytes);
      if (!openHandles || before === undefined) return;
      let after = await openHandles();
      for (let tries = 0; after > before && tries < 40; tries++) {
        await pause(50);
        after = await openHandles();
      }
      assert.ok(after <= before, `${before} were open before, ${after} are now`);
    },
  },
  {
    name: 'a file of 64 MB passes without the memory growing by it',
    slow: true,
    async check({ store, at, keepsFilesInMemory }) {
      const size = 64 * MB;
      const piece = pattern(MB);
      const most = 48 * MB;
      const start = await heldMemory();
      let peak = 0;
      const look = async () => {
        const now = await heldMemory();
        peak = Math.max(peak, now.objects - start.objects, now.buffers - start.buffers);
      };
      const body = async function* () {
        for (let i = 0; i < size / MB; i++) {
          const next = new Uint8Array(piece);
          next[0] = i;
          yield next;
          if (i % 8 === 7) await look();
        }
      };
      const stored = await store.put(at('big'), body());
      assert.equal(stored.size, size);
      const file = await store.get(at('big'));
      const hash = createHash('sha256');
      let read = 0;
      let looked = 0;
      for await (const part of file.body) {
        hash.update(part);
        read += part.length;
        if (read - looked < 8 * MB) continue;
        looked = read;
        await look();
      }
      assert.equal(read, size);
      assert.equal(hash.digest('hex'), stored.sha256);
      if (keepsFilesInMemory) return;
      assert.ok(peak < most, `this process held up to ${Math.round(peak / MB)} MB more`);
    },
  },
];

/** The bytes in two pieces, with something to wait for between them. */
async function* inTwo(bytes: Uint8Array, between: () => Promise<void>): AsyncGenerator<Uint8Array, void, undefined> {
  yield bytes.subarray(0, bytes.length - 5);
  await between();
  yield bytes.subarray(bytes.length - 5);
}

/** Lets nobody through before all are there; or before a moment has passed, for a store that lets writers in one by one. */
function meeting(size: number): () => Promise<void> {
  let here = 0;
  let open: () => void = () => {};
  const all = new Promise<void>((done) => {
    open = done;
  });
  return async () => {
    if (++here === size) open();
    await Promise.race([all, pause(500)]);
  };
}

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function inTurns<T>(atOnce: number, items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const left = [...items];
  await Promise.all(
    Array.from({ length: atOnce }, async () => {
      for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item);
    }),
  );
}

async function refusal<E extends FileStoreError>(
  work: Promise<unknown>,
  kind: new (...args: never[]) => E,
  what = 'it',
): Promise<E> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof kind, `${what} was refused with ${String(error)}, not with a ${kind.name}`);
    return error;
  }
  return assert.fail(`${what} was not refused with a ${kind.name}`);
}

const contentOf = async (store: FileStore, key: string) => readAll((await store.get(key)).body);
const textOf = async (store: FileStore, key: string) => Buffer.from(await contentOf(store, key)).toString();
const keysOf = ({ files }: FilePage) => files.map(({ key }) => key);
const keysUnder = async (store: FileStore, prefix: string) => (await pagesOf(store, { prefix })).flatMap(keysOf);

/** Every page, by following `next`. Stops a store that goes round in a circle. */
async function pagesOf(store: FileStore, options: ListOptions): Promise<FilePage[]> {
  const pages: FilePage[] = [];
  let after = options.after;
  for (;;) {
    const page = await store.list(after === undefined ? options : { ...options, after });
    pages.push(page);
    if (page.next === null) return pages;
    assert.ok(after === undefined || page.next > after, `the list goes on at '${page.next}', which is no further`);
    after = page.next;
  }
}

/** Not `deepEqual`: its message would print megabytes. */
function assertSame(given: Uint8Array, expected: Uint8Array): void {
  assert.equal(given.length, expected.length, 'the number of bytes');
  const at = Buffer.compare(given, expected) === 0 ? -1 : given.findIndex((byte, i) => byte !== expected[i]);
  assert.equal(at, -1, `the bytes differ from place ${at} on`);
}

async function clear(store: FileStore, prefix: string): Promise<void> {
  const keys = await keysUnder(store, prefix).catch(() => []);
  await inTurns(16, keys, async (key) => {
    await store.delete(key).catch(() => {});
  });
}
