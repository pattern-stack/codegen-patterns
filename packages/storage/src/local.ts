import { randomUUID } from 'node:crypto';
import { type FileHandle, link, mkdir, open, opendir, readdir, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createFileStore } from './create-file-store.ts';
import { type ByteSource, type ListQuery, rangeWithin, type StoreDriver, type WriteOptions } from './driver.ts';
import { BadSettingsError, FileExistsError, StoreUnavailableError } from './errors.ts';
import type { ByteRange, FileFacts, FilePage, FileStore, ListedFile } from './file-store.ts';
import { type FileKey, MAX_KEY_LENGTH } from './keys.ts';
import {
  contentTypeIn,
  type Entry,
  entryOf,
  filePathOf,
  folderPathOf,
  HEADER_SIZE,
  headerOf,
  longestPath,
} from './local/layout.ts';

export interface LocalStoreOptions {
  /** Where the files go; made when the first one is written. Any number of processes may share it. */
  folder: string;
}

const PIECE = 256 * 1024;
/** How many of a folder's names a list holds at once, however many there are. */
const NAMES_AT_ONCE = 1000;
/** Writing touches a file, so one that lay still this long belongs to nobody. */
const LEFTOVER_AGE_MS = 24 * 60 * 60 * 1000;
/** Each try can fail only because another process took the folder away in the moment between two calls. */
const TRIES = 100;
/**
 * What the system says when somebody deleted the folder's last file, and the folder with it, before ours was in. Mostly
 * ENOENT; EEXIST from a `mkdir` when it happens between its own two looks; EINVAL from macOS in the middle of it.
 */
const FOLDER_WENT_AWAY: ReadonlySet<unknown> = new Set(['ENOENT', 'EEXIST', 'EINVAL']);

/** Files in a folder of this machine. How they lie there: `local/layout.ts`. */
export function localStore(options: LocalStoreOptions): FileStore {
  return createFileStore(new LocalDriver(options.folder));
}

class LocalDriver implements StoreDriver {
  readonly #files: string;
  readonly #unfinished: string;
  #tidied = false;

  constructor(folder: string) {
    const root = resolve(folder);
    this.#files = join(root, 'files');
    this.#unfinished = join(root, 'tmp');
    const longest = Buffer.byteLength(this.#files) + 1 + longestPath(MAX_KEY_LENGTH);
    if (longest > (process.platform === 'linux' ? 4095 : 1023)) {
      throw new BadSettingsError("The store's 'folder' lies too deep: with a long key, the path would be longer than the system takes.");
    }
  }

  async write(key: FileKey, body: AsyncIterable<Uint8Array>, { contentType, onlyIfNew }: WriteOptions): Promise<void> {
    const path = this.#pathOf(key);
    // Only spares the upload. What decides is the `link` below.
    if (onlyIfNew && (await unlessMissing(stat(path)))) throw new FileExistsError(key);
    this.#tidyOnce();
    await mkdir(this.#unfinished, { recursive: true });
    const unfinished = join(this.#unfinished, randomUUID());
    try {
      await fill(unfinished, contentType, body);
      await moveIntoPlace(unfinished, path, onlyIfNew ? key : null);
    } catch (error) {
      await rm(unfinished, { force: true }).catch(() => {});
      throw error;
    }
  }

  async read(key: FileKey, asked: ByteRange | undefined) {
    const handle = await unlessMissing(open(this.#pathOf(key), 'r'));
    if (!handle) return null;
    try {
      const facts = await factsOf(key, handle);
      const range = rangeWithin(key, asked, facts.size);
      return { facts, range, source: sourceOf(handle, range) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async head(key: FileKey): Promise<FileFacts | null> {
    const handle = await unlessMissing(open(this.#pathOf(key), 'r'));
    if (!handle) return null;
    try {
      return await factsOf(key, handle);
    } finally {
      await handle.close();
    }
  }

  async delete(key: FileKey): Promise<void> {
    const path = this.#pathOf(key);
    if ((await unlessMissing(unlink(path).then(() => true))) === null) return;
    await unlessMissing(syncFolder(dirname(path)));
    // Folders that became empty go too, or a list would walk through them for ever. `rmdir` refuses one with something
    // in it, and a writer who finds theirs gone makes it again.
    for (let folder = dirname(path); folder !== this.#files; folder = dirname(folder)) {
      try {
        await rmdir(folder);
      } catch {
        return;
      }
    }
  }

  async list({ prefix, after, limit }: ListQuery): Promise<FilePage> {
    const files: ListedFile[] = [];
    // The folder the prefix lies in; what follows its last slash is compared below.
    const base = prefix.slice(0, prefix.lastIndexOf('/') + 1);
    for await (const file of this.#walk(base, prefix, after)) {
      if (files.length === limit) return { files, next: files.at(-1)?.key ?? null };
      files.push(file);
    }
    return { files, next: null };
  }

  async *#walk(base: string, prefix: string, after: string): AsyncGenerator<ListedFile, void, undefined> {
    const folder = base === '' ? this.#files : join(this.#files, folderPathOf(base.slice(0, -1)));
    for await (const entry of entriesInOrder(folder)) {
      const begins = base + entry.begins;
      if (entry.isFile) {
        if (!begins.startsWith(prefix) || begins <= after) continue;
        const found = await unlessMissing(stat(join(folder, entry.name)));
        // Deleted since its name was read, or no file of ours.
        if (!found?.isFile() || found.size < HEADER_SIZE) continue;
        yield { key: begins, size: found.size - HEADER_SIZE, modifiedAt: found.mtime };
      } else {
        const mayMatch = begins.startsWith(prefix) || prefix.startsWith(begins);
        const allBefore = begins <= after && !after.startsWith(begins);
        if (mayMatch && !allBefore) yield* this.#walk(begins, prefix, after);
      }
    }
  }

  #pathOf(key: FileKey): string {
    return join(this.#files, filePathOf(key));
  }

  /** Takes away what crashes left behind. Beside the first write and never in its way: a leftover harms nobody. */
  #tidyOnce(): void {
    if (this.#tidied) return;
    this.#tidied = true;
    void (async () => {
      for (const name of await readdir(this.#unfinished)) {
        const path = join(this.#unfinished, name);
        if ((await stat(path)).mtimeMs < Date.now() - LEFTOVER_AGE_MS) await rm(path, { force: true });
      }
    })().catch(() => {});
  }
}

/** Writes a whole file and has the disk keep it, before anybody can see it. */
async function fill(path: string, contentType: string, body: AsyncIterable<Uint8Array>): Promise<void> {
  const handle = await open(path, 'wx');
  try {
    await writeAll(handle, headerOf(contentType));
    for await (const piece of body) await writeAll(handle, piece);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeAll(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  for (let at = 0; at < bytes.length; ) at += (await handle.write(bytes, at, bytes.length - at)).bytesWritten;
}

/**
 * The one step that makes a file be there. `rename` replaces the old one; `link` fails when there is one, also when two
 * processes try at once. `newKey` is the key when it has to be new.
 */
async function moveIntoPlace(from: string, to: string, newKey: string | null): Promise<void> {
  const folder = dirname(to);
  for (let tries = 1; ; tries++) {
    try {
      const firstMade = await mkdir(folder, { recursive: true });
      await (newKey === null ? rename(from, to) : linkNew(from, to, newKey));
      // A name is kept by its folder, and a new folder's name by the one above.
      const top = firstMade ? dirname(firstMade) : folder;
      for (let at = folder; ; at = dirname(at)) {
        await unlessMissing(syncFolder(at));
        if (at === top || at === dirname(at)) break;
      }
      if (newKey !== null) await rm(from, { force: true });
      return;
    } catch (error) {
      if (!FOLDER_WENT_AWAY.has(codeOf(error)) || tries === TRIES) throw error;
    }
  }
}

async function linkNew(from: string, to: string, key: string): Promise<void> {
  try {
    await link(from, to);
  } catch (error) {
    throw codeOf(error) === 'EEXIST' ? new FileExistsError(key) : error;
  }
}

async function syncFolder(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Facts and bytes come from one open file, so they belong together whatever happens to the name meanwhile. */
async function factsOf(key: string, handle: FileHandle): Promise<FileFacts> {
  const header = new Uint8Array(HEADER_SIZE);
  const [{ size, mtime }, { bytesRead }] = await Promise.all([handle.stat(), handle.read(header, 0, HEADER_SIZE, 0)]);
  const contentType = contentTypeIn(header.subarray(0, bytesRead));
  return { key, size: size - HEADER_SIZE, contentType, modifiedAt: mtime };
}

function sourceOf(handle: FileHandle, { offset, length }: Required<ByteRange>): ByteSource {
  let at = HEADER_SIZE + offset;
  const end = at + length;
  let reading: Promise<unknown> = Promise.resolve();
  return {
    async read() {
      const piece = new Uint8Array(Math.min(PIECE, end - at));
      const read = handle.read(piece, 0, piece.length, at);
      reading = read.catch(() => {});
      const { bytesRead } = await read;
      if (bytesRead === 0) throw new StoreUnavailableError('a file in its folder is damaged');
      at += bytesRead;
      return piece.subarray(0, bytesRead);
    },
    async close() {
      // Closing under a read would hand its number to the next file that is opened.
      await reading;
      await handle.close();
    },
  };
}

/** A folder's entries in order, a batch at a time: memory stays small however many there are. */
async function* entriesInOrder(folder: string): AsyncGenerator<Entry, void, undefined> {
  let after = '';
  for (;;) {
    const batch = await nextEntries(folder, after);
    yield* batch;
    const last = batch.at(-1);
    if (!last || batch.length < NAMES_AT_ONCE) return;
    after = last.begins;
  }
}

async function nextEntries(folder: string, after: string): Promise<Entry[]> {
  const first = (entries: Entry[]) =>
    entries.sort((a, b) => (a.begins < b.begins ? -1 : 1)).slice(0, NAMES_AT_ONCE);
  let kept: Entry[] = [];
  try {
    for await (const found of await opendir(folder)) {
      const entry = entryOf(found.name);
      // Something else that has a name like ours is passed over too.
      if (!entry || entry.isFile === found.isDirectory() || entry.begins <= after) continue;
      kept.push(entry);
      if (kept.length >= NAMES_AT_ONCE * 2) kept = first(kept);
    }
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
  return first(kept);
}

/** `null` when there is no such file, or no folder it could be in. */
async function unlessMissing<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return null;
    throw error;
  }
}

function codeOf(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}
