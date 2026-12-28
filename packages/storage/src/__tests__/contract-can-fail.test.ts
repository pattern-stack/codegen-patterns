/**
 * The contract itself, tested: each row is a store with one fault, and the cases that must find it. The same store without
 * the fault must pass them, or they might fail for another reason. A case no fault can make fail would be worth nothing, so
 * the last test asks that every case is named here.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkKey, type FileStore, type OpenFile } from '@pattern-stack/storage';
import { localStore } from '@pattern-stack/storage/local';
import { memoryStore } from '@pattern-stack/storage/memory';
import { fileStoreContract, type FileStoreHarness } from '@pattern-stack/storage/testing';
import { newFolder } from './_folder.ts';

interface Fault {
  /** Changes a good store into a faulty one. */
  store: (good: FileStore) => FileStore;
  found: string[];
  /** The good store, where memory won't do. */
  good?: () => Promise<FileStore>;
}

const withBody = (file: OpenFile, change: (piece: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>): OpenFile => ({
  ...file,
  body: file.body.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform: (piece, controller) => controller.enqueue(change(piece)),
    }),
  ),
});

async function bytesOf(body: Parameters<FileStore['put']>[1]): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  const pieces: Uint8Array[] = [];
  for await (const piece of body as AsyncIterable<Uint8Array>) pieces.push(piece);
  return Buffer.concat(pieces);
}

let open = 0;

/** What somebody else laid into the good store. Memory has nobody else, so its list is told of them here. */
const others = new Set<string>();
const withOthers = (good: FileStore): FileStore => ({
  ...good,
  async list(options = {}) {
    const page = await good.list(options);
    const { prefix = '', after = '' } = options;
    const here = [...others].filter((name) => name.startsWith(prefix) && name > after && (page.next === null || name < page.next)).sort();
    return { ...page, passedOver: { count: here.length, names: here.slice(0, 20) } };
  },
});

const FAULTS: Record<string, Fault> = {
  'gives other bytes': {
    store: (good) => ({
      ...good,
      get: async (key, options) => withBody(await good.get(key, options), (piece) => new Uint8Array(piece.length)),
    }),
    found: ['bytes come back as they went in', 'a stream comes back as it went in, however it was cut'],
  },
  'answers another hash': {
    store: (good) => ({ ...good, put: async (...args) => ({ ...(await good.put(...args)), sha256: 'abc' }) }),
    found: ['put answers the key, the size and the SHA-256'],
  },
  'forgets the type': {
    store: (good) => ({ ...good, put: (key, body, options) => good.put(key, body, { ...options, contentType: 'text/plain' }) }),
    found: ['the type is kept', 'without a type it is application/octet-stream', 'with overwrite, put writes over a file, its type too', 'with many writers at once, a file and its type belong together'],
  },
  'keeps no empty file': {
    store: (good) => ({
      ...good,
      put: async (key, body, options) => {
        const stored = await good.put(key, body, options);
        if (stored.size === 0) await good.delete(key);
        return stored;
      },
    }),
    found: ['an empty file is a file'],
  },
  'ignores the length of a range': {
    store: (good) => ({
      ...good,
      get: (key, options) => good.get(key, options?.range ? { range: { offset: options.range.offset } } : options),
    }),
    found: ['a range gives those bytes and says which', 'every bad option is refused'],
  },
  'gives the whole file for a range behind its end': {
    store: (good) => ({ ...good, get: (key, options) => good.get(key, options).catch(() => good.get(key)) }),
    found: ['a range that begins at or after the end is refused, with the size'],
  },
  'complains when there is nothing to delete': {
    store: (good) => ({
      ...good,
      delete: async (key) => {
        if (!(await good.head(key))) throw new Error('nothing there');
        await good.delete(key);
      },
    }),
    found: ['a file that is not there: get throws, head answers null, delete is silent'],
  },
  'deletes a folder with the file': {
    store: (good) => ({
      ...good,
      delete: async (key) => {
        await good.delete(key);
        for (const file of (await good.list({ prefix: `${key}/` })).files) await good.delete(file.key);
      },
    }),
    found: ['delete takes away that file and no other', '`a` and `a/b` are both files, whichever came first'],
  },
  'shows a file while it is written': {
    store: (good) => ({
      ...good,
      put: async (key, body, options) => {
        await good.put(key, new Uint8Array(1), options);
        return good.put(key, body, { ...options, overwrite: true });
      },
    }),
    found: ['the old file is readable until the new one is whole', 'a source that breaks leaves the old file, or none, and its own error'],
  },
  'opens the file anew for each piece': {
    store: (good) => ({
      ...good,
      get: async (key, options) => {
        const file = await good.get(key, options);
        const { offset, length } = file.range;
        await file.body.cancel();
        let at = 0;
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
          async pull(controller) {
            if (at === length) return controller.close();
            const range = { offset: offset + at, length: Math.min(1024 * 1024, length - at) };
            const piece = new Uint8Array(await new Response((await good.get(key, { range })).body).arrayBuffer());
            at += piece.length;
            controller.enqueue(piece);
          },
        });
        return { ...file, body };
      },
    }),
    found: ['a file written over or deleted while it is read: the old one or an error, never a mix'],
  },
  'looks first and writes later': {
    store: (good) => ({
      ...good,
      put: async (key, body, options) => {
        const taken = !options?.overwrite && (await good.head(key));
        return good.put(key, body, { ...options, overwrite: !taken });
      },
    }),
    found: ['many writers of a new key at once: exactly one wins'],
  },
  'writes over a file unasked': {
    store: (good) => ({ ...good, put: (key, body, options) => good.put(key, body, { ...options, overwrite: true }) }),
    found: ['a taken key is refused, and its file stays as it is', 'many writers of a new key at once: exactly one wins'],
  },
  'never writes over a file': {
    store: (good) => ({ ...good, put: (key, body, options) => good.put(key, body, { ...options, overwrite: false }) }),
    found: ['with overwrite, put writes over a file, its type too'],
  },
  'keeps the caller\'s own buffer': {
    store: (good) => {
      const lent = new Map<string, Uint8Array>();
      return {
        ...good,
        put: async (key, body, options) => {
          if (body instanceof Uint8Array) lent.set(key, body);
          return good.put(key, body, options);
        },
        get: async (key, options) => {
          const bytes = lent.get(key);
          if (bytes) await good.put(key, bytes, { overwrite: true });
          return good.get(key, options);
        },
      };
    },
    found: ['a buffer that is changed afterwards changes no file'],
  },
  'lists another time than it tells': {
    store: (good) => ({
      ...good,
      list: async (options) => {
        const page = await good.list(options);
        return { ...page, files: page.files.map((file) => ({ ...file, modifiedAt: new Date(0) })) };
      },
    }),
    found: ['the facts are the same from head, get and list'],
  },
  'orders as people do': {
    store: (good) => ({
      ...good,
      list: async (options) => {
        const page = await good.list(options);
        return { ...page, files: page.files.sort((a, b) => a.key.localeCompare(b.key)) };
      },
    }),
    found: ["a list is in the order of the keys, by their bytes"],
  },
  'begins a page with the last file again': {
    store: (good) => ({
      ...good,
      list: async (options) => {
        const page = await good.list(options);
        const again = options?.after ? await good.head(options.after) : null;
        return again ? { ...page, files: [again, ...page.files].slice(0, options?.limit) } : page;
      },
    }),
    found: ['pages of any size: no gap and no double', 'after: only what comes later, also when that key is not there'],
  },
  'takes a prefix for a folder': {
    store: (good) => ({
      ...good,
      list: (options) => good.list({ ...options, prefix: options?.prefix?.replace(/[^/]*$/, '') ?? '' }),
    }),
    found: ['a prefix need not be a folder'],
  },
  'stops after a thousand': {
    store: (good) => ({
      ...good,
      list: async (options) => {
        const page = await good.list(options);
        return page.files.length === 1000 ? { ...page, next: null } : page;
      },
    }),
    found: ['a list of more files than one page holds'],
  },
  'takes `A` and `a` for one': {
    store: (good) => ({
      ...good,
      put: (key, body, options) => good.put(key.toLowerCase(), body, options),
      get: (key, options) => good.get(key.toLowerCase(), options),
      head: (key) => good.head(key.toLowerCase()),
      delete: (key) => good.delete(key.toLowerCase()),
    }),
    found: ['`A` and `a` are two files'],
  },
  'cuts long keys': {
    store: (good) => ({
      ...good,
      put: (key, body, options) => good.put(key.length > 255 ? key.slice(0, 254) : key, body, options),
    }),
    found: ['the longest keys, and odd ones'],
  },
  'tidies keys instead of refusing them': {
    store: (good) => ({ ...good, head: (key) => good.head(String(key).replace(/^\/+/, '') || 'x') }),
    found: ['every bad key is refused by every method'],
  },
  'forgets to let go': {
    store: (good) => ({
      ...good,
      get: async (key, options) => {
        const file = await good.get(key, options);
        open++;
        const reader = file.body.getReader();
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
          async pull(controller) {
            const { value, done } = await reader.read();
            if (value) return controller.enqueue(value);
            if (done) open--;
            controller.close();
          },
        });
        return { ...file, body };
      },
    }),
    found: ['a reader that stops half way leaves nothing open'],
  },
  'gathers the whole file first': {
    store: (good) => ({ ...good, put: async (key, body, options) => good.put(key, await bytesOf(body), options) }),
    found: ['a file of 64 MB passes without the memory growing by it'],
    good: async () => localStore({ folder: await newFolder() }),
  },
  'looks at its source only later': {
    store: (good) => ({
      ...good,
      put: async (...args) => {
        await new Promise((done) => setTimeout(done, 5));
        return good.put(...args);
      },
    }),
    found: ['a Node stream that fails before it is read: its own error, and the process goes on'],
  },
  'refuses without a look at the source': {
    store: (good) => ({
      ...good,
      put: async (key, body, options) => {
        checkKey(key);
        return good.put(key, body, options);
      },
    }),
    found: ['a put that is refused lets go of its source'],
  },
  'says nothing of what it passes over': {
    store: (good) => ({ ...good, list: async (options) => ({ ...(await good.list(options)), passedOver: { count: 0, names: [] } }) }),
    found: ['what is no file here is passed over, and each page says what'],
  },
  'tells on each page of all that it passes over': {
    store: (good) => ({
      ...good,
      list: async (options) => ({ ...(await good.list(options)), passedOver: (await good.list({ prefix: options?.prefix ?? '' })).passedOver }),
    }),
    found: ['what is no file here is passed over, and each page says what'],
  },
};

const layOther = async (name: string) => {
  others.add(name);
  return async () => void others.delete(name);
};
const harnessOf = (store: FileStore): FileStoreHarness => ({ store, openHandles: async () => open, layOther });

/** `null` when the case passed. */
async function errorOf(name: string, harness: FileStoreHarness): Promise<unknown> {
  const found = fileStoreContract(() => harness).find((c) => c.name === name);
  assert.ok(found, `there is no case '${name}'`);
  return found.run().then(
    () => null,
    (error: unknown) => error ?? 'nothing',
  );
}

for (const [name, fault] of Object.entries(FAULTS)) {
  test(`a store that ${name} is found out`, async () => {
    for (const wanted of fault.found) {
      const good = (await fault.good?.()) ?? withOthers(memoryStore());
      assert.equal(await errorOf(wanted, harnessOf(good)), null, `'${wanted}' fails without the fault`);
      assert.notEqual(await errorOf(wanted, harnessOf(fault.store(good))), null, `'${wanted}' passed`);
    }
  });
}

test('every case of the contract finds some fault', () => {
  const finding = new Set(Object.values(FAULTS).flatMap((fault) => fault.found));
  const never = fileStoreContract(() => ({ store: memoryStore() })).filter(({ name }) => !finding.has(name));
  assert.deepEqual(never.map(({ name }) => name), []);
});
