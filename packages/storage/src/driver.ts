import { RangeNotSatisfiableError } from './errors.ts';
import type { ByteRange, FileFacts, FilePage, PassedOver } from './file-store.ts';
import type { FileKey, KeyPrefix } from './keys.ts';

/**
 * What an adapter writes: how one kind of store does the five things. `createFileStore` makes a `FileStore` of it and does
 * what is the same everywhere: it checks keys and options, takes the hash, makes the streams and names the errors.
 */
export interface StoreDriver {
  /**
   * Keeps `body` under `key`, whole or not at all: if `body` throws, leave nothing and let the error through. Read `body`
   * to its end. Its pieces are yours to keep. Without `overwrite`, throw `FileExistsError` when the key is taken; the look
   * and the write are one step.
   */
  write(key: FileKey, body: AsyncIterable<Uint8Array<ArrayBuffer>>, options: WriteOptions): Promise<void>;
  /** Opens a file, or answers `null`. Work out what to give with `rangeWithin`. */
  read(key: FileKey, range: ByteRange | undefined): Promise<OpenSource | null>;
  head(key: FileKey): Promise<FileFacts | null>;
  /** Silent when there is no such file. */
  delete(key: FileKey): Promise<void>;
  /** Whatever lies in the store and isn't given goes into `passedOver`, by `passOver`: a copy must not lose it in silence. */
  list(query: ListQuery): Promise<FilePage>;
}

export interface WriteOptions {
  contentType: string;
  overwrite: boolean;
  /** Known when the caller gave bytes and not a stream. */
  size: number | undefined;
}

export interface OpenSource {
  facts: FileFacts;
  range: Required<ByteRange>;
  source: ByteSource;
}

/** An open file's bytes. */
export interface ByteSource {
  /** The next piece, never empty. Not asked again before it has answered, nor once the range is complete. */
  read(): Promise<Uint8Array<ArrayBuffer>>;
  /** Lets go of whatever is open. Called exactly once, also when nothing was read, and perhaps while a `read` is waiting. */
  close(): Promise<void>;
}

export interface ListQuery {
  prefix: KeyPrefix;
  /** Empty: from the start. */
  after: KeyPrefix;
  limit: number;
}

const NAMES_KEPT = 20;

/** Adds to what a page passes over: all to the number, and the first few names. There may be millions. */
export function passOver(soFar: PassedOver, count: number, names: readonly string[]): void {
  soFar.count += count;
  soFar.names.push(...names.slice(0, NAMES_KEPT - soFar.names.length));
}

/** The bytes a range means in a file of this size. Refuses one that begins at or after the end, as S3 does. */
export function rangeWithin(key: FileKey, range: ByteRange | undefined, size: number): Required<ByteRange> {
  if (!range) return { offset: 0, length: size };
  if (range.offset >= size) throw new RangeNotSatisfiableError(key, size);
  return { offset: range.offset, length: Math.min(range.length ?? size, size - range.offset) };
}
