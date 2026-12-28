import { createFileStore } from './create-file-store.ts';
import { rangeWithin, type StoreDriver } from './driver.ts';
import { FileExistsError } from './errors.ts';
import type { FileFacts, FileStore } from './file-store.ts';

const PIECE = 64 * 1024;

interface Kept {
  facts: FileFacts;
  bytes: Uint8Array;
}

/** Files in this process's memory, for tests: gone when it ends, and never shared. */
export function memoryStore(): FileStore {
  return createFileStore(memoryDriver());
}

function memoryDriver(): StoreDriver {
  const files = new Map<string, Kept>();
  // A `Date` can be changed, so each answer has its own.
  const factsOf = ({ facts }: Kept): FileFacts => ({ ...facts, modifiedAt: new Date(facts.modifiedAt) });

  return {
    async write(key, body, { contentType, overwrite }) {
      const pieces: Uint8Array[] = [];
      for await (const piece of body) pieces.push(piece);
      const bytes = new Uint8Array(Buffer.concat(pieces));
      // Nothing waits between the look and the write, so no other writer can come between them.
      if (!overwrite && files.has(key)) throw new FileExistsError(key);
      files.set(key, { bytes, facts: { key, size: bytes.length, contentType, modifiedAt: new Date() } });
    },

    async read(key, asked) {
      const kept = files.get(key);
      if (!kept) return null;
      const range = rangeWithin(key, asked, kept.bytes.length);
      const end = range.offset + range.length;
      let at = range.offset;
      return {
        facts: factsOf(kept),
        range,
        source: {
          async read() {
            const piece = new Uint8Array(kept.bytes.subarray(at, Math.min(at + PIECE, end)));
            at += piece.length;
            return piece;
          },
          async close() {},
        },
      };
    },

    async head(key) {
      const kept = files.get(key);
      return kept ? factsOf(kept) : null;
    },

    async delete(key) {
      files.delete(key);
    },

    async list({ prefix, after, limit }) {
      // Keys are ASCII, so the plain comparison of `sort` is by bytes.
      const keys = [...files.keys()].filter((key) => key.startsWith(prefix) && key > after).sort();
      const page = keys.slice(0, limit).flatMap((key) => files.get(key) ?? []);
      return {
        files: page.map((kept) => {
          const { key, size, modifiedAt } = factsOf(kept);
          return { key, size, modifiedAt };
        }),
        next: keys.length > limit ? (page.at(-1)?.facts.key ?? null) : null,
        passedOver: { count: 0, names: [] },
      };
    },
  };
}
