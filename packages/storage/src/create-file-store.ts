import type { ByteSource, StoreDriver } from './driver.ts';
import { asStoreError, BadOptionError, FileNotFoundError, StoreUnavailableError } from './errors.ts';
import type { ByteRange, FileStore } from './file-store.ts';
import { takeIn } from './incoming.ts';
import { checkKey, checkPrefix } from './keys.ts';

export const MAX_PAGE = 1000;
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';
const MAX_CONTENT_TYPE_LENGTH = 255;

/** Makes a store of an adapter. The one place where keys and options are checked, so no adapter can forget to. */
export function createFileStore(driver: StoreDriver): FileStore {
  return {
    async put(key, body, options = {}) {
      // Before anything is refused: from here on, whatever happens, the source is let go of.
      const incoming = takeIn(body);
      try {
        const contentType = checkContentType(options.contentType);
        await driver.write(checkKey(key), incoming.pieces, {
          contentType,
          overwrite: options.overwrite ?? false,
          size: incoming.size,
        });
      } catch (error) {
        const outcome = incoming.outcome();
        // A broken source is the caller's own: they get their error, whatever the adapter made of it.
        throw outcome.state === 'broken' ? outcome.error : asStoreError(error);
      } finally {
        incoming.stop();
      }
      const outcome = incoming.outcome();
      if (outcome.state !== 'complete') throw new Error('The adapter kept a file without reading its body to the end.');
      return { key, size: outcome.size, sha256: outcome.sha256 };
    },

    async get(key, options = {}) {
      const fileKey = checkKey(key);
      checkRange(options.range);
      const open = await named(driver.read(fileKey, options.range));
      if (!open) throw new FileNotFoundError(fileKey);
      return { ...open.facts, range: open.range, body: streamOf(open.source, open.range.length) };
    },

    async head(key) {
      return named(driver.head(checkKey(key)));
    },

    async delete(key) {
      await named(driver.delete(checkKey(key)));
    },

    async list({ prefix = '', after = '', limit = MAX_PAGE } = {}) {
      const query = { prefix: checkPrefix('prefix', prefix), after: checkPrefix('after', after), limit };
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
        throw new BadOptionError(`A list's 'limit' is a whole number from 1 to ${MAX_PAGE}.`);
      }
      return named(driver.list(query));
    },
  };
}

async function named<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw asStoreError(error);
  }
}

/** Reads nothing before it is asked, and closes the source at the last byte, on an error, or when the reader stops. */
function streamOf(source: ByteSource, length: number): ReadableStream<Uint8Array<ArrayBuffer>> {
  let left = length;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await source.close();
  };
  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async start(controller) {
        if (left > 0) return;
        await named(close());
        controller.close();
      },
      async pull(controller) {
        try {
          const piece = await source.read();
          if (closed) return;
          left -= piece.length;
          if (piece.length === 0 || left < 0) throw new StoreUnavailableError('it gave another number of bytes than it said');
          if (left === 0) await close();
          controller.enqueue(piece);
          if (left === 0) controller.close();
        } catch (error) {
          if (closed && left > 0) return;
          await close().catch(() => {});
          throw asStoreError(error);
        }
      },
      cancel: () => named(close()),
    },
    { highWaterMark: 0 },
  );
}

/** Goes out again as a header, so no line break and nothing outside ASCII. */
export function checkContentType(contentType: string = DEFAULT_CONTENT_TYPE): string {
  const token = "[A-Za-z0-9!#$&^_.+'*`|~%-]+";
  const fits =
    typeof contentType === 'string' &&
    contentType.length <= MAX_CONTENT_TYPE_LENGTH &&
    new RegExp(`^${token}/${token}( ?;[ -~]*[!-~])?$`).test(contentType);
  if (!fits) {
    throw new BadOptionError(
      `A 'contentType' reads like 'text/plain; charset=utf-8', with at most ${MAX_CONTENT_TYPE_LENGTH} characters.`,
    );
  }
  return contentType;
}

function checkRange(range: ByteRange | undefined): void {
  if (range === undefined) return;
  const { offset, length } = range;
  const fits = Number.isSafeInteger(offset) && offset >= 0;
  if (!fits || (length !== undefined && !(Number.isSafeInteger(length) && length > 0))) {
    throw new BadOptionError("A 'range' has an 'offset' from 0 and, if it has one, a 'length' from 1, both whole numbers.");
  }
}
