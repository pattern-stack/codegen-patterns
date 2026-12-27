/**
 * The feeds' routes on Hono (SYNC-2, `docs/specs/SYNC-2.md`), mounted by the generated `createApp`.
 */
import { Hono, type MiddlewareHandler } from 'hono';

import { tryGetRequester } from '../base-classes/tenant-context';
import { attempt } from '../commands';
import { answer, jsonBody } from '../http/hono';
import { createFeedServer, hangUp, type Closing, type FeedSettings } from './feed-server';
import { SHAPE_PATH, TOKENS_PATH, type Feeds } from './tokens';

/** What `@hono/node-server` adds to a request; another server adds nothing, and says on the request itself that its caller left. */
interface NodeServerBindings {
  readonly incoming?: { readonly socket?: Closing };
}

export interface FeedRoutes {
  /**
   * `/sync/shape`, for the holder of a token. Mounted before the app's body limit, because it has its own, and with no
   * step before it: the token says whose rows, and nobody's name comes with it.
   */
  readonly gateway: Hono;
  /** `POST /sync/tokens`, for whoever `step` says is asking. */
  tokens(step: MiddlewareHandler): Hono;
}

/** Throws when a setting could not serve a feed, so the app doesn't start. */
export function feedRoutes(options: { feeds: Feeds; settings: FeedSettings }): FeedRoutes {
  const { mint, shape } = createFeedServer(options);
  return {
    gateway: new Hono<{ Bindings: NodeServerBindings }>({ strict: false }).all(SHAPE_PATH, (c) => {
      const socket = c.env?.incoming?.socket;
      return shape(c.req.raw, socket && hangUp(socket));
    }) as unknown as Hono,
    tokens: (step) =>
      new Hono({ strict: false }).post(TOKENS_PATH, step, async (c) => {
        const read = await jsonBody(c);
        if (!read.ok) return read.response;
        const outcome = await attempt(() => mint(read.body, tryGetRequester()));
        const response = answer(c, outcome, 200);
        response.headers.set('cache-control', 'no-store');
        return response;
      }),
  };
}
