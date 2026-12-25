/**
 * The feeds' route on Hono (SYNC-2, `docs/specs/SYNC-2.md`), mounted by the generated `createApp`.
 */
import { Hono, type MiddlewareHandler } from 'hono';

import { tryGetRequester } from '../base-classes/tenant-context';
import { createFeedServer, hangUp, type Closing, type FeedSettings } from './feed-server';
import { SHAPE_PATH, type Feeds } from './open-feed';

/** What `@hono/node-server` adds to a request; another server adds nothing, and says on the request itself that its caller left. */
interface NodeServerBindings {
  readonly incoming?: { readonly socket?: Closing; readonly httpVersionMajor?: number };
}

/**
 * `/sync/shape`, behind `step`, the one every other route has: it says who is asking, and answers for nobody itself. Mounted before
 * the app's body limit, because it has its own. Throws when a setting could not serve a feed, so the app doesn't start.
 */
export function feedRoutes(options: { feeds: Feeds; settings: FeedSettings; stopping?: AbortSignal | undefined }, step: MiddlewareHandler): Hono {
  const serveFeed = createFeedServer(options);
  return new Hono<{ Bindings: NodeServerBindings }>({ strict: false }).all(SHAPE_PATH, onEveryAnswer(options.stopping), step, (c) => {
    const socket = c.env?.incoming?.socket;
    return serveFeed(c.req.raw, tryGetRequester(), socket && hangUp(socket));
  }) as unknown as Hono;
}

/**
 * Whatever answers, `step` and a crash included: nothing keeps it. Once the app is stopping, its connection isn't kept either:
 * on Node a server that is closing waits for an idle one for some seconds. HTTP/2 has no such header.
 */
const onEveryAnswer =
  (stopping: AbortSignal | undefined): MiddlewareHandler<{ Bindings: NodeServerBindings }> =>
  async (c, next) => {
    await next();
    c.res.headers.set('cache-control', 'no-store');
    if (stopping?.aborted && c.env?.incoming?.httpVersionMajor !== 2) c.res.headers.set('connection', 'close');
  };
