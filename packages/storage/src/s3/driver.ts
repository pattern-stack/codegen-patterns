import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { HeadObjectCommandOutput } from '@aws-sdk/client-s3';
import { type ByteSource, type ListQuery, passOver, rangeWithin, type StoreDriver, type WriteOptions } from '../driver.ts';
import { FileExistsError, FileTooLargeError, StoreUnavailableError } from '../errors.ts';
import type { ByteRange, FileFacts, FilePage, PassedOver } from '../file-store.ts';
import { type FileKey, isKey } from '../keys.ts';
import { type Connection, nameOf, statusOf, TOO_LATE, TRIES, withoutSecrets } from './connection.ts';

export interface S3Limits {
  /** A file up to this size goes in one request, a longer one in parts of it. At least 5 MB, or S3 refuses the parts. */
  partSize: number;
  /** S3 takes no more. With `partSize` it makes the largest file. */
  maxParts: number;
  /** A file is read in ranges of this size, each when the reader comes to it. */
  readSize: number;
  /** Milliseconds for one request with its retries, and for each piece of a file being read. */
  answerWithin: number;
  /**
   * Bytes a second. A request that carries a file, or a part of one, has as much longer as its bytes take at this pace, in
   * each of its tries. The client can't tell an upload that is slow from one that stands still: on Bun it doesn't see the
   * bytes go.
   */
  slowestUpload: number;
  /** The same for putting a file's parts together, which can take Amazon minutes. */
  completeWithin: number;
}

const MB = 1024 * 1024;

export const S3_LIMITS: S3Limits = {
  partSize: 5 * MB,
  maxParts: 10_000,
  readSize: 2 * MB,
  answerWithin: 60_000,
  slowestUpload: 32 * 1024,
  completeWithin: 300_000,
};

/** Tells a file that this very write made from anybody else's. */
const WRITE_ID = 'write-id';
/**
 * The file's type once more. SeaweedFS takes `application/octet-stream` for "not said" and puts what the key's ending
 * suggests: bytes nobody vouched for would come back as `text/html`.
 */
const TYPE = 'file-type';
/** How often a write is tried that the store refuses because another is under way (409). */
const TRIES_IN_CONFLICT = 5;

export function s3Driver(connection: Connection, limits: S3Limits): StoreDriver {
  const driver = new S3Driver(connection, limits);
  return {
    write: named((key: FileKey, body: AsyncIterable<Uint8Array>, options: WriteOptions) => driver.write(key, body, options)),
    read: named((key: FileKey, range: ByteRange | undefined) => driver.read(key, range)),
    head: named((key: FileKey) => driver.head(key)),
    delete: named((key: FileKey) => driver.delete(key)),
    list: named((query: ListQuery) => driver.list(query)),
  };
}

function named<A extends unknown[], T>(work: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  return async (...args) => {
    try {
      return await work(...args);
    } catch (error) {
      throw withoutSecrets(error);
    }
  };
}

class S3Driver {
  readonly #connection: Connection;
  readonly #limits: S3Limits;
  #bucketIsThere = false;

  constructor(connection: Connection, limits: S3Limits) {
    this.#connection = connection;
    this.#limits = limits;
  }

  async write(key: FileKey, body: AsyncIterable<Uint8Array>, options: WriteOptions): Promise<void> {
    const { partSize, maxParts } = this.#limits;
    if (options.size !== undefined && options.size > partSize * maxParts) throw new FileTooLargeError(key, partSize * maxParts);
    const parts = inParts(body, partSize);
    const { value: first } = await parts.next();
    if (!first) return;
    if (first.last) await this.#writeWhole(key, first.bytes, options);
    else await this.#writeInParts(key, first.bytes, parts, options);
  }

  async #writeWhole(key: FileKey, bytes: Uint8Array, { contentType, overwrite }: WriteOptions): Promise<void> {
    const { sdk, bucket, ask } = this.#connection;
    const id = randomUUID();
    const put = new sdk.PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: bytes,
      ContentType: contentType,
      Metadata: { [WRITE_ID]: id, [TYPE]: contentType },
      ...unlessTaken(overwrite),
    });
    await this.#decide(key, id, overwrite, () => ask((client, options) => client.send(put, options), this.#uploadWithin(bytes)));
  }

  #uploadWithin(bytes: Uint8Array): number {
    const { answerWithin, slowestUpload } = this.#limits;
    return answerWithin + (TRIES * 1000 * bytes.length) / slowestUpload;
  }

  /** One part after the other, so only one is in memory. Nobody sees the file before the completing request. */
  async #writeInParts(
    key: FileKey,
    first: Uint8Array,
    more: AsyncIterable<Part>,
    { contentType, overwrite }: WriteOptions,
  ): Promise<void> {
    const { sdk, bucket, ask } = this.#connection;
    const { partSize, maxParts, answerWithin, completeWithin } = this.#limits;
    // Only spares the upload. What decides is the completing request.
    if (!overwrite && (await this.head(key))) throw new FileExistsError(key);
    const id = randomUUID();
    const create = new sdk.CreateMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      ContentType: contentType,
      Metadata: { [WRITE_ID]: id, [TYPE]: contentType },
    });
    const { UploadId } = await ask((client, options) => client.send(create, options), answerWithin);
    const upload = { Bucket: bucket, Key: key, UploadId };
    try {
      const done: { PartNumber: number; ETag: string | undefined }[] = [];
      const send = async (bytes: Uint8Array) => {
        const PartNumber = done.length + 1;
        if (PartNumber > maxParts) throw new FileTooLargeError(key, partSize * maxParts);
        const part = new sdk.UploadPartCommand({ ...upload, PartNumber, Body: bytes });
        const { ETag } = await ask((client, options) => client.send(part, options), this.#uploadWithin(bytes));
        done.push({ PartNumber, ETag });
      };
      await send(first);
      for await (const { bytes } of more) await send(bytes);
      const complete = new sdk.CompleteMultipartUploadCommand({
        ...upload,
        MultipartUpload: { Parts: done },
        ...unlessTaken(overwrite),
      });
      await this.#decide(key, id, overwrite, () => ask((client, options) => client.send(complete, options), completeWithin));
    } catch (error) {
      // The parts take up room until somebody clears them, also those of a writer who came too late.
      const abort = new sdk.AbortMultipartUploadCommand(upload);
      await ask((client, options) => client.send(abort, options), answerWithin).catch(() => {});
      throw error;
    }
  }

  /**
   * Sends the request that makes the file be there. When it fails, that need not be so: an answer may be lost on the way,
   * and without `overwrite` the client's own retry is then refused for the file it made itself. So look whose file is there.
   *
   * Refused as taken, and nothing there: the file may just have been deleted, so it is sent once more. SeaweedFS goes on
   * refusing `a` where `a/b` is or was. Writing without the condition would get through, and let two writers win.
   */
  async #decide(key: FileKey, id: string, overwrite: boolean, send: () => Promise<unknown>): Promise<void> {
    let refusedForNothing = false;
    for (let tries = 1; ; tries++) {
      try {
        await send();
        return;
      } catch (error) {
        if (statusOf(error) === 409 && tries < TRIES_IN_CONFLICT) {
          await new Promise((done) => setTimeout(done, 50 * 2 ** tries));
          continue;
        }
        // `undefined`: it couldn't be looked at.
        const there = await this.#look(key).catch(() => undefined);
        if (there?.Metadata?.[WRITE_ID] === id) return;
        if (!overwrite && there) throw new FileExistsError(key);
        if (overwrite || there !== null || statusOf(error) !== 412) throw error;
        if (refusedForNothing) throw new StoreUnavailableError('it calls the key taken, though no file is there');
        refusedForNothing = true;
      }
    }
  }

  /**
   * In ranges, not in one request: Bun takes an answer in as fast as it comes, whether or not anybody reads it, so a big
   * file would lie in memory whole. It also means that a slow reader holds a connection only now and then.
   */
  async read(key: FileKey, asked: ByteRange | undefined) {
    const offset = asked?.offset ?? 0;
    const first = await this.#open(key, offset, asked?.length).catch(async (error: unknown) => {
      if (nameOf(error) === 'NoSuchKey') return null;
      if (statusOf(error) !== 416) throw error;
      // Nothing begins there. An empty file has no first byte either; and not every store says the size with its refusal.
      const facts = await this.head(key);
      if (!facts) return null;
      const range = rangeWithin(key, asked, facts.size);
      if (range.length > 0) throw error;
      return { facts, range, source: NOTHING };
    });
    if (!first || 'source' in first) return first;
    const { answer, body } = first;
    try {
      const facts = factsOf(key, { ...answer, ContentLength: Number(answer.ContentRange?.split('/')[1]) });
      const range = rangeWithin(key, asked, facts.size);
      const more = async (from: number, length: number) => {
        try {
          return (await this.#open(key, from, length, answer.ETag)).body;
        } catch (error) {
          const changed = statusOf(error) === 412 || nameOf(error) === 'NoSuchKey';
          throw changed ? new StoreUnavailableError('the file was changed while it was read') : error;
        }
      };
      return { facts, range, source: new RangesSource(body, range, more, this.#limits) };
    } catch (error) {
      body.destroy();
      throw error;
    }
  }

  /** At most `readSize` bytes from `offset` on; of the file with this `etag`, if one is named. */
  async #open(key: FileKey, offset: number, length = Number.POSITIVE_INFINITY, etag?: string) {
    const { sdk, bucket, ask } = this.#connection;
    const { readSize, answerWithin } = this.#limits;
    const last = Math.min(offset + Math.min(length, readSize) - 1, Number.MAX_SAFE_INTEGER);
    const get = new sdk.GetObjectCommand({
      Bucket: bucket,
      Key: key,
      Range: `bytes=${offset}-${last}`,
      ...(etag === undefined ? {} : { IfMatch: etag }),
    });
    const answer = await ask((client, options) => client.send(get, options), answerWithin);
    // What the client gives on Node and on Bun; its type names a browser's too.
    const body = answer.Body as Readable;
    // An error nobody listens to would end the process; whoever reads gets it from the iterator.
    body.on('error', () => {});
    if (!answer.ContentRange?.startsWith(`bytes ${offset}-`)) {
      body.destroy();
      throw new StoreUnavailableError('it gave another range than it was asked for');
    }
    return { answer, body };
  }

  async head(key: FileKey): Promise<FileFacts | null> {
    const there = await this.#look(key);
    return there && factsOf(key, there);
  }

  async #look(key: FileKey): Promise<HeadObjectCommandOutput | null> {
    const { sdk, bucket, ask } = this.#connection;
    const { answerWithin } = this.#limits;
    try {
      const head = new sdk.HeadObjectCommand({ Bucket: bucket, Key: key });
      return await ask((client, options) => client.send(head, options), answerWithin);
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
    }
    // A 404 to HEAD doesn't say what is missing. Without the bucket no file would ever be there, so ask once.
    if (!this.#bucketIsThere) {
      try {
        const head = new sdk.HeadBucketCommand({ Bucket: bucket });
        await ask((client, options) => client.send(head, options), answerWithin);
      } catch (error) {
        throw statusOf(error) === 404 ? new StoreUnavailableError('NoSuchBucket') : error;
      }
      this.#bucketIsThere = true;
    }
    return null;
  }

  async delete(key: FileKey): Promise<void> {
    const { sdk, bucket, ask } = this.#connection;
    const remove = new sdk.DeleteObjectCommand({ Bucket: bucket, Key: key });
    try {
      await ask((client, options) => client.send(remove, options), this.#limits.answerWithin);
    } catch (error) {
      if (nameOf(error) !== 'NoSuchKey') throw error;
    }
  }

  async list({ prefix, after, limit }: ListQuery): Promise<FilePage> {
    const { sdk, bucket, ask } = this.#connection;
    // RustFS refuses a prefix that ends in a part `.` or `..`, though `a/.` is the beginning of `a/.hidden`. Such a one is
    // never a key itself, so all that begins with it comes right after it: start there, and stop behind the last.
    const dots = /(?<=^|\/)\.\.?$/.test(prefix);
    const folder = dots ? prefix.slice(0, prefix.lastIndexOf('/') + 1) : prefix;
    const start = dots && after < prefix ? prefix : after;
    const passedOver: PassedOver = { count: 0, names: [] };
    for (let token: string | undefined; ; ) {
      const list = new sdk.ListObjectsV2Command({
        Bucket: bucket,
        Prefix: folder,
        MaxKeys: limit,
        ...(start === '' ? {} : { StartAfter: start }),
        ...(token === undefined ? {} : { ContinuationToken: token }),
      });
      const page = await ask((client, options) => client.send(list, options), this.#limits.answerWithin);
      const contents = page.Contents ?? [];
      const inside = contents.filter(({ Key }) => Key?.startsWith(prefix));
      const files = inside.flatMap(({ Key = '', Size, LastModified }, place) => {
        // Somebody else's, with a name that no method here would take.
        if (!isKey(Key)) return [];
        if (Size === undefined || !LastModified) throw incomplete();
        return [{ place, file: { key: Key, size: Size, modifiedAt: LastModified } }];
      });
      const last = files.at(-1);
      const ends = !page.IsTruncated || inside.length < contents.length;
      // The next page begins after the last file, and meets what follows it here once more.
      const told = ends || !last ? inside : inside.slice(0, last.place);
      const names = told.flatMap(({ Key = '' }) => (isKey(Key) ? [] : [Key]));
      passOver(passedOver, names.length, names);
      if (ends || last) return { files: files.map(({ file }) => file), next: ends ? null : (last?.file.key ?? null), passedOver };
      // A page of nothing but others' files.
      token = page.NextContinuationToken;
      if (token === undefined) throw incomplete();
    }
  }
}

const unlessTaken = (overwrite: boolean) => (overwrite ? {} : { IfNoneMatch: '*' });

const incomplete = () => new StoreUnavailableError('its answer misses something');

function factsOf(
  key: string,
  { ContentLength, ContentType, LastModified, Metadata }: Pick<HeadObjectCommandOutput, 'ContentLength' | 'ContentType' | 'LastModified' | 'Metadata'>,
): FileFacts {
  if (ContentLength === undefined || !Number.isSafeInteger(ContentLength) || !LastModified) throw incomplete();
  const contentType = Metadata?.[TYPE] ?? ContentType ?? 'application/octet-stream';
  return { key, size: ContentLength, contentType, modifiedAt: LastModified };
}

interface Part {
  bytes: Uint8Array;
  last: boolean;
}

const FIRST_ROOM = 64 * 1024;

/**
 * The body in parts of exactly `size`, but for the last; an empty body is one empty part. All parts share one buffer, so
 * each is good only until the next is asked for.
 */
async function* inParts(body: AsyncIterable<Uint8Array>, size: number): AsyncGenerator<Part, void, undefined> {
  let buffer = Buffer.allocUnsafeSlow(Math.min(FIRST_ROOM, size));
  let held = 0;
  for await (const piece of body) {
    for (let at = 0; at < piece.length; ) {
      // Only when more follows is a full part not the last.
      if (held === size) {
        yield { bytes: buffer, last: false };
        held = 0;
      }
      const fits = piece.subarray(at, at + size - held);
      if (held + fits.length > buffer.length) {
        const larger = Buffer.allocUnsafeSlow(Math.min(size, Math.max(held + fits.length, buffer.length * 2)));
        buffer.copy(larger, 0, 0, held);
        buffer = larger;
      }
      buffer.set(fits, held);
      held += fits.length;
      at += fits.length;
    }
  }
  yield { bytes: buffer.subarray(0, held), last: true };
}

const NOTHING: ByteSource = {
  read: () => Promise.reject(new StoreUnavailableError('there is nothing more to read')),
  close: async () => {},
};

/** A file's bytes out of one answer after the other. */
class RangesSource implements ByteSource {
  readonly #more: (from: number, length: number) => Promise<Readable>;
  readonly #limits: S3Limits;
  #body: Readable;
  #pieces: AsyncIterator<Uint8Array>;
  /** Where the next byte lies in the file, and how many are to come: altogether, and in this answer. */
  #at: number;
  #left: number;
  #leftHere: number;
  #closed = false;

  constructor(body: Readable, range: Required<ByteRange>, more: (from: number, length: number) => Promise<Readable>, limits: S3Limits) {
    this.#body = body;
    this.#pieces = body[Symbol.asyncIterator]();
    this.#at = range.offset;
    this.#left = range.length;
    this.#leftHere = Math.min(range.length, limits.readSize);
    this.#more = more;
    this.#limits = limits;
  }

  async read(): Promise<Uint8Array<ArrayBuffer>> {
    try {
      if (this.#leftHere === 0) await this.#next();
      const { done, value } = await this.#piece();
      if (done) throw new StoreUnavailableError('it broke off in the middle of a file');
      this.#at += value.length;
      this.#left -= value.length;
      this.#leftHere -= value.length;
      if (this.#leftHere === 0) await this.#finish();
      // A copy: the client may hold several pieces in one buffer, and a reader may do with theirs what they like.
      return new Uint8Array(value);
    } catch (error) {
      throw withoutSecrets(error);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#leftHere > 0) this.#body.destroy();
  }

  async #next(): Promise<void> {
    const body = await this.#more(this.#at, this.#left);
    this.#body = body;
    this.#pieces = body[Symbol.asyncIterator]();
    this.#leftHere = Math.min(this.#left, this.#limits.readSize);
    // Closed while the store was asked.
    if (this.#closed) body.destroy();
  }

  /** After the last byte an answer's end is still to be read; then its connection serves the next request. */
  async #finish(): Promise<void> {
    const ended = await this.#piece().then(({ done }) => done, () => false);
    if (!ended) this.#body.destroy();
  }

  async #piece(): Promise<IteratorResult<Uint8Array>> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StoreUnavailableError(TOO_LATE)), this.#limits.answerWithin);
    });
    try {
      return await Promise.race([this.#pieces.next(), late]);
    } finally {
      clearTimeout(timer);
    }
  }
}
