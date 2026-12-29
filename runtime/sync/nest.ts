/**
 * The feeds' route on Nest (SYNC-2, `docs/specs/SYNC-2.md`): one controller in one module, which `GENERATED_MODULES` lists.
 * For an Express app, as the generated controllers are.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import {
  All, Catch, Controller, Inject, Module, Optional, Req, Res, UnauthorizedException, UseFilters, UseGuards,
  type ArgumentsHost, type DynamicModule, type ExceptionFilter,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { ApiExcludeController } from '@nestjs/swagger';

import { tryGetRequester } from '../base-classes/tenant-context';
import { DRIZZLE, REQUESTER_OF } from '../constants/tokens';
import { errorBody } from '../errors';
import { allowedOrigins, foreignPage } from '../http/origin';
import { leavesBodyUnread } from '../http/unread-body';
import { isWhoTheSignInSaid, type RequesterOf } from '../nest-access.module';
import { SignedInGuard } from '../nest-signed-in.guard';
import type { DrizzleClient } from '../types/drizzle';
import { createFeedServer, hangUp, type FeedServer, type FeedSettings } from './feed-server';
import { json, wrongMethod } from './gateway';
import { nobodySignedIn, SHAPE_PATH, type Feeds } from './open-feed';

export interface FeedsModuleOptions {
  readonly feeds: Feeds;
  /** Called when the app is created: what it throws stops the app. */
  readonly settings: () => { readonly sync: FeedSettings; readonly http: { /** `HTTP_ORIGINS`: the pages on other origins that may read the feeds. */ readonly origins: string | undefined } };
}

const FEED_SERVER = Symbol.for('@pattern-stack/codegen.sync.feed-server');

/** A request as Express's body parser leaves it. */
type ParsedRequest = IncomingMessage & { originalUrl?: string; body?: unknown; _body?: boolean };

/**
 * A guard refuses nobody before the feed is asked. Where one of the app's own says no more than "Unauthorized", that is the feeds'
 * own refusal of nobody here, `code` and all. One that says something (this package's do, or that a session ended) keeps its words.
 */
@Catch(UnauthorizedException)
export class NobodyFilter implements ExceptionFilter<UnauthorizedException> {
  async catch(refusal: UnauthorizedException, host: ArgumentsHost): Promise<void> {
    const said = refusal.getResponse();
    const bare = isDeepStrictEqual(said, new UnauthorizedException().getResponse());
    await send(json(401, bare ? errorBody(nobodySignedIn()) : said), host.switchToHttp().getResponse<ServerResponse>());
  }
}

@ApiExcludeController()
@UseFilters(NobodyFilter)
@UseGuards(SignedInGuard)
@Controller()
export class FeedsController {
  constructor(
    @Inject(FEED_SERVER) private readonly serveFeed: FeedServer,
    // `AccessModule`'s, as the sign-in's look-up at the request's start is: without the one there is no other.
    @Optional() @Inject(REQUESTER_OF) private readonly requesterOf?: RequesterOf,
  ) {}

  /** For whoever is signed in, as every other route: who that is, is the request state the repositories read. */
  @All(SHAPE_PATH)
  async shape(@Req() req: ParsedRequest, @Res() res: ServerResponse): Promise<void> {
    const { requesterOf } = this;
    const again = requesterOf && isWhoTheSignInSaid(req) ? async () => ({ requester: await requesterOf(req) }) : null;
    await send(wrongMethod(req.method) ?? (await this.serveFeed(webRequest(req), { requester: tryGetRequester(), again }, hangUp(req.socket))), res);
  }
}

@Module({ controllers: [FeedsController] })
export class FeedsModule {
  constructor(@Inject(HttpAdapterHost) host: HttpAdapterHost) {
    // Nest puts its JSON parser (100 kB) before every route when the app starts to listen, after this. A request it takes
    // for already read is left alone, so the gateway reads its own bodies, under its own limit. A testing module has no
    // server yet when this runs: there the parser goes first, and `webRequest` hands on what it read.
    host.httpAdapter?.use((req: ParsedRequest, res: ServerResponse, next: () => void) => {
      if (pathOf(req.url).replace(/\/+$/, '').endsWith(SHAPE_PATH)) {
        req._body = true;
        // For what answers in this route's place, a guard for one.
        res.setHeader('cache-control', 'no-store');
      }
      next();
    });
  }

  static forRoot({ feeds, settings }: FeedsModuleOptions): DynamicModule {
    return {
      module: FeedsModule,
      providers: [
        {
          provide: FEED_SERVER,
          // Asked for only by a feed with custom fields: without one, an app's database is none of the feeds' concern.
          inject: Object.values(feeds).some(({ fields }) => fields !== undefined) ? [DRIZZLE] : [],
          useFactory: (db?: DrizzleClient): FeedServer => {
            const { sync, http } = settings();
            return ownPagesOnly(allowedOrigins(http.origins), createFeedServer({ feeds, db, settings: sync }));
          },
        },
      ],
    };
  }
}

/** Another site's page reads no feed. A Hono app asks this in front of everything it serves; a Nest app here alone, for now. */
const ownPagesOnly =
  (pages: readonly string[], serveFeed: FeedServer): FeedServer =>
  async (request, asking, gone) => {
    const foreign = foreignPage(request, pages);
    return foreign === null ? serveFeed(request, asking, gone) : json(foreign.status, errorBody(foreign));
  };

/** A request's path and its query, by hand: this sees every request of the app, and `new URL` throws on some (`GET //`). */
const pathOf = (url = ''): string => url.split('?', 1)[0]!;
const queryOf = (url = ''): string => url.slice(pathOf(url).length);

/** Express's request as a web one. The gateway reads only the query of its address, so the rest is a constant. */
function webRequest(req: ParsedRequest): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const method = req.method!;
  const url = `http://app${SHAPE_PATH}${queryOf(req.originalUrl ?? req.url)}`;
  if (method === 'GET') return new Request(url, { method, headers });
  const body = req.body === undefined ? (Readable.toWeb(req) as unknown as RequestInit['body']) : JSON.stringify(req.body);
  return new Request(url, { method, headers, body, duplex: 'half' } as RequestInit);
}

/**
 * Streams a web answer out. The answer failing half way closes the connection, so it is not taken for a whole one; the caller
 * leaving ends the reading. Read by hand: Bun's `Readable.fromWeb` tells the failure of a web stream to nobody as well, which
 * ends the process.
 */
async function send(answer: Response, res: ServerResponse): Promise<void> {
  res.statusCode = answer.status;
  answer.headers.forEach((value, name) => res.setHeader(name, value));
  // `webRequest` took the body from Node, which reads away what a refusal leaves of any other route's.
  if (leavesBodyUnread(res.req)) res.setHeader('connection', 'close');
  if (answer.body === null) return void res.end();
  res.flushHeaders();
  const reader = answer.body.getReader();
  const left = new Promise<void>((resolve) => res.once('close', resolve));
  /** Asked as well as listened for: a caller who left before this says so to nobody who listens now. */
  const gone = (): boolean => res.destroyed || res.closed || (res.socket?.destroyed ?? true);
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      if (gone()) return void (await reader.cancel());
      if (!res.write(read.value) && !gone()) await Promise.race([new Promise<void>((resolve) => res.once('drain', resolve)), left]);
    }
    res.end();
  } catch {
    res.destroy();
  }
}
