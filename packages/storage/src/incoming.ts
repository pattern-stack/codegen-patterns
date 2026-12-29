import { createHash } from 'node:crypto';
import { BadOptionError } from './errors.ts';
import type { FileBody } from './file-store.ts';

const PIECE = 256 * 1024;

/** A body on its way into a store: cut into pieces, counted and hashed as they pass. */
export interface Incoming {
  pieces: AsyncIterable<Uint8Array<ArrayBuffer>>;
  /** Set when it was known before the first byte. */
  size: number | undefined;
  /** How the source ended, if it has. */
  outcome(): { state: 'open' } | { state: 'complete'; size: number; sha256: string } | { state: 'broken'; error: unknown };
  /** Tells a source that nobody will read on. */
  stop(): void;
}

/**
 * Every piece is a copy. A caller may write into their buffer again, and a source may use one buffer for all its pieces;
 * the store then still keeps what was hashed. Copying piece by piece costs no memory worth naming.
 */
export function takeIn(body: FileBody): Incoming {
  const source = open(body);
  const hash = createHash('sha256');
  let size = 0;
  let outcome: ReturnType<Incoming['outcome']> = { state: 'open' };

  async function* pieces(): AsyncGenerator<Uint8Array<ArrayBuffer>, void, undefined> {
    for (;;) {
      let step: IteratorResult<Uint8Array>;
      try {
        step = await source.next();
        if (!step.done && !isBytes(step.value)) throw new BadOptionError('A body gives bytes (Uint8Array), nothing else.');
      } catch (error) {
        outcome = { state: 'broken', error };
        throw error;
      }
      if (step.done) {
        outcome = { state: 'complete', size, sha256: hash.digest('hex') };
        return;
      }
      for (let at = 0; at < step.value.length; at += PIECE) {
        const piece = new Uint8Array(step.value.subarray(at, at + PIECE));
        hash.update(piece);
        size += piece.length;
        yield piece;
      }
    }
  }

  return {
    pieces: pieces(),
    size: isBytes(body) ? body.length : undefined,
    outcome: () => outcome,
    stop() {
      if (outcome.state === 'complete') return;
      // Not awaited: a source that hangs mustn't hold up the answer, and its complaint is of no use to anybody.
      Promise.resolve(source.return?.()).catch(() => {});
    },
  };
}

function open(body: FileBody): AsyncIterator<Uint8Array> {
  if (isBytes(body)) return once(body);
  if (typeof body !== 'object' || body === null || !(Symbol.asyncIterator in body)) {
    throw new BadOptionError('A body is bytes (Uint8Array) or a stream of them.');
  }
  // A Node stream can fail before its first piece is asked for, while the store still opens something. An error that nobody
  // listens for ends the process; whoever reads gets it from the iterator all the same.
  if ('on' in body && typeof body.on === 'function') body.on('error', () => {});
  // Not by their iterators: one that wasn't asked for a piece yet does nothing when told to stop, so a web stream would
  // never be cancelled and a Node one would keep its file or socket open.
  if (body instanceof ReadableStream) return readerOf(body);
  const pieces = body[Symbol.asyncIterator]();
  if (!('destroy' in body && typeof body.destroy === 'function')) return pieces;
  const destroy = body.destroy.bind(body) as () => void;
  return {
    next: () => pieces.next(),
    async return() {
      destroy();
      return { done: true, value: undefined };
    },
  };
}

function readerOf(stream: ReadableStream<Uint8Array>): AsyncIterator<Uint8Array> {
  const reader = stream.getReader();
  return {
    async next() {
      const { done, value } = await reader.read();
      return done ? { done, value: undefined } : { done, value };
    },
    async return() {
      await reader.cancel();
      return { done: true, value: undefined };
    },
  };
}

async function* once(bytes: Uint8Array): AsyncGenerator<Uint8Array, void, undefined> {
  yield bytes;
}

/** By its tag, not `instanceof`: bytes from another realm (a test runner's sandbox) are bytes too. */
function isBytes(value: unknown): value is Uint8Array {
  return Object.prototype.toString.call(value) === '[object Uint8Array]';
}
