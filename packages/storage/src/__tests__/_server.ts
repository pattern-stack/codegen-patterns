import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { after } from 'node:test';
import type { FileStore } from '@pattern-stack/storage';
import { errorResponse, type ReceivedFile, type ReceiveOptions, receiveFile, type SendOptions, sendFile } from '@pattern-stack/storage/http';
import * as node from '@pattern-stack/storage/http/node';

/** An app with one file: GET and HEAD read it, PUT writes it. */
export interface App {
  store: FileStore;
  key?: string;
  send?: SendOptions;
  receive?: Partial<ReceiveOptions>;
  /** What the app does before it sends the file, such as looking who asks. */
  before?: () => Promise<void>;
  /** Hears how each PUT went. */
  received?: (outcome: ReceivedFile | Error) => void;
}

interface BunServer {
  port: number;
  stop(now: boolean): Promise<void>;
}
interface BunLike {
  serve(options: { port: number; hostname: string; maxRequestBodySize: number; fetch: (request: Request) => Promise<Response> }): BunServer;
}
const { Bun } = globalThis as { Bun?: BunLike };

const GB = 1024 ** 3;
const receiving = (app: App) => ({ maxSize: GB, ...app.receive });
const keyOf = (app: App) => app.key ?? 'a';

async function overBun(app: App): Promise<string> {
  const server = Bun?.serve({
    port: 0,
    hostname: '127.0.0.1',
    maxRequestBodySize: GB,
    async fetch(request) {
      if (request.method !== 'PUT') {
        await app.before?.();
        return sendFile(app.store, keyOf(app), request, app.send);
      }
      try {
        const received = await receiveFile(app.store, keyOf(app), request, receiving(app));
        app.received?.(received);
        return Response.json(received, { status: 201 });
      } catch (error) {
        app.received?.(error as Error);
        return errorResponse(error);
      }
    },
  });
  assert.ok(server);
  after(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

async function overNode(app: App): Promise<string> {
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== 'PUT') {
      await app.before?.();
      return node.sendFile(app.store, keyOf(app), request, response, app.send);
    }
    try {
      const received = await node.receiveFile(app.store, keyOf(app), request, receiving(app));
      app.received?.(received);
      return node.sendResponse(Response.json(received, { status: 201 }), response);
    } catch (error) {
      app.received?.(error as Error);
      return node.sendResponse(errorResponse(error), response);
    }
  };
  const server = createServer((request, response) => void answer(request, response));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** What this runtime serves with. Both on Bun, since an app there may use either. */
export const SERVERS: Record<string, (app: App) => Promise<string>> = Bun
  ? { 'Bun.serve': overBun, 'node:http on Bun': overNode }
  : { 'node:http': overNode };

/** An older Bun takes a whole file into memory for a reader who has stopped, and doesn't notice one who leaves. */
export function needsBackpressure(): void {
  const [major = 0, minor = 0] = (process.versions.bun ?? '').split('.').map(Number);
  assert.ok(!Bun || major > 1 || minor >= 4, `This package needs Bun 1.4 or later, and this is ${process.versions.bun}.`);
}

/** A client that does only what it is told: it sends no more, and reads no more, than the test says. */
export async function rawClient(url: string, head: string[]): Promise<Socket & { got: () => string }> {
  const socket = connect(Number(new URL(url).port), '127.0.0.1');
  after(() => socket.destroy());
  let got = '';
  socket.on('error', () => {});
  socket.on('data', (part) => (got += part.toString('latin1')));
  await new Promise((done) => socket.once('connect', done));
  socket.write(`${[...head, 'host: localhost'].join('\r\n')}\r\n\r\n`);
  return Object.assign(socket, { got: () => got });
}

export async function until(what: string, is: () => boolean | Promise<boolean>, within = 5000): Promise<void> {
  for (const end = Date.now() + within; !(await is()); ) {
    assert.ok(Date.now() < end, `It didn't happen in ${within} ms: ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}
