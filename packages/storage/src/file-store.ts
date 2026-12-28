/** What a file is made from: bytes, or anything that gives them piece by piece (a web stream, a Node one, a generator). */
export type FileBody = Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

/** What a store keeps of a file beside its bytes. */
export interface FileFacts {
  key: string;
  /** In bytes, the whole file. */
  size: number;
  contentType: string;
  modifiedAt: Date;
}

/** What `list` says of a file. No type: an S3 list doesn't have it, so ask `head`. */
export type ListedFile = Omit<FileFacts, 'contentType'>;

/** What `put` answers, worked out while the bytes went by. */
export interface StoredFile {
  key: string;
  size: number;
  /** Hexadecimal, lower case. */
  sha256: string;
}

export interface PutOptions {
  /** `application/octet-stream` when absent. */
  contentType?: string;
  /**
   * Write over the file that is there. Without it, a taken key is refused with `FileExistsError`, and of any number of
   * writers of a new key at once, one wins.
   */
  overwrite?: boolean;
}

/** Bytes from `offset` on (the first is 0): `length` of them, or all that follow. */
export interface ByteRange {
  offset: number;
  length?: number;
}

export interface GetOptions {
  range?: ByteRange;
}

/** An open file. Read `body` to its end or cancel it: until then the store holds something open for it. */
export interface OpenFile extends FileFacts {
  /** The bytes `body` gives: the whole file, or the range asked for, cut where the file ends. */
  range: Required<ByteRange>;
  body: ReadableStream<Uint8Array<ArrayBuffer>>;
}

export interface ListOptions {
  /** Only keys that begin with this. It need not end at a slash. */
  prefix?: string;
  /** Only keys that come after this one, whether or not it is there. */
  after?: string;
  /** 1 to 1000; 1000 when absent. */
  limit?: number;
}

export interface FilePage {
  /** In the order of the keys, by their bytes: `B` before `a`, `a-b` before `a/b`. */
  files: ListedFile[];
  /** Hand it on as `after` for the next page, which may turn out empty. `null`: there is no more. */
  next: string | null;
  /**
   * What the store holds between `after` and `next` that is in no `files`: somebody else's under a name that is no key, or a
   * file that was damaged. Every page says its own, so over all pages each is told once.
   */
  passedOver: PassedOver;
}

export interface PassedOver {
  count: number;
  /**
   * The first 20, as the store calls them. Somebody else chose them and they can hold any character: they are for the person
   * who looks after the store, not for an app's users or its log.
   */
  names: string[];
}

/**
 * Where an app keeps its files. Every store does exactly this; what one can't do isn't here.
 *
 * A file is there whole or not at all: until a new one is complete, whoever opens the key gets the old one. Somebody who is
 * in the middle of a file when it is written over or deleted gets the rest of the old one, or a `StoreUnavailableError`
 * because the rest is gone (S3). Never a mix of the two.
 */
export interface FileStore {
  /**
   * Keeps a file. Throws `FileExistsError` when the key is taken, unless you ask to `overwrite`. The source is used up, also
   * when this fails; an error of the source is thrown on as it is.
   */
  put(key: string, body: FileBody, options?: PutOptions): Promise<StoredFile>;
  /** Opens a file. Throws `FileNotFoundError`, or `RangeNotSatisfiableError` when the range begins at or after its end. */
  get(key: string, options?: GetOptions): Promise<OpenFile>;
  /** The facts without the bytes; `null` when it isn't there. */
  head(key: string): Promise<FileFacts | null>;
  /** Says nothing when it isn't there: S3 can't tell. */
  delete(key: string): Promise<void>;
  /** One page of what is there. */
  list(options?: ListOptions): Promise<FilePage>;
}
