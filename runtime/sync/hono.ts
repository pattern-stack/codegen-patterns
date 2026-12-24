/**
 * The feeds' route on Hono (SYNC-2, `docs/specs/SYNC-2.md`), mounted by the generated `createApp`.
 */
import { Hono, type MiddlewareHandler } from 'hono';

import { tryGetRequester } from '../base-classes/tenant-context';
import { createFeedServer, hangUp, type Closing, type FeedSettings } from './feed-server';
import { SHAPE_PATH, type Feeds } from './open-feed';

/** What `@hono/node-server` adds to a request; another server adds nothing, and says on the request itself that its caller left. */
interface NodeServerBindings {
  readonly incoming?: { readonly socket?: Closing };
}

/**
 * `/sync/shape`, behind `step`, the one every other route has: it says who is asking, and answers for nobody itself. Mounted before
 * the app's body limit, because it has its own. Throws when a setting could not serve a feed, so the app doesn't start.
 */
export function feedRoutes(options: { feeds: Feeds; settings: FeedSettings }, step: MiddlewareHandler): Hono {
  const serveFeed = createFeedServer(options);
  return new Hono<{ Bindings: NodeServerBindings }>({ strict: false }).all(SHAPE_PATH, neverKept, step, (c) => {
    const socket = c.env?.incoming?.socket;
    return serveFeed(c.req.raw, tryGetRequester(), socket && hangUp(socket));
  }) as unknown as Hono;
}

/** Whatever answers, `step` and a crash included: nothing keeps it. */
const neverKept: MiddlewareHandler = async (c, next) => {
  await next();
  c.res.headers.set('cache-control', 'no-store');
};
