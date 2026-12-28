/**
 * The same for a server that speaks Node's own request and response: `node:http`, Express, and Nest on it.
 * Fastify has them as `request.raw` and `reply.raw`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { FileStore } from '../file-store.ts';
import { type ReceivedFile, type ReceiveOptions, receiveFile as receive } from './receive.ts';
import { type FileRequest, type SendOptions, sendFile as send } from './send.ts';
import { STALLED_AFTER } from './stalled.ts';

/** `sendFile` for Node. Done when the answer is out or the reader has gone. */
export async function sendFile(
  store: FileStore,
  key: string,
  request: IncomingMessage,
  response: ServerResponse,
  options?: SendOptions,
): Promise<void> {
  // For a reader who takes nothing: the file is closed by `send`, and the connection by this.
  response.setTimeout(options?.stalledAfter ?? STALLED_AFTER, () => response.destroy());
  await sendResponse(await send(store, key, webRequest(request), options), response);
}

/** `receiveFile` for Node. */
export function receiveFile(
  store: FileStore,
  key: string,
  request: IncomingMessage,
  options: ReceiveOptions,
): Promise<ReceivedFile> {
  return receive(store, key, webRequest(request), options);
}

/**
 * Sends a web `Response`, such as `errorResponse` makes, over Node's. Headers set before stay, but for those it has too.
 * Never throws for a reader who went away.
 */
export async function sendResponse(from: Response, to: ServerResponse): Promise<void> {
  to.statusCode = from.status;
  for (const [name, value] of from.headers) if (name !== 'set-cookie') to.setHeader(name, value);
  // Each its own header, and `setHeader` keeps only the last of a name.
  const cookies = from.headers.getSetCookie();
  if (cookies.length > 0) to.setHeader('set-cookie', cookies);
  if (!from.body) {
    to.end();
    return;
  }
  // Gone while the file was being opened: nothing below would hear of it any more, and the file would stay open.
  if (to.destroyed || to.closed || !to.socket || to.socket.destroyed) {
    await from.body.cancel().catch(() => {});
    return;
  }
  // It waits for the reader, and closes the file when they go. When the file fails, the status is out already, so all that
  // is left is to break off, which it does; the app has the error by `onError`.
  await pipeline(Readable.fromWeb(from.body as NodeReadableStream), to).catch(() => {});
}

function webRequest(request: IncomingMessage): FileRequest {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) if (value !== undefined) headers.set(name, String(value));
  let pieces: AsyncIterator<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async pull(controller) {
        pieces ??= request.iterator({ destroyOnReturn: false });
        const { done, value } = await pieces.next();
        if (done) controller.close();
        else controller.enqueue(value as Uint8Array<ArrayBuffer>);
      },
      // `receive` does this to a sender who was refused and doesn't stop.
      cancel: () => void request.destroy(),
    },
    { highWaterMark: 0 },
  );
  return { method: request.method ?? 'GET', headers, body, bodyUsed: request.readableDidRead };
}
