import { createHash } from 'node:crypto';

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export const bytesOf = (text: string): Uint8Array => new Uint8Array(Buffer.from(text));

/** Bytes that differ from place to place, so that a missing, doubled or moved piece shows. */
export function pattern(size: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(size);
  let state = seed >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[i] = state >>> 24;
  }
  return bytes;
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const pieces: Uint8Array[] = [];
  for await (const piece of stream) pieces.push(piece);
  return new Uint8Array(Buffer.concat(pieces));
}

export async function* inPieces(...pieces: Uint8Array[]): AsyncGenerator<Uint8Array, void, undefined> {
  yield* pieces;
}

/**
 * What this process holds after a full collection, in bytes: objects, and buffers outside the heap. Two numbers and never
 * their sum: Bun's `heapUsed` goes on counting buffers that are gone, and a fall there would hide a rise beside it.
 */
export async function heldMemory(): Promise<{ objects: number; buffers: number }> {
  const collect = await collector();
  // Buffers go one round after the objects that held them.
  for (let round = 0; round < 3; round++) {
    collect();
    await new Promise((done) => setTimeout(done, 1));
  }
  const { heapUsed, external } = process.memoryUsage();
  return { objects: heapUsed, buffers: external };
}

let known: (() => void) | undefined;
async function collector(): Promise<() => void> {
  if (known) return known;
  const { Bun } = globalThis as { Bun?: { gc(force: boolean): void } };
  if (Bun) {
    known = () => Bun.gc(true);
  } else {
    const [v8, vm] = await Promise.all([import('node:v8'), import('node:vm')]);
    v8.setFlagsFromString('--expose-gc');
    known = vm.runInNewContext('gc') as () => void;
  }
  return known;
}
