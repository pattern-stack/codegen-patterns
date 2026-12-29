import { checkContentType } from '../create-file-store.ts';
import { BadOptionError, FileTooLargeError } from '../errors.ts';
import type { FileStore, StoredFile } from '../file-store.ts';
import { SenderGoneError, SenderStalledError, TypeNotAllowedError } from './errors.ts';
import type { FileRequest } from './send.ts';
import { clock, STALLED_AFTER } from './stalled.ts';
import { essenceOf } from './type.ts';

export interface ReceiveOptions {
  /** The most bytes this file may have. Required: without it, anybody who may send a file can fill the store. */
  maxSize: number;
  /** Only these types: `image/png`, or `audio/*` for all of a kind. It compares what the sender says, not what is in the file. */
  allowedTypes?: readonly string[];
  /** Write over the file that is there. Without it, a key that is taken is refused with `FileExistsError`. */
  overwrite?: boolean;
  /** Milliseconds a sender may send nothing before the file is given up; 5 minutes when absent. */
  stalledAfter?: number;
}

/** What `put` answers, and the type the file was kept with. */
export interface ReceivedFile extends StoredFile {
  /** What the sender called it. A claim, which nobody checked. */
  contentType: string;
}

/**
 * Keeps the body of a request as a file, under a key the app chose, for somebody the app has let in.
 *
 * It throws what `errorResponse` has an answer for, and then nothing was kept.
 */
export async function receiveFile(
  store: FileStore,
  key: string,
  request: FileRequest,
  options: ReceiveOptions,
): Promise<ReceivedFile> {
  const { maxSize, allowedTypes, overwrite, stalledAfter = STALLED_AFTER } = options;
  if (!Number.isSafeInteger(maxSize) || maxSize < 0) throw new BadOptionError("A 'maxSize' is a whole number of bytes.");
  if (request.bodyUsed) {
    throw new BadOptionError('Something has read the body already, such as a JSON parser in front of this route.');
  }
  const body = request.body?.getReader();
  try {
    const contentType = typeOf(request.headers, allowedTypes);
    const length = request.headers.get('content-length');
    const said = length === null ? null : Number(length);
    if (said !== null && said > maxSize) throw new FileTooLargeError(key, maxSize);

    const checked = counted(body, { said, stalledAfter, tooLarge: (size) => size > maxSize && new FileTooLargeError(key, maxSize) });
    const stored = await store.put(key, checked, { contentType, ...(overwrite === undefined ? {} : { overwrite }) });
    return { ...stored, contentType };
  } catch (error) {
    if (body) void readAway(body, Math.min(stalledAfter, READ_AWAY_FOR));
    throw error;
  }
}

/** Time for a refused sender to come to the end, and for the answer to reach them. */
const READ_AWAY_FOR = 30_000;

/**
 * Takes the rest of a refused body and throws it away. A browser sends a file to its end before it hears an answer, so
 * without this it would hang until the server closes the connection. It has an end, or a sender could go on for ever: then the
 * body is cancelled, which closes the connection.
 */
async function readAway(body: BodyReader, within: number): Promise<void> {
  const end = clock(within, () => void body.cancel().catch(() => {}));
  end.wait();
  try {
    while (!(await body.read()).done);
  } catch {
    // The sender left.
  } finally {
    end.done();
  }
}

function typeOf(headers: Headers, allowed: readonly string[] | undefined): string {
  // What is packed or in parts isn't the file itself, and would be kept as if it were.
  const encoding = headers.get('content-encoding') ?? 'identity';
  if (encoding.toLowerCase() !== 'identity') throw new TypeNotAllowedError(`A file is sent as it is, not packed.`);
  let contentType: string;
  try {
    // A page sends no type for a file whose type the browser doesn't know.
    contentType = checkContentType(headers.get('content-type') || undefined);
  } catch {
    throw new TypeNotAllowedError("The request's 'content-type' reads like none.");
  }
  const essence = essenceOf(contentType);
  if (essence.startsWith('multipart/')) throw new TypeNotAllowedError('A file is sent as the body itself, not in a form.');
  const kind = `${essence.split('/', 1)[0]}/*`;
  if (allowed && !allowed.some((type) => [essence, kind].includes(type.toLowerCase()))) {
    throw new TypeNotAllowedError(`Files of the type '${essence}' are not taken here.`);
  }
  return contentType;
}

type BodyReader = ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>;

interface Checks {
  said: number | null;
  stalledAfter: number;
  tooLarge: (size: number) => FileTooLargeError | false;
}

/**
 * The body, checked as it goes by. When the store stops reading, the body isn't cancelled: that closes the connection on some
 * servers, and the sender would never hear why.
 */
function counted(reader: BodyReader | undefined, { said, stalledAfter, tooLarge }: Checks): AsyncIterable<Uint8Array> {
  let size = 0;

  async function next(): Promise<IteratorResult<Uint8Array>> {
    const step = await inTime();
    if (step.done) {
      if (said !== null && said !== size) throw new SenderGoneError(`Of ${said} bytes, ${size} arrived.`);
      return { done: true, value: undefined };
    }
    size += step.value.length;
    const refusal = tooLarge(size);
    if (refusal) throw refusal;
    return { done: false, value: step.value };
  }

  async function inTime() {
    if (!reader) return { done: true, value: undefined } as const;
    let stalled: (error: Error) => void = () => {};
    const never = new Promise<never>((_, reject) => (stalled = reject));
    const waiting = clock(stalledAfter, () => stalled(new SenderStalledError('The sender stopped in the middle of a file.')));
    waiting.wait();
    try {
      const read = reader.read().catch(() => {
        throw new SenderGoneError('The sender broke off in the middle of a file.');
      });
      return await Promise.race([read, never]);
    } finally {
      waiting.done();
    }
  }

  return { [Symbol.asyncIterator]: () => ({ next }) };
}
