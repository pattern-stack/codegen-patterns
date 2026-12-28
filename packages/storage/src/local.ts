import { randomUUID } from 'node:crypto';
import { type FileHandle, link, mkdir, open, opendir, readdir, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createFileStore } from './create-file-store.ts';
import { type ByteSource, type ListQuery, passOver, rangeWithin, type StoreDriver, type WriteOptions } from './driver.ts';
import { BadSettingsError, FileExistsError, StoreUnavailableError } from './errors.ts';
import type { ByteRange, FileFacts, FilePage, FileStore, ListedFile, PassedOver } from './file-store.ts';
import { type FileKey, isKey, MAX_KEY_LENGTH } from './keys.ts';
import {
  contentTypeIn,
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
/**
 * How many of a folder's names a list holds at once, however many there are. More than the largest page needs, because each
 * batch reads the whole folder.
 */
const NAMES_AT_ONCE = 2000;
/** How many names the system hands over in one go. Its own 32 make reading a large folder several times slower. */
const NAMES_PER_READ = 1024;
/** Writing touches a file, so one that lay still this long belongs to nobody. */
const LEFTOVER_AGE_MS = 24 * 60 * 60 * 1000;
const TIDY_EVERY_MS = 60 * 60 * 1000;
/** Each try can fail only because another process took the folder away in the moment between two calls. */
const TRIES = 100;
/**
 * What the system says when somebody deleted the folder's last file, and the folder with it, before ours was in. Mostly
 * ENOENT; EEXIST from a `mkdir` when it happens between its own two looks; EINVAL from macOS in the middle of it.
 */
const FOLDER_WENT_AWAY: ReadonlySet<unknown> = new Set(['ENOENT', 'EEXIST', 'EINVAL']);
/**
 * What the system says when a folder is gone (ENOENT; EINVAL from macOS while it goes), or when its file system can't
 * sync a folder, as some network and FUSE ones can't.
 */
const NOTHING_TO_SYNC: ReadonlySet<unknown> = new Set(['ENOENT', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/** Files in a folder of this machine. How they lie there: `local/layout.ts`. */
export function localStore(options: LocalStoreOptions): FileStore {
  return createFileStore(new LocalDriver(options.folder));
}

class LocalDriver implements StoreDriver {
  readonly #files: string;
  readonly #unfinished: string;
  #tidiedAt = Number.NEGATIVE_INFINITY;

  constructor(folder: string) {
    const root = resolve(folder);
    this.#files = join(root, 'files');
    this.#unfinished = join(root, 'tmp');
    const longest = Buffer.byteLength(this.#files) + 1 + longestPath(MAX_KEY_LENGTH);
    if (longest > (process.platform === 'linux' ? 4095 : 1023)) {
      throw new BadSettingsError("The store's 'folder' lies too deep: with a long key, the path would be longer than the system takes.");
    }
  }

  async write(key: FileKey, body: AsyncIterable<Uint8Array>, { contentType, overwrite }: WriteOptions): Promise<void> {
    const path = this.#pathOf(key);
    // Only spares the upload. What decides is the `link` below.
    if (!overwrite && (await unlessMissing(stat(path)))) throw new FileExistsError(key);
    this.#tidyNowAndThen();
    await mkdir(this.#unfinished, { recursive: true });
    const unfinished = join(this.#unfinished, randomUUID());
    try {
      await fill(unfinished, contentType, body);
      await moveIntoPlace(unfinished, path, overwrite ? null : key);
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
    await syncFolder(dirname(path));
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
    const passedOver: PassedOver = { count: 0, names: [] };
    // Since the last file: the next page's, if this one ends there.
    let since: PassedOver = { count: 0, names: [] };
    // The folder the prefix lies in; what follows its last slash is compared below.
    const base = prefix.slice(0, prefix.lastIndexOf('/') + 1);
    for await (const found of this.#walk(base, prefix, after)) {
      if (typeof found === 'string') {
        passOver(since, 1, [found]);
        continue;
      }
      if (files.length === limit) return { files, next: files.at(-1)?.key ?? null, passedOver };
      files.push(found);
      passOver(passedOver, since.count, since.names);
      since = { count: 0, names: [] };
    }
    passOver(passedOver, since.count, since.names);
    return { files, next: null, passedOver };
  }

  /** The files in the order of their keys, and in their places the names of what is none. */
  async *#walk(base: string, prefix: string, after: string): AsyncGenerator<ListedFile | string, void, undefined> {
    const folder = base === '' ? this.#files : join(this.#files, folderPathOf(base.slice(0, -1)));
    // Asked of each name as it is read. So a page reads a folder once, wherever in it the page begins.
    const wanted = ({ kind, begins }: Found) => {
      const whole = base + begins;
      if (kind !== 'folder') return whole.startsWith(prefix) && whole > after;
      return (whole.startsWith(prefix) || prefix.startsWith(whole)) && (whole > after || after.startsWith(whole));
    };
    for await (const { name, kind, begins } of entriesInOrder(folder, wanted)) {
      const key = base + begins;
      if (kind === 'folder') {
        yield* this.#walk(key, prefix, after);
      } else if (kind === 'other') {
        yield base + name;
      } else {
        const found = await unlessMissing(stat(join(folder, name)));
        // Deleted since its name was read.
        if (!found) continue;
        // Shorter than any we write: cut off. And folders that somebody else made can lie deeper than a key is long.
        const good = found.isFile() && found.size >= HEADER_SIZE && isKey(key);
        yield good ? { key, size: found.size - HEADER_SIZE, modifiedAt: found.mtime } : key;
      }
    }
  }

  #pathOf(key: FileKey): string {
    return join(this.#files, filePathOf(key));
  }

  /**
   * Takes away what crashes left behind. Beside a write and never in its way: a leftover harms nobody. Not only beside the
   * first one: what a crash has just left is too young then, and a server runs for months.
   */
  #tidyNowAndThen(): void {
    if (Date.now() - this.#tidiedAt < TIDY_EVERY_MS) return;
    this.#tidiedAt = Date.now();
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
 *
 * Only that step is tried again. Once it worked the file is there, and a second try would trip over the first: no
 * temporary file to rename, or our own file in the way of a new one.
 */
async function moveIntoPlace(from: string, to: string, newKey: string | null): Promise<void> {
  const folder = dirname(to);
  // The highest folder whose list of names we changed, over all the tries.
  let top = folder;
  for (let tries = 1; ; tries++) {
    try {
      const firstMade = await mkdir(folder, { recursive: true });
      if (firstMade && dirname(firstMade).length < top.length) top = dirname(firstMade);
      await (newKey === null ? rename(from, to) : linkNew(from, to, newKey));
      break;
    } catch (error) {
      if (!FOLDER_WENT_AWAY.has(codeOf(error)) || tries === TRIES) throw error;
    }
  }
  // The second name of a file that is in place. Left behind, it is a leftover like a crash's.
  if (newKey !== null) await rm(from, { force: true }).catch(() => {});
  // A name is kept by its folder, and a new folder's name by the one above.
  for (let at = folder; ; at = dirname(at)) {
    await syncFolder(at);
    if (at === top || at === dirname(at)) break;
  }
}

async function linkNew(from: string, to: string, key: string): Promise<void> {
  try {
    await link(from, to);
  } catch (error) {
    throw codeOf(error) === 'EEXIST' ? new FileExistsError(key) : error;
  }
}

/**
 * Has the disk keep a folder's names. Nothing to do for a folder that is gone, nor where the file system has no such
 * call; any other failure is thrown, because then the names may not outlive a power cut.
 */
async function syncFolder(path: string): Promise<void> {
  try {
    const handle = await open(path, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!NOTHING_TO_SYNC.has(codeOf(error))) throw error;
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

interface Found {
  name: string;
  kind: 'file' | 'folder' | 'other';
  /** What the keys below begin with, as in `Entry`; of something else, its place among them. */
  begins: string;
}

function foundAs(name: string, isFolder: boolean): Found {
  const entry = entryOf(name);
  // Something else can have a name like ours: a folder `a@`, a file `a`.
  if (entry && entry.isFile !== isFolder) return { name, kind: isFolder ? 'folder' : 'file', begins: entry.begins };
  // No name has a zero in it, so no key has the same place, and a page that ends at a key has a clear end.
  return { name, kind: 'other', begins: `${name}\0` };
}

/** A folder's wanted entries in order, a batch at a time: memory stays small however many there are. */
async function* entriesInOrder(folder: string, wanted: (found: Found) => boolean): AsyncGenerator<Found, void, undefined> {
  let after = '';
  for (;;) {
    const batch = await nextEntries(folder, after, wanted);
    yield* batch;
    const last = batch.at(-1);
    if (!last || batch.length < NAMES_AT_ONCE) return;
    after = last.begins;
  }
}

async function nextEntries(folder: string, after: string, wanted: (found: Found) => boolean): Promise<Found[]> {
  const first = (entries: Found[]) =>
    entries.sort((a, b) => (a.begins < b.begins ? -1 : 1)).slice(0, NAMES_AT_ONCE);
  let kept: Found[] = [];
  try {
    for await (const { name, isFolder } of namesIn(folder)) {
      const found = foundAs(name, isFolder);
      if (found.begins <= after || !wanted(found)) continue;
      kept.push(found);
      if (kept.length >= NAMES_AT_ONCE * 2) kept = first(kept);
    }
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
  return first(kept);
}

async function* namesIn(folder: string): AsyncGenerator<{ name: string; isFolder: boolean }, void, undefined> {
  for await (const found of await opendir(folder, { bufferSize: NAMES_PER_READ })) {
    yield { name: found.name, isFolder: found.isDirectory() };
  }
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
