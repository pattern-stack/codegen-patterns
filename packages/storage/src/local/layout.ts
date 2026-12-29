/**
 * Where a key's file lies in the folder.
 *
 *     files/2026/report.pdf@        the file `2026/report.pdf`
 *     files/2026/report.pdf/a@      the file `2026/report.pdf/a`
 *     files/2026/report.pdf,818@     the file `2026/Report.PDf`
 *     tmp/<uuid>                    a file still being written, or left behind by a crash
 *
 * Two traps this avoids:
 *
 * - **`A` and `a` are one name** on the Mac's file system (and Windows'). So names on disk are lower case, and after a
 *   comma stands which letters are capitals: one hexadecimal digit for four characters, the first being its highest bit.
 * - **`a` can't be a file and a folder at once**, but `a` and `a/b` are both good keys. So a file's name ends with `@`.
 *
 * Neither `,` nor `@` can be in a key, so every key has one name and every name one key. A name that is no key's (a
 * `.DS_Store`) is passed over.
 *
 * A file on disk begins with a header of 512 bytes with its type; its bytes follow. One file holds both, so moving it into
 * place is the one step that changes both, and they can't disagree. `tail -c +513` gives the bytes.
 */

import { StoreUnavailableError } from '../errors.ts';

const FILE_MARK = '@';
const CAPITALS_MARK = ',';

export const HEADER_SIZE = 512;
const MAGIC = 'pattern-stack file 1';

/** The longest path a key can need below `files`: `A/A/…` doubles, and nothing grows by more. */
export const longestPath = (maxKeyLength: number): number => maxKeyLength * 2;

/** The path of a key's file below `files`, always with `/`. */
export function filePathOf(key: string): string {
  return `${folderPathOf(key)}${FILE_MARK}`;
}

/** The path of the folder that holds the keys beginning with `<segments>/`. */
export function folderPathOf(segments: string): string {
  return segments.split('/').map(nameOf).join('/');
}

function nameOf(segment: string): string {
  const lower = segment.toLowerCase();
  if (lower === segment) return segment;
  let capitals = '';
  for (let at = 0; at < segment.length; at += 4) {
    let digit = 0;
    for (let i = at; i < at + 4; i++) digit = digit * 2 + (segment[i] === lower[i] ? 0 : 1);
    capitals += digit.toString(16);
  }
  return `${lower}${CAPITALS_MARK}${capitals}`;
}

export interface Entry {
  name: string;
  isFile: boolean;
  /**
   * What the keys below begin with: `report.pdf` for a file, `report.pdf/` for a folder. In the order of this, a walk
   * into each folder as it comes gives the keys by their bytes: `a-b`, then `a/…`, then `a0`.
   */
  begins: string;
}

/** The entry a name on disk stands for, or `null` when it isn't one of ours. */
export function entryOf(name: string): Entry | null {
  const isFile = name.endsWith(FILE_MARK);
  const plain = isFile ? name.slice(0, -1) : name;
  // Most names have no capitals, and a list asks this of every name in a folder.
  if (/^[a-z0-9._-]+$/.test(plain) && plain !== '.' && plain !== '..') return { name, isFile, begins: isFile ? plain : `${plain}/` };
  const [lower = '', capitals = ''] = plain.split(CAPITALS_MARK);
  const segment = [...lower]
    .map((letter, i) => {
      const digit = Number.parseInt(capitals[Math.floor(i / 4)] ?? '0', 16);
      return (digit >> (3 - (i % 4))) & 1 ? letter.toUpperCase() : letter;
    })
    .join('');
  // Whatever isn't exactly what we would have written isn't ours.
  if (!/^[A-Za-z0-9._-]+$/.test(segment) || segment === '.' || segment === '..') return null;
  if (`${nameOf(segment)}${isFile ? FILE_MARK : ''}` !== name) return null;
  return { name, isFile, begins: isFile ? segment : `${segment}/` };
}

export function headerOf(contentType: string): Uint8Array {
  return Buffer.from(`${`${MAGIC}\n${contentType}\n`.padEnd(HEADER_SIZE - 1)}\n`, 'latin1');
}

export function contentTypeIn(header: Uint8Array): string {
  const [magic, contentType] = Buffer.from(header).toString('latin1').split('\n');
  if (header.length !== HEADER_SIZE || magic !== MAGIC || !contentType) {
    throw new StoreUnavailableError('a file in its folder is damaged');
  }
  return contentType;
}
