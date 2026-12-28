import { createReadStream } from 'node:fs';
import { type FileHandle, open, realpath, rename, stat } from 'node:fs/promises';
import { ReportFileError } from '../errors.ts';
import { isKey } from '../keys.ts';

/** A file whose bytes were read in the target and are those of the source. */
export interface Proof {
  key: string;
  size: number;
  sha256: string;
  /** When its source was opened, by this machine's clock. */
  at: Date;
  /** `modifiedAt` of the two files that were compared. */
  source: Date;
  target: Date;
}

/**
 * How far a line may stand from its place in the order of the keys: a copy begins no file while one that came this many
 * before it is still under way. So a report of any length is read in order with only this many lines in memory.
 */
export const REPORT_WINDOW = 10_000;

/** Begins what each run wrote. It also tells a report from any other file, which would be lost if it were taken for one. */
const HEADER = '{"report":"@pattern-stack/storage copy 1"}\n';

/**
 * The report file: a line of JSON for each proved file. A run first brings what earlier ones wrote into one part, in
 * order, the newest line of a key only; then it adds its own part as it goes. A line that a crash cut off is left out
 * there, and its file is compared again.
 */
export class Report {
  readonly #path: string;
  readonly #handle: FileHandle;
  readonly #earlierEnd: number;
  #writing: Promise<void> = Promise.resolve();

  private constructor(path: string, handle: FileHandle, earlierEnd: number) {
    this.#path = path;
    this.#handle = handle;
    this.#earlierEnd = earlierEnd;
  }

  static open(given: string): Promise<Report> {
    return named(async () => {
      // Through a link, or renaming would put the report in the link's place.
      const path = await realpath(given).catch((error) => {
        if (error.code === 'ENOENT') return given;
        throw error;
      });
      const earlierEnd = await rewrite(path);
      const handle = await open(path, 'a');
      try {
        await handle.appendFile(HEADER);
      } catch (error) {
        await handle.close();
        throw error;
      }
      return new Report(path, handle, earlierEnd);
    });
  }

  /** What earlier runs proved, in the order of the keys. */
  async *earlier(): AsyncGenerator<Proof, void, undefined> {
    try {
      yield* inOrder(this.#path, { start: 0, end: this.#earlierEnd });
    } catch (error) {
      throw withoutPath(error);
    }
  }

  /** One line after the other, whoever asks. */
  add(proof: Proof): Promise<void> {
    const line = lineOf(proof);
    this.#writing = this.#writing.then(() => named(() => this.#handle.appendFile(line)));
    return this.#writing;
  }

  async close(): Promise<void> {
    await this.#writing.catch(() => {});
    await this.#handle.close();
  }
}

const lineOf = (proof: Proof): string => `${JSON.stringify(proof)}\n`;

function proofIn(line: string): Proof | null {
  try {
    const { key, size, sha256, at, source, target } = JSON.parse(line);
    const proof = { key, size, sha256, at: new Date(at), source: new Date(source), target: new Date(target) };
    const dates = [proof.at, proof.source, proof.target].every((date) => !Number.isNaN(date.getTime()));
    return dates && isKey(key) && Number.isSafeInteger(size) && /^[0-9a-f]{64}$/.test(sha256) ? proof : null;
  } catch {
    return null;
  }
}

/** Where a part of the file lies, in bytes; `end` is the first one after it. */
interface Part {
  start: number;
  end: number;
}

/** Brings all parts into one, beside the file and then in its place. Answers its length. */
async function rewrite(path: string): Promise<number> {
  const parts = await partsOf(path);
  const beside = `${path}.new`;
  const handle = await open(beside, 'w');
  try {
    let lines = [HEADER];
    let length = HEADER.length;
    for await (const proof of merged(parts.map((part) => inOrder(path, part)))) {
      const line = lineOf(proof);
      length += line.length;
      lines.push(line);
      if (lines.length < 1000) continue;
      await handle.appendFile(lines.join(''));
      lines = [];
    }
    await handle.appendFile(lines.join(''));
    // Or a power cut could leave the new name with nothing in it.
    await handle.sync();
    await handle.close();
    await rename(beside, path);
    return length;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function partsOf(path: string): Promise<Part[]> {
  const found = await stat(path).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!found) return [];
  if (!found.isFile()) throw new ReportFileError('it is not a file');
  const handle = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEADER.length), 0, HEADER.length, 0);
    // Shorter than its first line: empty, or the very first write was cut off.
    const begins = buffer.toString('latin1', 0, bytesRead);
    if (!HEADER.startsWith(begins)) throw new ReportFileError('it holds something else, which is left as it is');
  } finally {
    await handle.close();
  }
  const starts: number[] = [];
  let end = 0;
  for await (const { text, at } of linesOf(path, { start: 0, end: found.size })) {
    if (`${text}\n` === HEADER) starts.push(at);
    end = at + text.length + 1;
  }
  return starts.map((start, i) => ({ start, end: starts[i + 1] ?? end }));
}

/** The whole lines of a part. What follows the last line break is a line that was cut off. */
async function* linesOf(path: string, { start, end }: Part): AsyncGenerator<{ text: string; at: number }, void, undefined> {
  if (start === end) return;
  let rest = '';
  let at = start;
  // Every line is ASCII; in `latin1` a character is a byte, also in one that was damaged.
  for await (const piece of createReadStream(path, { start, end: end - 1, encoding: 'latin1' })) {
    const lines = (rest + piece).split('\n');
    rest = lines.pop() ?? '';
    for (const text of lines) {
      yield { text, at };
      at += text.length + 1;
    }
  }
}

/** The proofs of one part by their keys. No line stands further than the window from its place. */
async function* inOrder(path: string, part: Part): AsyncGenerator<Proof, void, undefined> {
  let held: Proof[] = [];
  const sort = () => held.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for await (const { text } of linesOf(path, part)) {
    const proof = proofIn(text);
    if (!proof) continue;
    held.push(proof);
    if (held.length < 2 * REPORT_WINDOW) continue;
    sort();
    yield* held.slice(0, REPORT_WINDOW);
    held = held.slice(REPORT_WINDOW);
  }
  yield* sort();
}

/** Several parts as one, in order. Of a key in more than one, the last part's proof: it is the newest. */
async function* merged(parts: AsyncGenerator<Proof, void, undefined>[]): AsyncGenerator<Proof, void, undefined> {
  const heads = await Promise.all(parts.map((part) => part.next()));
  for (;;) {
    let first: Proof | null = null;
    for (const { value } of heads) if (value && (!first || value.key <= first.key)) first = value;
    if (!first) return;
    yield first;
    for (const [i, part] of parts.entries()) {
      while (heads[i]?.value?.key === first.key) heads[i] = await part.next();
    }
  }
}

async function named<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw withoutPath(error);
  }
}

/** The system's message has the path in it, so only its short name goes on. */
function withoutPath(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  return error instanceof ReportFileError || typeof code !== 'string' ? error : new ReportFileError(code);
}
