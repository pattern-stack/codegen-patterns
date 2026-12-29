import { BadOptionError, FileNotFoundError, RangeNotSatisfiableError } from '../errors.ts';
import type { ByteRange, FileFacts, FileStore, OpenFile } from '../file-store.ts';
import { errorResponse } from './errors.ts';
import { type AskedRange, rangeOf } from './range.ts';
import { clock, STALLED_AFTER } from './stalled.ts';
import { isOrigin, type PageMode, shownAs } from './type.ts';

/** What is read of a request: a web `Request` has it all. Its address isn't among it, so no key is ever taken from there. */
export type FileRequest = Pick<Request, 'method' | 'headers' | 'body' | 'bodyUsed'>;

export interface SendOptions {
  /** What tells this content from any other: the SHA-256 that `put` answered. Without quotes. */
  etag?: string;
  /** The name to save it under. Any letters. */
  fileName?: string;
  /** Always save it, never show it. */
  download?: boolean;
  /** What becomes of HTML and SVG; `download` when absent. See `PageMode`. */
  pages?: PageMode;
  /**
   * The hosts a `sandboxed` page may load from and talk to, as whole origins: `https://cdn.example.com`. None when absent.
   * Never the app's own: a page could then write to it with the reader's sign-in.
   */
  pagesMayLoadFrom?: readonly string[];
  /**
   * `private, no-cache` when absent: only the reader's own browser keeps it, and asks each time whether it may still show
   * it, so somebody who may no longer read a file doesn't get it from there.
   */
  cacheControl?: string;
  /** Milliseconds a reader may take nothing before the file is closed; 5 minutes when absent. A player asks again by itself. */
  stalledAfter?: number;
  /** Told of every error of the store, also one in the middle of the file, when the status is long sent. For the app's log. */
  onError?: (error: unknown) => void;
}

/**
 * Answers a GET or a HEAD with a file, under a key the app chose, for somebody the app has let in.
 *
 * What the store refuses becomes an answer too. It throws only what is a mistake in the code.
 */
export async function sendFile(store: FileStore, key: string, request: FileRequest, options: SendOptions = {}): Promise<Response> {
  const fixed = fixedHeaders(options);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('A file is read with GET or HEAD.\n', {
      status: 405,
      headers: { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  try {
    return await answer(store, key, request, options, fixed);
  } catch (error) {
    options.onError?.(error);
    const refused = errorResponse(error);
    if (error instanceof RangeNotSatisfiableError) refused.headers.set('content-range', `bytes */${error.size}`);
    return refused;
  }
}

async function answer(
  store: FileStore,
  key: string,
  { method, headers }: FileRequest,
  options: SendOptions,
  fixed: Record<string, string>,
): Promise<Response> {
  const about = (facts: FileFacts) => ({ ...fixed, ...headersOf(facts, options) });
  const asked = method === 'GET' ? rangeOf(headers.get('range')) : null;
  const ifRange = asked && headers.get('if-range');
  const conditional = headers.has('if-none-match') || headers.has('if-modified-since');

  // Most requests are answered with one question to the store. These need the facts before they know what to ask for.
  let facts: FileFacts | null = null;
  if (method === 'HEAD' || conditional || ifRange || (asked && 'final' in asked)) {
    facts = await store.head(key);
    if (!facts) throw new FileNotFoundError(key);
  }
  if (facts && conditional && isUnchanged(headers, facts, options.etag)) {
    // The policy goes with it: a browser puts these headers in the place of those it kept.
    const { 'content-type': _, ...kept } = about(facts);
    return new Response(null, { status: 304, headers: kept });
  }
  if (facts && method === 'HEAD') {
    return new Response(null, { headers: { ...about(facts), 'content-length': String(facts.size) } });
  }

  const wanted = asked && (!ifRange || !facts || isSame(ifRange, facts, options.etag)) ? asked : null;
  let file = await open(store, key, wanted, facts);
  let partial = wanted !== null && file.size > 0;
  if (partial && facts && (facts.size !== file.size || facts.modifiedAt.getTime() !== file.modifiedAt.getTime())) {
    // Written over since it was looked at, so the range means nothing in it.
    await file.body.cancel();
    file = await store.get(key);
    partial = false;
  }
  const { offset, length } = file.range;
  const all: Record<string, string> = { ...about(file), 'content-length': String(length) };
  if (partial) {
    all['content-range'] = `bytes ${offset}-${offset + length - 1}/${file.size}`;
    // Something on the way that packs answers would pack a part, which nobody can put together again.
    if (!/no-transform/i.test(all['cache-control'] ?? '')) all['cache-control'] += ', no-transform';
  }
  return new Response(watched(file.body, options), { status: partial ? 206 : 200, headers: all });
}

async function open(store: FileStore, key: string, asked: AskedRange | null, facts: FileFacts | null): Promise<OpenFile> {
  if (!asked) return store.get(key);
  try {
    return await store.get(key, { range: within(key, asked, facts) });
  } catch (error) {
    // No range lies in an empty file, and some players ask for one always: they get the whole of it, which is nothing.
    if (error instanceof RangeNotSatisfiableError && error.size === 0) return store.get(key);
    throw error;
  }
}

function within(key: string, asked: AskedRange, facts: FileFacts | null): ByteRange {
  if ('first' in asked) {
    const length = asked.last - asked.first + 1;
    return { offset: asked.first, ...(Number.isSafeInteger(length) ? { length } : {}) };
  }
  const size = facts?.size ?? 0;
  if (asked.final === 0 || size === 0) throw new RangeNotSatisfiableError(key, size);
  return { offset: Math.max(0, size - asked.final) };
}

/** What doesn't depend on the file. Worked out first, so that a mistake in the options shows at the first request. */
function fixedHeaders({ etag, cacheControl = 'private, no-cache', pagesMayLoadFrom = [] }: SendOptions): Record<string, string> {
  if (etag !== undefined && !/^[\x21\x23-\x7e]+$/.test(etag)) {
    throw new BadOptionError("An 'etag' is plain characters, without quotes or spaces: the file's SHA-256, for one.");
  }
  if (!pagesMayLoadFrom.every(isOrigin)) {
    throw new BadOptionError("'pagesMayLoadFrom' has whole origins, such as 'https://cdn.example.com', without a path or a '*'.");
  }
  return {
    'accept-ranges': 'bytes',
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
    ...(etag === undefined ? {} : { etag: `"${etag}"` }),
  };
}

function headersOf(facts: FileFacts, options: SendOptions): Record<string, string> {
  const { pages = 'download', pagesMayLoadFrom = [], download = false, fileName } = options;
  const { contentType, inline, policy } = shownAs(facts.contentType, pages, pagesMayLoadFrom);
  return {
    'content-type': contentType,
    'content-disposition': disposition(inline && !download, fileName),
    'last-modified': facts.modifiedAt.toUTCString(),
    ...(policy === undefined ? {} : { 'content-security-policy': policy }),
  };
}

/** The name twice: plain for what is very old, and in full (RFC 8187). No slashes or control characters in either. */
function disposition(inline: boolean, fileName: string | undefined): string {
  const how = inline ? 'inline' : 'attachment';
  if (fileName === undefined) return how;
  const name = fileName.toWellFormed().replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069/\\]/gu, '_');
  const plain = name.replace(/[^\x20-\x7e]|["%]/gu, '_');
  const full = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${how}; filename="${plain}"; filename*=UTF-8''${full}`;
}

/** Whether the reader has this very content already. A header with tags wins over one with a date. */
function isUnchanged(headers: Headers, facts: FileFacts, etag: string | undefined): boolean {
  const tags = headers.get('if-none-match');
  if (tags !== null) {
    if (tags.trim() === '*') return true;
    return etag !== undefined && [...tags.matchAll(/"([^"]*)"/g)].some(([, tag]) => tag === etag);
  }
  return inSeconds(facts.modifiedAt.getTime()) <= inSeconds(Date.parse(headers.get('if-modified-since') ?? ''));
}

/** Whether the part the reader has is of this very content. */
function isSame(ifRange: string, facts: FileFacts, etag: string | undefined): boolean {
  if (/^(W\/)?"/.test(ifRange)) return etag !== undefined && ifRange === `"${etag}"`;
  return inSeconds(facts.modifiedAt.getTime()) === inSeconds(Date.parse(ifRange));
}

/** A date in a header has no milliseconds. */
const inSeconds = (milliseconds: number) => Math.floor(milliseconds / 1000);

/**
 * How long an answer may lie before anybody takes the first of it. A server takes that at once, whatever its reader does; it
 * never does when the reader was gone before the file was open, and not every server then says so.
 */
const UNTAKEN_AFTER = 10_000;

/** The body as it is, with an ear on it: errors go to the app too, and the file of a reader who takes nothing is closed. */
function watched(body: OpenFile['body'], { onError, stalledAfter = STALLED_AFTER }: SendOptions): OpenFile['body'] {
  const reader = body.getReader();
  let gone = false;
  let stalled = false;
  // Nobody is left to tell of a file that won't close, but the app.
  const close = () => reader.cancel().catch((error) => onError?.(error));
  const giveUp = () => {
    stalled = true;
    void close();
  };
  const untaken = clock(Math.min(UNTAKEN_AFTER, stalledAfter), giveUp);
  const idle = clock(stalledAfter, giveUp);

  async function next() {
    // Said here, and not when the clock ran out: see below.
    if (stalled) throw new Error('The reader took nothing for too long, so the file was closed.');
    try {
      return await reader.read();
    } catch (error) {
      onError?.(error);
      throw error;
    }
  }

  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      start: () => untaken.wait(),
      async pull(controller) {
        untaken.done();
        idle.done();
        try {
          const { done, value } = await next();
          // The reader left while the store was at work, and with them the stream.
          if (gone) return;
          if (done) return controller.close();
          controller.enqueue(value);
          idle.wait();
        } catch (error) {
          // Bun (1.4.0 to 1.5.0) misses an error that comes while it waits for the reader, or right after: it leaves the
          // connection open, and the reader waits for ever. A moment later it closes it, as it should.
          await new Promise((done) => setTimeout(done, 50));
          throw error;
        }
      },
      async cancel() {
        gone = true;
        untaken.done();
        idle.done();
        await close();
      },
    },
    { highWaterMark: 0 },
  );
}
