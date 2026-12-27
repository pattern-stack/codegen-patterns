/**
 * The feeds' routes on Nest (SYNC-2, `docs/specs/SYNC-2.md`): one controller in one module, which `GENERATED_MODULES` lists.
 * For an Express app, as the generated controllers are.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { All, Body, Controller, HttpCode, Inject, Module, Post, Req, Res, type DynamicModule } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { ApiExcludeController } from '@nestjs/swagger';

import { tryGetRequester } from '../base-classes/tenant-context';
import { Public } from '../nest-signed-in.guard';
import { createFeedServer, hangUp, type FeedServer, type FeedSettings } from './feed-server';
import { SHAPE_PATH, TOKENS_PATH, type Feeds, type MintedFeeds } from './tokens';

export interface FeedsModuleOptions {
  readonly feeds: Feeds;
  /** Called when the app is created: what it throws stops the app. */
  readonly settings: () => FeedSettings;
}

const FEED_SERVER = Symbol.for('@pattern-stack/codegen.sync.feed-server');

/** A request as Express's body parser leaves it. */
type ParsedRequest = IncomingMessage & { originalUrl?: string; body?: unknown; _body?: boolean };

@ApiExcludeController()
@Controller()
export class FeedsController {
  constructor(@Inject(FEED_SERVER) private readonly server: FeedServer) {}

  /**
   * Who is asking is the request state the repositories read. With none it is a 401: this throws the application's own
   * errors, which the app's one filter answers (`KnownErrorsModule`, first in `GENERATED_MODULES`).
   */
  @Post(TOKENS_PATH)
  @HttpCode(200)
  async tokens(@Body() body: unknown, @Res({ passthrough: true }) res: ServerResponse): Promise<MintedFeeds> {
    res.setHeader('cache-control', 'no-store');
    return await this.server.mint(body, tryGetRequester());
  }

  /** For the holder of a token: the gateway checks it, and nothing about who is signed in. */
  @Public()
  @All(SHAPE_PATH)
  async shape(@Req() req: ParsedRequest, @Res() res: ServerResponse): Promise<void> {
    await send(await this.server.shape(webRequest(req), hangUp(req.socket)), res);
  }
}

@Module({ controllers: [FeedsController] })
export class FeedsModule {
  constructor(@Inject(HttpAdapterHost) host: HttpAdapterHost) {
    // Nest puts its JSON parser (100 kB) before every route when the app starts to listen, after this. A request it takes
    // for already read is left alone, so the gateway reads its own bodies, under its own limit. A testing module has no
    // server yet when this runs: there the parser goes first, and `webRequest` hands on what it read.
    host.httpAdapter?.use((req: ParsedRequest, _res: ServerResponse, next: () => void) => {
      if (pathOf(req.url).replace(/\/+$/, '').endsWith(SHAPE_PATH)) req._body = true;
      next();
    });
  }

  static forRoot({ feeds, settings }: FeedsModuleOptions): DynamicModule {
    return {
      module: FeedsModule,
      providers: [
        { provide: FEED_SERVER, useFactory: (): FeedServer => createFeedServer({ feeds, settings: settings() }) },
      ],
    };
  }
}

/** A request's path and its query, by hand: this sees every request of the app, and `new URL` throws on some (`GET //`). */
const pathOf = (url = ''): string => url.split('?', 1)[0]!;
const queryOf = (url = ''): string => url.slice(pathOf(url).length);

/** Express's request as a web one. The gateway reads only the query of its address, so the rest is a constant. */
function webRequest(req: ParsedRequest): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const method = req.method ?? 'GET';
  const url = `http://app${SHAPE_PATH}${queryOf(req.originalUrl ?? req.url)}`;
  if (method === 'GET' || method === 'HEAD') return new Request(url, { method, headers });
  const body = req.body === undefined ? (Readable.toWeb(req) as unknown as BodyInit) : JSON.stringify(req.body);
  return new Request(url, { method, headers, body, duplex: 'half' } as RequestInit);
}

/** Streams a web answer out. The caller leaving, or the answer failing half way, closes the connection. */
async function send(answer: Response, res: ServerResponse): Promise<void> {
  res.statusCode = answer.status;
  answer.headers.forEach((value, name) => res.setHeader(name, value));
  if (answer.body === null) return void res.end();
  res.flushHeaders();
  await pipeline(Readable.fromWeb(answer.body as unknown as NodeReadableStream), res).catch(() => void res.destroy());
}
